/**
 * claude-headless harness adapter (WI-564).
 *
 * The first shipping real HarnessAdapter (WI-560). Builds a `claude -p`
 * invocation from engine config, spawns it through the bounded process runner
 * (WI-561) with the env allowlist (WI-562), parses the harness's STRUCTURED
 * JSON usage/cost output (never scraped from free text), and translates the
 * station's declared `tools` allowlist into claude's `--allowed-tools` flag.
 *
 * Issue #28: a station's named agent becomes `--agent`, and engine-config
 * plugin dirs become one `--plugin-dir` each. Issue #29: with `isolateConfig`
 * the child gets a run-scoped CLAUDE_CONFIG_DIR instead of the operator's
 * ~/.claude (claude-config-isolation.ts).
 *
 * `outputs` is always `[]` — the executor collects declared outputs from disk
 * (at the paths flow/resolve-output.ts resolves); the claude JSON payload carries
 * no file manifest, so this adapter never fabricates output references.
 *
 * Do NOT touch ./harness.ts (unrelated worker-pool subprocess harness).
 */

import { isAbsolute } from 'node:path';
import { statSync } from 'node:fs';
import type {
  HarnessAdapter, HarnessInvocation, HarnessResult, BinaryProbe,
  RateLimitSnapshot, RateLimitWindow, KnownUsage,
} from './harness-adapter';
import { exitFailureCode, HARNESS_BAD_RESULT_CODE } from './harness-failure';
import { callCost, parseCost } from './call-cost';
import { runHarnessProcess } from './harness-runner';
import { createHarnessEventEmitter } from './harness-events';
import { claudeResultBreakdown, mapClaudeStreamLine, rateLimitWindowsFromInfo } from './harness-events-claude';
import { resolveClaudePluginAgent } from './claude-plugin-agents';
import { createRunScopedClaudeConfigDir, removeRunScopedClaudeConfigDir } from './claude-config-isolation';
import type { HarnessCommand, HarnessRunnerConfig, HarnessSpawnResult } from './harness-runner';

export interface ClaudeHarnessAdapterConfig {
  /** Absolute project root threaded through to the process runner's cwd confinement. */
  projectRoot: string;
  /** Engine-default run_as login (issue #181, CONDUIT_HARNESS_USER). A station's own run_as wins. */
  runAs?: string;
  /** Models that cost nothing (issue #235, CONDUIT_FREE_MODELS). */
  freeModels?: readonly string[];
  /** Env var names visible to the child (NFR-Security-2), sourced from engine config. */
  envAllowlist: string[];
  /** Binary to invoke. Defaults to 'claude' (resolved via PATH). */
  command?: string;
  /** Optional --model override. */
  model?: string;
  /** Default --agent (issue #28). A station's own agent wins. */
  agent?: string;
  /**
   * Absolute plugin directories, one --plugin-dir each (issue #28). Each must
   * be an existing directory: the CLI ignores a missing one without error, and
   * the kernel must be able to read agent definitions out of it.
   */
  pluginDirs?: string[];
  /**
   * Point the child at a run-scoped CLAUDE_CONFIG_DIR holding only a link to
   * the operator's credentials, and pass --strict-mcp-config (issue #29).
   * Off by default, which keeps the child reading the operator's config.
   */
  isolateConfig?: boolean;
  /**
   * Kernel env used to find the operator's credentials under isolateConfig and
   * to resolve the env allowlist. Injected for testability; defaults to
   * process.env.
   */
  sourceEnv?: Record<string, string | undefined>;
  /** Injected process-runner seam, for testability. Defaults to runHarnessProcess. */
  run?: (cmd: HarnessCommand, config: HarnessRunnerConfig) => Promise<HarnessSpawnResult>;
  /** Injected binary-presence probe, for testability. Defaults to a real PATH check. */
  probe?: () => Promise<BinaryProbe>;
}

interface ClaudeUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface ClaudeModelUsageEntry {
  canonicalModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export interface ClaudeResultPayload {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  total_cost_usd?: unknown;
  usage?: ClaudeUsagePayload;
  /** Per-model breakdown; `canonicalModel` fills the journal's `model` column. */
  modelUsage?: Record<string, ClaudeModelUsageEntry>;
  /**
   * Structured HTTP status when the CLI failed against the API. 429 is a
   * provider rate limit — the signal issue #3 was throwing away by bailing on
   * the exit code before this payload was ever parsed.
   */
  api_error_status?: number;
  terminal_reason?: string;
  /** Human-readable outcome; on a cap it names the reset time. */
  result?: string;
}

interface ClaudeRateLimitWindow {
  utilization?: number;
  /** Epoch SECONDS. */
  resetsAt?: number;
}

/**
 * `rate_limit_info` as the CLI actually emits it: ONE window per event, with
 * its fields FLAT at the top level and named by `rateLimitType`.
 *
 * `unifiedWindows` is kept as a fallback because some builds have been observed
 * carrying it, but the flat form is the one that must work — writing this
 * against the nested shape alone meant `windows` came back empty on every real
 * call, so the park silently fell back to its default interval and the
 * provider's own reset was never used.
 */
interface ClaudeRateLimitEvent {
  type?: string;
  rate_limit_info?: {
    status?: string;
    isUsingOverage?: boolean;
    /** Names the single flat window, e.g. 'five_hour' | 'seven_day'. */
    rateLimitType?: string;
    utilization?: number;
    /** Epoch SECONDS. */
    resetsAt?: number;
    unifiedWindows?: Record<string, ClaudeRateLimitWindow>;
  };
}

/**
 * The only two event types this adapter reads, matched on the RAW line so the
 * stream can be filtered without parsing (or retaining) the rest.
 *
 * A false positive — an assistant message quoting this text — is harmless:
 * parseClaudeStream still checks the real `type` field. A false NEGATIVE would
 * lose the result, so the pattern is deliberately loose about whitespace.
 */
const CLAUDE_KEPT_EVENT = /"type"\s*:\s*"(result|rate_limit_event)"/;

/** What one invocation's NDJSON stream yielded. */
interface ParsedClaudeStream {
  /** The terminal `result` event, if the stream produced one. */
  result: ClaudeResultPayload | null;
  /** Capacity snapshot from the last rate_limit_event, if any. */
  rateLimit: RateLimitSnapshot | undefined;
}

/**
 * Parse the `stream-json` NDJSON output into the two things we care about.
 *
 * Tolerant by construction: a malformed line is skipped rather than failing the
 * whole invocation, because this parse now runs on the FAILURE path too, where
 * a partially-written stream is likely. The LAST event of each kind wins — the
 * result event is terminal, and only the most recent capacity reading is
 * meaningful. A call that runs a background subagent emits two result events;
 * the last one is still right because buildKnownUsage reads its cumulative
 * `modelUsage` and `total_cost_usd`, not its `usage` (issue #108).
 */
export function parseClaudeStream(stdout: string): ParsedClaudeStream {
  let result: ClaudeResultPayload | null = null;
  // ACCUMULATED ACROSS EVENTS, keyed by window name. The flat payload carries
  // ONE window per event, so a stream reporting five_hour and seven_day
  // separately would otherwise keep only whichever arrived last — and since
  // bindingResetAtMs parks until the MOST-CONSUMED window resets, dropping one
  // can silently pick the wrong reset. Later readings override earlier ones for
  // the same name.
  const windowsByName = new Map<string, RateLimitWindow>();
  let rateLimitStatus: string | undefined;
  let rateLimitOverage: boolean | undefined;
  let sawRateLimitEvent = false;

  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof event !== 'object' || event === null) continue;
    const type = (event as { type?: unknown }).type;

    if (type === 'result') {
      result = event as ClaudeResultPayload;
      continue;
    }
    if (type === 'rate_limit_event') {
      const info = (event as ClaudeRateLimitEvent).rate_limit_info;
      if (info === undefined) continue;

      sawRateLimitEvent = true;
      if (info.status !== undefined) rateLimitStatus = info.status;
      if (info.isUsingOverage !== undefined) rateLimitOverage = info.isUsingOverage;

      // Flat window first, then the nested fallback; the flat entry wins
      // WITHIN one event (rateLimitWindowsFromInfo), and across events the
      // later reading wins.
      for (const w of rateLimitWindowsFromInfo(info)) windowsByName.set(w.name, w);
    }
  }
  const rateLimit: RateLimitSnapshot | undefined = sawRateLimitEvent
    ? {
        ...(rateLimitStatus !== undefined ? { status: rateLimitStatus } : {}),
        ...(rateLimitOverage !== undefined ? { usingOverage: rateLimitOverage } : {}),
        windows: [...windowsByName.values()],
      }
    : undefined;

  return { result, rateLimit };
}

/** Total tokens a modelUsage entry accounts for, across every class. */
function entryTokens(entry: ClaudeModelUsageEntry): number {
  const n = (v: unknown): number => (typeof v === 'number' ? v : 0);
  return n(entry.inputTokens) + n(entry.outputTokens) + n(entry.cacheReadInputTokens) + n(entry.cacheCreationInputTokens);
}

/**
 * The model that did the bulk of the work, or undefined if none is reported.
 *
 * Ties break toward the first entry, which keeps the label stable rather than
 * dependent on key order.
 */
export function dominantModel(
  modelUsage: Record<string, ClaudeModelUsageEntry> | undefined,
): string | undefined {
  let best: { model: string; tokens: number } | undefined;
  for (const [key, entry] of Object.entries(modelUsage ?? {})) {
    // The payload is untrusted JSON: skip an entry that is not an object.
    if (typeof entry !== 'object' || entry === null) continue;
    const model = entry.canonicalModel ?? key;
    const tokens = entryTokens(entry);
    if (best === undefined || tokens > best.tokens) best = { model, tokens };
  }
  return best?.model;
}

/**
 * Build the structured `KnownUsage` object from a parsed result payload, or
 * undefined when the payload cannot support one (issue #26 AC5).
 *
 * ONE construction, shared by the success path and by the two throw sites
 * that can still recover a genuine figure (`harness-rate-limited`,
 * `harness-nonzero-exit`) — so the shape can never drift between "this call
 * succeeded" and "this call failed but was billed". Returning undefined here
 * must NOT be read as "usage is unknown, but the call still resolves" on the
 * success path: the caller there still `fail()`s on a missing/malformed usage
 * object, exactly as before this helper existed.
 */
export function buildKnownUsage(
  payload: ClaudeResultPayload | null,
  rateLimit: RateLimitSnapshot | undefined,
  pricing: { model?: string; freeModels?: readonly string[] } = {},
): KnownUsage | undefined {
  if (payload === null) return undefined;
  if (typeof payload.usage !== 'object' || payload.usage === null || Array.isArray(payload.usage)) {
    return undefined;
  }

  // The session's cumulative figure, summed across modelUsage entries, with
  // `usage` as the fallback (issue #108, see claudeResultBreakdown). The last
  // result's `usage` alone undercounts a call that ran a background subagent.
  // `usage` is still required above: a result without it is malformed.
  const breakdown = claudeResultBreakdown(payload)!;
  // Still the TRUE TOTAL across all four classes: run and wave budgets fold
  // this number, so it must not shrink to input+output when the breakdown
  // splits it out. (These four are disjoint in claude's schema: input tokens
  // are uncached input, not an inclusive total, so summing them
  // double-counts nothing.)
  const tokens =
    breakdown.inputTokens + breakdown.outputTokens + breakdown.cacheReadInputTokens + breakdown.cacheCreationInputTokens;

  // modelUsage names the models the provider actually billed, filling the
  // journal's `model` column (empty on harness rows until now).
  //
  // TWO OR MORE entries is the NORMAL case, not the exception: Claude Code
  // bills a haiku model for side tasks alongside the main model, so even a
  // trivial call returns two. Requiring exactly one meant the column fell
  // back to the station's requested model on essentially every row —
  // delivering nothing #5 asked for. Attribute to the entry that consumed
  // the most tokens instead: that is the model that did the work and drove
  // the cost.
  const billedModel = dominantModel(payload.modelUsage);

  return {
    tokens,
    // A missing or unusable figure is an unknown cost (issue #235). It is null by design on a resumed session
    // whose own share could not be worked out (harness-session-billing.ts).
    cost: callCost(parseCost(payload.total_cost_usd), pricing.model ?? billedModel, pricing.freeModels),
    breakdown,
    ...(billedModel !== undefined ? { model: billedModel } : {}),
    ...(rateLimit !== undefined ? { rateLimit } : {}),
  };
}

/**
 * Blocking rate-limit states. `allowed_warning` is NOT one of them — it means
 * approaching a ceiling, not stopped at it, and treating it as a cap would park
 * cards that could still run.
 */
const BLOCKED_RATE_LIMIT_STATUSES = new Set(['blocked', 'rejected', 'exhausted', 'rate_limited']);

/**
 * Phrasing that means a cap AND could not plausibly be saying anything else, so
 * it is trusted on stderr on its own.
 *
 * A bare `429` is deliberately absent. It used to be here, and it matched any
 * stack trace whose first 500 bytes reached line 429 — `.../index.js:429:15`
 * supplies the word boundaries on both sides — classifying an ordinary crash as
 * a provider cap. A status code only means a status code next to something that
 * says it is one.
 */
const RATE_LIMIT_TEXT_STRONG =
  /session limit|usage limit|too many requests|rate[ _]limit(?:ed|s)?[ _](?:exceeded|reached|hit)|rate_limit_error|\b(?:status|code|http)\s*:?\s*429\b/i;

/**
 * Phrasing that USUALLY means a cap but reads the same when something merely
 * mentions one: an agent's own failed command echoed into stderr
 * (`grep -n "rate limit" README.md`) is the shape that matters.
 *
 * Used against the result payload's `result` field only, never against stderr:
 * the result field is the CLI's own statement of why it stopped, so ambiguous
 * phrasing there is still the CLI talking about itself rather than text the
 * process happened to emit. See isRateLimited for why stderr gets no such
 * benefit of the doubt.
 */
const RATE_LIMIT_TEXT_WEAK = /rate limit|rate_limit/i;

/**
 * Did this failed invocation fail because of a provider cap?
 *
 * Ordered most to least authoritative. The structured status is the only one
 * confirmed against a genuine cap; the others exist so that a CLI which
 * reports the same condition differently still parks rather than scraps.
 *
 * Deliberately NOT given stdout. It is the FILTERED stream — only `result` and
 * `rate_limit_event` lines survive the spawn's line filter — so there is
 * nothing in it to text-match beyond what `payload` and `rateLimit` already
 * carry, and its content says nothing about whether stderr should be read.
 * Issue #7 was exactly that mistake: a kept `allowed_warning` event made
 * stdout non-empty, the CLI then died on the cap without a result event, and
 * the stderr line naming the cap was skipped because stdout "had something".
 *
 * Stderr is trusted only on RATE_LIMIT_TEXT_STRONG, and `rateLimit` does not
 * gate it (see the comment at that branch). Misclassifying a crash as a cap is
 * not the cheap mistake it was when a park merely cost one short wait: a park
 * spends no execution attempt, so nothing scraps the card, and the ingress
 * listener resumes the run unattended.
 */
export function isRateLimited(
  payload: ClaudeResultPayload | null,
  rateLimit: RateLimitSnapshot | undefined,
  stderr: string,
): boolean {
  if (payload?.api_error_status === 429) return true;
  if (rateLimit?.status !== undefined && BLOCKED_RATE_LIMIT_STATUSES.has(rateLimit.status)) return true;
  // A window the last capacity reading shows fully consumed IS the cap, whatever
  // status label was attached — but only when the CLI died without a result
  // event. A result payload that exists and names another cause keeps its say.
  if (payload === null && rateLimit !== undefined && rateLimit.windows.some((w) => w.utilization >= 1)) {
    return true;
  }
  // Text is the LAST resort, and only over the result field or a short stderr —
  // never a transcript, which could contain the phrase incidentally in a tool
  // output or a file the agent happened to read.
  //
  // The result field is the CLI's own statement of why it stopped, so any cap
  // phrasing in it counts.
  if (payload !== null) {
    const result = payload.result ?? '';
    return result.length > 0 && (RATE_LIMIT_TEXT_STRONG.test(result) || RATE_LIMIT_TEXT_WEAK.test(result));
  }
  // stderr is noisier: it now reaches this point on EVERY crash that produced
  // no result event, which is most of them (the old gate skipped it whenever
  // filtered stdout had anything at all — the issue #7 bug). Only unambiguous
  // phrasing is trusted here, so a CLI that reports the cap only on stderr
  // still parks rather than scraps.
  //
  // RATE_LIMIT_TEXT_WEAK is deliberately NOT tried against stderr, not even
  // behind a capacity snapshot. That gate was tried and it gated almost
  // nothing: the CLI emits a `rate_limit_event` on essentially every call as
  // ordinary capacity reporting, so `rateLimit !== undefined` was true in the
  // common case whether or not the process died on a cap. A harness crash that
  // merely echoes the phrase (an agent's own failed
  // `grep -n "rate limit" README.md`) then read the same as a real cap and
  // parked instead of scrapping. Ambiguous text about something the CLI never
  // claimed is still ambiguous, however little capacity was left.
  const text = stderr.slice(0, 500);
  return text.length > 0 && RATE_LIMIT_TEXT_STRONG.test(text);
}

/**
 * When a rate-limited call may be retried, in epoch milliseconds.
 *
 * The BINDING window is the most-consumed one — with a five-hour and a seven-day
 * window in play, the one that actually capped you is the one nearest its
 * ceiling, and parking until the other resets would either return too early or
 * sleep for days. Returns undefined when no window was reported, leaving the
 * caller to apply its own default rather than inventing a reset time here.
 */
export function bindingResetAtMs(snapshot: RateLimitSnapshot | undefined): number | undefined {
  if (snapshot === undefined || snapshot.windows.length === 0) return undefined;
  let binding = snapshot.windows[0]!;
  for (const w of snapshot.windows) {
    if (w.utilization > binding.utilization) binding = w;
  }
  return binding.resetsAtMs;
}

/**
 * Throws a NAMED error — never resolve to a silent zero-usage success (AC4).
 * An optional `code` tags the two spawn-failure classes (timeout, non-zero
 * exit) so the executor can classify the throw (WI-566), following the
 * openai-adapter 'vision-unsupported' precedent (transform.ts reads
 * `(err as {code?}).code`). Untagged failures (parse/schema misses) still
 * throw a named claude-headless error — just without a `code` to key on.
 */
function fail(reason: string, code?: string, detail?: Record<string, unknown>): never {
  throw Object.assign(
    new Error(`claude-headless: ${reason}`),
    code !== undefined ? { code } : {},
    detail ?? {},
  );
}

/**
 * Reject a plugin dir the kernel cannot use, at construction (engine boot).
 * `claude --plugin-dir` also accepts a .zip, but a zip cannot be scanned for
 * agent definitions without unpacking it, so only directories are accepted.
 * Shared by every adapter that passes plugin dirs to the Claude Code CLI;
 * `adapterName` prefixes the error.
 */
export function assertUsablePluginDirs(pluginDirs: readonly string[], adapterName = 'claude-headless'): void {
  for (const dir of pluginDirs) {
    if (!isAbsolute(dir)) {
      throw new Error(`${adapterName}: plugin dir '${dir}' is not an absolute path`);
    }
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      throw new Error(`${adapterName}: plugin dir '${dir}' does not exist`);
    }
    if (!isDir) {
      throw new Error(
        `${adapterName}: plugin dir '${dir}' is not a directory (a .zip plugin must be unpacked so its ` +
          `agent definitions can be hashed)`,
      );
    }
  }
}

/** Is the harness CLI on PATH? The detail is the resolved path, or why not. */
async function defaultProbe(command: string): Promise<BinaryProbe> {
  const resolved = Bun.which(command);
  return resolved !== null
    ? { present: true, detail: resolved }
    : { present: false, detail: `'${command}' not found on PATH` };
}

/**
 * Build the `claude-headless` adapter: the Claude Code CLI wrapped as a harness
 * station worker. Every collaborator (`command`, `run`, `probe`) is injectable
 * so the tests can drive the adapter without spawning a real binary.
 */
export function createClaudeHarnessAdapter(config: ClaudeHarnessAdapterConfig): HarnessAdapter {
  const command = config.command ?? 'claude';
  const run = config.run ?? runHarnessProcess;
  const probe = config.probe ?? (() => defaultProbe(command));
  const pluginDirs = config.pluginDirs ?? [];
  assertUsablePluginDirs(pluginDirs);
  const sourceEnv = config.sourceEnv ?? process.env;

  return {
    name: 'claude-headless',
    reportsUsage: true,
    canRestrictTools: true,
    canRunAs: true,
    ...(config.runAs !== undefined ? { runAs: config.runAs } : {}),
    model: config.model,
    agent: config.agent,

    resolveAgentDefinition(agent: string) {
      return resolveClaudePluginAgent(pluginDirs, agent);
    },

    async probeBinary(): Promise<BinaryProbe> {
      return probe();
    },

    async invoke(call: HarnessInvocation): Promise<HarnessResult> {
      // stream-json + --verbose rather than plain json: the NDJSON stream is the
      // only form that carries rate_limit_event, which reports capacity
      // utilization and reset times per window (issue #5). The terminal `result`
      // event carries the same fields the plain json output did.
      const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose'];
      // Station wins over the adapter's configured default (FR-10, WI-589).
      const model = call.model ?? config.model;
      const pricing = { model, freeModels: config.freeModels };
      if (model !== undefined) {
        args.push('--model', model);
      }
      // Station wins over the adapter's configured default, as for --model.
      // An agent the CLI does not know exits 1 naming it (verified against
      // claude 2.1.282 and again on 2.1.291, with and without stream-json),
      // which the nonzero-exit path below reports. The Agent SDK path does
      // not fail this way: see harness-adapter-agent-sdk.ts.
      const agent = call.agent ?? config.agent;
      if (agent !== undefined) {
        args.push('--agent', agent);
      }
      // A --plugin-dir plugin takes precedence over an installed plugin of the
      // same name, so its agents are the ones --agent resolves to.
      for (const dir of pluginDirs) {
        args.push('--plugin-dir', dir);
      }
      // The run-scoped config dir fences user-level MCP config; this also drops
      // the account's claude.ai connectors, which the CLI loads regardless of
      // the config dir.
      // Issue #181: a child run as another user cannot read the operator's config dir, so it always gets
      // a constructed one, owned by that user.
      const runAs = call.runAs;
      const isolate = config.isolateConfig === true || runAs !== undefined;
      if (isolate) {
        args.push('--strict-mcp-config');
      }
      // Comma-joined single value — claude accepts comma- or space-separated.
      // Empty tools (the executor's encoding of a waived unrestricted_tools:
      // true station) passes through with NO narrowing flag.
      if (call.tools.length > 0) {
        args.push('--allowed-tools', call.tools.join(','));
      }
      // `--` terminates option parsing so the variadic --allowed-tools cannot
      // swallow the prompt positional.
      args.push('--', call.prompt);

      // Throws before anything is spawned when the child could not authenticate.
      const configDir = isolate ? createRunScopedClaudeConfigDir(sourceEnv, config.envAllowlist, runAs) : undefined;

      // Event sink (issue #70). Absent, the line hook below is exactly what it
      // was and no line is mapped. Present, every stdout line is mapped and
      // forwarded, while the retention filter still keeps only the two events
      // parseClaudeStream reads.
      const emit = call.onEvent !== undefined ? createHarnessEventEmitter(call.onEvent) : undefined;
      // Line ordinal for mapClaudeStreamLine's uuid-less id fallback.
      let lineIndex = 0;
      const onStdoutLine =
        emit === undefined
          ? () => call.onProgress?.()
          : (line: string) => {
              call.onProgress?.();
              for (const event of mapClaudeStreamLine(line, lineIndex)) emit(event);
              lineIndex += 1;
            };

      emit?.({ type: 'lifecycle', phase: 'start' });
      let spawnResult: HarnessSpawnResult;
      try {
        spawnResult = await run(
          { command, args },
          {
            projectRoot: config.projectRoot,
            timeoutMs: call.timeoutMs,
            ...(call.idleTimeoutMs !== undefined ? { idleTimeoutMs: call.idleTimeoutMs } : {}),
            envAllowlist: config.envAllowlist,
            ...(config.sourceEnv !== undefined ? { sourceEnv: config.sourceEnv } : {}),
            ...(configDir !== undefined ? { injectedEnv: { CLAUDE_CONFIG_DIR: configDir } } : {}),
            ...(runAs !== undefined ? { runAs } : {}),
            // stream-json carries the whole agent transcript; we need two events
            // from it. Filtering as it arrives keeps a long station's memory
            // proportional to what we actually read, not to how much it did.
            stdoutLineFilter: (line) => CLAUDE_KEPT_EVENT.test(line),
            onStdoutLine,
          },
        );
      } catch (err) {
        // Close the bracket even when no process result exists.
        emit?.({ type: 'lifecycle', phase: 'end' });
        throw err;
      } finally {
        if (configDir !== undefined) removeRunScopedClaudeConfigDir(configDir, runAs);
      }
      // Exactly one closing phase, checked in the same order as the throws
      // below: an idle kill, then a wall-clock kill, then any other exit.
      emit?.(
        spawnResult.idledOut
          ? { type: 'lifecycle', phase: 'idle-timeout' }
          : spawnResult.timedOut
            ? { type: 'lifecycle', phase: 'timeout' }
            : { type: 'lifecycle', phase: 'end', exitCode: spawnResult.exitCode },
      );

      if (spawnResult.idledOut) {
        // A distinct code (issue #31) keeps a hung call apart from a slow one in
        // the journal, though the executor retries both the same way. A CLI can
        // emit its terminal `result` event and then hang on shutdown, so bill
        // that usage when the event was kept (issue #26); without one the figure
        // stays absent, never zero.
        const { result: idlePayload, rateLimit: idleRateLimit } = parseClaudeStream(spawnResult.stdout);
        const idleUsage = buildKnownUsage(idlePayload, idleRateLimit, pricing);
        fail(
          'invocation produced no output for longer than the idle timeout and was killed',
          'harness-idle-timeout',
          { exitCode: spawnResult.exitCode, ...(idleUsage !== undefined ? { usage: idleUsage } : {}) },
        );
      }

      if (spawnResult.timedOut) {
        // No usage to recover here (issue #26 AC5): claude-headless reports
        // usage only in a terminal `result` event, and a call killed at the
        // wall-clock bound never emits one — there is nothing in stdout for
        // buildKnownUsage to read. The absent figure stays honestly unknown;
        // it must never be fabricated as a zero.
        fail('invocation exceeded its timeout and was killed', 'harness-timeout', { exitCode: spawnResult.exitCode });
      }

      // PARSE BEFORE THE EXIT-CODE BAIL (issue #3). A rate-limited call exits
      // NONZERO with an EMPTY stderr and puts every diagnostic — the 429, the
      // terminal reason, the reset time — on stdout. Bailing on the exit code
      // first, and then formatting the error from stderr, produced a journal row
      // reading "exited with code 1:" with nothing after the colon, and made a
      // provider cap indistinguishable from a segfault.
      const { result: payload, rateLimit } = parseClaudeStream(spawnResult.stdout);

      if (spawnResult.exitCode !== 0) {
        // A provider cap is not a crash: retrying it immediately cannot work,
        // and spending the card's remaining attempts on it in a few seconds is
        // what destroyed whole runs. Tag it distinctly so the executor can park
        // the card instead of burning the budget.
        //
        // THREE signals, deliberately, because only the first is confirmed
        // against a real cap. If the CLI ever exits WITHOUT a terminal result
        // event, keying solely on api_error_status would throw untagged and
        // scrap — leaving issue #3 open under the exact condition it was filed
        // for. Degrading into a park is the safe direction: the worst case is
        // one short wait before the card runs again.
        if (isRateLimited(payload, rateLimit, spawnResult.stderr)) {
          const resetAtMs = bindingResetAtMs(rateLimit);
          // A rate limit does not refund tokens already spent (issue #26
          // AC5) — when the payload carries a complete usage/cost figure,
          // fold it into the throw so the executor bills it rather than
          // recording a failed-and-therefore-free attempt.
          const usage = buildKnownUsage(payload, rateLimit, pricing);
          fail(
            `provider rate limit: ${payload?.result ?? rateLimit?.status ?? 'no detail reported'}`,
            'harness-rate-limited',
            {
              ...(resetAtMs !== undefined ? { resetAtMs } : {}),
              ...(rateLimit !== undefined ? { rateLimit } : {}),
              ...(usage !== undefined ? { usage } : {}),
            },
          );
        }
        // Still nonzero, but the payload (when present) says far more than an
        // empty stderr ever did.
        const detail =
          payload !== null
            ? `${payload.terminal_reason ?? 'unknown reason'}: ${payload.result ?? ''}`.trim()
            : spawnResult.stderr.slice(0, 500);
        // Same recovery as the rate-limit branch above: a crash after the
        // provider already billed the call is not a free attempt (issue #26
        // AC5).
        const crashUsage = buildKnownUsage(payload, rateLimit, pricing);
        fail(
          `exited with code ${spawnResult.exitCode}: ${detail}`,
          payload === null ? exitFailureCode(spawnResult.stderr, spawnResult.exitCode) : 'harness-nonzero-exit',
          { exitCode: spawnResult.exitCode, ...(crashUsage !== undefined ? { usage: crashUsage } : {}) },
        );
      }

      if (payload === null) {
        fail('stdout carried no result event', HARNESS_BAD_RESULT_CODE);
      }

      if (payload.is_error === true || (payload.subtype !== undefined && payload.subtype !== 'success')) {
        fail(`reported a non-success result (subtype=${String(payload.subtype)})`, HARNESS_BAD_RESULT_CODE);
      }
      if (typeof payload.usage !== 'object' || payload.usage === null || Array.isArray(payload.usage)) {
        fail('response payload had a missing or malformed usage object', HARNESS_BAD_RESULT_CODE);
      }

      // A successful call with a missing/malformed usage object already
      // `fail()`ed above — claude throws rather than reporting unknown, and
      // that is deliberate (AC4). buildKnownUsage returning undefined here
      // would therefore be unreachable, not a silent success; the guard
      // clause above is what keeps it that way.
      const knownUsage = buildKnownUsage(payload, rateLimit, pricing);
      if (knownUsage === undefined) {
        fail('response payload had a missing or malformed usage object', HARNESS_BAD_RESULT_CODE);
      }

      return {
        outputs: [],
        usage: knownUsage,
      };
    },
  };
}

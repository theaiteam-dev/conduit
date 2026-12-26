/**
 * agent-sdk harness adapter (issue #21).
 *
 * Runs the Claude Code CLI through `@anthropic-ai/claude-agent-sdk` `query()`
 * so the kernel can decide every tool call before it runs. The decision is the
 * per-invocation `HarnessInvocation.gate`, called from a `hooks.PreToolUse`
 * callback through `callGateFailClosed`. The hook fires for the main agent and
 * for subagents, and an `allowedTools` rule does not bypass it. A hook denial
 * does not appear in `result.permission_denials`, so this adapter emits its own
 * `gate-decision` event for every call the gate sees.
 *
 * The loop stays the CLI's own. This is a pre-execution decision on each call,
 * not the Law-grade Tool-Bridge (SPEC §7, step 9b).
 *
 * Other PreToolUse hooks (plugin hooks, agent frontmatter hooks) run beside the
 * gate's, and one that returns `updatedInput` replaces the input after the gate
 * approved it. The gate cannot prevent that: the hook that answers last wins.
 * The adapter detects it instead. It records the input the gate approved per
 * `tool_use_id`, and its `PostToolUse` and `PostToolUseFailure` hooks compare
 * the input that ran with it. A mismatch is journaled as a `gate-decision`
 * hold with code `input_rewritten` and ends the call as a gate hold does. The
 * rewritten call has already run, so this is a backstop like the MARK_DONE
 * integrity check (issue #109).
 *
 * Process ownership. The SDK would spawn the CLI itself and kill only the
 * immediate child. `spawnClaudeCodeProcess` hands the spawn back to this
 * adapter, which starts the CLI detached (its own session and process group),
 * inside its own cgroup where the host allows it, registers it with
 * `trackProcessGroup`, and ends it with the same `killContained` the harness
 * runner uses. That reaches a descendant that called `setsid()`, as every
 * Claude Code Bash-tool command does (issue #77).
 *
 * `Options.env` is not merged with `process.env`: the SDK passes the spawn hook
 * exactly the env given plus three of its own variables, so the whole
 * allowlisted env is built here, as the claude-headless adapter builds it.
 *
 * Named agents and plugin dirs (issue #109). The station's agent (or the
 * adapter default) goes to the SDK as `agent` and the engine-config plugin dirs
 * as `plugins`, which the SDK passes to the CLI as `--agent` and `--plugin-dir`,
 * the flags claude-headless passes. `resolveAgentDefinition` hashes the same
 * definition file claude-headless hashes. On this path an agent the CLI cannot
 * find does not fail: the CLI runs its default agent and reports success. So
 * the adapter checks that the CLI loaded the requested agent, on two signals:
 * every `system`/`init` message must list it in `agents`, and every main-thread
 * tool call (no `agent_id`) must carry it as `agent_type`. A miss ends the call
 * with `HARNESS_GATE_HOLD_CODE`, and the executor holds the card, as it does
 * when it cannot resolve the agent at dispatch.
 *
 * Keyed sessions (issue #180). An invocation with `call.session` continues the
 * session stored for its key. The call always gets a run-scoped config dir, as
 * a confined call does, so it loads no operator plugin, agent, settings or
 * CLAUDE.md. Before the call, the stored transcript is copied into that dir
 * (harness-session-store.ts) and its id passed as `resume`; after the call, on
 * every path, the session the CLI reported is copied back to the key's
 * directory and its id handed to `call.session.onSessionId`. Everything else
 * in the config dir is deleted with it. A stored id whose transcript is gone
 * starts a fresh session; one the CLI refuses ("No conversation found") is
 * retried once, fresh, in a new process. Both emit a `session-lost`
 * lifecycle event and neither fails the call. A session the adapter could not
 * copy back (the copy failed, or the config dir held no regular transcript for
 * the reported id) emits `session-not-kept` after `end`; the stored session
 * stays as it was and the call's outcome does not change.
 *
 * A resumed call is billed for what it added, not for the session's running
 * totals the CLI reports: each result message is rewritten against the
 * stored baseline before anything reads it (harness-session-billing.ts), so
 * the returned usage, the budget folds and the journaled usage event all get
 * the difference. Without a readable baseline the call bills its own
 * requests and emits `session-baseline-missing`. Without `call.session` every
 * invocation is a fresh session, as before.
 *
 * Under run_as (issue #182) the config dir belongs to the login, so both copies
 * are made as the login by its helper (`stageRunAsSession`,
 * `persistRunAsSession`), into and out of the login's own directory for the
 * key. The outcomes are the same: a copy that fails is `session-lost` before
 * the call or `session-not-kept` after it.
 */

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import type { HookCallback, Options, SDKMessage, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { CHILD_FLAGS } from './bun-process';
import type {
  HarnessAdapter, HarnessInvocation, HarnessResult, BinaryProbe, RateLimitSnapshot, RateLimitWindow,
} from './harness-adapter';
import {
  assertUsablePluginDirs, buildKnownUsage, bindingResetAtMs, isRateLimited, type ClaudeResultPayload,
} from './harness-adapter-claude';
import { createHarnessEventEmitter } from './harness-events';
import { mapClaudeStreamMessage, rateLimitWindowsFromInfo, type ClaudeRateLimitInfo } from './harness-events-claude';
import {
  HARNESS_GATE_HOLD_CODE,
  callGateFailClosed,
  gateBuiltinToolNames,
  type GateDecision,
  type GateDenyCode,
} from './harness-gate';
import { startHarnessService, type ServiceBinding } from './harness-service';
import type { HarnessService } from './harness-config';
import { buildHarnessChildEnv } from './harness-runner';
import { applyRunAsEnv, removeRunAsOwnedTree } from './run-as';
import { resolveClaudePluginAgent } from './claude-plugin-agents';
import { createRunScopedClaudeConfigDir, removeRunScopedClaudeConfigDir } from './claude-config-isolation';
import {
  persistRunAsSession, persistSession, readRunAsBaselineText, readStoredBaselineText, stageRunAsSession, stageStoredSession,
  storedSessionPresent,
} from './harness-session-store';
import {
  baselineFromResult, billSinceBaseline, hasModelUsage, OwnRequestUsage, parseSessionBaseline, serializeSessionBaseline, totalsWentBackwards,
  zeroBaseline, type SessionBaseline,
} from './harness-session-billing';
import { killContained, trackProcessGroup, untrackProcessGroup } from './process-group';
import { prepareContainedCommand, removeCgroup, resolveContainment, type ContainedCommand, type Containment } from './cgroup-containment';
import {
  exitFailureCode, HARNESS_BAD_RESULT_CODE, HARNESS_INVALID_STRUCTURED_OUTPUT_CODE, HARNESS_LAUNCH_FAILED_CODE,
} from './harness-failure';
import { statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkStructuredOutputHost, publishStructuredOutput } from './structured-output-file';
import { structuredOutputSchema, validateStructuredOutput } from './structured-output';
import { isDeepStrictEqual } from 'node:util';
import { resolveExecutable } from './harness-contained-spawn';
import {
  callTempDirEnv, createCallTempDir, removeCallTempDir, requireSpawnConfinement, type CallTempDir, type SpawnWriteConfinement,
} from './landlock-confinement';

/** The part of the SDK's `Query` this adapter uses. */
export type AgentSdkQuery = AsyncIterable<SDKMessage> & { close?(): void };

/** The SDK's `query()` as this adapter calls it. Injected by tests. */
export type AgentSdkQueryFn = (params: { prompt: string; options: Options }) => AgentSdkQuery;

export interface AgentSdkHarnessAdapterConfig {
  services?: Record<string, HarnessService>;
  /** Absolute project root: the CLI's cwd. */
  projectRoot: string;
  /** Env var names visible to the child (NFR-Security-2), sourced from engine config. */
  envAllowlist: string[];
  /** Claude Code binary. Defaults to `claude`, resolved on PATH. A path is used as given. */
  command?: string;
  /** Default model. A station's own model wins. */
  model?: string;
  /** Default named agent, `<plugin>:<agent>` (issue #109). A station's own agent wins. */
  agent?: string;
  /**
   * Absolute plugin directories, passed to the SDK as local plugins (issue
   * #109). Each must be an existing directory, as for claude-headless.
   */
  pluginDirs?: string[];
  /**
   * Point the child at a run-scoped CLAUDE_CONFIG_DIR holding only a link to
   * the operator's credentials (issue #29). Off by default.
   */
  isolateConfig?: boolean;
  /** Kernel env used to resolve the allowlist, PATH lookup and credentials. Defaults to process.env. */
  sourceEnv?: Record<string, string | undefined>;
  /** Injected `query()`, for tests. Defaults to the SDK's, imported on first use. */
  query?: AgentSdkQueryFn;
  /** Injected binary-presence probe, for tests. */
  probe?: () => Promise<BinaryProbe>;
  /** Wait after a gate hold for the CLI to emit its result before it is killed, in ms. For tests; defaults to HOLD_STOP_WAIT_MS. */
  holdStopWaitMs?: number;
  /** Injected containment mechanism, for tests. Defaults to the process-wide detection. */
  containment?: Containment;
  /** Engine-default run_as login (issue #181, CONDUIT_HARNESS_USER). A station's own run_as wins. */
  runAs?: string;
  /** Models that cost nothing (issue #235, CONDUIT_FREE_MODELS). */
  freeModels?: readonly string[];
}

/** Longest wait for the killed CLI's `exit` event before the adapter gives up on it. */
const EXIT_WAIT_MS = 5_000;
/**
 * Longest wait, after a gate hold, for the CLI to stop by itself and emit its result message. Measured
 * live at about 15 ms with `continue: false`; after this the process is killed as on a timeout.
 */
const HOLD_STOP_WAIT_MS = 5_000;
/** `gate-decision` code journaled when a main-thread call shows the CLI did not load the requested agent. */
const AGENT_NOT_LOADED: GateDenyCode = 'agent_not_loaded';
/** Bytes of the child's stderr kept for rate-limit detection and error detail. */
const STDERR_TAIL_BYTES = 2_000;
/** What the CLI says when it cannot resume a session id (measured with Claude Code 2.1.293). */
const RESUME_REFUSED_RE = /No conversation found with session ID/i;

/** Tokens a main-thread assistant message's request carried as context, or undefined without usage. */
function requestContextTokens(m: Record<string, unknown>): number | undefined {
  if (m.parent_tool_use_id !== null && m.parent_tool_use_id !== undefined) return undefined;
  const message = m.message;
  if (typeof message !== 'object' || message === null) return undefined;
  const usage = (message as Record<string, unknown>).usage;
  if (typeof usage !== 'object' || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
}

/** A value of the call's private service bindings reached its output or usage. */
const SERVICE_BINDING_CODE = 'harness-service-binding-exposed';
/** The invocation service could not be stopped, so it may still run. */
const SERVICE_CLEANUP_FAILED_CODE = 'harness-service-cleanup-failed';
/** The structured result was valid, but the tool gate did not allow it or it could not be written. */
const STRUCTURED_OUTPUT_DENIED_CODE = 'harness-structured-output-denied';

function fail(reason: string, code?: string, detail?: Record<string, unknown>): never {
  throw Object.assign(new Error(`agent-sdk: ${reason}`), code !== undefined ? { code } : {}, detail ?? {});
}

interface ActiveChild {
  pid: number;
  cgroup: string | undefined;
  exited: Promise<number | undefined>;
}

/**
 * Build the `agent-sdk` adapter. Every collaborator (`query`, `probe`,
 * `containment`, `sourceEnv`) is injectable so tests never call the API.
 */
export function createAgentSdkHarnessAdapter(config: AgentSdkHarnessAdapterConfig): HarnessAdapter {
  const command = config.command ?? 'claude';
  const sourceEnv = config.sourceEnv ?? process.env;
  const pluginDirs = config.pluginDirs ?? [];
  assertUsablePluginDirs(pluginDirs, 'agent-sdk');
  const probe =
    config.probe ??
    (async (): Promise<BinaryProbe> => {
      const resolved = resolveExecutable(command, sourceEnv);
      return 'path' in resolved
        ? { present: true, detail: resolved.path }
        : { present: false, detail: resolved.error };
    });

  const adapter: HarnessAdapter = {
    name: 'agent-sdk',
    reportsUsage: true,
    canRestrictTools: true,
    canGatePerCall: true,
    canConfineWrites: true,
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

    serviceLogin: name => config.services && Object.hasOwn(config.services, name) ? config.services[name]!.run_as : undefined,

    async invoke(call: HarnessInvocation): Promise<HarnessResult> {
      if (call.service === undefined) return invokeSdk(call);
      const def = config.services && Object.hasOwn(config.services, call.service) ? config.services[call.service] : undefined;
      if (!def || !call.runAs || call.runAs.user.name !== def.run_as || call.session) {
        fail('service requires its configured run_as login and a fresh session');
      }
      const started = performance.now();
      const containment = config.containment ?? await resolveContainment();
      const service = await startHarnessService(def, call.runAs, containment, call.timeoutMs, call.confinement?.helper);
      let result: HarnessResult | undefined;
      let failure: { code?: string; exitCode?: number; usage?: unknown; resetAtMs?: number; rateLimit?: unknown } | undefined;
      let cleanupFailed = false;
      try {
        call.onServiceGuard?.(service.contains);
        const timeoutMs = call.timeoutMs - (performance.now() - started);
        if (timeoutMs <= 0) fail('service startup exceeded invocation timeout', 'harness-timeout');
        result = await invokeSdk({ ...call, timeoutMs }, service);
        if (service.signal.aborted) fail('service stopped during invocation', 'harness-nonzero-exit', { usage: result.usage });
        if (service.contains(result.usage)) fail('private service binding in usage', SERVICE_BINDING_CODE);
      } catch (error) {
        failure = (error ?? {}) as NonNullable<typeof failure>;
      } finally {
        try {
          await service.stop();
        } catch {
          cleanupFailed = true;
        }
      }
      if (failure || cleanupFailed || !result) {
        // Preserve holds, rate limits and billed usage even when cleanup also fails.
        // Never propagate provider/CLI text, stderr or SDK error objects across this boundary.
        const usage = failure?.usage ?? result?.usage;
        const reason = cleanupFailed
          ? (failure ? 'service invocation and cleanup failed' : 'service cleanup failed')
          : 'service invocation failed';
        // A service that did not stop may still run, and a failure with no code is
        // the engine's, not the agent's. Neither is a plain failed attempt.
        const code = failure?.code === HARNESS_GATE_HOLD_CODE || failure?.code === 'harness-rate-limited'
          ? failure.code
          : cleanupFailed ? SERVICE_CLEANUP_FAILED_CODE : failure?.code ?? HARNESS_LAUNCH_FAILED_CODE;
        fail(reason, code, {
          ...(usage && !service.contains(usage) ? { usage } : {}),
          ...(typeof failure?.exitCode === 'number' ? { exitCode: failure.exitCode } : {}),
          ...(failure?.resetAtMs !== undefined ? { resetAtMs: failure.resetAtMs } : {}),
          ...(failure?.rateLimit && !service.contains(failure.rateLimit) ? { rateLimit: failure.rateLimit } : {}),
        });
      }
      return result;
    },
  };

  async function invokeSdk(call: HarnessInvocation, service?: ServiceBinding): Promise<HarnessResult> {
      const resolved = resolveExecutable(command, sourceEnv);
      if ('error' in resolved) fail(resolved.error);
      const executable = resolved.path;
      let rootStat;
      try {
        rootStat = statSync(config.projectRoot, { throwIfNoEntry: false, bigint: true });
      } catch (error) {
        fail(`project root '${config.projectRoot}' cannot be inspected, cannot confine the harness cwd: ${String(error)}`);
      }
      if (!rootStat?.isDirectory()) {
        fail(`project root '${config.projectRoot}' does not exist, cannot confine the harness cwd`);
      }
      const queryFn: AgentSdkQueryFn = config.query ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
      const containment = config.containment ?? (await resolveContainment());
      const model = call.model ?? config.model;
      const pricing = { model, freeModels: config.freeModels };
      const structured = call.tools.includes('StructuredOutput');
      const outputFormat = structured
        ? { type: 'json_schema' as const, schema: structuredOutputSchema(call.outputFields ?? []) }
        : undefined;
      const structuredDestination = call.declaredOutputs?.[0];
      if (structured && (structuredDestination === undefined || call.gate === undefined)) {
        fail('StructuredOutput requires a declared output and a tool gate');
      }
      if (structured) {
        try {
          checkStructuredOutputHost(config.projectRoot, rootStat);
        } catch (error) {
          fail(`StructuredOutput requires descriptor-relative access to the project root: ${String(error)}`);
        }
      }
      const approvedStructured: unknown[] = [];
      // Station wins over the adapter's configured default, as for the model.
      const agent = call.agent ?? config.agent;

      // Built before the dir exists: nothing between the dir's creation and the try below can throw.
      // Issue #181: under run_as the child gets that user's HOME, and every dir it writes is created as them.
      const runAs = call.runAs;
      const baseEnv = applyRunAsEnv(buildHarnessChildEnv(config.envAllowlist, sourceEnv), runAs);
      // Issue #180: a keyed session always runs in a run-scoped config dir, where its files are staged.
      const session = call.session;
      // The session the CLI reported, and whether a fresh retry took the call over. Read by the finally.
      const sessionState: { id: string | undefined; delegated: boolean } = { id: undefined, delegated: false };
      // Issue #180: billing a resumed session. `rawResult` is the last result message as the CLI sent it, whose
      // totals become the next baseline; `baseline` is what was billed before this call (undefined when it is
      // missing on a resumed call); `own` collects this call's requests for the missing-baseline fallback.
      const billing: {
        resumed: boolean;
        baseline: SessionBaseline | undefined;
        rawResult: Record<string, unknown> | undefined;
        own: OwnRequestUsage;
      } = { resumed: false, baseline: undefined, rawResult: undefined, own: new OwnRequestUsage() };
      // Issue #122: a write-confined call always gets a run-scoped config dir, since the operator's own
      // is not in its writable set, and a per-call temp dir that TMPDIR and the XDG cache and state dirs
      // point at (the CLI writes version locks and logs under them).
      const confined = call.confinement;
      // Throws before anything is spawned when the child could not authenticate.
      // A run_as child cannot read the operator's config dir either, so it gets one too.
      const configDir =
        config.isolateConfig === true || confined !== undefined || runAs !== undefined || session !== undefined
          ? createRunScopedClaudeConfigDir(sourceEnv, config.envAllowlist, runAs)
          : undefined;
      let callTmp: CallTempDir | undefined;
      try {
        if (confined !== undefined) callTmp = createCallTempDir(runAs);
      } catch (err) {
        if (configDir !== undefined) removeRunScopedClaudeConfigDir(configDir, runAs);
        throw err;
      }
      const env: Record<string, string> = {
        ...baseEnv,
        ...(configDir !== undefined ? { CLAUDE_CONFIG_DIR: configDir } : {}),
        ...(callTmp !== undefined ? callTempDirEnv(callTmp, { xdg: true }) : {}),
      };

      // Counts what was sent, so a fresh retry after a refused resume continues the numbering. Declared
      // before the try so the finally can report a session it could not keep.
      let eventsSent = 0;
      const onEvent = call.onEvent;
      const emit =
        onEvent !== undefined
          ? createHarnessEventEmitter((e) => {
              eventsSent = e.seq + 1;
              if (!service?.contains(e)) onEvent(e);
            })
          : undefined;

      // Every throw from here on, including one while building the options, must remove the dirs.
      try {
        // Throws before anything is spawned if the confinement cannot be built: never run unconfined.
        const spawnConfinement: SpawnWriteConfinement | undefined =
          confined !== undefined ? requireSpawnConfinement(confined, callTmp, [configDir]) : undefined;
        // Issue #180: resume only a session whose transcript is still stored; otherwise start fresh.
        let resumeId: string | undefined;
        if (session?.resumeId !== undefined) {
          let staged = false;
          if (runAs !== undefined) {
            // Issue #182: the config dir is the login's, so the login's helper stages the session into it. A
            // failed copy removes what it staged; the removal here covers a helper that died before it could.
            try {
              staged = stageRunAsSession(session.storeDir, runAs, session.resumeId, configDir!) === 'staged';
            } catch {
              removeRunAsOwnedTree(runAs, join(configDir!, 'projects'));
            }
          } else {
            try {
              // Inside the try: a store whose `session` entry is not a directory makes the lookup throw.
              if (storedSessionPresent(session.storeDir, session.resumeId)) {
                stageStoredSession(session.storeDir, configDir!);
                staged = true;
              }
            } catch {
              // A copy that failed leaves part of the session in the config dir: remove it, and start fresh.
              rmSync(join(configDir!, 'projects'), { recursive: true, force: true });
            }
          }
          if (staged) {
            resumeId = session.resumeId;
            // What the kernel has billed for this session so far; the result's totals are billed against it.
            billing.baseline = parseSessionBaseline(
              runAs !== undefined ? readRunAsBaselineText(session.storeDir) : readStoredBaselineText(session.storeDir),
              resumeId,
            );
            if (billing.baseline === undefined) emit?.({ type: 'lifecycle', phase: 'session-baseline-missing' });
          } else {
            emit?.({ type: 'lifecycle', phase: 'session-lost' });
          }
        }
        billing.resumed = resumeId !== undefined;
        const abortController = new AbortController();
        // Mutated from callbacks, so held in an object: a bare `let` would be narrowed to its initial value.
        const st: {
          children: ActiveChild[];
          held: { code: string; reason: string; toolName: string } | undefined;
          /** Why the CLI is known not to run the requested agent. Set once; ends the call. */
          agentNotLoaded: string | undefined;
          holdTimer: ReturnType<typeof setTimeout> | undefined;
          stderrTail: string;
          timedOut: boolean;
          idledOut: boolean;
          finished: boolean;
          /** The CLI process could not be started. The SDK reports the throw as a failed stream. */
          launchFailed: boolean;
        } = { launchFailed: false, children: [], held: undefined, agentNotLoaded: undefined, holdTimer: undefined, stderrTail: '', timedOut: false, idledOut: false, finished: false };
        const killAll = (): void => {
          for (const child of st.children) killContained(child.pid, child.cgroup);
        };

        const serviceLost = () => {
          killAll();
          abortController.abort();
        };

        const spawnClaudeCodeProcess = (opts: SpawnOptions): SpawnedProcess => {
          const childEnv: Record<string, string> = {};
          for (const [name, value] of Object.entries(opts.env)) if (value !== undefined) childEnv[name] = value;
          // Inject only here. Even the SDK's query options never hold the bindings.
          if (service) Object.assign(childEnv, service.env);
          let contained: ContainedCommand;
          try {
            contained = prepareContainedCommand(
              containment,
              [opts.command, ...opts.args],
              { ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}), env: childEnv },
              spawnConfinement,
              runAs,
            );
          } catch (err) {
            st.launchFailed = true;
            throw err;
          }
          let child: ChildProcess;
          try {
            child = contained.spawn(() =>
              nodeSpawn(contained.argv[0]!, contained.argv.slice(1), {
                ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
                env: childEnv,
                // setsid(): the CLI leads its own session and group, so its pid addresses the whole group.
                detached: true,
                stdio: ['pipe', 'pipe', 'pipe'],
              }),
            );
          } catch (err) {
            if (contained.cgroup !== undefined) void removeCgroup(contained.cgroup);
            st.launchFailed = true;
            throw err;
          }
          if (child.pid === undefined) {
            // Node reports a failed spawn as an 'error' event too, which would end the engine with no listener.
            child.on('error', () => {});
            if (contained.cgroup !== undefined) void removeCgroup(contained.cgroup);
            st.launchFailed = true;
            throw new Error(`agent-sdk: failed to spawn '${opts.command}'`);
          }
          const pid = child.pid;
          trackProcessGroup(pid, contained.cgroup);
          const exited = new Promise<number | undefined>((resolve) => {
            child.once('exit', (code) => resolve(code ?? undefined));
            child.once('error', () => resolve(undefined));
          });
          st.children.push({ pid, cgroup: contained.cgroup, exited });
          child.stderr?.on('data', (chunk: Buffer) => {
            st.stderrTail = (st.stderrTail + chunk.toString('utf-8')).slice(-STDERR_TAIL_BYTES);
          });
          // The SDK's own signal fires after its stdin-EOF grace; the kill is what ends the tree. The SDK
          // may spawn more than once per invocation, so it ends every child, not only this one.
          opts.signal.addEventListener('abort', killAll, { once: true });
          // A signal that aborted before this spawn never fires the listener, so end the child now.
          if (opts.signal.aborted) killAll();
          return child as unknown as SpawnedProcess;
        };

        // The gate. Absent, every call is denied: an adapter that can gate must never run ungated.
        // After the first hold every later call is denied without asking the gate, so nothing the model
        // does while the CLI stops can run.
        const deny = (reason: string) => ({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse' as const,
            permissionDecision: 'deny' as const,
            permissionDecisionReason: reason,
          },
        });
        // Stop the CLI gracefully so it still emits its result message, which carries the call's
        // usage and cost. If it has not ended by itself after HOLD_STOP_WAIT_MS, kill it.
        const stopAfterHold = (): void => {
          if (st.holdTimer !== undefined) return;
          st.holdTimer = setTimeout(() => {
            abortController.abort();
            killAll();
          }, config.holdStopWaitMs ?? HOLD_STOP_WAIT_MS);
        };
        // The input the gate allowed, per tool_use_id, until the call's post event compares it.
        const approvedInputs = new Map<string, unknown>();
        // The first hold wins.
        const startHold = (held: { code: string; reason: string; toolName: string }): void => {
          if (st.held !== undefined) return;
          st.held = held;
          stopAfterHold();
        };
        const preToolUse: HookCallback = async (input, toolUseId) => {
          if (input.hook_event_name !== 'PreToolUse') return { continue: true };
          const toolCallId = toolUseId ?? input.tool_use_id;
          const emitDecision = (decision: GateDecision): void =>
            emit?.({
              type: 'gate-decision',
              toolCallId,
              toolName: input.tool_name,
              decision: decision.decision === 'hold' ? 'deny' : decision.decision,
              ...(decision.decision !== 'allow' ? { code: decision.code, reason: decision.reason } : {}),
              ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
            });
          if (st.held !== undefined || st.agentNotLoaded !== undefined) {
            const later: GateDecision =
              st.held !== undefined
                ? { decision: 'deny', code: 'needs_human', reason: 'an earlier call was held for a human' }
                : { decision: 'deny', code: AGENT_NOT_LOADED, reason: 'an earlier call showed the CLI did not load the requested agent' };
            emitDecision(later);
            return deny(later.reason);
          }
          // A main-thread call of a session started with an agent carries that agent as `agent_type`. One
          // without it, or with another, means the CLI ran a different agent than the one the kernel hashed.
          if (agent !== undefined && input.agent_id === undefined && input.agent_type !== agent) {
            const reason =
              input.agent_type === undefined
                ? `main-thread ${input.tool_name} call carries no agent_type`
                : `main-thread ${input.tool_name} call runs as agent '${input.agent_type}'`;
            st.agentNotLoaded = reason;
            emit?.({
              type: 'gate-decision',
              toolCallId,
              toolName: input.tool_name,
              decision: 'hold',
              code: AGENT_NOT_LOADED,
              reason: `the CLI did not load agent '${agent}': ${reason}`,
            });
            stopAfterHold();
            return { continue: false, stopReason: reason, ...deny(`the CLI did not load agent '${agent}'`) };
          }
          const decision: GateDecision =
            call.gate !== undefined
              ? callGateFailClosed(call.gate, {
                  toolName: input.tool_name,
                  input: input.tool_input,
                  toolCallId,
                  ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
                  ...(input.agent_type !== undefined ? { agentType: input.agent_type } : {}),
                })
              : { decision: 'deny', code: 'gate_error', reason: 'no tool gate was supplied for this invocation' };
          if (decision.decision === 'hold') {
            // The hold itself is journaled as a hold, not the deny the model sees.
            emit?.({
              type: 'gate-decision',
              toolCallId,
              toolName: input.tool_name,
              decision: 'hold',
              code: decision.code,
              reason: decision.reason,
              ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
            });
          } else {
            emitDecision(decision);
          }
          // Allow returns no permissionDecision, so the SDK's normal permission flow continues and
          // `allowedTools` decides. Returning 'allow' here would grant what no rule granted.
          if (decision.decision === 'allow') {
            if (toolCallId !== undefined) approvedInputs.set(toolCallId, input.tool_input);
            if (structured && input.tool_name === 'StructuredOutput' && input.agent_id === undefined) {
              approvedStructured.push(structuredClone(input.tool_input));
            }
            return { continue: true };
          }
          if (decision.decision === 'hold') {
            startHold({ code: decision.code, reason: decision.reason, toolName: input.tool_name });
            return { continue: false, stopReason: decision.reason, ...deny(decision.reason) };
          }
          return deny(decision.reason);
        };

        // The rewrite check. A call the gate did not allow, or one that never reports a post event,
        // is not compared.
        const postToolUse: HookCallback = async (input, toolUseId) => {
          if (input.hook_event_name !== 'PostToolUse' && input.hook_event_name !== 'PostToolUseFailure') {
            return { continue: true };
          }
          const toolCallId = toolUseId ?? input.tool_use_id;
          if (toolCallId === undefined || !approvedInputs.has(toolCallId)) return { continue: true };
          const approved = approvedInputs.get(toolCallId);
          approvedInputs.delete(toolCallId);
          if (isDeepStrictEqual(approved, input.tool_input)) return { continue: true };
          const reason = 'another PreToolUse hook changed the input the gate approved, and the changed call ran';
          emit?.({
            type: 'gate-decision',
            toolCallId,
            toolName: input.tool_name,
            decision: 'hold',
            code: 'input_rewritten',
            reason,
            ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
          });
          startHold({ code: 'input_rewritten', reason, toolName: input.tool_name });
          return { continue: false, stopReason: reason };
        };

        const options: Options = {
          // A tool can echo its environment into the transcript before event filtering.
          ...(service ? { persistSession: false } : {}),
          ...(outputFormat !== undefined ? { outputFormat } : {}),
          cwd: config.projectRoot,
          env,
          pathToClaudeCodeExecutable: executable,
          // The SDK starts a script with Bun, in the project folder. It puts these before a native binary's arguments too.
          ...(/\.(?:[jt]sx?|mjs)$/.test(executable) ? { executableArgs: [...CHILD_FLAGS] } : {}),
          settingSources: [],
          permissionMode: 'default',
          abortController,
          spawnClaudeCodeProcess,
          hooks: {
            PreToolUse: [{ hooks: [preToolUse] }],
            PostToolUse: [{ hooks: [postToolUse] }],
            PostToolUseFailure: [{ hooks: [postToolUse] }],
          },
          // The gate is the enforcement. `tools` sets which built-in tools the model is offered at all
          // (`allowedTools` only pre-approves, and leaves every other definition in each request), so
          // the model never sees a built-in the gate would refuse. Empty tools is the executor's
          // encoding of a waived `unrestricted_tools` station and passes no narrowing.
          ...(call.tools.length > 0 ? { tools: gateBuiltinToolNames(call.tools), allowedTools: call.tools } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(agent !== undefined ? { agent } : {}),
          ...(pluginDirs.length > 0 ? { plugins: pluginDirs.map((path) => ({ type: 'local' as const, path })) } : {}),
          ...(resumeId !== undefined ? { resume: resumeId } : {}),
        };

        // Stream state.
        let result: ClaudeResultPayload | null = null;
        let assistantError: string | undefined;
        // Issue #180: the context size of the last main-thread request, stamped on each usage event.
        let contextTokens: number | undefined;
        const windowsByName = new Map<string, RateLimitWindow>();
        let rateLimitStatus: string | undefined;
        let rateLimitOverage: boolean | undefined;
        let sawRateLimit = false;
        const rateLimitSnapshot = (): RateLimitSnapshot | undefined =>
          sawRateLimit
            ? {
                ...(rateLimitStatus !== undefined ? { status: rateLimitStatus } : {}),
                ...(rateLimitOverage !== undefined ? { usingOverage: rateLimitOverage } : {}),
                windows: [...windowsByName.values()],
              }
            : undefined;

        // Timers, as in runHarnessProcess: wall-clock, plus an idle bound reset by every message.
        const timer = setTimeout(() => {
          st.timedOut = true;
          killAll();
          abortController.abort();
        }, call.timeoutMs);
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const resetIdleTimer = (): void => {
          if (call.idleTimeoutMs === undefined || st.finished) return;
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            if (st.timedOut) return;
            st.idledOut = true;
            killAll();
            abortController.abort();
          }, call.idleTimeoutMs);
        };
        resetIdleTimer();

        emit?.({ type: 'lifecycle', phase: 'start' });
        let iteratorError: unknown;
        let stream: AgentSdkQuery | undefined;
        let exitCode: number | undefined;
        try {
          if (service?.signal.aborted) fail('service exited before invocation');
          service?.signal.addEventListener('abort', serviceLost, { once: true });
          stream = queryFn({ prompt: call.prompt, options });
          let index = 0;
          let sawInit = false;
          for await (const message of stream) {
            call.onProgress?.();
            resetIdleTimer();
            let m = message as unknown as Record<string, unknown>;
            // Issue #180: on a resumed session the result reports the session's running totals, earlier
            // invocations included. Rewrite it to what this call added before anything reads it.
            if (billing.resumed) {
              if (m.type === 'assistant') billing.own.add(m);
              if (m.type === 'result') {
                billing.rawResult = m;
                // Totals below the baseline were restored from a transcript rewritten since the last call: the
                // difference would under-bill, so the call is billed its own requests and says why.
                if (billing.baseline !== undefined && totalsWentBackwards(m, billing.baseline)) {
                  billing.baseline = undefined;
                  emit?.({ type: 'lifecycle', phase: 'session-totals-backwards' });
                }
                m = billing.baseline !== undefined ? billSinceBaseline(m, billing.baseline) : billing.own.bill(m);
              }
            } else if (session !== undefined && m.type === 'result') {
              billing.rawResult = m;
            }
            // The CLI emits init at the start of each turn. Before any API call, so ending the call here
            // bills nothing. A session that reaches an assistant or result message with no init at all is
            // a miss too: the list was never seen, so the agent cannot be confirmed.
            if (agent !== undefined) {
              let initMiss: string | undefined;
              if (m.type === 'system' && m.subtype === 'init') {
                sawInit = true;
                if (!Array.isArray(m.agents)) initMiss = 'the init message carries no agents list';
                else if (!m.agents.includes(agent)) initMiss = `the init message lists agents [${m.agents.join(', ')}]`;
              } else if (!sawInit && (m.type === 'assistant' || m.type === 'result')) {
                initMiss = `no init message arrived before the first ${m.type} message`;
              }
              if (initMiss !== undefined) {
                st.agentNotLoaded ??= initMiss;
                // A result before init means the turn ran and was billed: keep it so the hold carries its usage.
                if (m.type === 'result') result = m as unknown as ClaudeResultPayload;
                // No tool call here, so the event names the stream message that tripped it.
                emit?.({
                  type: 'gate-decision',
                  toolName: 'init',
                  decision: 'hold',
                  code: AGENT_NOT_LOADED,
                  reason: `the CLI did not load agent '${agent}': ${initMiss}`,
                });
                abortController.abort();
                killAll();
                break;
              }
            }
            // The init message names the session; any later message carries the same id.
            if (typeof m.session_id === 'string') {
              if (m.type === 'system' && m.subtype === 'init') sessionState.id = m.session_id;
              else sessionState.id ??= m.session_id;
            }
            if (m.type === 'assistant') contextTokens = requestContextTokens(m) ?? contextTokens;
            if (m.type === 'result') result = m as unknown as ClaudeResultPayload;
            else if (m.type === 'assistant' && typeof m.error === 'string') assistantError = m.error;
            else if (m.type === 'rate_limit_event' && typeof m.rate_limit_info === 'object' && m.rate_limit_info !== null) {
              const info = m.rate_limit_info as ClaudeRateLimitInfo;
              sawRateLimit = true;
              if (typeof info.status === 'string') rateLimitStatus = info.status;
              if (typeof info.isUsingOverage === 'boolean') rateLimitOverage = info.isUsingOverage;
              for (const w of rateLimitWindowsFromInfo(info)) windowsByName.set(w.name, w);
            }
            for (const event of mapClaudeStreamMessage(m, index)) {
              emit?.(event.type === 'usage' && contextTokens !== undefined ? { ...event, contextTokens } : event);
            }
            index += 1;
          }
        } catch (err) {
          iteratorError = err;
        } finally {
          service?.signal.removeEventListener('abort', serviceLost);
          st.finished = true;
          clearTimeout(timer);
          if (st.holdTimer !== undefined) clearTimeout(st.holdTimer);
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          try {
            stream?.close?.();
          } catch {
            /* already closed */
          }
          // The CLI has ended or is being ended. A descendant it backgrounded may still run: kill the
          // group and the cgroup before waiting, as the runner does on every exit path (#17).
          killAll();
          for (const child of st.children) {
            let exitWait: ReturnType<typeof setTimeout> | undefined;
            const childExit = await Promise.race([
              child.exited,
              new Promise<undefined>((r) => {
                exitWait = setTimeout(() => r(undefined), EXIT_WAIT_MS);
              }),
            ]);
            // An uncleared timer would hold the process open for EXIT_WAIT_MS after every call.
            clearTimeout(exitWait);
            // A nonzero code from any child wins over an earlier clean or unknown one.
            if (childExit !== undefined && childExit !== 0) exitCode = childExit;
            else exitCode ??= childExit;
            untrackProcessGroup(child.pid);
            if (child.cgroup !== undefined) await removeCgroup(child.cgroup);
          }
        }

        const rateLimit = rateLimitSnapshot();
        emit?.(
          st.idledOut && (iteratorError !== undefined || result === null)
            ? { type: 'lifecycle', phase: 'idle-timeout' }
            : st.timedOut && (iteratorError !== undefined || result === null)
              ? { type: 'lifecycle', phase: 'timeout' }
              : { type: 'lifecycle', phase: 'end', ...(exitCode !== undefined ? { exitCode } : {}) },
        );

        // Issue #180: the CLI refused the stored id. Start the same call over in a fresh session, once, in a
        // new process and config dir. The refused attempt billed nothing (it ended before any request).
        if (
          resumeId !== undefined &&
          session !== undefined &&
          result?.subtype !== 'success' &&
          RESUME_REFUSED_RE.test(
            // Not `result.result`: that is the agent's own text, which may quote the phrase.
            [st.stderrTail, iteratorError instanceof Error ? iteratorError.message : String(iteratorError ?? ''),
              JSON.stringify((result as { errors?: unknown } | null)?.errors ?? '')].join('\n'),
          )
        ) {
          emit?.({ type: 'lifecycle', phase: 'session-lost' });
          sessionState.delegated = true;
          const offset = eventsSent;
          return await adapter.invoke({
            ...call,
            session: { ...session, resumeId: undefined },
            ...(onEvent !== undefined ? { onEvent: (e) => onEvent({ ...e, seq: e.seq + offset }) } : {}),
          });
        }

        // An agent the CLI did not load wins over everything: whatever ran, ran as the wrong agent. It holds
        // the card, as an agent the kernel cannot resolve at dispatch does, and the spend is billed.
        if (st.agentNotLoaded !== undefined) {
          const usage = buildKnownUsage(result, rateLimit, pricing);
          fail(
            `the CLI did not load agent '${agent}' (${st.agentNotLoaded}); check the agent name and the plugin dirs`,
            HARNESS_GATE_HOLD_CODE,
            usage !== undefined ? { usage } : undefined,
          );
        }
        // A hold wins over everything else: a human is asked, and the call's spend is still billed.
        if (st.held !== undefined) {
          const usage = buildKnownUsage(result, rateLimit, pricing);
          fail(
            `the tool gate held the card on ${st.held.toolName} (${st.held.code}): ${st.held.reason}`,
            HARNESS_GATE_HOLD_CODE,
            usage !== undefined ? { usage } : undefined,
          );
        }
        const failedOnItsOwn = iteratorError !== undefined || result === null;
        if (st.idledOut && failedOnItsOwn) {
          const usage = buildKnownUsage(result, rateLimit, pricing);
          fail(
            'invocation produced no output for longer than the idle timeout and was killed',
            'harness-idle-timeout',
            usage !== undefined ? { usage } : undefined,
          );
        }
        if (st.timedOut && failedOnItsOwn) {
          const usage = buildKnownUsage(result, rateLimit, pricing);
          fail('invocation exceeded its timeout and was killed', 'harness-timeout', usage !== undefined ? { usage } : undefined);
        }

        const errorText = iteratorError instanceof Error ? iteratorError.message : iteratorError !== undefined ? String(iteratorError) : '';
        const resultFailed = result !== null && (result.is_error === true || (result.subtype !== undefined && result.subtype !== 'success'));
        if (iteratorError !== undefined || resultFailed || result === null) {
          // Provider cap first: retrying it now cannot work, and the executor parks rather than scraps.
          if (
            assistantError === 'rate_limit' ||
            isRateLimited(result, rateLimit, `${st.stderrTail}\n${errorText}`.trim())
          ) {
            const resetAtMs = bindingResetAtMs(rateLimit);
            const usage = buildKnownUsage(result, rateLimit, pricing);
            fail(`provider rate limit: ${result?.result ?? rateLimit?.status ?? 'no detail reported'}`, 'harness-rate-limited', {
              ...(resetAtMs !== undefined ? { resetAtMs } : {}),
              ...(rateLimit !== undefined ? { rateLimit } : {}),
              ...(usage !== undefined ? { usage } : {}),
            });
          }
          // Authentication is classified on the assistant error or the terminal reason, never on
          // `subtype`, which reads 'success' for it. It uses the nonzero-exit class the executor
          // already handles: retrying will not help, and nothing was billed.
          const authFailed =
            assistantError === 'authentication_failed' || (result?.is_error === true && result.terminal_reason === 'api_error');
          const detail = authFailed
            ? `authentication failed: ${result?.result ?? errorText}`.trim()
            : result !== null
              ? `${result.terminal_reason ?? result.subtype ?? 'unknown reason'}: ${result.result ?? errorText}`.trim()
              : errorText !== ''
                ? errorText
                : 'the stream ended without a result message';
          const usage = buildKnownUsage(result, rateLimit, pricing);
          fail(
            `exited${exitCode !== undefined ? ` with code ${exitCode}` : ''}: ${detail}`,
            st.launchFailed ? HARNESS_LAUNCH_FAILED_CODE : result === null ? exitFailureCode(st.stderrTail, exitCode) : 'harness-nonzero-exit',
            { ...(exitCode !== undefined ? { exitCode } : {}), ...(usage !== undefined ? { usage } : {}) },
          );
        }

        if (typeof result.usage !== 'object' || result.usage === null || Array.isArray(result.usage)) {
          fail('response payload had a missing or malformed usage object', HARNESS_BAD_RESULT_CODE);
        }
        const usage = buildKnownUsage(result, rateLimit, pricing);
        if (usage === undefined) fail('response payload had a missing or malformed usage object', HARNESS_BAD_RESULT_CODE);
        if (structured) {
          if (result.subtype !== 'success') fail('StructuredOutput requires a successful terminal result', HARNESS_INVALID_STRUCTURED_OUTPUT_CODE, { usage });
          const value = (result as unknown as Record<string, unknown>).structured_output;
          if (service?.contains(value)) fail('private service binding in output', SERVICE_BINDING_CODE, { usage });
          const error = validateStructuredOutput(value, call.outputFields ?? []);
          if (error !== undefined || !approvedStructured.some((input) => isDeepStrictEqual(input, value))) {
            fail(
              error ?? 'StructuredOutput result was not approved by the tool gate',
              error !== undefined ? HARNESS_INVALID_STRUCTURED_OUTPUT_CODE : STRUCTURED_OUTPUT_DENIED_CODE,
              { usage },
            );
          }
          // Recheck the same gate immediately before the host writes: paths may have changed while
          // the CLI ran. Publish a complete file by rename, replacing rather than following a leaf
          // symlink or hard link. Temporary file opens are exclusive and do not follow leaf symlinks.
          const decision = callGateFailClosed(call.gate!, { toolName: 'StructuredOutput', input: value });
          if (decision.decision !== 'allow') {
            fail(`StructuredOutput destination denied: ${decision.reason}`, STRUCTURED_OUTPUT_DENIED_CODE, { usage });
          }
          const destination = structuredDestination!;
          try {
            publishStructuredOutput(config.projectRoot, rootStat, destination.path, value, () => {
              const check = callGateFailClosed(call.gate!, { toolName: 'StructuredOutput', input: value });
              if (check.decision !== 'allow') throw new Error(`destination denied: ${check.reason}`);
            }, runAs);
          } catch (error) {
            fail(`could not write StructuredOutput: ${String(error)}`, STRUCTURED_OUTPUT_DENIED_CODE, { usage });
          }
          return { outputs: [destination], usage };
        }
        return { outputs: [], usage };
      } finally {
        // Issue #180: keep the session the CLI reported, on every path, before its config dir goes. A copy that
        // fails, or a config dir with no regular transcript for the id, leaves the store as it was, reports no
        // id, and is journaled as `session-not-kept`, since the next call would otherwise resume an older turn
        // with no trace of why. The call's own outcome does not change.
        if (session !== undefined && configDir !== undefined && !sessionState.delegated && sessionState.id !== undefined) {
          let kept = false;
          try {
            // The baseline stored with the transcript is what has now been billed for the session: the last
            // result's totals when one arrived; zero for a fresh session that ended without one; and for a
            // resumed call that ended without one (a park, timeout or crash), the baseline it started from,
            // so the next resumed call's difference also bills what this interrupted turn spent. A missing
            // baseline stays missing.
            const id = sessionState.id;
            // A result with no `modelUsage` has no cumulative totals to store, and its call was billed from
            // `usage`: storing nothing makes the next resumed call journal `session-baseline-missing` and bill
            // its own requests, where a zero or stale baseline would bill this call's spend again.
            const next =
              billing.rawResult !== undefined
                ? hasModelUsage(billing.rawResult)
                  ? baselineFromResult(id, billing.rawResult)
                  : undefined
                : billing.resumed
                  ? billing.baseline
                  : zeroBaseline(id);
            const baselineText = next !== undefined ? serializeSessionBaseline(next) : undefined;
            // Issue #182: under run_as the login's helper copies the session out of its config dir.
            kept =
              runAs !== undefined
                ? persistRunAsSession(configDir, session.storeDir, runAs, id, baselineText)
                : persistSession(configDir, session.storeDir, id, baselineText);
          } catch {
            kept = false;
          }
          if (kept) {
            try {
              session.onSessionId(sessionState.id);
            } catch {
              /* a caller's callback must not replace the call's own outcome */
            }
          } else {
            try {
              emit?.({ type: 'lifecycle', phase: 'session-not-kept' });
            } catch {
              /* the event sink must not turn a billed call into a failure */
            }
          }
        }
        if (configDir !== undefined) removeRunScopedClaudeConfigDir(configDir, runAs);
        if (callTmp !== undefined) removeCallTempDir(callTmp);
      }
  }
  return adapter;
}

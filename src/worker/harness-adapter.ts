/**
 * Harness adapter seam (WI-560).
 *
 * Mirrors the kernel-mediated model-call seam (src/worker/adapter.ts) but for
 * a spawned external agent CLI (`claude -p`, `codex exec`, ...) instead of an
 * HTTP model call. A `kind: harness` station names an adapter by string only
 * — the engine resolves that name against a registry built from engine
 * config (env/DI, following the createOpenAiAdapter pattern in
 * openai-adapter.ts), never from a raw command line supplied by flow.yaml.
 * This is the seam item: downstream work (load-time validation, the spawn
 * runner, executor wiring, the real claude-headless adapter, explain/doctor)
 * builds against the HarnessAdapter interface defined here.
 *
 * NAMING COLLISION: src/worker/harness.ts is the unrelated worker-POOL
 * subprocess harness (HEARTBEAT/MARK_DONE) — do not confuse the two.
 */

import { createAgentSdkHarnessAdapter } from './harness-adapter-agent-sdk';
import { createClaudeHarnessAdapter } from './harness-adapter-claude';
import { parseCost } from './call-cost';
import { createCodexAppServerHarnessAdapter } from './harness-adapter-codex-app-server';
import { createCodexHarnessAdapter } from './harness-adapter-codex';
import { createOpenCodeHarnessAdapter } from './harness-adapter-opencode';
import type { HarnessAdapterConfigDef } from './harness-config';
import type { HarnessEventSink } from './harness-events';
import type { HarnessToolGate } from './harness-gate';
import type { HarnessCommand, HarnessRunnerConfig, HarnessSpawnResult } from './harness-runner';
import type { RunAsSpec } from './run-as';

/** A declared input mounted into the harness invocation's working directory. */
export interface MountedInput {
  name: string;
  path: string;
}

/**
 * Default wall-clock bound (ms) for a harness invocation when the station
 * declares no `timeout_seconds`. Harness attempts run 3-4 minutes by design
 * (SPEC §7 / the agentic-harness-worker PRD), far longer than a transform's
 * single model call, so this default is generous rather than reusing a
 * transform-scale timeout. The loader also reads it, to check that an
 * `idle_timeout_seconds` is below the timeout that will actually apply.
 */
export const DEFAULT_HARNESS_TIMEOUT_MS = 5 * 60 * 1000;

/** Bounded request handed to a harness adapter's `invoke`. */
export interface HarnessInvocation {
  /** Rendered prompt string — the full task text sent to the agent CLI. */
  prompt: string;
  /** Declared inputs mounted for the invocation. */
  inputs: MountedInput[];
  /**
   * Where the kernel will collect each declared output from (issue #98), in
   * declared order, resolved by `flow/resolve-output.ts`. Under
   * `output_scope: owned_dir` these are paths in the card's own directory, and
   * the rendered prompt lists them as well, so the agent learns them from its
   * task text. No shipped adapter reads this field; it is the same data in
   * structured form for an adapter or test that needs it. The executor always
   * sets it; it is optional so a caller that builds an invocation by hand need
   * not.
   */
  declaredOutputs?: ProducedOutput[];
  /** Declared fields for opt-in Agent SDK StructuredOutput. */
  outputFields?: import('../types/kernel').StationOutputField[];
  /** Tools allowlist honoured by adapters that can restrict tools. */
  tools: string[];
  /** Wall-clock timeout bound in milliseconds. */
  timeoutMs: number;
  /**
   * Idle bound in milliseconds (issue #31): the invocation is killed if no
   * stdout line arrives for this long, independently of `timeoutMs`. Absent:
   * only the wall-clock bound applies. Passed to
   * `HarnessRunnerConfig.idleTimeoutMs` unchanged.
   */
  idleTimeoutMs?: number;
  /**
   * Per-call model override (WI-589). Model is a per-STATION concern, not a
   * per-run one, so it cannot ride the per-run bound adapter config (WI-587)
   * — it flows through here instead. `invoke()` pushes `--model` from
   * `call.model ?? config.model` (station wins over the adapter's configured
   * default, FR-10).
   */
  model?: string;
  /** Called as the underlying harness emits stdout progress. */
  onProgress?: () => void;
  /**
   * Harness event sink (issue #70): what the call did as it ran, numbered by
   * `seq` from 0 within this call. An adapter that does not implement it
   * ignores it. A throw from the sink is dropped and cannot fail the call.
   * The executor stamps attempt and invocationId (harness-events.ts).
   */
  onEvent?: HarnessEventSink;
  /**
   * Named agent for this call (issue #28), e.g. `team:coder`. Per-station like
   * `model`: the executor passes `station.agent ?? adapter.agent`, and an
   * adapter that runs named agents pushes it as its own flag (`--agent`).
   */
  agent?: string;
  /**
   * Per-call pre-execution gate (issue #21), built by the executor for this
   * invocation. An adapter with `canGatePerCall` calls it, through
   * `callGateFailClosed`, before every tool call and enforces the answer. An
   * adapter without the flag ignores it and keeps its boundary-control profile.
   */
  gate?: HarnessToolGate;
  /**
   * Landlock write confinement for this call (issue #122, ADR-0013). Set by the
   * executor only for a member of a harness overlap batch, and only to an
   * adapter with `canConfineWrites`. The adapter runs its whole process tree
   * under `helper`, with `writable` (the card's canonical owned paths) plus its
   * own per-call temp dir, its run-scoped config dirs and /dev as the writable
   * set, and must not start the process at all if it cannot.
   */
  confinement?: HarnessWriteConfinement;
  /**
   * Run the harness child as this user (issue #181), resolved by the executor
   * from the station's `worker.run_as` or the adapter's engine default. Set
   * only for an adapter with `canRunAs`. The adapter switches inside its own
   * spawn, gives the child that user's HOME, creates every run-scoped dir the
   * child writes as that user, and must not start the process at all if it
   * cannot.
   */
  runAs?: RunAsSpec;
  /** Operator-defined service name, never its values. */
  service?: string;
  /** Keep echoed bindings out of declared files collected after this or a later retry. */
  onServiceGuard?: (contains: (value: unknown) => boolean) => void;
  /**
   * A keyed session to continue (issue #180). Set by the executor only for a
   * station that declares `worker.session`, which the loader allows only on
   * `agent-sdk`. Absent: a fresh session whose files are deleted with the call.
   */
  session?: HarnessSessionBinding;
}

/** What the executor hands an adapter for a keyed session (issue #180). */
export interface HarnessSessionBinding {
  /**
   * The key's directory (harness-session-store.ts `harnessSessionDir`), which
   * exists. The adapter copies the stored session in from it before the call
   * and the call's session back to it afterwards.
   */
  storeDir: string;
  /** The session id stored for the key. Absent: start a fresh session. */
  resumeId?: string;
  /**
   * Called once, when the call ends on any path (success or throw), with the
   * id of the session whose files are now in `storeDir`. Not called when the
   * call produced no session the store could keep.
   */
  onSessionId(id: string): void;
}

/** What the executor grants a confined call (issue #122). */
export interface HarnessWriteConfinement {
  /** Absolute path of the llexec helper, from the write-confinement probe. */
  helper: string;
  /** The card's owned paths, canonical and absolute. */
  writable: readonly string[];
}

/**
 * Where an adapter found a named agent's definition file, and its SHA-256
 * (issue #28). The executor folds the hash into the binding stamp's
 * promptTemplateVersion, so an edited agent invalidates the checkpoint.
 */
export type AgentDefinitionResult =
  | { ok: true; path: string; sha256: string }
  | { ok: false; error: string };

/** A reference to one output the harness produced (name + path, not bytes). */
export interface ProducedOutput {
  name: string;
  path: string;
}

/**
 * The four token classes a call can consume, reported separately (issue #5).
 *
 * `inputTokens` is UNCACHED input only. Before this split every class was summed
 * into a single scalar that the executor then wrote to the journal's
 * `input_tokens` with `output_tokens` hard-coded to 0 — so `output_tokens` was
 * never populated on any row, and the cache-read fraction (the majority of real
 * spend) was not derivable at all.
 */
export interface UsageBreakdown {
  /** Fresh, uncached input. */
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/** One provider rate-limit window as reported alongside a call. */
export interface RateLimitWindow {
  /** Provider's name for the window, e.g. 'five_hour', 'seven_day'. */
  name: string;
  /** Fraction of the window consumed, 0..1. */
  utilization: number;
  /** When the window resets, epoch milliseconds. */
  resetsAtMs: number;
}

/**
 * Provider capacity at the moment of a call, when the harness reports it.
 *
 * `status` moves through a warning state before a cap is actually hit, which is
 * the difference between seeing a wall coming and discovering it as a 1-second
 * failed attempt.
 */
export interface RateLimitSnapshot {
  status?: string;
  usingOverage?: boolean;
  windows: RateLimitWindow[];
}

/** Structured usage for one call. */
export interface KnownUsage {
  /**
   * TOTAL tokens across every class, and it must stay a true total even as
   * `breakdown` splits it. Since issue #125 the run and wave budgets weight
   * the breakdown's cache classes (control/token-weights.ts), and count any
   * part of this total the breakdown does not account for at weight 1, so a
   * total that drops a class still never lowers the budget count. With no
   * breakdown the budgets count this figure at weight 1.
   */
  tokens: number;
  /** Reported cost in USD. Null means the provider reported none, not free (issue #235). */
  cost: number | null;
  /** The per-class split, when the adapter can report one. */
  breakdown?: UsageBreakdown;
  /** Model the provider actually billed, when reported (fills the `model` column). */
  model?: string;
  /** Provider capacity snapshot, when reported. */
  rateLimit?: RateLimitSnapshot;
}

/**
 * Per-call usage signal. Either structured usage, or an explicit
 * `{ unknown: true }` when the adapter cannot report usage for that call —
 * distinct from the static `reportsUsage` capability flag below.
 */
export type UsageReport = KnownUsage | { unknown: true };

/** What a harness adapter returns after a bounded invocation. */
export interface HarnessResult {
  outputs: ProducedOutput[];
  usage: UsageReport;
}

/**
 * A harness invocation that FAILED but was still BILLED (issue #26 AC5).
 *
 * A timeout or a non-zero exit does not refund the tokens already consumed —
 * the provider charged for whatever the call did before it died. An adapter
 * that can still recover a usage figure at that point attaches it here rather
 * than throwing it away, so the executor folds real spend into the run/wave
 * budgets instead of recording a failed-and-therefore-free call.
 *
 * `code` is the existing failure-class tag ('harness-timeout',
 * 'harness-idle-timeout', 'harness-nonzero-exit', 'harness-rate-limited') the
 * executor already keys on.
 *
 * NOT every failure can carry usage, and that is not a defect: claude-headless
 * reports usage only in a terminal `result` event, so a call killed at the
 * wall-clock bound genuinely has no figure to recover. Absent `usage` stays
 * honestly unknown — never a fabricated zero.
 */
export interface BilledHarnessError extends Error {
  code?: string;
  usage?: UsageReport;
  /** The CLI's exit code, when the process ended with one (issue #217). */
  exitCode?: number;
}

/**
 * The single reader for usage attached to a harness throw (issue #26 AC5).
 *
 * Every site that catches a harness invocation goes through HERE rather than
 * casting and reaching for `.usage` itself, so the shape can never skew between
 * the maker path and the critic path.
 *
 * Returns undefined when the throw carried nothing — which the caller must
 * treat as UNKNOWN usage, not as zero.
 */
export function usageFromThrow(err: unknown): UsageReport | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const usage = (err as BilledHarnessError).usage;
  if (typeof usage !== 'object' || usage === null) return undefined;
  if ('unknown' in usage) return usage.unknown === true ? { unknown: true } : undefined;
  // A missing cost must not lose the tokens (issue #235).
  return typeof usage.tokens === 'number' ? { ...usage, cost: parseCost(usage.cost) } : undefined;
}

/** Result of probing a harness adapter's underlying binary without invoking it. */
export interface BinaryProbe {
  /** True when the configured binary is present and executable. */
  present: boolean;
  /** Optional human-readable detail (e.g. the resolved path, or why it's missing). */
  detail?: string;
}

/**
 * The per-harness adapter interface. The engine supplies a concrete
 * implementation (real agent-CLI spawn) at runtime; tests inject
 * `makeFakeHarnessAdapter`.
 */
export interface HarnessAdapter {
  /** Adapter name, as resolved from engine config (e.g. 'claude-headless'). */
  readonly name: string;
  /**
   * Static capability flag: whether this adapter can report usage AT ALL.
   * Queryable without invoking — distinct from the per-call unknown-usage
   * signal in HarnessResult.usage. Consumed by explain/doctor to render the
   * usage-blind indicator.
   */
  readonly reportsUsage: boolean;
  /**
   * Static capability flag: whether this adapter can enforce/narrow ANY
   * declared `tools` allowlist. Consumed by load-time validation to
   * fail-closed or honor the `unrestricted_tools` waiver. When
   * `canExpressTools` is implemented, that per-list verdict is authoritative
   * and this flag is only the fallback for callers that never learned about
   * per-list negotiation — keep it CONSERVATIVE (false unless every list is
   * expressible) so legacy boolean-only paths stay fail-closed.
   */
  readonly canRestrictTools: boolean;
  /**
   * Static capability flag (issue #21): whether this adapter consults
   * `HarnessInvocation.gate` before every tool call inside the harness loop.
   * Absent means false. The loop is still the harness's own, so this is a
   * pre-execution decision on each call and not the Law-grade Tool-Bridge.
   */
  readonly canGatePerCall?: boolean;
  /**
   * Static capability flag (issue #122): whether this adapter honours
   * `HarnessInvocation.confinement` by running its process tree under the
   * llexec helper. Absent means false, and the executor then never admits the
   * adapter's calls to a harness overlap batch.
   */
  readonly canConfineWrites?: boolean;
  /**
   * Static capability flag (issue #181): whether this adapter honours
   * `HarnessInvocation.runAs`. Absent means false, and the loader rejects
   * `worker.run_as` on a station that uses it, naming the adapter.
   */
  readonly canRunAs?: boolean;
  /**
   * Engine-default run_as login for this adapter's calls (issue #181), from
   * `CONDUIT_HARNESS_USER`. A station's own `worker.run_as` wins, as for model.
   */
  readonly runAs?: string;
  /** Login pinned by the operator for a configured service. */
  serviceLogin?(name: string): string | undefined;
  /**
   * Per-list expressibility negotiation (the original per-list tool-expression work): can this adapter enforce
   * THIS specific allowlist? Adapters whose containment surface is a
   * capability lattice rather than a per-tool-name flag (codex-exec's OS
   * sandbox modes) cannot express every list but CAN provably express some —
   * a boolean capability flag forces them out of critic seats entirely.
   * Optional: adapters that don't implement it fall back to
   * `canRestrictTools` (all-lists-or-nothing). Judge via the
   * `adapterCanExpressTools` helper, never by calling this directly.
   */
  canExpressTools?(tools: readonly string[]): boolean;
  /**
   * Whether a call with this station model has a cost (issue #236): false for
   * an adapter that never reports one, unless the model the call would use is
   * free. Absent means the adapter reports costs.
   */
  reportsCost?(stationModel: string | undefined): boolean;
  /**
   * The adapter's configured default model (WI-589), e.g. from
   * CONDUIT_HARNESS_<NAME>_MODEL. Read by the executor to compute the
   * effective model (`station.model ?? adapter default`) threaded into both
   * the invocation and the resume binding stamp.
   */
  readonly model?: string;
  /**
   * The adapter's configured default agent (issue #28), from
   * CONDUIT_HARNESS_<NAME>_AGENT. Read by the executor to compute the
   * effective agent (`station.agent ?? adapter default`), as with `model`.
   */
  readonly agent?: string;
  /**
   * Locate and hash a named agent's definition file (issue #28). Only an
   * adapter that can run named agents implements it; judge through
   * `resolveHarnessAgent`, which fails closed on an adapter without it.
   */
  resolveAgentDefinition?(agent: string): AgentDefinitionResult;
  /** Probe binary presence/executability without a full invocation. */
  probeBinary(): Promise<BinaryProbe>;
  /** Bounded invocation of the underlying agent CLI. */
  invoke(call: HarnessInvocation): Promise<HarnessResult>;
}

/**
 * The single judgment seam for a named agent (issue #28). Every load-time and
 * dispatch site resolves through here, so an adapter that cannot run named
 * agents fails closed the same way everywhere instead of receiving an agent it
 * would drop.
 */
export function resolveHarnessAgent(
  adapter: Pick<HarnessAdapter, 'name' | 'resolveAgentDefinition'>,
  agent: string,
): AgentDefinitionResult {
  if (adapter.resolveAgentDefinition === undefined) {
    return { ok: false, error: `harness adapter '${adapter.name}' cannot run a named agent ('${agent}')` };
  }
  return adapter.resolveAgentDefinition(agent);
}

/**
 * The single judgment seam for tools-allowlist expressibility (the original per-list tool-expression work).
 * An empty list is trivially expressible (nothing to enforce). A non-empty
 * list is judged by the adapter's per-list `canExpressTools` when implemented,
 * else by the legacy all-or-nothing `canRestrictTools` flag. Every validation
 * and dispatch site judges through HERE so the two mechanisms can never skew.
 */
export function adapterCanExpressTools(
  adapter: Pick<HarnessAdapter, 'canRestrictTools' | 'canExpressTools'>,
  tools: readonly string[],
): boolean {
  if (tools.length === 0) return true;
  if (adapter.canExpressTools !== undefined) return adapter.canExpressTools(tools);
  return adapter.canRestrictTools;
}

// ---------------------------------------------------------------------------
// Registry — resolves an adapter by NAME only (AC5, AC7).
// ---------------------------------------------------------------------------

export type ResolveResult = { ok: true; adapter: HarnessAdapter } | { ok: false; error: string };

export interface HarnessRegistry {
  /** Resolve a registered adapter by name; not-found errors NAME the request. */
  resolve(name: string): ResolveResult;
  /** Enumerate every registered adapter name. */
  list(): readonly string[];
}

/**
 * Build a registry from engine-config adapter definitions. Pure, no I/O —
 * a flow can only ever supply a name string to `resolve`, never a command line.
 */
export function createHarnessRegistry(adapters: readonly HarnessAdapter[]): HarnessRegistry {
  const byName = new Map<string, HarnessAdapter>();
  for (const adapter of adapters) {
    byName.set(adapter.name, adapter);
  }
  return {
    resolve(name: string): ResolveResult {
      const adapter = byName.get(name);
      if (adapter === undefined) {
        return { ok: false, error: `unknown harness adapter: ${name}` };
      }
      return { ok: true, adapter };
    },
    list(): readonly string[] {
      return [...byName.keys()];
    },
  };
}

// ---------------------------------------------------------------------------
// Two-phase registry (WI-587) — config-time adapter DEFINITIONS, bound to a
// per-run projectRoot at dispatch to yield the invocable HarnessAdapter above.
// Each real entry point (the CLI commands + listener in src/cli/main.ts, and
// src/worker/worker-entry.ts's out-of-process worker) constructs one of these
// from the single config source (the CONDUIT_HARNESS_* env), per entry point.
// ---------------------------------------------------------------------------

/**
 * A config-time harness adapter definition. Identity, capability flags, the
 * configured env allowlist/command, and binary presence are all resolvable
 * with NO projectRoot in hand (load-validation, doctor). `bind` supplies the
 * run's projectRoot to produce the existing, invocable `HarnessAdapter`.
 */
export interface HarnessAdapterDefinition {
  readonly name: string;
  readonly reportsUsage: boolean;
  readonly canRestrictTools: boolean;
  /** Per-call gate capability passthrough (issue #21) — see HarnessAdapter.canGatePerCall. */
  readonly canGatePerCall?: boolean;
  /** Write-confinement capability passthrough (issue #122) — see HarnessAdapter.canConfineWrites. */
  readonly canConfineWrites?: boolean;
  /** run_as capability passthrough (issue #181) — see HarnessAdapter.canRunAs. */
  readonly canRunAs?: boolean;
  /** Engine-default run_as login (issue #181) — see HarnessAdapter.runAs. */
  readonly runAs?: string;
  /** Login pinned by the operator for a configured service. */
  serviceLogin?(name: string): string | undefined;
  /** Per-list expressibility passthrough (the original per-list tool-expression work) — see HarnessAdapter.canExpressTools. */
  canExpressTools?(tools: readonly string[]): boolean;
  /** Cost passthrough (issue #236), see HarnessAdapter.reportsCost. */
  reportsCost?(stationModel: string | undefined): boolean;
  readonly envAllowlist: readonly string[];
  readonly command: string | undefined;
  /**
   * Named-agent lookup passthrough (issue #28). Root-independent: plugin dirs
   * are absolute engine config, so load-time validation can call it.
   */
  resolveAgentDefinition?(agent: string): AgentDefinitionResult;
  probeBinary(): Promise<BinaryProbe>;
  bind(projectRoot: string): HarnessAdapter;
}

export type DefinitionResolveResult =
  | { ok: true; adapter: HarnessAdapterDefinition }
  | { ok: false; error: string };

export interface HarnessDefinitionRegistry {
  resolve(name: string): DefinitionResolveResult;
  list(): readonly string[];
}

interface ShippedAdapterFactoryConfig {
  services?: HarnessAdapterConfigDef['services'];
  projectRoot: string;
  envAllowlist: string[];
  command?: string;
  model?: string;
  agent?: string;
  pluginDirs?: string[];
  isolateConfig?: boolean;
  runAs?: string;
  run?: (cmd: HarnessCommand, config: HarnessRunnerConfig) => Promise<HarnessSpawnResult>;
  probe?: () => Promise<BinaryProbe>;
}

/**
 * Engine-config options only some adapters act on, with the variable suffix
 * that sets each. An adapter not listed for an option would drop it without a
 * word, so the registry rejects the combination instead (issues #28, #29).
 */
const ADAPTER_SPECIFIC_OPTIONS: ReadonlyArray<{
  field: 'services' | 'agent' | 'pluginDirs' | 'isolateConfig';
  suffix: string;
  adapters: readonly string[];
}> = [
  { field: 'services', suffix: 'SERVICES', adapters: ['agent-sdk'] },
  { field: 'agent', suffix: 'AGENT', adapters: ['claude-headless', 'agent-sdk'] },
  { field: 'pluginDirs', suffix: 'PLUGIN_DIRS', adapters: ['claude-headless', 'agent-sdk'] },
  { field: 'isolateConfig', suffix: 'ISOLATE_CONFIG', adapters: ['claude-headless', 'agent-sdk'] },
];

/** Every adapter the engine ships, keyed by the name a config def can name. */
const SHIPPED_HARNESS_FACTORIES: Record<string, (config: ShippedAdapterFactoryConfig) => HarnessAdapter> = {
  'claude-headless': createClaudeHarnessAdapter,
  'codex-exec': createCodexHarnessAdapter,
  'agent-sdk': createAgentSdkHarnessAdapter,
  'codex-app-server': createCodexAppServerHarnessAdapter,
  opencode: createOpenCodeHarnessAdapter,
};

/**
 * The names in the shipped factory map. The containment registry test reads
 * this to require a conformance call for every adapter (issue #27).
 */
export function shippedHarnessAdapterNames(): readonly string[] {
  return Object.keys(SHIPPED_HARNESS_FACTORIES);
}

/** Test/production seam forwarded into every adapter this registry builds. */
export interface HarnessRegistryDeps {
  run?: (cmd: HarnessCommand, config: HarnessRunnerConfig) => Promise<HarnessSpawnResult>;
  probe?: () => Promise<BinaryProbe>;
}

/**
 * Build the config-time harness adapter DEFINITION registry from parsed
 * engine config (WI-586's `HarnessAdapterConfigDef[]`). This is the
 * two-phase surface (WI-587): identity/caps/probe/allowlist/command resolve
 * with NO projectRoot, and `definition.bind(projectRoot)` yields the existing,
 * invocable `HarnessAdapter` at per-run dispatch time. Each real entry point
 * (CLI commands + listener in src/cli/main.ts, worker-entry.ts's out-of-process
 * worker) constructs one of these from the CONDUIT_HARNESS_* env config and
 * binds it at the dispatch site where a run's projectRoot is known (WI-588).
 *
 * A config def naming an adapter the engine does not ship fails registry
 * CONSTRUCTION (never silently skipped) — the caller decides how a startup
 * failure surfaces. An empty `configDefs` list yields a registry that fail-
 * closes every `resolve`, with a message hinting that registration is
 * configuration-driven via CONDUIT_HARNESS_*.
 */
export function buildHarnessDefinitionRegistry(
  configDefs: readonly HarnessAdapterConfigDef[] = [],
  deps: HarnessRegistryDeps = {},
): HarnessDefinitionRegistry {
  const definitions = new Map<string, HarnessAdapterDefinition>();

  for (const configDef of configDefs) {
    const factory = SHIPPED_HARNESS_FACTORIES[configDef.name];
    if (factory === undefined) {
      throw new Error(
        `harness registry: "${configDef.name}" is not an adapter this engine ships — adapter ` +
          `registration is configuration-driven (CONDUIT_HARNESS_ADAPTERS); check your CONDUIT_HARNESS_* config`,
      );
    }

    for (const option of ADAPTER_SPECIFIC_OPTIONS) {
      if (configDef[option.field] !== undefined && !option.adapters.includes(configDef.name)) {
        throw new Error(
          `harness registry: adapter "${configDef.name}" does not support _${option.suffix} ` +
            `(supported by: ${option.adapters.join(', ')}); remove it from your CONDUIT_HARNESS_* config`,
        );
      }
    }

    const buildAdapter = (projectRoot: string): HarnessAdapter =>
      factory({
        projectRoot,
        envAllowlist: [...configDef.envAllowlist],
        command: configDef.command,
        model: configDef.model,
        ...(configDef.agent !== undefined ? { agent: configDef.agent } : {}),
        ...(configDef.pluginDirs !== undefined ? { pluginDirs: [...configDef.pluginDirs] } : {}),
        ...(configDef.isolateConfig !== undefined ? { isolateConfig: configDef.isolateConfig } : {}),
        ...(configDef.services !== undefined ? { services: configDef.services } : {}),
        ...(configDef.runAs !== undefined ? { runAs: configDef.runAs } : {}),
        ...(configDef.freeModels !== undefined ? { freeModels: [...configDef.freeModels] } : {}),
        run: deps.run,
        probe: deps.probe,
      });

    // Root-independent instance used ONLY to read static identity/caps and to
    // probe the binary — never invoked, so the empty sentinel root is safe.
    const identityAdapter = buildAdapter('');
    // Issue #181: an engine default the adapter would ignore fails boot, naming it.
    if (configDef.runAs !== undefined && identityAdapter.canRunAs !== true) {
      throw new Error(
        `harness registry: adapter "${configDef.name}" cannot run its child as another user, so ` +
          `CONDUIT_HARNESS_USER cannot apply to it; remove the adapter or the variable`,
      );
    }

    const definition: HarnessAdapterDefinition = {
      name: configDef.name,
      reportsUsage: identityAdapter.reportsUsage,
      canRestrictTools: identityAdapter.canRestrictTools,
      ...(identityAdapter.canGatePerCall !== undefined ? { canGatePerCall: identityAdapter.canGatePerCall } : {}),
      ...(identityAdapter.canConfineWrites !== undefined ? { canConfineWrites: identityAdapter.canConfineWrites } : {}),
      ...(identityAdapter.canRunAs !== undefined ? { canRunAs: identityAdapter.canRunAs } : {}),
      ...(identityAdapter.serviceLogin && { serviceLogin: identityAdapter.serviceLogin }),
      ...(identityAdapter.runAs !== undefined ? { runAs: identityAdapter.runAs } : {}),
      envAllowlist: [...configDef.envAllowlist],
      command: configDef.command,
      probeBinary: () => identityAdapter.probeBinary(),
      bind: (projectRoot: string) => buildAdapter(projectRoot),
    };
    // Per-list expressibility (the original per-list tool-expression work) is root-independent static capability
    // knowledge — passthrough only when the adapter implements it, so the
    // definition's absent-method shape matches the adapter's.
    if (identityAdapter.canExpressTools !== undefined) {
      definition.canExpressTools = (tools) => identityAdapter.canExpressTools!(tools);
    }
    if (identityAdapter.reportsCost !== undefined) {
      definition.reportsCost = (model) => identityAdapter.reportsCost!(model);
    }
    if (identityAdapter.resolveAgentDefinition !== undefined) {
      definition.resolveAgentDefinition = (agent) => identityAdapter.resolveAgentDefinition!(agent);
    }
    definitions.set(configDef.name, definition);
  }

  return {
    resolve(name: string): DefinitionResolveResult {
      const definition = definitions.get(name);
      if (definition === undefined) {
        return {
          ok: false,
          error:
            `unknown harness adapter: ${name} — adapter registration is configuration-driven ` +
            `(set CONDUIT_HARNESS_ADAPTERS and CONDUIT_HARNESS_<NAME>_ENV)`,
        };
      }
      return { ok: true, adapter: definition };
    },
    list(): readonly string[] {
      return [...definitions.keys()];
    },
  };
}

/**
 * Bind every definition in a config-time registry to ONE projectRoot,
 * producing the standard (legacy) `HarnessRegistry` (WI-588). For load-time-
 * only consumers (flow validation, doctor, explain, build) that introspect
 * caps/probeBinary/name but never call `invoke()` — the run path (cmdRun/
 * cmdResume/worker-entry) binds a run-specific registry immediately before
 * dispatch instead, so this is never the registry a real invocation uses.
 */
export function bindHarnessDefinitions(
  registry: HarnessDefinitionRegistry,
  projectRoot: string,
): HarnessRegistry {
  return createHarnessRegistry(
    registry.list().flatMap((name) => {
      const resolved = registry.resolve(name);
      return resolved.ok ? [resolved.adapter.bind(projectRoot)] : [];
    }),
  );
}

/**
 * Build a load-time-only `HarnessRegistry` from a config-time registry, for
 * consumers (loadFlow, probeHarnessBinaries, explain, doctor, build) that
 * only ever introspect name/caps/probeBinary and are constructed BEFORE any
 * run's projectRoot is known (e.g. buildProductionDeps at engine boot).
 *
 * Deliberately NEVER binds to a real filesystem root (e.g. process.cwd()) —
 * FR-4's confinement root comes from the run being executed, never captured
 * at boot. `invoke()` on the returned adapters always fails closed with a
 * named error instead of silently running anchored to the engine's boot cwd;
 * the run path (cmdRun/cmdResume/worker-entry) binds a genuinely per-run
 * registry via `bindHarnessDefinitions` immediately before dispatch.
 */
export function bindHarnessDefinitionsForIntrospection(
  registry: HarnessDefinitionRegistry,
): HarnessRegistry {
  const adapters: HarnessAdapter[] = registry.list().flatMap((name) => {
    const resolved = registry.resolve(name);
    if (!resolved.ok) return [];
    const def = resolved.adapter;
    return [
      {
        name: def.name,
        reportsUsage: def.reportsUsage,
        canRestrictTools: def.canRestrictTools,
        ...(def.canGatePerCall !== undefined ? { canGatePerCall: def.canGatePerCall } : {}),
        ...(def.canConfineWrites !== undefined ? { canConfineWrites: def.canConfineWrites } : {}),
        ...(def.canRunAs !== undefined ? { canRunAs: def.canRunAs } : {}),
        ...(def.serviceLogin && { serviceLogin: def.serviceLogin }),
        ...(def.runAs !== undefined ? { runAs: def.runAs } : {}),
        // Load-time validation judges per-list expressibility (the original per-list tool-expression work), so
        // the introspection binding must carry it — omitting it here would
        // silently demote a lattice adapter back to its conservative boolean.
        ...(def.canExpressTools !== undefined
          ? { canExpressTools: (tools: readonly string[]) => def.canExpressTools!(tools) }
          : {}),
        ...(def.reportsCost !== undefined && { reportsCost: (model: string | undefined) => def.reportsCost!(model) }),
        // Load-time validation resolves a station's named agent (issue #28).
        ...(def.resolveAgentDefinition !== undefined
          ? { resolveAgentDefinition: (agent: string) => def.resolveAgentDefinition!(agent) }
          : {}),
        probeBinary: (): Promise<BinaryProbe> => def.probeBinary(),
        invoke: async (): Promise<HarnessResult> => {
          throw new Error(
            `harness adapter '${def.name}' is not bound to a run — this is the load-time-only ` +
              `registry (introspection: caps/probeBinary/name); invoke() requires a per-run ` +
              `projectRoot binding, which the run path supplies immediately before dispatch`,
          );
        },
      },
    ];
  });
  return createHarnessRegistry(adapters);
}

// ---------------------------------------------------------------------------
// Test-fake adapter (AC6) — canonical, exported so downstream item tests
// import one deterministic fake rather than each re-implementing it.
// ---------------------------------------------------------------------------

export interface FakeHarnessAdapterConfig {
  name?: string;
  reportsUsage?: boolean;
  canRestrictTools?: boolean;
  /** Per-call gate capability fake (issue #21); absent = does not gate. */
  canGatePerCall?: boolean;
  /** Write-confinement capability fake (issue #122); absent = cannot confine. */
  canConfineWrites?: boolean;
  /** run_as capability fake (issue #181); absent = cannot switch users. */
  canRunAs?: boolean;
  /** Engine-default run_as login fake (issue #181). */
  runAs?: string;
  /** Per-list expressibility fake (the original per-list tool-expression work); absent = boolean-only adapter. */
  canExpressTools?: (tools: readonly string[]) => boolean;
  binaryPresent?: boolean;
  results?: HarnessResult[];
}

export function makeFakeHarnessAdapter(config: FakeHarnessAdapterConfig = {}): {
  adapter: HarnessAdapter;
  calls: HarnessInvocation[];
} {
  const {
    name = 'fake-harness',
    reportsUsage = true,
    canRestrictTools = true,
    canGatePerCall,
    canConfineWrites,
    canRunAs,
    runAs,
    canExpressTools,
    binaryPresent = true,
    results = [],
  } = config;
  const calls: HarnessInvocation[] = [];
  let i = 0;
  const adapter: HarnessAdapter = {
    name,
    reportsUsage,
    canRestrictTools,
    ...(canGatePerCall !== undefined ? { canGatePerCall } : {}),
    ...(canConfineWrites !== undefined ? { canConfineWrites } : {}),
    ...(canRunAs !== undefined ? { canRunAs } : {}),
    ...(runAs !== undefined ? { runAs } : {}),
    ...(canExpressTools !== undefined ? { canExpressTools } : {}),
    async probeBinary(): Promise<BinaryProbe> {
      return { present: binaryPresent };
    },
    async invoke(call: HarnessInvocation): Promise<HarnessResult> {
      calls.push(call);
      if (i >= results.length) {
        throw new Error(`fake harness adapter over-called: no scripted result for call #${i + 1}`);
      }
      return results[i++]!;
    },
  };
  return { adapter, calls };
}

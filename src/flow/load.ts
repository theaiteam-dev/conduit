/**
 * flow.yaml loader and validator (WI-292, WI-351).
 *
 * Implements FR-1 / Principle 10 — "config is validated, not trusted."
 * A valid flow.yaml is loaded synchronously into a frozen FlowConfig.
 * Any semantic error returns a structured LoadFlowResult with no FlowConfig.
 *
 * Validations (fail-closed, all errors collected before returning):
 *   1. Cyclic depends_on (SPEC §9 — DAG invariant)
 *   2. on_reject target references an unknown lane
 *   3. Overlapping owned_paths (outputs) across stations (SPEC §9)
 *   4. hold_timeout_seconds set without on_timeout (SPEC §4A)
 *   5. Worker kind must be valid when a worker is present (worker-kind validation work)
 *   6. Numeric config fields: wip ≥ 1, fan_out ≥ 1, rework_cap ≥ 0 (#15)
 *   7. Quorum fan-in k: integer 1 <= k <= fan_out (#4)
 *   8. depends_on references only known stations (#13)
 *   8a. INVALID_TOKEN_WEIGHTS: budgets.token_weights out of range (#125)
 *
 * WI-351 additions (only for stations with a declared `next` field):
 *   9.  UNKNOWN_NEXT_TARGET — next names a non-station, non-terminal
 *   10. MISSING_DETERMINISTIC_COMMAND — deterministic station has no command
 *   11. COMMAND_NOT_ALLOWLISTED — command absent from security.bash.allow
 *   11a. UNSAFE_COMMAND_ARG — a deterministic command or argument has a character
 *        the spawn check refuses; INVALID_COMMAND_ARG — it is not a string (#229).
 *        Unlike 9-16, checked whether or not the station declares `next`.
 *   11b. INVALID_RETENTION — the retention block (#222). Its confirm command
 *        follows 11 and 11a.
 *   12. MISSING_PROMPT_TEMPLATE — model station has no prompt_file
 *   13. MISSING_PROMPT_VERSION — model station has no prompt_version
 *   14. Prompt file not on disk (worker and gate-critic), named in error
 *   15. MISSING_OUTPUT_SCHEMA — model station has no output_schema
 *   15a. INVALID_OUTPUT_SCHEMA — an output_schema field has an unknown type or a
 *        rule that does not fit it (#228). Checked with or without `next`.
 *   16. UNDECLARED_PROMPT_INPUT — prompt {{ref}} not in station's declared inputs
 */

import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, isAbsolute, resolve } from 'node:path';
import { parse } from 'yaml';
import type {
  FlowConfig,
  FlowDefaults,
  FlowBudgets,
  FlowRetention,
  FlowChannels,
  FlowEgressChannel,
  StationConfig,
  StationGateConfig,
  StationKind,
  FanInPolicyConfig,
  StationRankConfig,
  ImageInputDeclaration,
  StationDeliverConfig,
  SkipWhenConfig,
  HarnessSessionConfig,
  SettingType,
  StationOutputField,
} from '../types/kernel';
import { normalizeKeepPattern } from '../run/run-folder';
import { DEFAULT_MAX_EXECUTION_ATTEMPTS } from '../types/kernel';
import { parseIngressBinding } from '../ingress/binding';
import { findCycleNodes } from './dag-utils';
import { resolveSettings, substituteSettings, unknownSetting, SETTING_KEYS, typeText, type SettingsInput } from './settings';
import { validateTokenWeights } from '../control/token-weights';
import { FEEDBACK_INPUT } from './render';
import { OUTPUT_FIELD_RULES, outputSchemaProblems } from './schema';
import { harnessOutputInputOverlap } from './resolve-output';
import { readFallbackFile } from './fallback-file';
import { SERVICE_NAME } from '../worker/harness-config';
import { describeUnsafeToken, unsafeCommandTokens } from '../worker/deterministic';
import { RUN_AS_NAME_RE, SWITCH_CAPS_KEEP } from '../worker/run-as';
import { flowHarnesses } from './station-harnesses';
import { resolveSkill, type ResolveSkillResult } from '../skills/resolve';
import type { ParsedSkill } from '../skills/parse';
import { detectExecutionSurface, type ExecutionSurfaceWarning } from '../skills/detect-surface';
import {
  adapterCanExpressTools,
  resolveHarnessAgent,
  DEFAULT_HARNESS_TIMEOUT_MS,
  type HarnessAdapter,
  type HarnessRegistry,
} from '../worker/harness-adapter';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

export interface FlowValidationError {
  /** Stable machine-readable code for programmatic handling. */
  code: string;
  /** Human-readable description naming the offending entity. */
  message: string;
}

export type LoadFlowResult =
  | { ok: true; flow: FlowConfig; warnings?: ExecutionSurfaceWarning[] }
  | { ok: false; errors: FlowValidationError[] };

interface LoadFlowOptions {
  harnessRegistry?: HarnessRegistry;
  /** Explain only: check shipped adapter capabilities and defer unregistered agents' file lookups. */
  explainHarnessRegistry?: HarnessRegistry;
  /** The platform worker.switch_caps is checked against (issue #191). Defaults to process.platform; injected by tests. */
  platform?: NodeJS.Platform;
  _subflowChain?: string[];
  /** Where setting values come from (issue #220). Default: the environment, then the defaults, as for a new run. */
  settings?: SettingsInput;
  /** A calling run caps this flow's cost (issue #236), so its stations must report one, as under its own cap. */
  callerCostCap?: boolean;
}

/** Default skills directory, next to the flow.yaml — matches src/skills/resolve.ts. */
const DEFAULT_SKILLS_DIR = 'skills';

/** Default per-station injected skill-content cap in bytes (WI-556) — 64 KiB. */
const DEFAULT_SKILL_CONTENT_MAX_BYTES = 65536;

/**
 * Maximum number of image inputs a transform/gate station may declare per call
 * (WI-414, AC3). Shared with the WI-420 call-time payload guard — a single
 * configured ceiling enforced at both load time and runtime.
 */
export const MAX_IMAGE_INPUTS_PER_CALL = 5;

// ---------------------------------------------------------------------------
// Raw YAML shapes (internal — not exported)
// ---------------------------------------------------------------------------

/** Parsed worker block from a station in flow.yaml. */
interface RawWorker {
  kind?: string;
  role?: string;
  model?: string;
  /** Deterministic station executable. */
  command?: string;
  /** Argument vector for the command. */
  args?: string[];
  /**
   * Per-station wall-clock timeout in seconds for a deterministic worker
   * (punch-list #8). Untrusted: validated to a positive integer (>= 1) in
   * collectErrors before buildStationConfig copies it onto the StationConfig.
   */
  timeout_seconds?: unknown;
  /**
   * Idle bound in seconds for a `kind: harness` station's invocation (issue
   * #31). Untrusted: collectErrors validates it (positive integer, below the
   * wall-clock timeout that applies, harness stations only) before
   * buildStationConfig copies it onto the StationConfig.
   */
  idle_timeout_seconds?: unknown;
  /** Path to the model station's prompt template (relative to flow.yaml dir). */
  prompt_file?: string;
  /** Version stamp of the prompt template. */
  prompt_version?: string | number;
  /** Inference parameters for the model call. */
  params?: Record<string, unknown>;
  /** Declared output schema for a model station's typed result. */
  output_schema?: RawOutputSchema;
  /** Names of SKILL.md bundles (skills/<name>) this worker consumes (WI-554/555). */
  uses?: string[];
  /** Adapter name for a `kind: harness` station (WI-559/563). */
  harness?: string;
  /**
   * Named agent for a `kind: harness` station (issue #28). Untrusted: validated
   * to a non-empty string on a harness station in collectErrors.
   */
  agent?: unknown;
  /**
   * Login the child of a `kind: harness` station runs as (issue #181).
   * Untrusted: validated in collectErrors to a login name, on a harness
   * station, whose adapter can switch users when a registry is given.
   */
  run_as?: unknown;
  service?: unknown;
  /**
   * Issue #191: `keep` on a `kind: deterministic` station. Untrusted:
   * validated in collectErrors (the value, the kind, the platform).
   */
  switch_caps?: unknown;
  /** Issue #230. Untrusted: validated by validateHostLock in collectErrors. */
  host_lock?: { name?: unknown; wait_seconds?: unknown };
  /** Issue #234. Untrusted: validated by validateFallback in collectErrors. */
  fallback?: { file?: unknown; after_attempts?: unknown };
  /** Child flow.yaml path for a `kind: subflow` station (the original multi-flow engine work). */
  flow?: string;
  /**
   * Keyed session (issue #180). Untrusted: validated by validateHarnessSession
   * in collectErrors before buildStationConfig copies it.
   */
  session?: RawSession;
  /** Tools allowlist for a harness station's underlying agent-CLI. */
  tools?: string[];
  /** Optional waiver opting a harness station out of the `tools` allowlist. */
  unrestricted_tools?: boolean;
}

interface RawOutputSchema {
  fields?: RawOutputField[];
}

interface RawOutputField {
  name?: string;
  type?: string;
  required?: boolean;
  /** Untrusted: outputSchemaProblems checks these in collectErrors. */
  items?: unknown;
  min_items?: unknown;
  max_items?: unknown;
  unique?: unknown;
  min_length?: unknown;
  item_min_length?: unknown;
}

/** Parsed critic block inside a station's check config. */
interface RawCritic {
  params?: RawWorker['params'];
  /** Per-attempt timeout for a model gate critic. */
  timeout_ms?: unknown;
  role?: string;
  model?: string;
  prompt_file?: string;
  prompt_version?: string | number;
  /** Adapter name for an agentic (harness) critic (WI-570). */
  harness?: string;
  /** Tools allowlist for an agentic (harness) critic's invocation (WI-595). */
  tools?: string[];
  /**
   * Named agent for an agentic (harness) critic (issue #28). Untrusted:
   * validated in collectErrors.
   */
  agent?: unknown;
  /**
   * Wall-clock bound for an agentic (harness) critic's invocation, in seconds.
   * Absent -> the engine's DEFAULT_HARNESS_CRITIC_TIMEOUT_MS (5 minutes). A
   * critic re-reading long-form inputs (e.g. a full podcast transcript) needs
   * more than the default; this mirrors worker.timeout_seconds for makers.
   */
  timeout_seconds?: unknown;
}

interface RawCheckConfig {
  kind?: string;
  class?: string;
  critic?: RawCritic;
  on_reject?: string;
  /** Untrusted: validated to an integer >= 0 in collectErrors. */
  rework_cap?: unknown;
  progress_signal?: string;
  /** WI-398: noSelectionPolicy for rank stations. */
  no_selection_policy?: string;
  /** WI-398: optional hold-timeout policy for rank stations. */
  on_timeout?: string;
  /** The original HITL reply-and-resume work: station artifact holding flow-computed candidates (rank only). */
  candidates_from?: unknown;
  /** The original HITL reply-and-resume work: ask-message template path, rendered with the station's inputs (rank only). */
  ask_template?: unknown;
  /** The original HITL reply-and-resume work: file(s) uploaded with the ask (rank only). */
  ask_attach?: unknown;
  /** The original HITL reply-and-resume work: artifact path the kernel writes the recorded selection to (rank only). */
  selection_out?: unknown;
}

interface RawStation {
  id: string;
  worker?: RawWorker;
  effectful?: boolean;
  /** Untrusted: validated to an integer >= 1 in collectErrors. */
  wip?: unknown;
  /**
   * Issue #30, ADR-0012: opt a harness station in to overlapping calls under
   * `--concurrency`. Untrusted: validated by validateOverlap in collectErrors.
   */
  overlap?: unknown;
  inputs?: string[];
  outputs?: string[];
  check?: RawCheckConfig;
  /** fan_in can be a plain count (e.g. 2), a bare policy name string, or a policy object {policy, k}. */
  fan_in?: number | string | { policy?: string; k?: unknown };
  /** Untrusted: validated to an integer >= 1 in collectErrors. */
  fan_out?: unknown;
  depends_on?: string[];
  /**
   * Declared happy-path successor lane for this station (WI-351, FR-2).
   * When set, used to build FlowConfig.happyPathNext — never inferred from
   * station insertion order.
   */
  next?: string;
  /**
   * Branching topology fields (WI-393). Declared on a fan-out station.
   * Validated fail-closed in collectErrors before the FlowConfig is assembled.
   */
  child_entry?: string;
  child_terminal?: string;
  resume_at?: string;
  /** Fan-out cache-warming stagger, in seconds. Validated in collectErrors. */
  child_stagger_seconds?: unknown;
  /** Output write scope ('project_root' | 'owned_dir'). Validated in collectErrors. */
  output_scope?: unknown;
  input_scope?: RawInputScope;
  image_inputs?: RawImageInput[];
  deliver?: RawDeliver;
  skip_when?: RawSkipWhen;
}

/** Parsed security block from flow.yaml. */
interface RawSecurity {
  bash?: {
    allow?: string[];
    deny_shell_metachars?: boolean;
  };
  network_egress?: string;
}

interface RawYaml {
  /** Checked by resolveSettings. An open dictionary here: each name maps to a declaration. */
  settings?: Record<string, unknown>;
  flow?: string;
  project_root?: string;
  flow_version?: number;
  budgets?: FlowBudgets;
  defaults?: {
    cap_policy?: string;
    on_dep_scrap?: string;
    enforce_owned_paths?: boolean;
    concurrency?: unknown;
    /** Per-station aggregate injected skill-content cap in bytes (WI-556); default 65536 (64 KiB). */
    skill_content_max_bytes?: unknown;
    /** Per-run filesystem workspace (the original ingress-attribution work step 2): 'per_run' | 'shared'. */
    workspace?: unknown;
  };
  /** Validated in validateRetention (issue #222). */
  retention?: RawRetention;
  terminal_lanes?: string[];
  stations?: RawStation[];
  channels?: Omit<FlowChannels, 'ingress'> & { ingress?: RawIngress };
  security?: RawSecurity;
  prerequisites?: unknown;
}

interface RawRetention {
  completed_days?: unknown;
  failed_days?: unknown;
  max_size_gb?: unknown;
  keep?: unknown;
  confirm?: { command?: unknown; args?: unknown; timeout_seconds?: unknown };
}
interface RawSession { key?: unknown }
interface RawInputScope { owned_dir?: unknown }
interface RawImageInput { path?: unknown }
interface RawDeliver { files?: unknown; thread_from?: unknown; caption?: unknown }
interface RawSkipWhen { source?: unknown; station?: unknown; field?: unknown; equals?: unknown }

// Union across transports. The listener owns per-type requirements and routing.
interface RawIngress {
  type?: string;
  route?: unknown;
  channel?: unknown;
  transport?: unknown;
  app_token_env?: unknown;
  auth?: { type?: unknown; secret_env?: unknown };
  event_id?: { from?: unknown; name?: unknown; path?: unknown };
  substrate?: Record<string, unknown>;
  run_key?: { header?: unknown; json_path?: unknown }[];
  when?: { header?: unknown; json_path?: unknown; in?: unknown; not_in?: unknown; present?: unknown }[];
  max_passes?: unknown;
  cron?: unknown;
  timezone?: unknown;
  poll?: { command?: unknown; args?: unknown; timeout_seconds?: unknown };
}

// A mapping has a required entry for every declared key, including optional
// ones. Lists use the shape of one element. Scalars and open dictionaries
// (params and substrate) are leaves, as is the opaque skip_when.equals.
type MappingOf<T> = Extract<T extends readonly (infer Item)[] ? Item : T, object>;
type KeyTable<T> = [MappingOf<T>] extends [never] ? true
  : string extends keyof MappingOf<T> ? true
  : { [K in keyof MappingOf<T>]-?: KeyTable<MappingOf<T>[K]> };

export const FLOW_KEYS = {
  settings: true, flow: true, project_root: true, flow_version: true, terminal_lanes: true, prerequisites: true,
  defaults: {
    cap_policy: true, on_dep_scrap: true, enforce_owned_paths: true, concurrency: true,
    skill_content_max_bytes: true, workspace: true,
  },
  budgets: {
    run: { wall_clock_minutes: true, max_tokens: true, max_cost_usd: true },
    per_wave: { max_tokens: true, max_dispatches: true },
    per_card: { max_execution_attempts: true },
    liveness: { no_progress_minutes: true },
    token_weights: { cache_read: true, cache_creation: true },
  },
  retention: {
    completed_days: true, failed_days: true, max_size_gb: true, keep: true,
    confirm: { command: true, args: true, timeout_seconds: true },
  },
  security: { bash: { allow: true, deny_shell_metachars: true }, network_egress: true },
  channels: {
    egress: { type: true, target: true, uses: true, hold_timeout_seconds: true, on_timeout: true },
    ingress: {
      type: true, route: true, channel: true, transport: true, app_token_env: true,
      auth: { type: true, secret_env: true },
      event_id: { from: true, name: true, path: true },
      substrate: true, max_passes: true, cron: true, timezone: true,
      poll: { command: true, args: true, timeout_seconds: true },
      run_key: { header: true, json_path: true },
      when: { header: true, json_path: true, in: true, not_in: true, present: true },
    },
  },
  stations: {
    id: true, effectful: true, wip: true, overlap: true, inputs: true, outputs: true,
    depends_on: true, next: true, fan_out: true, child_entry: true, child_terminal: true,
    resume_at: true, child_stagger_seconds: true, output_scope: true,
    fan_in: { policy: true, k: true },
    input_scope: { owned_dir: true },
    image_inputs: { path: true },
    deliver: { files: true, thread_from: true, caption: true },
    skip_when: { source: true, station: true, field: true, equals: true },
    worker: {
      kind: true, role: true, model: true, command: true, args: true, timeout_seconds: true,
      idle_timeout_seconds: true, prompt_file: true, prompt_version: true, params: true,
      output_schema: { fields: {
          name: true, type: true, required: true, items: true, min_items: true, max_items: true,
          unique: true, min_length: true, item_min_length: true,
        },
      },
      uses: true, harness: true, agent: true, run_as: true, service: true, switch_caps: true,
      host_lock: { name: true, wait_seconds: true },
      fallback: { file: true, after_attempts: true },
      flow: true, session: { key: true }, tools: true, unrestricted_tools: true,
    },
    check: {
      kind: true, class: true, on_reject: true, rework_cap: true, progress_signal: true,
      no_selection_policy: true, on_timeout: true, candidates_from: true, ask_template: true,
      ask_attach: true, selection_out: true,
      critic: {
        role: true, model: true, prompt_file: true, prompt_version: true, params: true,
        timeout_ms: true, harness: true, tools: true, agent: true, timeout_seconds: true,
      },
    },
  },
} satisfies KeyTable<RawYaml>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VALID_STATION_KINDS = ['deterministic', 'transform', 'harness', 'subflow'] as const;

/**
 * Kinds that once had a meaning and were withdrawn. A flow naming one gets an
 * error that says what replaced it rather than a generic "invalid kind".
 * `agentic` was the in-kernel tool loop (build-order step 9b), retired in
 * favour of `kind: harness`; before retirement the executor released the slot
 * without advancing the card, so such a flow loaded and then stalled.
 */
const RETIRED_STATION_KINDS: Readonly<Record<string, string>> = {
  agentic:
    'the in-kernel agentic Tool-Bridge was retired; use kind: harness with an adapter ' +
    '(agent-sdk, codex-app-server or opencode gate every tool call) — see docs/harness-containment.md',
};

/**
 * Legal values for a rank station's check.no_selection_policy (WI-398).
 * Mirrors VALID_ON_TIMEOUT's fail-closed pattern: an unrecognised value is
 * rejected at load (a typo must NOT silently coerce to the 'scrap' default).
 * Absent is legal and defaults to 'scrap' (see buildStationConfig).
 */
const VALID_NO_SELECTION_POLICY = ['scrap', 'proceed_with_findings'] as const;

/**
 * Resolve a station's execution kind.
 *
 * - No worker key present → check-only station, defaults to 'transform'.
 * - Worker present with a valid kind → that kind.
 * - Worker present with an INVALID kind → null (caller emits a load error;
 *   a typo like `tranform` must NOT silently become `transform`, per worker-kind validation work).
 */
function resolveStationKind(raw: RawStation): StationKind | null {
  if (raw.worker === undefined) {
    // Check-only station (no worker) — legitimately defaults to transform.
    return 'transform';
  }
  const kind = raw.worker.kind;
  if (kind === undefined) {
    // Worker block present but no explicit kind — treat as transform.
    return 'transform';
  }
  if ((VALID_STATION_KINDS as readonly string[]).includes(kind)) {
    return kind as StationKind;
  }
  return null;
}

/**
 * Normalise a raw fan_in (number | {policy, k}) into a structured FanInConfig.
 * Called only after collectErrors has passed, so a quorum's k is a valid count.
 */
function buildFanIn(raw: RawStation['fan_in']): FanInPolicyConfig | number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') return raw;
  // Bare string shorthand: `fan_in: best_effort` or `fan_in: all`.
  if (typeof raw === 'string') {
    if (raw === 'all') return { policy: 'all' };
    if (raw === 'best_effort') return { policy: 'best_effort' };
    return undefined;
  }
  const policy = raw.policy;
  if (policy === 'quorum') {
    return { policy: 'quorum', k: raw.k as number };
  }
  if (policy === 'all') return { policy: 'all' };
  if (policy === 'best_effort') return { policy: 'best_effort' };
  // Unknown/absent policy with a k → treat k as a bare count.
  return raw.k as number | undefined;
}

/**
 * Per-loadFlow-call memoization for resolveSkill. A single flow load resolves
 * each worker.uses skill up to three times (validation in collectErrors,
 * composition in buildStationConfig, execution-surface warnings in loadFlow)
 * with an identical (name, flowDir, skillsDir) input each time — flowDir and
 * skillsDir are constant across one loadFlow call, so caching by name alone is
 * sound within a single call and avoids re-reading + re-parsing bundles (and
 * large reference corpora) from disk redundantly.
 */
type SkillResolutionCache = Map<string, ResolveSkillResult>;

function resolveSkillCached(
  cache: SkillResolutionCache,
  name: string,
  flowDir: string,
  skillsDir: string,
): ResolveSkillResult {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;
  const resolved = resolveSkill(name, flowDir, { skillsDir });
  cache.set(name, resolved);
  return resolved;
}

/**
 * Build a StationConfig from a raw station.
 *
 * Precondition: collectErrors has already validated this station (valid worker
 * kind, integer wip/fan_out, valid quorum k), so the casts below are sound.
 *
 * `flowDir` is the directory containing the flow.yaml, used to resolve
 * prompt_file paths to absolute paths for runtime use.
 */
function buildStationConfig(
  raw: RawStation,
  flowDir: string,
  hasHitlEgress: boolean = false,
  skillCache: SkillResolutionCache = new Map(),
): StationConfig {
  const config: StationConfig = {
    kind: resolveStationKind(raw) ?? 'transform',
    effectful: raw.effectful ?? false,
    wip: (raw.wip as number | undefined) ?? 1,
    inputs: raw.inputs ?? [],
    outputs: raw.outputs ?? [],
    fan_in: buildFanIn(raw.fan_in),
    fan_out: raw.fan_out as number | undefined,
  };

  // Issue #30: validateOverlap has already rejected the key on any station that
  // is not kind: harness, and every non-boolean value. On a harness station,
  // `overlap: false` is accepted and, like an absent key, leaves today's config
  // shape: the field is set only when true.
  if (raw.overlap === true) config.overlap = true;

  // WI-351: real-run config surface (populated when present in the YAML).
  if (raw.next !== undefined) config.next = raw.next;
  // Issue #32: validateSkipWhen has already rejected every malformed shape, so
  // the cast is sound. Copied field by field so no stray key survives.
  if (raw.skip_when !== undefined) config.skip_when = copySkipWhen(raw.skip_when as SkipWhenConfig);

  const w = raw.worker;
  if (w?.role !== undefined) config.role = w.role;
  if (w?.model !== undefined) config.model = w.model;
  if (w?.command !== undefined) config.command = w.command;
  if (w?.args !== undefined) config.args = w.args;
  // Punch-list #8 — copy the (already-validated) deterministic timeout. Cast is
  // sound: collectErrors rejected any non-positive-integer value before here.
  if (w?.timeout_seconds !== undefined) config.timeout_seconds = w.timeout_seconds as number;
  // Issue #31: copy the already-validated harness idle bound. Cast is sound:
  // collectErrors rejected any value that is not a positive integer, not below
  // the effective timeout, or not on a harness station.
  if (w?.idle_timeout_seconds !== undefined) config.idle_timeout_seconds = w.idle_timeout_seconds as number;
  if (w?.prompt_file !== undefined) config.prompt_file = join(flowDir, w.prompt_file);
  if (w?.prompt_version !== undefined) config.prompt_version = String(w.prompt_version);
  if (w?.params !== undefined) config.params = w.params;
  // WI-563: lift harness fields (adapter name, tools allowlist, waiver) onto the
  // flat StationConfig — mirrors the model/prompt fields above.
  if (w?.harness !== undefined) config.harness = w.harness;
  // Issue #28: absent stays absent (no key), as for model; collectErrors has
  // already rejected a non-string or empty value.
  if (typeof w?.agent === 'string') config.agent = w.agent;
  // Issue #180: validateHarnessSession has already rejected every malformed shape.
  if (w?.session !== undefined) config.session = normalizeHarnessSession(w.session);
  // Issue #181: collectErrors has already rejected anything but a login name on a harness station.
  if (typeof w?.service === 'string') config.service = w.service;
  if (typeof w?.run_as === 'string') config.run_as = w.run_as;
  // Issue #191: collectErrors has already rejected any value but `keep`, on any station but a deterministic one.
  if (w?.switch_caps === SWITCH_CAPS_KEEP) config.switch_caps = SWITCH_CAPS_KEEP;
  // Issue #230: validateHostLock has already rejected every malformed shape.
  if (w?.host_lock !== undefined) config.host_lock = w.host_lock as StationConfig['host_lock'];
  // Issue #234: validateFallback has already rejected every malformed shape.
  if (w?.fallback !== undefined) config.fallback = { ...(w.fallback as { file: string; after_attempts: number }), flow_dir: flowDir };
  // The original multi-flow engine work: lift the subflow child-flow reference, resolved to an absolute
  // path against the parent flow's directory (mirrors prompt_file resolution).
  if (w?.flow !== undefined) config.flow = isAbsolute(w.flow) ? w.flow : resolve(flowDir, w.flow);
  if (w?.tools !== undefined) config.tools = w.tools;
  if (w?.unrestricted_tools !== undefined) config.unrestricted_tools = w.unrestricted_tools;

  // WI-555: compose worker.uses into prompt_content — each resolved skill's
  // injected content in declared order, then the station's local prompt last
  // (the station-local override layer). Precondition: collectErrors has
  // already validated every entry resolves (UNRESOLVED_USES) and rejected
  // duplicates/non-LLM stations before buildStationConfig ever runs.
  if (w?.uses !== undefined && w.uses.length > 0) {
    const skillContents = w.uses.map((name) => {
      const resolved = resolveSkillCached(skillCache, name, flowDir, DEFAULT_SKILLS_DIR);
      return resolved.ok ? resolved.skill.injectedContent : '';
    });
    const localPrompt = w.prompt_file !== undefined ? readFileSync(join(flowDir, w.prompt_file), 'utf-8') : '';
    config.prompt_content = [...skillContents, localPrompt].filter((s) => s.length > 0).join('\n\n');
    // WI-557: per-skill content hashes, in worker.uses order (order matters —
    // NOT sorted), so the executor can fold them into the binding stamp
    // without re-reading bundles at dispatch time.
    config.skill_content_hashes = skillContents.map((content) => createHash('sha256').update(content).digest('hex'));
  }
  if (w?.output_schema?.fields !== undefined) {
    config.output_schema = {
      fields: w.output_schema.fields.map((f) => ({
        name: f.name ?? '',
        type: f.type ?? '',
        required: f.required ?? false,
        // collectErrors has validated each declared rule.
        ...Object.fromEntries(OUTPUT_FIELD_RULES.flatMap((rule) => (f[rule] !== undefined ? [[rule, f[rule]]] : []))),
      })),
    };
  }

  // WI-393: branching topology routing targets (optional — present only on fan-out stations).
  if (raw.child_entry !== undefined) config.child_entry = raw.child_entry;
  if (raw.child_terminal !== undefined) config.child_terminal = raw.child_terminal;
  if (raw.resume_at !== undefined) config.resume_at = raw.resume_at;
  if (raw.child_stagger_seconds !== undefined) config.child_stagger_seconds = raw.child_stagger_seconds as number;
  // v10: output write scope (collectErrors has validated the enum + transform-only rule).
  if (raw.output_scope !== undefined) config.output_scope = raw.output_scope as 'project_root' | 'owned_dir';
  // issue #51: card-scoped input names (collectErrors has validated the block
  // shape, the string list, the ⊆ inputs rule, and the eligible worker kinds).
  if (raw.input_scope !== undefined) config.input_scope = raw.input_scope as { owned_dir: string[] };

  // WI-414: image inputs (optional — ABSENT when not declared, never an empty array).
  // collectErrors has already validated each entry is a non-null object with a string
  // path, so the cast below is sound. Paths are stored verbatim (no join/resolution —
  // unlike prompt_file, resolution is deferred to WI-419).
  if (Array.isArray(raw.image_inputs) && raw.image_inputs.length > 0) {
    config.image_inputs = raw.image_inputs as ImageInputDeclaration[];
  }

  // WI-596: deliver block (optional — ABSENT when not declared, never an empty
  // object). collectErrors has already validated a non-empty files list and a
  // delivery-capable egress channel, so the cast below is sound. Declared file
  // paths are stored VERBATIM — unlike prompt_file, they are not resolved to
  // absolute here (the executor, WI-599, resolves them against the card's
  // owned paths at delivery time).
  if (raw.deliver !== null && typeof raw.deliver === 'object') {
    const rawDeliver = raw.deliver;
    const deliver: StationDeliverConfig = { files: rawDeliver.files as string[] };
    if (rawDeliver.thread_from !== undefined) deliver.thread_from = rawDeliver.thread_from as string;
    if (rawDeliver.caption !== undefined) deliver.caption = rawDeliver.caption as string;
    config.deliver = deliver;
  }

  const chk = raw.check;

  // WI-398: rank-check config surface (check.kind === 'rank').
  // Parsed before gateCheck so a rank station's check block is never treated
  // as a pass/fail quality gate — the two are mutually exclusive in semantics.
  if (chk?.kind === 'rank' && (chk.critic || typeof chk.candidates_from === 'string')) {
    const noSelectionPolicy = chk.no_selection_policy;
    const rankCheck: StationRankConfig = {
      // The original HITL reply-and-resume work: in candidates_from mode there is no critic — the model/
      // prompt fields stay '' (their absence is validated in collectErrors;
      // the executor discriminates on candidatesFrom, never on '' strings).
      criticModel: chk.critic?.model ?? '',
      criticPromptFile: chk.critic?.prompt_file ? join(flowDir, chk.critic.prompt_file) : '',
      criticPromptVersion: String(chk.critic?.prompt_version ?? ''),
      // hitlEnabled iff the flow declares an egress channel that `uses: [hitl]`
      // — a human gate, not merely any egress channel.
      hitlEnabled: hasHitlEgress,
      // Default to 'scrap' when no_selection_policy is absent or unrecognised.
      noSelectionPolicy:
        noSelectionPolicy === 'proceed_with_findings' ? 'proceed_with_findings' : 'scrap',
    };
    // The original HITL reply-and-resume work surfaces — collectErrors has already validated the shapes, so
    // the casts below are sound. candidates_from/selection_out are stored
    // VERBATIM (project-root-relative, resolved by the executor at runtime);
    // ask_template resolves against the flow dir like criticPromptFile.
    if (typeof chk.candidates_from === 'string') {
      rankCheck.candidatesFrom = chk.candidates_from;
    }
    if (typeof chk.ask_template === 'string') {
      rankCheck.askTemplateFile = join(flowDir, chk.ask_template);
    }
    if (Array.isArray(chk.ask_attach) && chk.ask_attach.length > 0) {
      rankCheck.askAttach = chk.ask_attach as string[];
    }
    if (typeof chk.selection_out === 'string') {
      rankCheck.selectionOut = chk.selection_out;
    }
    config.rankCheck = rankCheck;
    // A rank station is NOT a gate station — do not also populate gateCheck.
    return config;
  }

  // WI-356: gate-check config surface — resolved so the executor does not re-read the YAML.
  if (chk?.critic) {
    const gateCheck: StationGateConfig = {
      criticModel: chk.critic.model ?? '',
      criticPromptFile: chk.critic.prompt_file ? join(flowDir, chk.critic.prompt_file) : '',
      criticPromptVersion: String(chk.critic.prompt_version ?? ''),
      onReject: chk.on_reject ?? '',
      reworkCap: (chk.rework_cap as number | undefined) ?? 0,
      criticInputScope: [...(raw.inputs ?? []), ...(raw.outputs ?? [])],
    };
    if (chk.critic.params !== undefined) gateCheck.criticParams = chk.critic.params;
    if (chk.critic.timeout_ms !== undefined) gateCheck.criticTimeoutMs = chk.critic.timeout_ms as number;
    // WI-442: preserve the critic's human-readable role label (omit when absent).
    if (chk.critic.role !== undefined) gateCheck.criticRole = chk.critic.role;
    // WI-570: an agentic (harness) critic (omit when absent, never a false '').
    //
    // criticModel is NOT mutually exclusive with this, despite what this
    // comment used to claim. Issue #26 AC4 made a harness critic's model
    // meaningful: check.critic.model now reaches HarnessInvocation.model with
    // station-over-adapter precedence (FR-10), exactly as the maker path's
    // `stationConfig.model ?? harnessAdapter.model` does. Declaring both is
    // the SUPPORTED way to pin a critic to a specific model while letting the
    // adapter supply the deployment default everywhere else.
    //
    // Note the '' sentinel above: an absent critic model is the EMPTY STRING,
    // not undefined, so the precedence check downstream must treat '' as
    // absent — `criticModel ?? adapter.model` would wrongly pick ''.
    if (chk.critic.harness !== undefined) gateCheck.criticHarness = chk.critic.harness;
    // WI-595: the critic's tools allowlist, threaded to its harness invocation.
    if (chk.critic.tools !== undefined) gateCheck.criticTools = chk.critic.tools;
    // Issue #28: the critic's named agent (omit when absent, never a false '').
    if (typeof chk.critic.agent === 'string') gateCheck.criticAgent = chk.critic.agent;
    // Harness-critic wall-clock bound (validated positive integer in
    // collectErrors) — threaded to runHarnessGateCheck in ms; absent falls
    // back to the engine default there.
    if (chk.critic.timeout_seconds !== undefined) {
      gateCheck.criticTimeoutMs = (chk.critic.timeout_seconds as number) * 1000;
    }
    config.gateCheck = gateCheck;
  }

  return config;
}

// ---------------------------------------------------------------------------
// Template scanning (WI-351)
// ---------------------------------------------------------------------------

/**
 * Extract all `{{artifact}}` references from a prompt template.
 * Returns a deduplicated set of artifact names.
 */
function extractTemplateRefs(template: string): Set<string> {
  const refs = new Set<string>();
  const TEMPLATE_REF_REGEX = /\{\{([^}]+)\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_REF_REGEX.exec(template)) !== null) {
    refs.add(match[1]!.trim());
  }
  return refs;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

interface KeyBlock { [key: string]: true | KeyBlock }

function closestKey(key: string, candidates: string[]): string | undefined {
  // Levenshtein distance with a tighter limit for short keys. Skip long
  // user input before allocating a row or computing any distances.
  let best = key.length < 5 ? 1 : 2;
  let match: string | undefined;
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - key.length) > best) continue;
    let row = Array.from({ length: candidate.length + 1 }, (_, i) => i);
    for (let i = 0; i < key.length; i++) {
      const next = [i + 1];
      for (let j = 0; j < candidate.length; j++) {
        next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + Number(key[i] !== candidate[j])));
      }
      row = next;
    }
    if (row[candidate.length] <= best) {
      match = candidate;
      best = row[candidate.length] - 1;
    }
  }
  return match;
}

function ownerOf(key: string, block: KeyBlock, path: string): string | undefined {
  if (Object.hasOwn(block, key)) return path;
  for (const [name, child] of Object.entries(block)) {
    if (child === true) continue;
    const found = ownerOf(key, child, path ? `${path}.${name}` : name);
    if (found !== undefined) return found;
  }
}

function keyHint(key: string, block: KeyBlock, stationPath?: string): string {
  if (key === '<<') return 'YAML merge keys are not supported. Write the settings explicitly.';
  const keys = Object.keys(block);
  const match = closestKey(key, keys);
  if (match) return `Did you mean '${match}'?`;
  const owner = (stationPath !== undefined ? ownerOf(key, FLOW_KEYS.stations, 'stations') : undefined)
    ?? ownerOf(key, FLOW_KEYS, '');
  if (owner === '') return 'It belongs at the top level.';
  if (owner === 'stations') return 'It belongs on the station.';
  if (owner) return `It belongs under '${owner.replace(/^stations\./, '')}'.`;
  const scope = stationPath ? ` in '${stationPath}'` : '';
  return `Allowed keys${scope}: ${keys.join(', ')}.`;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Issue #229: a deterministic station's command and arguments are fixed text,
 * so what the spawn check would refuse is refused here, by the same function.
 * A YAML number, boolean or null is an error rather than a conversion: the
 * parsed value no longer has the author's text (`1.50` is 1.5, `007` is 7).
 */
function validateCommandArgs(name: string, command: unknown, givenArgs?: unknown): FlowValidationError[] {
  const args = givenArgs ?? [];
  const errors: FlowValidationError[] = [];
  const invalid = (what: string): void => {
    errors.push({ code: 'INVALID_COMMAND_ARG', message: `${name} ${what}` });
  };
  // A stand-in for a token that is not text, so positions stay right and one
  // bad entry does not hide the others. An absent command is
  // MISSING_DETERMINISTIC_COMMAND, on a station that declares `next`.
  const text = (value: unknown, position: string): string => {
    if (typeof value === 'string') return value;
    const type = value === null ? 'null' : Array.isArray(value) ? 'a list' : typeof value === 'object' ? 'a mapping' : `a ${typeof value}`;
    invalid(`${position} must be a string, but YAML reads it as ${type}. Put the value in quotes`);
    return '';
  };
  if (!Array.isArray(args)) invalid('args must be a list of strings');
  const cmd = {
    command: command === undefined ? '' : text(command, 'command'),
    args: Array.isArray(args) ? args.map((arg, i) => text(arg, `args[${i}]`)) : [],
  };
  for (const token of unsafeCommandTokens(cmd)) {
    errors.push({ code: 'UNSAFE_COMMAND_ARG', message: `${name} ${describeUnsafeToken(token)}` });
  }
  return errors;
}

function validateKeys(yaml: RawYaml, errors: FlowValidationError[]): void {
  function visit(value: unknown, block: KeyBlock, path: string, station = ''): void {
    if (!isMapping(value)) return;
    for (const [key, field] of Object.entries(value)) {
      const fullPath = path ? `${path}.${key}` : key;
      if (!Object.hasOwn(block, key)) {
        // Only direct station fields are station keys. A nested path such as
        // check.critc names a flow.yaml key within the station (#218).
        const where = block === FLOW_KEYS.stations ? 'station' : 'flow.yaml';
        const hint = keyHint(key, block, station ? path : undefined);
        errors.push({
          code: 'UNKNOWN_KEY',
          message: `${station}${fullPath} is not a ${where} key. ${hint}`,
        });
        continue;
      }
      const child = block[key];
      if (child === true) continue;
      if (Array.isArray(field)) {
        field.forEach((item, i) => {
          if (child === FLOW_KEYS.stations && isMapping(item) && typeof item.id === 'string') {
            visit(item, child, '', `station '${item.id}' `);
          } else {
            visit(item, child, `${fullPath}[${i}]`, station);
          }
        });
      } else {
        visit(field, child, fullPath, station);
      }
    }
  }
  visit(yaml, FLOW_KEYS, '');
  // The names under `settings` are free, so the table above cannot describe them.
  if (isMapping(yaml.settings)) {
    for (const [name, declaration] of Object.entries(yaml.settings)) {
      visit(declaration, SETTING_KEYS, `settings.${name}`);
    }
  }
}

function validateProtections(yaml: RawYaml, errors: FlowValidationError[]): void {
  function checkBoolean(value: unknown, path: string): void {
    if (value !== undefined && typeof value !== 'boolean') {
      errors.push({ code: 'INVALID_BOOLEAN', message: `${path} must be true or false.` });
    }
  }

  checkBoolean(yaml.defaults?.enforce_owned_paths, 'defaults.enforce_owned_paths');
  for (const station of yaml.stations ?? []) {
    checkBoolean(station.effectful, `station '${station.id}' effectful`);
  }

  const budgets = yaml.budgets;
  if (budgets !== undefined && !isMapping(budgets)) {
    errors.push({ code: 'INVALID_BUDGET', message: 'budgets must be a mapping.' });
  } else if (budgets) {
    for (const [name, keys] of Object.entries(FLOW_KEYS.budgets)) {
      const block = budgets[name];
      if (name === 'token_weights' || block === undefined) continue;
      if (!isMapping(block)) {
        errors.push({ code: 'INVALID_BUDGET', message: `budgets.${name} must be a mapping.` });
        continue;
      }
      for (const key of Object.keys(keys)) {
        const value = block[key];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
          errors.push({
            code: 'INVALID_BUDGET',
            message: `budgets.${name}.${key} must be a finite number above zero.`,
          });
        }
      }
    }
  }

  const network = yaml.security?.network_egress;
  if (network !== undefined && network !== 'allow' && network !== 'deny') {
    errors.push({ code: 'INVALID_NETWORK_EGRESS', message: "security.network_egress must be 'allow' or 'deny'." });
  }
  const denyShell = yaml.security?.bash?.deny_shell_metachars;
  if (denyShell !== undefined && denyShell !== true) {
    errors.push({
      code: 'INVALID_DENY_SHELL_METACHARS',
      message: 'security.bash.deny_shell_metachars must be true. Deterministic stations always refuse shell metacharacters.',
    });
  }
}

function validateCheck(stationId: string, check: RawCheckConfig, errors: FlowValidationError[]): void {
  const reject = (code: string, reason: string) => {
    errors.push({ code, message: `station '${stationId}' check.${reason}` });
  };
  if (check.progress_signal !== undefined && check.progress_signal !== 'findings_hash') {
    reject('INVALID_PROGRESS_SIGNAL', "progress_signal must be 'findings_hash'. This guard always runs.");
  }
  const kind = check.kind === undefined ? 'gate' : check.kind;
  if (kind !== 'gate' && kind !== 'rank') {
    reject('INVALID_CHECK_KIND', `kind must be 'gate' or 'rank', got ${JSON.stringify(kind)}. 'market' is not implemented.`);
    return;
  }
  const hasCritic = isMapping(check.critic);
  if (kind === 'gate') {
    if (!hasCritic) reject('GATE_WITHOUT_CRITIC', 'critic is required for a gate.');
    if (typeof check.on_reject !== 'string' || !check.on_reject.trim()) {
      reject('GATE_WITHOUT_ON_REJECT', 'on_reject must name the lane to return to on rejection.');
    }
  } else if (!hasCritic && check.candidates_from === undefined) {
    reject('RANK_WITHOUT_SOURCE', 'critic or check.candidates_from is required for a rank check.');
  }
  const prompt = check.critic?.prompt_file;
  if (hasCritic && (typeof prompt !== 'string' || !prompt.trim())) {
    reject('MISSING_CRITIC_PROMPT', 'critic.prompt_file must name a prompt template.');
  }
}

/** `security.bash.allow`. A value that is not a list allows nothing. */
function commandAllowlist(yaml: RawYaml): string[] | undefined {
  const allow = yaml.security?.bash?.allow;
  return allow === undefined || Array.isArray(allow) ? allow : [];
}

/** A schedule binding (issue #219). Its poll script runs under the flow's own command allowlist. */
function validateSchedule(yaml: RawYaml): FlowValidationError[] {
  const parsed = parseIngressBinding(yaml.channels?.ingress);
  if (!parsed.ok) return [{ code: parsed.error.code, message: `channels.ingress: ${parsed.error.message}` }];
  const poll = parsed.binding.type === 'schedule' ? parsed.binding.poll : undefined;
  const allow = commandAllowlist(yaml);
  if (poll === undefined || allow?.includes(poll.command)) return [];
  return [{
    code: 'INVALID_POLL',
    message: `channels.ingress: poll command '${poll.command}' ${allow ? 'is not in' : 'needs an entry in'} security.bash.allow`,
  }];
}

function collectErrors(
  yaml: RawYaml,
  flowDir: string,
  skillCache: SkillResolutionCache = new Map(),
  options?: LoadFlowOptions,
): FlowValidationError[] {
  const errors: FlowValidationError[] = [];
  const harnessRegistry = options?.explainHarnessRegistry ?? options?.harnessRegistry;
  const stations = yaml.stations ?? [];
  const stationIds = new Set(stations.map((s) => s.id));
  const terminalLanes = new Set(yaml.terminal_lanes ?? []);

  validateProtections(yaml, errors);

  // Issue #219. The listener checks the other ingress types when it starts.
  if (yaml.channels?.ingress?.type === 'schedule') errors.push(...validateSchedule(yaml));

  // terminal_lanes, when explicitly declared, must be non-empty. A flow with no
  // terminal lanes has no exits (cards can never reach done/scrap/hold), and an
  // empty list also breaks the runnable-card query downstream (`lane NOT IN ()`
  // is a SQL syntax error). Absent is fine — consumers default to done/scrap/hold.
  if (Array.isArray(yaml.terminal_lanes) && yaml.terminal_lanes.length === 0) {
    errors.push({
      code: 'EMPTY_TERMINAL_LANES',
      message:
        'terminal_lanes is declared but empty — a flow must declare at least one ' +
        'terminal lane (or omit terminal_lanes to default to done/scrap/hold)',
    });
  }

  // Issue #125 (ADR-0014): budget weights for cache classes. A negative or
  // non-numeric weight would let a budget count less than the call spent.
  for (const message of validateTokenWeights((yaml.budgets as { token_weights?: unknown } | undefined)?.token_weights)) {
    errors.push({ code: 'INVALID_TOKEN_WEIGHTS', message });
  }

  // Pre-compute the set of station ids that are targets of at least one back-edge
  // (i.e. some station's check.on_reject === that id, including self-loops).
  // Used by the FEEDBACK_WITHOUT_BACK_EDGE check below (NFR-6).
  const backEdgeTargets = new Set<string>();
  for (const station of stations) {
    const onReject = station.check?.on_reject;
    if (onReject !== undefined) {
      backEdgeTargets.add(onReject);
    }
  }

  // ── 1. Cycle detection on depends_on (SPEC §9) ───────────────────────────
  const dependsOnMap = new Map<string, readonly string[]>();
  for (const station of stations) {
    dependsOnMap.set(station.id, station.depends_on ?? []);
  }

  const cycleNodes = findCycleNodes(Array.from(stationIds), dependsOnMap);
  if (cycleNodes.size > 0) {
    const names = Array.from(cycleNodes).sort().join(', ');
    errors.push({
      code: 'CYCLIC_DEPENDS_ON',
      message: `Cyclic dependency detected among stations: ${names}`,
    });
  }

  // ── 1a. Cycle detection on forward `next` topology ───────────────────────
  // Only runs when at least one station declares `next` (WI-351 flows). A cycle
  // in happyPathNext means every station in the cycle is someone else's successor
  // — no entry station exists, and run seeding from lane 'intake' silently
  // dispatches nothing. Back-edges (check.on_reject) are declared separately and
  // are NOT part of this forward graph, so valid rework loops are never flagged.
  const stationsWithNext = stations.filter((s) => s.next !== undefined);
  if (stationsWithNext.length > 0) {
    const nextMap = new Map<string, string>(
      stationsWithNext.map((s) => [s.id, s.next!]),
    );
    const cycleNextNodes = findNextCycleNodes(nextMap, stationIds, terminalLanes);
    if (cycleNextNodes.size > 0) {
      const names = Array.from(cycleNextNodes).sort().join(', ');
      errors.push({
        code: 'CYCLIC_NEXT',
        message: `Cycle detected in forward next topology among stations: ${names}`,
      });
    }
  }

  // ── 2. on_reject target must be a known station or terminal lane ──────────
  for (const station of stations) {
    const target = station.check?.on_reject;
    if (target !== undefined) {
      if (!stationIds.has(target) && !terminalLanes.has(target)) {
        errors.push({
          code: 'UNKNOWN_ON_REJECT_TARGET',
          message:
            `Station '${station.id}' references unknown on_reject target '${target}' — ` +
            `it is neither a station id nor a terminal lane`,
        });
      }
    }
  }

  // ── 3. Overlapping owned_paths (outputs must be disjoint) ─────────────────
  const outputToOwner = new Map<string, string>();
  for (const station of stations) {
    for (const output of (station.outputs ?? [])) {
      const existing = outputToOwner.get(output);
      if (existing !== undefined) {
        errors.push({
          code: 'OVERLAPPING_OWNED_PATHS',
          message:
            `Stations '${existing}' and '${station.id}' both claim output path '${output}' — ` +
            `owned paths must be disjoint (SPEC §9)`,
        });
      } else {
        outputToOwner.set(output, station.id);
      }
    }
  }

  // ── 4. hold_timeout_seconds requires on_timeout (SPEC §4A) ────────────────
  const VALID_ON_TIMEOUT = ['scrap', 'proceed_with_findings', 'escalate'] as const;
  // `?? []` only guards null/undefined; a non-array egress (e.g. a YAML mapping)
  // would make `for...of` throw, escaping loadFlow's {ok,errors} contract.
  // Treat a malformed egress as "no channels" (config validated, not trusted).
  const rawEgressForValidation = yaml.channels?.egress;
  for (const channel of (Array.isArray(rawEgressForValidation) ? rawEgressForValidation : [])) {
    if (channel.hold_timeout_seconds !== undefined && !channel.on_timeout) {
      errors.push({
        code: 'HOLD_TIMEOUT_WITHOUT_ON_TIMEOUT',
        message:
          `Egress channel '${channel.type ?? 'unknown'}' sets hold_timeout_seconds ` +
          `but is missing the required on_timeout field (SPEC §4A)`,
      });
    }
    // Fail-closed: an unrecognised on_timeout must be rejected at load, not
    // silently no-op'd at timeout (the executor only honours the three policies).
    if (channel.on_timeout !== undefined && !(VALID_ON_TIMEOUT as readonly string[]).includes(channel.on_timeout)) {
      errors.push({
        code: 'INVALID_ON_TIMEOUT',
        message:
          `Egress channel '${channel.type ?? 'unknown'}' has an invalid on_timeout ` +
          `'${channel.on_timeout}' — must be one of: ${VALID_ON_TIMEOUT.join(', ')} (SPEC §4A)`,
      });
    }
  }

  // ── 5. Worker kind must be valid when a worker is present (worker-kind validation work) ────────────
  // A typo (kind: tranform) must NOT silently default to transform.
  for (const station of stations) {
    if (station.worker !== undefined && station.worker.kind !== undefined) {
      const kind = station.worker.kind;
      if (Object.hasOwn(RETIRED_STATION_KINDS, kind)) {
        errors.push({
          code: 'RETIRED_WORKER_KIND',
          message: `Station '${station.id}' uses worker.kind '${kind}': ${RETIRED_STATION_KINDS[kind]}`,
        });
      } else if (!(VALID_STATION_KINDS as readonly string[]).includes(kind)) {
        errors.push({
          code: 'INVALID_WORKER_KIND',
          message:
            `Station '${station.id}' has an invalid worker.kind '${kind}' — ` +
            `must be one of: ${VALID_STATION_KINDS.join(', ')}`,
        });
      }
    }
  }

  // ── 6. Numeric config fields must be sane (#15) ───────────────────────────
  // wip ≥ 1 (wip:0 deadlocks every routed card), fan_out ≥ 1, rework_cap ≥ 0,
  // each an integer (YAML strings / floats are rejected).
  for (const station of stations) {
    if (station.wip !== undefined && !isIntInRange(station.wip, 1)) {
      errors.push({
        code: 'INVALID_WIP',
        message:
          `Station '${station.id}' has invalid wip '${String(station.wip)}' — ` +
          `must be an integer >= 1`,
      });
    }
    if (station.fan_out !== undefined && !isIntInRange(station.fan_out, 1)) {
      errors.push({
        code: 'INVALID_FAN_OUT',
        message:
          `Station '${station.id}' has invalid fan_out '${String(station.fan_out)}' — ` +
          `must be an integer >= 1`,
      });
    }
    // Fan-out cache-warming stagger (optional): a non-negative integer (seconds),
    // and only meaningful on a fan-out station (needs child_entry to have siblings
    // to stagger). 0 is allowed as an explicit "no stagger".
    if (station.child_stagger_seconds !== undefined) {
      if (!isIntInRange(station.child_stagger_seconds, 0)) {
        errors.push({
          code: 'INVALID_CHILD_STAGGER_SECONDS',
          message:
            `Station '${station.id}' has invalid child_stagger_seconds '${String(station.child_stagger_seconds)}' — ` +
            `must be an integer >= 0 (seconds)`,
        });
      } else if (station.child_entry === undefined) {
        errors.push({
          code: 'INVALID_CHILD_STAGGER_SECONDS',
          message:
            `Station '${station.id}' sets child_stagger_seconds but is not a fan-out station ` +
            `(no child_entry) — the stagger only applies to spawned children`,
        });
      }
    }
    // v10: output_scope — enum-valued, and meaningless without declared
    // outputs. Allowed on the two kinds whose declared outputs the kernel
    // resolves: a transform (the kernel writes them) and, since issue #98, a
    // harness (the agent writes them and the kernel collects them). A
    // deterministic or subflow station's outputs still resolve from the
    // project root.
    if (station.output_scope !== undefined) {
      if (station.output_scope !== 'project_root' && station.output_scope !== 'owned_dir') {
        errors.push({
          code: 'INVALID_OUTPUT_SCOPE',
          message:
            `Station '${station.id}' has invalid output_scope '${String(station.output_scope)}' — ` +
            `must be 'project_root' or 'owned_dir'`,
        });
      } else if (station.worker?.kind !== 'transform' && station.worker?.kind !== 'harness') {
        errors.push({
          code: 'INVALID_OUTPUT_SCOPE',
          message:
            `Station '${station.id}' sets output_scope but its worker kind is ` +
            `'${String(station.worker?.kind)}' — output_scope applies only to transform and harness stations`,
        });
      } else if (!Array.isArray(station.outputs) || station.outputs.length === 0) {
        errors.push({
          code: 'INVALID_OUTPUT_SCOPE',
          message:
            `Station '${station.id}' sets output_scope but declares no outputs — ` +
            `the scope only governs where declared outputs are written`,
        });
      } else if (station.worker?.kind === 'harness') {
        // issue #98: the kernel removes a card-scoped harness output before
        // every attempt (the freshness rule), so an output that is also a
        // card-scoped input, or the reserved seed, would be deleted unread.
        const rawInputScope = station.input_scope as { owned_dir?: unknown } | null | undefined;
        const ownedDirInputs =
          rawInputScope !== null && typeof rawInputScope === 'object' && Array.isArray(rawInputScope.owned_dir)
            ? rawInputScope.owned_dir.filter((n): n is string => typeof n === 'string')
            : [];
        const overlap = harnessOutputInputOverlap({
          outputs: station.outputs.filter((n): n is string => typeof n === 'string'),
          output_scope: station.output_scope,
          input_scope: { owned_dir: ownedDirInputs },
        });
        if (overlap.length > 0) {
          errors.push({
            code: 'INVALID_OUTPUT_SCOPE',
            message:
              `Station '${station.id}' declares ${overlap.map((n) => `'${n}'`).join(', ')} as a card-scoped ` +
              `harness output and a card-scoped input (or the reserved seed). The kernel removes a card-scoped ` +
              `harness output before each attempt, so the input would be deleted before the agent reads it. ` +
              `Give the output a different name.`,
          });
        }
      }
    }
    // issue #51: input_scope — which declared inputs are READ from the card's
    // owned dir instead of projectRoot. Validated fail-closed at LOAD so a typo
    // surfaces here rather than as a card-scoped read that silently falls back
    // to a project-root file (or an opaque render throw mid-run).
    //
    // Allowed on transform and harness stations, the same kinds as
    // output_scope: a HARNESS station reads (and mounts) its declared inputs the
    // same way a transform does, so both kinds may scope them.
    if (station.input_scope !== undefined) {
      const rawScope = station.input_scope;
      const ownedDir =
        rawScope !== null && typeof rawScope === 'object'
          ? rawScope.owned_dir
          : undefined;
      const declaredInputs = Array.isArray(station.inputs) ? station.inputs : [];
      const workerKind = station.worker?.kind;

      if (!Array.isArray(ownedDir) || !ownedDir.every((n) => typeof n === 'string')) {
        errors.push({
          code: 'INVALID_INPUT_SCOPE',
          message:
            `Station '${station.id}' has invalid input_scope — ` +
            `'owned_dir' must be a list of declared input names`,
        });
      } else if (workerKind !== 'transform' && workerKind !== 'harness') {
        errors.push({
          code: 'INVALID_INPUT_SCOPE',
          message:
            `Station '${station.id}' sets input_scope but its worker kind is ` +
            `'${String(workerKind)}' — input_scope applies only to transform and harness ` +
            `stations (the kinds that resolve declared inputs into a prompt)`,
        });
      } else {
        for (const name of ownedDir as string[]) {
          if (name === FEEDBACK_INPUT) {
            errors.push({
              code: 'INVALID_INPUT_SCOPE',
              message:
                `Station '${station.id}' lists '${FEEDBACK_INPUT}' in input_scope.owned_dir — ` +
                `'${FEEDBACK_INPUT}' is a synthetic input threaded at runtime and never read from disk`,
            });
          } else if (!declaredInputs.includes(name)) {
            errors.push({
              code: 'INVALID_INPUT_SCOPE',
              message:
                `Station '${station.id}' lists '${name}' in input_scope.owned_dir but does not ` +
                `declare it in inputs — only a declared input can be card-scoped`,
            });
          }
        }
      }
    }
    const reworkCap = station.check?.rework_cap;
    if (reworkCap !== undefined && !isIntInRange(reworkCap, 0)) {
      errors.push({
        code: 'INVALID_REWORK_CAP',
        message:
          `Station '${station.id}' has invalid rework_cap '${String(reworkCap)}' — ` +
          `must be an integer >= 0`,
      });
    }
    // Punch-list #8 — deterministic timeout_seconds, when present, must be a
    // positive integer (>= 1). A value of 0 / negative / float / non-number is a
    // foot-gun (0 = "kill instantly") and is rejected fail-closed at load.
    const timeoutSeconds = station.worker?.timeout_seconds;
    if (timeoutSeconds !== undefined && !isIntInRange(timeoutSeconds, 1)) {
      errors.push({
        code: 'INVALID_TIMEOUT_SECONDS',
        message:
          `Station '${station.id}' has invalid timeout_seconds '${String(timeoutSeconds)}' — ` +
          `must be an integer >= 1`,
      });
    }
    // Issue #31: idle_timeout_seconds gets the same guard as timeout_seconds,
    // plus two of its own. It applies only to a harness station (declared on
    // another kind it would be ignored, the same posture as
    // CRITIC_TIMEOUT_REQUIRES_HARNESS below), and it must be strictly less
    // than the wall-clock timeout that will apply: timeout_seconds when set,
    // otherwise DEFAULT_HARNESS_TIMEOUT_MS. An idle bound at or past it can
    // never fire first.
    const idleTimeoutSeconds = station.worker?.idle_timeout_seconds;
    const effectiveTimeoutSeconds =
      timeoutSeconds === undefined ? DEFAULT_HARNESS_TIMEOUT_MS / 1000 : timeoutSeconds;
    if (idleTimeoutSeconds !== undefined) {
      if (!isIntInRange(idleTimeoutSeconds, 1)) {
        errors.push({
          code: 'INVALID_IDLE_TIMEOUT_SECONDS',
          message:
            `Station '${station.id}' has invalid idle_timeout_seconds ` +
            `'${String(idleTimeoutSeconds)}': must be an integer >= 1`,
        });
      } else if (resolveStationKind(station) !== 'harness') {
        errors.push({
          code: 'IDLE_TIMEOUT_REQUIRES_HARNESS',
          message:
            `Station '${station.id}' sets idle_timeout_seconds but is not a harness station. ` +
            `The bound applies only to a harness invocation's stdout and would be ignored; ` +
            `remove it or set worker.kind: harness`,
        });
      } else if (
        isIntInRange(effectiveTimeoutSeconds, 1) &&
        (idleTimeoutSeconds as number) >= (effectiveTimeoutSeconds as number)
      ) {
        const timeoutSource =
          timeoutSeconds === undefined
            ? `the default harness timeout (${String(effectiveTimeoutSeconds)}s)`
            : `timeout_seconds (${String(timeoutSeconds)})`;
        errors.push({
          code: 'IDLE_TIMEOUT_NOT_LESS_THAN_TIMEOUT',
          message:
            `Station '${station.id}' has idle_timeout_seconds (${String(idleTimeoutSeconds)}) >= ` +
            `${timeoutSource}: the idle bound can never fire before the wall-clock one`,
        });
      }
    }
    if (station.worker?.params !== undefined && !isMapping(station.worker.params)) {
      errors.push({
        code: 'INVALID_WORKER_PARAMS',
        message: `Station '${station.id}' worker.params must be a mapping.`,
      });
    }
    const critic = station.check?.critic;
    const isRank = station.check?.kind === 'rank';
    const modelGate = critic?.harness === undefined && !isRank;
    if (critic?.params !== undefined && (!modelGate || !isMapping(critic.params))) {
      errors.push({
        code: 'INVALID_CRITIC_PARAMS',
        message: modelGate
          ? `Station '${station.id}' check.critic.params must be a mapping.`
          : `Station '${station.id}' check.critic.params applies to a model gate critic only.`,
      });
    }
    // runRankCheck uses the model gateway default. Neither gate timeout
    // applies, even if the author also supplied a harness name.
    if (isRank) {
      for (const key of ['timeout_ms', 'timeout_seconds'] as const) {
        if (critic?.[key] === undefined) continue;
        errors.push({
          code: 'UNSUPPORTED_RANK_CRITIC_TIMEOUT',
          message: `Station '${station.id}' check.critic.${key} is unsupported for rank critics. Remove it. Rank critics use the gateway default.`,
        });
      }
      continue;
    }
    if (critic?.timeout_ms !== undefined &&
        (!isIntInRange(critic.timeout_ms, 1) || !modelGate)) {
      errors.push({
        code: 'INVALID_CRITIC_TIMEOUT_MS',
        message: `Station '${station.id}' check.critic.timeout_ms requires a positive integer and a model gate critic. Use timeout_seconds for a harness critic.`,
      });
    }
    // Same foot-gun guard for the harness critic's bound (mirrors the worker
    // timeout: 0 = "kill instantly" is rejected fail-closed at load).
    const criticTimeoutSeconds = critic?.timeout_seconds;
    if (criticTimeoutSeconds !== undefined && !isIntInRange(criticTimeoutSeconds, 1)) {
      errors.push({
        code: 'INVALID_TIMEOUT_SECONDS',
        message:
          `Station '${station.id}' has invalid check.critic.timeout_seconds ` +
          `'${String(criticTimeoutSeconds)}' — must be an integer >= 1`,
      });
    }
    // Keep the existing seconds setting exclusive to harness invocations.
    if (criticTimeoutSeconds !== undefined && critic?.harness === undefined) {
      errors.push({
        code: 'CRITIC_TIMEOUT_REQUIRES_HARNESS',
        message:
          `Station '${station.id}' sets check.critic.timeout_seconds but its critic ` +
          `declares no harness. Use check.critic.timeout_ms for a model gate critic.`,
      });
    }
  }

  // ── 7. Quorum fan-in: k is a COUNT, integer 1 <= k <= fan_out (#4) ────────
  for (const station of stations) {
    const fanIn = station.fan_in;
    if (fanIn !== undefined && typeof fanIn === 'object' && fanIn.policy === 'quorum') {
      const k = fanIn.k;
      // fan_out bounds the survivor count. Absent fan_out → unbounded upper.
      const upper = isIntInRange(station.fan_out, 1) ? (station.fan_out as number) : undefined;
      const kIsCount = isIntInRange(k, 1);
      const withinUpper = upper === undefined || (kIsCount && (k as number) <= upper);
      if (!kIsCount || !withinUpper) {
        errors.push({
          code: 'INVALID_QUORUM_K',
          message:
            `Station '${station.id}' has invalid quorum k '${String(k)}' — ` +
            `must be an integer count with 1 <= k <= fan_out` +
            (upper !== undefined ? ` (fan_out=${upper})` : ''),
        });
      }
    }
  }

  // ── 7a. Unknown bare-string fan_in values ────────────────────────────────────
  // 'all' and 'best_effort' are the only valid bare-string shorthand values.
  // An unrecognised string (e.g. a typo) silently returns undefined in buildFanIn,
  // so we fail-closed here — same pattern as INVALID_FAN_OUT.
  for (const station of stations) {
    const fanIn = station.fan_in;
    if (typeof fanIn === 'string' && fanIn !== 'all' && fanIn !== 'best_effort') {
      errors.push({
        code: 'INVALID_FAN_IN',
        message:
          `Station '${station.id}' has unknown fan_in shorthand '${fanIn}' — ` +
          `valid bare-string values are 'all' and 'best_effort'`,
      });
    }
  }

  // ── 8. Station-level depends_on must reference a known station (#13) ───────
  // Mirrors the on_reject validation: a station depending on a non-existent
  // station id is rejected rather than silently parking the card in waiting.
  for (const station of stations) {
    for (const dep of (station.depends_on ?? [])) {
      if (!stationIds.has(dep)) {
        errors.push({
          code: 'UNKNOWN_DEPENDS_ON',
          message:
            `Station '${station.id}' depends_on unknown station '${dep}' — ` +
            `it is not a defined station id`,
        });
      }
    }
  }

  // ── 8d. worker.uses composition validation (WI-555, FR-2/FR-8) ────────────
  // Unconditional — unlike the WI-351 block below, this does NOT require the
  // station to declare `next`; worker.uses is validated on every station.
  for (const station of stations) {
    const uses = station.worker?.uses;
    if (uses === undefined || uses.length === 0) continue;

    const kind = resolveStationKind(station);

    // FR-8: a deterministic station has no prompt to inject skill content into.
    if (kind === 'deterministic') {
      errors.push({
        code: 'USES_ON_NON_LLM',
        message:
          `Station '${station.id}' is kind=deterministic but declares worker.uses — ` +
          `skills are instruction content and a deterministic station has no prompt to inject them into`,
      });
      continue;
    }

    // DUPLICATE_USES — the same skill named twice in one station would double-inject.
    const seenUses = new Set<string>();
    for (const name of uses) {
      if (seenUses.has(name)) {
        errors.push({
          code: 'DUPLICATE_USES',
          message: `Station '${station.id}' declares skill '${name}' more than once in worker.uses`,
        });
      }
      seenUses.add(name);
    }

    // UNRESOLVED_USES — "config is validated, not trusted": composition treats
    // an unresolvable/typo'd skill name as a hard load error, unlike WI-554's
    // execution-surface-warning pass (which silently skips it — a warning, not
    // a composition input).
    const resolvedSkills: Array<{ name: string; skill: ParsedSkill }> = [];
    for (const name of uses) {
      const resolved = resolveSkillCached(skillCache, name, flowDir, DEFAULT_SKILLS_DIR);
      if (!resolved.ok) {
        errors.push({
          code: 'UNRESOLVED_USES',
          message:
            `Station '${station.id}' worker.uses names skill '${name}' which could not be resolved: ` +
            resolved.error.message,
        });
      } else {
        resolvedSkills.push({ name, skill: resolved.skill });
      }
    }

    // UNDECLARED_PROMPT_INPUT on skill-injected content — a skill's body or
    // references/ may itself contain '{{...}}'-looking prose that has nothing
    // to do with Conduit's template dialect (a third-party skill author
    // documenting an unrelated templating syntax, e.g. "write {{user_name}}").
    // Left unchecked, that text passes load cleanly and only surfaces as an
    // opaque runtime crash from renderPrompt()'s scope guard, once the
    // composed prompt_content reaches the real executor. Scanning it here
    // converts that into the same load-time error every other declared-input
    // mismatch already gets — "config is validated, not trusted" extends to
    // skill-injected content, not just the station's own local prompt.
    const declaredInputs = new Set(station.inputs ?? []);
    for (const { name, skill } of resolvedSkills) {
      for (const ref of extractTemplateRefs(skill.injectedContent)) {
        if (!declaredInputs.has(ref)) {
          errors.push({
            code: 'UNDECLARED_PROMPT_INPUT',
            message:
              `Station '${station.id}' worker.uses skill '${name}' content references placeholder ` +
              `'{{${ref}}}' which is not in the station's declared inputs ` +
              `([${(station.inputs ?? []).join(', ')}]) — likely unrelated syntax in the skill's own ` +
              `prose rather than a Conduit artifact reference; declare '${ref}' as a station input if intended`,
          });
        }
      }
    }

    // SKILL_CONTENT_CAP_EXCEEDED (WI-556, FR-5) — a per-station AGGREGATE cap
    // on total injected skill content (bodies + references, summed across every
    // skill in worker.uses; description does not count, matching §2.4). Default
    // 64 KiB, overridable via defaults.skill_content_max_bytes. Measured on the
    // assembled injected content (byte length, not UTF-16 code units) so an
    // eager-concat transform station can never be silently bloated.
    const capBytes =
      typeof yaml.defaults?.skill_content_max_bytes === 'number'
        ? yaml.defaults.skill_content_max_bytes
        : DEFAULT_SKILL_CONTENT_MAX_BYTES;
    const totalBytes = resolvedSkills.reduce(
      (sum, { skill }) => sum + Buffer.byteLength(skill.injectedContent, 'utf8'),
      0,
    );
    if (resolvedSkills.length > 0 && totalBytes > capBytes) {
      const perSkillBreakdown = resolvedSkills
        .map(({ name, skill }) => {
          const fileSizes = [
            `body: ${Buffer.byteLength(skill.body, 'utf8')} bytes`,
            ...skill.references.map(
              (ref) => `references/${ref.name}: ${Buffer.byteLength(ref.content, 'utf8')} bytes`,
            ),
          ];
          return `skill '${name}' (${fileSizes.join(', ')})`;
        })
        .join('; ');
      errors.push({
        code: 'SKILL_CONTENT_CAP_EXCEEDED',
        message:
          `Station '${station.id}' worker.uses injects ${totalBytes} bytes of skill content, exceeding the ` +
          `${capBytes}-byte cap (defaults.skill_content_max_bytes) — per-skill breakdown: ${perSkillBreakdown}`,
      });
    }
  }

  // ── WI-393: branching topology routing targets ────────────────────────────
  // Only fires when the field is present (linear flows declare none; the new
  // validations must NOT fire on absent fields).
  //   child_entry   → must name a known station id
  //   resume_at     → must name a known station id OR a terminal lane
  //   child_terminal → must name a terminal lane (a station id is rejected)
  for (const station of stations) {
    if (station.child_entry !== undefined && !stationIds.has(station.child_entry)) {
      errors.push({
        code: 'UNKNOWN_CHILD_ENTRY',
        message:
          `Station '${station.id}' child_entry '${station.child_entry}' is not a known station id`,
      });
    }

    if (
      station.resume_at !== undefined &&
      !stationIds.has(station.resume_at) &&
      !terminalLanes.has(station.resume_at)
    ) {
      errors.push({
        code: 'UNKNOWN_RESUME_AT',
        message:
          `Station '${station.id}' resume_at '${station.resume_at}' is neither a known station id nor a terminal lane`,
      });
    }

    if (station.child_terminal !== undefined && !terminalLanes.has(station.child_terminal)) {
      errors.push({
        code: 'INVALID_CHILD_TERMINAL',
        message:
          `Station '${station.id}' child_terminal '${station.child_terminal}' is not a terminal lane — must name a terminal lane, not a station id`,
      });
    }
  }

  // ── 8a. defaults.cap_policy / defaults.on_dep_scrap — legal value check ───
  // Only the two documented string values are accepted for each field.  A typo
  // (e.g. `cap_policy: scrapp`) is rejected at load so the executor never sees
  // an unrecognised policy string.
  const LEGAL_CAP_POLICIES = ['scrap', 'proceed_with_findings'] as const;
  const LEGAL_ON_DEP_SCRAP = ['scrap', 'hold'] as const;

  const rawCapPolicy = yaml.defaults?.cap_policy;
  if (rawCapPolicy !== undefined && !(LEGAL_CAP_POLICIES as readonly string[]).includes(rawCapPolicy)) {
    errors.push({
      code: 'INVALID_CAP_POLICY',
      message:
        `defaults.cap_policy '${rawCapPolicy}' is not a valid cap policy — ` +
        `must be one of: ${LEGAL_CAP_POLICIES.join(', ')}`,
    });
  }

  const rawOnDepScrap = yaml.defaults?.on_dep_scrap;
  if (rawOnDepScrap !== undefined && !(LEGAL_ON_DEP_SCRAP as readonly string[]).includes(rawOnDepScrap)) {
    errors.push({
      code: 'INVALID_ON_DEP_SCRAP',
      message:
        `defaults.on_dep_scrap '${rawOnDepScrap}' is not a valid dep-scrap policy — ` +
        `must be one of: ${LEGAL_ON_DEP_SCRAP.join(', ')}`,
    });
  }

  // ── 8a-ext. defaults.concurrency — integer >= 1 ───────────────────────────
  const rawConcurrency = yaml.defaults?.concurrency;
  if (rawConcurrency !== undefined && !isIntInRange(rawConcurrency, 1)) {
    errors.push({
      code: 'INVALID_CONCURRENCY',
      message:
        `defaults.concurrency '${String(rawConcurrency)}' is invalid — ` +
        `must be an integer >= 1`,
    });
  }

  // ── 8a-ext2. defaults.skill_content_max_bytes — integer >= 1 (WI-556) ────
  const rawSkillContentMaxBytes = yaml.defaults?.skill_content_max_bytes;
  if (rawSkillContentMaxBytes !== undefined && !isIntInRange(rawSkillContentMaxBytes, 1)) {
    errors.push({
      code: 'INVALID_SKILL_CONTENT_MAX_BYTES',
      message:
        `defaults.skill_content_max_bytes '${String(rawSkillContentMaxBytes)}' is invalid — ` +
        `must be an integer >= 1`,
    });
  }

  // ── 8a-ext3. defaults.workspace — legal value check (the original ingress-attribution work step 2) ───
  const LEGAL_WORKSPACE = ['per_run', 'shared'] as const;
  const rawWorkspace = yaml.defaults?.workspace;
  if (
    rawWorkspace !== undefined &&
    !(LEGAL_WORKSPACE as readonly unknown[]).includes(rawWorkspace)
  ) {
    errors.push({
      code: 'INVALID_WORKSPACE',
      message:
        `defaults.workspace '${String(rawWorkspace)}' is not a valid workspace mode — ` +
        `must be one of: ${LEGAL_WORKSPACE.join(', ')}`,
    });
  }

  if (yaml.retention !== undefined) errors.push(...validateRetention(yaml));

  // ── 8b. prerequisites — fail-closed type check ───────────────────────────────
  // A present `prerequisites` must be an array of strings. Any other shape
  // (bare string, number, mapping) is rejected at load so the executor and
  // build tooling never receive a silently coerced value.  Every entry is
  // checked so a valid leading string cannot mask a later non-string.
  const rawPrerequisites = yaml.prerequisites;
  if (rawPrerequisites !== undefined) {
    if (!Array.isArray(rawPrerequisites)) {
      errors.push({
        code: 'INVALID_PREREQUISITES',
        message:
          `'prerequisites' must be an array of strings, got ${JSON.stringify(rawPrerequisites)}`,
      });
    } else {
      // Each entry is interpolated into `RUN apt-get install -y <entry>` in the
      // generated Dockerfile (conduit build), so an entry carrying shell
      // metacharacters, whitespace, a leading dash (apt option injection), or an
      // empty value is a command-injection vector. Fail closed: every entry must
      // be a plausible Debian package name — starts with [a-z0-9], then only
      // [a-z0-9 + . _ : -] (none of which are shell metacharacters). Mirrors the
      // INVALID_CAP_POLICY fail-closed pattern; rejected at load so the build
      // tooling never renders a hostile value.
      const SAFE_PACKAGE_NAME = /^[a-z0-9][a-z0-9+._:-]*$/;
      for (const entry of rawPrerequisites) {
        if (typeof entry !== 'string') {
          errors.push({
            code: 'INVALID_PREREQUISITES',
            message:
              `'prerequisites' entries must be strings — found non-string entry: ${JSON.stringify(entry)}`,
          });
        } else if (!SAFE_PACKAGE_NAME.test(entry)) {
          errors.push({
            code: 'INVALID_PREREQUISITES',
            message:
              `'prerequisites' entries must be valid package names matching ${SAFE_PACKAGE_NAME} ` +
              `(no shell metacharacters, spaces, leading dash, or empty values) — found: ${JSON.stringify(entry)}`,
          });
        }
      }
    }
  }

  // ── 8c. Rank station no_selection_policy — fail-closed value check ─────────
  // Mirrors INVALID_ON_TIMEOUT: an unrecognised no_selection_policy is rejected
  // at load rather than silently coerced to 'scrap'. Absent is legal (defaults
  // to 'scrap' in buildStationConfig); only a present-but-unknown value errors.
  for (const station of stations) {
    const noSelectionPolicy = station.check?.no_selection_policy;
    if (
      noSelectionPolicy !== undefined &&
      !(VALID_NO_SELECTION_POLICY as readonly string[]).includes(noSelectionPolicy)
    ) {
      errors.push({
        code: 'INVALID_NO_SELECTION_POLICY',
        message:
          `Station '${station.id}' has an invalid no_selection_policy ` +
          `'${noSelectionPolicy}' — must be one of: ${VALID_NO_SELECTION_POLICY.join(', ')}`,
      });
    }
  }

  // ── 8d. Rank station candidate source — the original HITL reply-and-resume work, fail-closed ─────────────
  // A rank check has exactly ONE candidate source: a critic block OR a
  // flow-computed `candidates_from` artifact. Both is ambiguous (whose ranking
  // wins?); the HITL work surfaces on a non-rank check are configuration noise that
  // must not silently no-op.
  for (const station of stations) {
    const chk = station.check;
    if (chk === undefined) continue;
    if (!isMapping(chk)) {
      errors.push({
        code: 'INVALID_CHECK',
        message: `station '${station.id}' check must be a mapping. Remove the key to run without a quality check.`,
      });
      continue;
    }
    validateCheck(station.id, chk, errors);

    if (chk.kind === 'rank') {
      if (chk.critic !== undefined && chk.candidates_from !== undefined) {
        errors.push({
          code: 'RANK_CANDIDATES_AND_CRITIC',
          message:
            `Station '${station.id}' declares BOTH check.critic and ` +
            `check.candidates_from — a rank station has exactly one candidate ` +
            `source (the original HITL reply-and-resume work)`,
        });
      }
      if (
        chk.candidates_from !== undefined &&
        (typeof chk.candidates_from !== 'string' || chk.candidates_from.trim().length === 0)
      ) {
        errors.push({
          code: 'INVALID_RANK_CANDIDATES_FROM',
          message:
            `Station '${station.id}' check.candidates_from must be a non-empty ` +
            `artifact path string`,
        });
      }
      if (chk.ask_template !== undefined) {
        if (typeof chk.ask_template !== 'string' || chk.ask_template.trim().length === 0) {
          errors.push({
            code: 'INVALID_RANK_ASK_TEMPLATE',
            message: `Station '${station.id}' check.ask_template must be a non-empty path string`,
          });
        } else {
          const resolvedAskPath = join(flowDir, chk.ask_template);
          if (!existsSync(resolvedAskPath)) {
            errors.push({
              code: 'RANK_ASK_TEMPLATE_NOT_FOUND',
              message:
                `Station '${station.id}' check.ask_template '${chk.ask_template}' ` +
                `does not exist on disk at '${resolvedAskPath}'`,
            });
          } else {
            // Same scope rule as a worker prompt: the ask may reference only
            // the station's declared inputs — reject undeclared placeholders
            // at load, not at ask time in front of a waiting human.
            const askTemplate = readFileSync(resolvedAskPath, 'utf-8');
            const askRefs = extractTemplateRefs(askTemplate);
            const declared = new Set(station.inputs ?? []);
            for (const ref of askRefs) {
              if (!declared.has(ref)) {
                errors.push({
                  code: 'RANK_ASK_UNDECLARED_INPUT',
                  message:
                    `Station '${station.id}' check.ask_template references artifact ` +
                    `'${ref}' which is not in the station's declared inputs ` +
                    `([${(station.inputs ?? []).join(', ')}])`,
                });
              }
            }
          }
        }
      }
      if (chk.ask_attach !== undefined) {
        const attach = chk.ask_attach;
        const entriesValid =
          Array.isArray(attach) &&
          attach.length > 0 &&
          attach.every((f) => typeof f === 'string' && f.trim().length > 0);
        if (!entriesValid) {
          errors.push({
            code: 'INVALID_RANK_ASK_ATTACH',
            message:
              `Station '${station.id}' check.ask_attach must be a non-empty ` +
              `list of file path strings`,
          });
        }
      }
      if (
        chk.selection_out !== undefined &&
        (typeof chk.selection_out !== 'string' || chk.selection_out.trim().length === 0)
      ) {
        errors.push({
          code: 'INVALID_RANK_SELECTION_OUT',
          message:
            `Station '${station.id}' check.selection_out must be a non-empty ` +
            `artifact path string`,
        });
      }
    } else {
      // HITL work keys on a non-rank check: reject rather than silently ignore.
      for (const key of ['candidates_from', 'ask_template', 'ask_attach', 'selection_out'] as const) {
        if (chk[key] !== undefined) {
          errors.push({
            code: 'RANK_SURFACE_ON_NON_RANK_CHECK',
            message:
              `Station '${station.id}' declares check.${key} but check.kind is ` +
              `'${chk.kind ?? 'gate'}' — ${key} is a rank-station surface (the original HITL reply-and-resume work)`,
          });
        }
      }
    }
  }

  // ── WI-351: real-run config surface (only for stations with `next` declared) ──
  //
  // Stations without a `next` field are not yet wired into the declared topology
  // and therefore skip these validations (preserves pre-WI-351 fixture compatibility).
  const bashAllowList = commandAllowlist(yaml);
  if (bashAllowList !== yaml.security?.bash?.allow) {
    errors.push({ code: 'INVALID_BASH_ALLOW', message: 'security.bash.allow must be a list of commands' });
  }

  // 15a. Every declared output schema, whatever the station's kind or `next`.
  for (const station of stations) {
    const fields: unknown = station.worker?.output_schema?.fields;
    if (fields === undefined) continue;
    for (const problem of outputSchemaProblems(fields)) {
      errors.push({ code: 'INVALID_OUTPUT_SCHEMA', message: `station '${station.id}' output_schema ${problem}` });
    }
  }

  // 11a. Runs for every deterministic station, with or without `next`: the
  // spawn check refuses the same command on both.
  for (const station of stations) {
    if (resolveStationKind(station) === 'deterministic') {
      errors.push(...validateCommandArgs(`station '${station.id}'`, station.worker?.command, station.worker?.args));
    }
  }

  for (const station of stations) {
    if (station.next === undefined) continue;

    // 9. UNKNOWN_NEXT_TARGET ─────────────────────────────────────────────────
    const allLanes = new Set([...stationIds, ...(yaml.terminal_lanes ?? [])]);
    if (!allLanes.has(station.next)) {
      errors.push({
        code: 'UNKNOWN_NEXT_TARGET',
        message:
          `Station '${station.id}' declares next '${station.next}' which is ` +
          `neither a known station id nor a terminal lane`,
      });
    }

    const kind = resolveStationKind(station);

    if (kind === 'deterministic') {
      const command = station.worker?.command;

      // 10. MISSING_DETERMINISTIC_COMMAND ──────────────────────────────────
      if (!command) {
        errors.push({
          code: 'MISSING_DETERMINISTIC_COMMAND',
          message:
            `Station '${station.id}' is kind=deterministic but has no worker.command ` +
            `(required before any spawn)`,
        });
      } else if (
        bashAllowList !== undefined &&
        !bashAllowList.includes(command) &&
        // Allowlisting a command that 11a refuses would not make it run.
        validateCommandArgs('', command).length === 0
      ) {
        // 11. COMMAND_NOT_ALLOWLISTED ────────────────────────────────────────
        errors.push({
          code: 'COMMAND_NOT_ALLOWLISTED',
          message:
            `Station '${station.id}' command '${command}' is not in security.bash.allow ` +
            `(required before any spawn)`,
        });
      }
    } else if (kind === 'subflow') {
      // The original multi-flow engine work: a subflow station's "worker" is a child flow, not a model —
      // no prompt/schema surface applies. Its own requirement (worker.flow,
      // resolvable, acyclic, depth-capped) is validated transitively by
      // validateSubflowReferences in loadFlow.
    } else {
      // Model station (transform / agentic)
      // WI-398: rank stations have no worker prompt — the critic is rankCheck, not
      // a worker. Skip the MISSING_PROMPT_TEMPLATE check for rank stations.
      if (station.check?.kind === 'rank') {
        // Rank check-only station: no worker prompt required. Skip validations
        // 12–16 (all worker-prompt checks) so a rank station with `next` doesn't
        // trigger MISSING_PROMPT_TEMPLATE (the rank critic is a separate concern).
      } else {
      const promptFile = station.worker?.prompt_file;

      // 12. MISSING_PROMPT_TEMPLATE ────────────────────────────────────────
      if (!promptFile) {
        errors.push({
          code: 'MISSING_PROMPT_TEMPLATE',
          message: `Station '${station.id}' is kind=${kind} but has no worker.prompt_file`,
        });
      } else {
        const resolvedPromptPath = join(flowDir, promptFile);

        // 14. Prompt file must exist on disk at load time ─────────────────
        if (!existsSync(resolvedPromptPath)) {
          errors.push({
            code: 'PROMPT_FILE_NOT_FOUND',
            message:
              `Station '${station.id}' worker.prompt_file '${promptFile}' does not exist ` +
              `on disk at '${resolvedPromptPath}'`,
          });
        } else {
          // 16. UNDECLARED_PROMPT_INPUT (worker scope = station inputs only) ─
          const template = readFileSync(resolvedPromptPath, 'utf-8');
          const refs = extractTemplateRefs(template);
          const declaredInputs = new Set(station.inputs ?? []);
          for (const ref of refs) {
            if (!declaredInputs.has(ref)) {
              errors.push({
                code: 'UNDECLARED_PROMPT_INPUT',
                message:
                  `Station '${station.id}' worker prompt_file references artifact '${ref}' ` +
                  `which is not in the station's declared inputs ` +
                  `([${(station.inputs ?? []).join(', ')}])`,
              });
            }
          }

          // NFR-6: FEEDBACK_WITHOUT_BACK_EDGE ──────────────────────────────────
          // The 'feedback' input is synthetic — it can ONLY be supplied when a
          // back-edge (check.on_reject) routes a rejected card back to this
          // station. A maker that declares {{feedback}} but is never reachable
          // via a back-edge will always see feedback as absent; that is a config
          // error caught here, not silently at runtime.
          //
          // 'feedback' is the reserved synthetic input name (see render.ts
          // FEEDBACK_INPUT / WI-379). Self-loops (on_reject: self → self) count
          // as a valid back-edge and are accepted (dogfood / ideate shape).
          if (refs.has(FEEDBACK_INPUT) && !backEdgeTargets.has(station.id)) {
            errors.push({
              code: 'FEEDBACK_WITHOUT_BACK_EDGE',
              message:
                `Station '${station.id}' prompt template references the feedback input ` +
                `but station '${station.id}' is not a back-edge target ` +
                `(no check.on_reject points to it) — ` +
                `the feedback input can never be supplied`,
            });
          }
        }
      }

      // 13. MISSING_PROMPT_VERSION ─────────────────────────────────────────
      if (!station.worker?.prompt_version) {
        errors.push({
          code: 'MISSING_PROMPT_VERSION',
          message: `Station '${station.id}' is kind=${kind} but has no worker.prompt_version`,
        });
      }

      // 15. MISSING_OUTPUT_SCHEMA ──────────────────────────────────────────
      if (!station.worker?.output_schema) {
        errors.push({
          code: 'MISSING_OUTPUT_SCHEMA',
          message: `Station '${station.id}' is kind=${kind} but has no worker.output_schema`,
        });
      }
      } // end of !rank-station else block
    }

    // Gate-critic prompt validation (station's check.critic.prompt_file) ────
    const criticPromptFile = station.check?.critic?.prompt_file;
    if (typeof criticPromptFile === 'string' && criticPromptFile.trim()) {
      const resolvedCriticPath = join(flowDir, criticPromptFile);

      if (!existsSync(resolvedCriticPath)) {
        errors.push({
          code: 'PROMPT_FILE_NOT_FOUND',
          message:
            `Station '${station.id}' gate-critic prompt_file '${criticPromptFile}' does not ` +
            `exist on disk at '${resolvedCriticPath}'`,
        });
      } else {
        // 16. UNDECLARED_PROMPT_INPUT (critic scope = station inputs + outputs) ─
        const template = readFileSync(resolvedCriticPath, 'utf-8');
        const refs = extractTemplateRefs(template);
        const criticScope = new Set([...(station.inputs ?? []), ...(station.outputs ?? [])]);
        for (const ref of refs) {
          if (!criticScope.has(ref)) {
            errors.push({
              code: 'UNDECLARED_PROMPT_INPUT',
              message:
                `Station '${station.id}' gate-critic prompt_file references artifact '${ref}' ` +
                `which is not in the station's declared inputs+outputs`,
            });
          }
        }
      }
    }
  }

  // ── WI-563: harness station validation ───────────────────────────────────
  // Review #3: runs unconditionally for EVERY kind:harness station, regardless
  // of whether the station declares `next` (load-time config validation, like
  // the image_inputs block below). Previously this lived inside the
  // `next !== undefined` loop above, so a harness station without `next`
  // skipped fail-closed load validation and instead escalated to hold at
  // first dispatch — inconsistent with the fail-closed-at-load contract.
  for (const station of stations) {
    if (resolveStationKind(station) !== 'harness') continue;

    // Review #5: a harness maker's typed result is read from its FIRST
    // declared outputs entry (the executor's `stationConfig.outputs[0]`).
    // With no outputs entry the payload can never be read, so every attempt
    // scraps under a misleading 'harness-output-unparseable … (none declared)'
    // reason — reject the config at load instead.
    if ((station.outputs ?? []).length === 0) {
      errors.push({
        code: 'HARNESS_MISSING_OUTPUTS',
        message:
          `Station '${station.id}' is kind=harness but declares no outputs — ` +
          `a harness station must declare at least one outputs entry (the file ` +
          `it writes its typed result to)`,
      });
    }

    // Adapter + tools-expressibility validation: only judged against an
    // injected registry (WI-560) — callers that don't pass one skip these
    // checks (loadFlow's registry param is optional).
    if (harnessRegistry === undefined) continue;

    const adapterName = station.worker?.harness;
    if (adapterName === undefined) {
      errors.push({
        code: 'UNKNOWN_HARNESS_ADAPTER',
        message: `Station '${station.id}' is kind=harness but declares no worker.harness adapter name`,
      });
    } else {
      const resolved = harnessRegistry.resolve(adapterName);
      if (!resolved.ok) {
        // resolved.error already names the requested adapter (WI-560 registry contract).
        errors.push({
          code: 'UNKNOWN_HARNESS_ADAPTER',
          message: `Station '${station.id}': ${resolved.error}`,
        });
      } else {
        const tools = station.worker?.tools ?? [];
        const waived = station.worker?.unrestricted_tools === true;
        // The original per-list tool-expression work: judged per-list (adapterCanExpressTools) — an adapter whose
        // containment is a capability lattice (codex-exec sandbox envelopes)
        // expresses SOME lists; boolean-only adapters keep today's behavior.
        if (tools.length > 0 && !adapterCanExpressTools(resolved.adapter, tools) && !waived) {
          errors.push({
            code: 'HARNESS_TOOLS_UNEXPRESSIBLE',
            message:
              `Station '${station.id}' declares a tools allowlist that adapter ` +
              `'${resolved.adapter.name}' cannot narrow/express — ` +
              `set unrestricted_tools: true to waive this check`,
          });
        }
        // Issue #21: a per-call gating adapter denies every tool the station does not list, so an
        // empty list (which is also how the waiver reaches the gate) leaves it unable to do anything,
        // including writing its own outputs[0]. Reject that at load rather than at first dispatch.
        if (resolved.adapter.canGatePerCall === true && (waived || tools.length === 0)) {
          errors.push({
            code: 'HARNESS_GATED_ADAPTER_NEEDS_TOOLS',
            message:
              tools.length === 0
                ? `Station '${station.id}' uses adapter '${resolved.adapter.name}', which gates every tool ` +
                  `call against the station's tools list and denies any tool not listed, so ` +
                  `${waived ? 'unrestricted_tools: true has no effect and ' : ''}a station with no tools list ` +
                  `can do nothing. List the tools it needs (at least Write, for its output file)`
                : `Station '${station.id}' uses adapter '${resolved.adapter.name}', which gates every tool ` +
                  `call against the station's tools list, so unrestricted_tools: true has no effect there and ` +
                  `the tools list alone governs. Remove unrestricted_tools and keep the tools the station needs, ` +
                  `or use an adapter that does not gate per call`,
          });
        }
      }
    }
  }

  for (const station of stations) {
    const worker = station.worker;
    if (worker?.service === undefined) continue;
    const registry = harnessRegistry ?? options?.explainHarnessRegistry;
    const resolved = registry?.resolve('agent-sdk');
    const adapter = resolved?.ok ? resolved.adapter : undefined;
    if (resolveStationKind(station) !== 'harness' || worker.harness !== 'agent-sdk' ||
        typeof worker.service !== 'string' || !SERVICE_NAME.test(worker.service) || worker.session !== undefined ||
        (registry && (!adapter?.serviceLogin?.(worker.service) ||
          adapter.serviceLogin(worker.service) !== (worker.run_as ?? adapter.runAs)))) {
      errors.push({
        code: 'INVALID_HARNESS_SERVICE',
        message: `Station '${station.id}' requires a named worker.service configured for the effective agent-sdk run_as login and no keyed session`,
      });
    }
  }

  // ── Issue #181: worker.run_as ──
  // Only a harness adapter switches users, so a run_as anywhere else would be
  // ignored and is rejected. The login itself is looked up at dispatch and by
  // `conduit doctor`, where the deployment is: a flow can be loaded on a host
  // without that user.
  for (const station of stations) {
    const runAs = station.worker?.run_as;
    if (runAs === undefined) continue;
    if (typeof runAs !== 'string' || !RUN_AS_NAME_RE.test(runAs)) {
      errors.push({
        code: 'INVALID_RUN_AS',
        message: `Station '${station.id}' has invalid worker.run_as '${String(runAs)}': must be a login name`,
      });
      continue;
    }
    if (resolveStationKind(station) !== 'harness') {
      errors.push({
        code: 'RUN_AS_REQUIRES_HARNESS',
        message:
          `Station '${station.id}' sets worker.run_as but is not a harness station. Only a harness ` +
          `adapter runs its child as another user; remove it or set worker.kind: harness`,
      });
      continue;
    }
    const adapterName = station.worker?.harness;
    const registry = harnessRegistry ?? options?.explainHarnessRegistry;
    if (registry === undefined || adapterName === undefined) continue;
    const resolved = registry.resolve(adapterName);
    if (resolved.ok && resolved.adapter.canRunAs !== true) {
      errors.push({
        code: 'HARNESS_ADAPTER_CANNOT_RUN_AS',
        message:
          `Station '${station.id}' sets worker.run_as, and adapter '${resolved.adapter.name}' cannot run ` +
          `its child as another user`,
      });
    }
  }

  // ── Issue #191: worker.switch_caps ──
  // The kernel lowers CAP_SETUID and CAP_SETGID for every child; `keep` names
  // the one deterministic station started with them. On any other kind the
  // key would be ignored (a harness child switches through run_as, a rank
  // station's command never runs), and the capabilities are Linux's, so each
  // of those is rejected by station name.
  for (const station of stations) {
    const keep = station.worker?.switch_caps;
    if (keep === undefined) continue;
    if (keep !== SWITCH_CAPS_KEEP) {
      errors.push({
        code: 'INVALID_SWITCH_CAPS',
        message: `Station '${station.id}' has invalid worker.switch_caps '${String(keep)}': the only value is keep`,
      });
      continue;
    }
    const kind = resolveStationKind(station);
    if (kind !== 'deterministic' || station.check?.kind === 'rank') {
      errors.push({
        code: 'SWITCH_CAPS_REQUIRES_DETERMINISTIC',
        message:
          `Station '${station.id}' sets worker.switch_caps but is a ${station.check?.kind === 'rank' ? 'rank' : String(kind ?? station.worker?.kind)} ` +
          `station. Only a deterministic station that runs its command can keep the switch capabilities; ` +
          `a harness child switches users with worker.run_as`,
      });
      continue;
    }
    const platform = options?.platform ?? process.platform;
    if (platform !== 'linux') {
      errors.push({
        code: 'SWITCH_CAPS_REQUIRES_LINUX',
        message: `Station '${station.id}' sets worker.switch_caps, which needs Linux capabilities (platform ${platform})`,
      });
    }
  }

  // ── Issue #230: worker.host_lock ──
  for (const station of stations) {
    if (station.worker?.host_lock !== undefined) errors.push(...validateHostLock(station));
  }

  // ── Issue #28: named-agent validation (worker.agent, check.critic.agent) ──
  // An agent only means something to a harness adapter that passes it on
  // (`--agent`), so it is rejected anywhere it would be dropped. With a
  // registry injected, the adapter must also be able to locate the agent's
  // definition file, which the executor hashes into the binding stamp; the
  // executor repeats that resolution at dispatch, since plugin dirs are engine
  // config and their files can change after load.
  // Explain can check whether an unregistered adapter supports named agents,
  // but its plugin directories are only available after registration.
  const shouldResolveAgent = (adapter: HarnessAdapter): boolean =>
    options?.explainHarnessRegistry === undefined ||
    adapter.resolveAgentDefinition === undefined ||
    options.harnessRegistry?.resolve(adapter.name).ok === true;

  for (const station of stations) {
    const agent = station.worker?.agent;
    if (agent !== undefined) {
      const kind = resolveStationKind(station);
      if (typeof agent !== 'string' || agent.trim() === '') {
        errors.push({
          code: 'INVALID_HARNESS_AGENT',
          message: `Station '${station.id}' has invalid worker.agent '${String(agent)}': must be a non-empty string`,
        });
      } else if (kind !== 'harness') {
        errors.push({
          code: 'INVALID_HARNESS_AGENT',
          message:
            `Station '${station.id}' sets worker.agent but is kind=${String(kind)}; only a kind: harness ` +
            `station passes an agent to its adapter`,
        });
      } else if (harnessRegistry !== undefined && station.worker?.harness !== undefined) {
        const resolved = harnessRegistry.resolve(station.worker.harness);
        if (resolved.ok && shouldResolveAgent(resolved.adapter)) {
          const definition = resolveHarnessAgent(resolved.adapter, agent);
          if (!definition.ok) {
            errors.push({ code: 'UNRESOLVED_HARNESS_AGENT', message: `Station '${station.id}': ${definition.error}` });
          }
        }
      }
    }

    const critic = station.check?.critic;
    const criticAgent = critic?.agent;
    if (criticAgent === undefined) continue;
    if (typeof criticAgent !== 'string' || criticAgent.trim() === '') {
      errors.push({
        code: 'INVALID_HARNESS_AGENT',
        message: `Station '${station.id}' has invalid check.critic.agent '${String(criticAgent)}': must be a non-empty string`,
      });
    } else if (critic?.harness === undefined || station.check?.kind === 'rank') {
      errors.push({
        code: 'INVALID_HARNESS_AGENT',
        message:
          `Station '${station.id}' sets check.critic.agent but its critic is not a harness gate critic; ` +
          `only a check.critic.harness gate critic passes an agent to its adapter`,
      });
    } else if (harnessRegistry !== undefined) {
      const resolved = harnessRegistry.resolve(critic.harness);
      if (resolved.ok && shouldResolveAgent(resolved.adapter)) {
        const definition = resolveHarnessAgent(resolved.adapter, criticAgent);
        if (!definition.ok) {
          errors.push({
            code: 'UNRESOLVED_HARNESS_AGENT',
            message: `Station '${station.id}' gate critic: ${definition.error}`,
          });
        }
      }
    }
  }

  // ── WI-595: harness CRITIC tools-expressibility validation ──────────────
  // Mirrors the maker's HARNESS_TOOLS_UNEXPRESSIBLE guard above: a gate
  // critic's declared tools allowlist is threaded into its harness
  // invocation (quality/gate.ts), so an adapter that cannot restrict/narrow
  // tools must fail this at LOAD, never silently receive an unrestricted
  // invocation at runtime. Unlike the maker, the critic's harness NAME is
  // resolved lazily at dispatch (gate-rework.ts) rather than validated here
  // for UNKNOWN_HARNESS_ADAPTER (WI-590) — this check only fires when the
  // name IS resolvable, layering on top without changing that boundary.
  //
  // DELIBERATE ASYMMETRY (decided, not an omission): unlike the maker's
  // check, this one has NO `unrestricted_tools`-style waiver. The maker's
  // waiver is a flow-author escape hatch for a WORK station; a harness
  // critic IS the quality gate itself — its verdict must be produced under
  // known containment. "Can't express tool restriction" + "run unrestricted
  // anyway" would hand an adversarial critic arbitrary tools on an adapter
  // that cannot constrain them. Fail-closed at load (operator picks a
  // tool-restricting adapter for critics, e.g. claude-headless) is the
  // correct posture. A concrete need for a critic waiver is a future PRD
  // decision, not something to add speculatively here.
  //
  // RULING (RetroLearning row 16, operator-ruled): a harness gate critic MUST
  // declare a NON-EMPTY criticTools allowlist — an omitted/empty list is a
  // LOAD-TIME error (HARNESS_CRITIC_TOOLS_REQUIRED), never a silently-
  // unrestricted critic. Rationale: the critic IS the quality gate itself, so
  // its verdict must be produced under KNOWN containment. The explicit-waiver
  // path was already ruled out (no unrestricted_tools waiver for critics — see
  // the DELIBERATE ASYMMETRY note above), so the omission path must not grant
  // what the waiver path forbids. Consequence (intentional): harness critics
  // require an adapter that can express the declared list — per-tool-name
  // (claude-headless) or, since the original per-list tool-expression work, a capability-lattice adapter whose
  // OS sandbox envelope matches the list exactly (codex-exec via
  // planCodexSandbox). Lists no envelope matches still fail with
  // HARNESS_TOOLS_UNEXPRESSIBLE below.
  if (harnessRegistry !== undefined) {
    for (const station of stations) {
      const criticHarnessName = station.check?.critic?.harness;
      if (criticHarnessName === undefined) continue;
      const criticTools = station.check?.critic?.tools ?? [];

      if (criticTools.length === 0) {
        errors.push({
          code: 'HARNESS_CRITIC_TOOLS_REQUIRED',
          message:
            `Station '${station.id}' configures a gate critic via harness adapter ` +
            `'${criticHarnessName}' but declares no criticTools — a harness critic ` +
            `must declare an explicit, non-empty tool allowlist so its verdict is ` +
            `produced under known containment (there is no unrestricted-tools waiver ` +
            `for critics; pick a canRestrictTools adapter such as claude-headless)`,
        });
        continue;
      }

      const resolved = harnessRegistry.resolve(criticHarnessName);
      if (!resolved.ok) continue; // unresolvable name: a runtime concern for critics (WI-590), not re-validated here

      // The original per-list tool-expression work: per-list judgment. The critic containment guarantee is
      // unchanged — the verdict is still produced under KNOWN containment;
      // for a lattice adapter that containment is an OS-enforced sandbox
      // envelope matching the declared list's capability classes exactly.
      if (!adapterCanExpressTools(resolved.adapter, criticTools)) {
        errors.push({
          code: 'HARNESS_TOOLS_UNEXPRESSIBLE',
          message:
            `Station '${station.id}' declares a gate-critic tools allowlist that adapter ` +
            `'${resolved.adapter.name}' cannot narrow/express`,
        });
      }
    }
  }

  // ── WI-414: image_inputs validation (AC1, AC3, AC4) ─────────────────────
  // Runs unconditionally for every station that declares image_inputs, regardless
  // of whether the station has a `next` field (load-time config validation, not
  // a real-run surface check). Capability is NOT checked here (Resolved Q1).
  for (const station of stations) {
    const rawImageInputs = station.image_inputs;
    if (rawImageInputs === undefined) continue;

    // Fail-closed: image_inputs are consumed ONLY by the transform worker
    // (executeTransformStation attaches them to the model call). A station with
    // no worker block (check-only / gate critic) or a non-transform worker
    // (deterministic = no model call; agentic image attach is not wired yet)
    // would silently drop a declared image — a config foot-gun. Reject it at
    // load so the author sees the gap instead of debugging missing images.
    // (An invalid worker.kind resolves to null and is reported separately, so
    // we skip the unsupported-station error in that case to avoid piling on.)
    const resolvedKind = resolveStationKind(station);
    const consumesImages = station.worker !== undefined && resolvedKind === 'transform';
    if (!consumesImages && resolvedKind !== null) {
      const where =
        station.worker === undefined
          ? 'is a check-only station (no worker)'
          : `is kind=${resolvedKind}`;
      errors.push({
        code: 'UNSUPPORTED_IMAGE_INPUTS_ON_STATION',
        message:
          `Station '${station.id}' declares image_inputs but ${where} — ` +
          `image inputs are only consumed by a transform worker and would be ` +
          `silently dropped here; remove image_inputs or change the station to a transform worker`,
      });
      continue;
    }

    // Guard: image_inputs MUST be a list when present. Any non-array value —
    // including scalar null (`image_inputs: null` in YAML) and empty
    // `image_inputs:` (also parses to null) — is a malformed declaration.
    // This guard MUST precede the for...of loop: iterating over null throws
    // TypeError, breaking the {ok, errors} contract of loadFlow.
    if (!Array.isArray(rawImageInputs)) {
      errors.push({
        code: 'INVALID_IMAGE_INPUTS',
        message:
          `Station '${station.id}' image_inputs must be a list — ` +
          `got a non-list value; omit the key entirely when no image inputs are declared`,
      });
      continue;
    }

    // AC1: each entry must be a non-null object carrying a `path` string.
    // Reject bare strings, null, numbers, and objects missing a string `path`.
    let allEntriesValid = true;
    for (const entry of rawImageInputs) {
      const isValidEntry =
        entry !== null &&
        typeof entry === 'object' &&
        typeof entry.path === 'string';

      if (!isValidEntry) {
        errors.push({
          code: 'INVALID_IMAGE_INPUT_ENTRY',
          message:
            `Station '${station.id}' has an invalid image_inputs entry — ` +
            `each entry must be an object carrying a 'path' string ` +
            `(got: ${JSON.stringify(entry)})`,
        });
        allEntriesValid = false;
      }
    }

    // AC3: bounded list — count must not exceed the per-call maximum.
    if (rawImageInputs.length > MAX_IMAGE_INPUTS_PER_CALL) {
      errors.push({
        code: 'TOO_MANY_IMAGE_INPUTS',
        message:
          `Station '${station.id}' declares ${rawImageInputs.length} image inputs, ` +
          `which exceeds the per-call maximum of ${MAX_IMAGE_INPUTS_PER_CALL}`,
      });
    }

    // AC4: image path must not collide with a declared text input name.
    // Only check entries that passed AC1 (have a valid string path) to avoid
    // producing spurious collision errors for already-rejected entries.
    if (allEntriesValid) {
      const textInputNames = new Set(station.inputs ?? []);
      const seenPaths = new Set<string>();
      for (const entry of rawImageInputs) {
        const path = (entry as { path: string }).path;
        if (textInputNames.has(path)) {
          errors.push({
            code: 'IMAGE_INPUT_PATH_COLLISION',
            message:
              `Station '${station.id}' image input path '${path}' collides with ` +
              `a declared text input name — image inputs and text inputs must be distinct`,
          });
        }
        // A path listed twice would be loaded, hashed (double stamp
        // contribution), and uploaded twice — almost certainly a config typo.
        if (seenPaths.has(path)) {
          errors.push({
            code: 'DUPLICATE_IMAGE_INPUT',
            message:
              `Station '${station.id}' declares image input path '${path}' more than once — ` +
              `each image input path must be unique within a station`,
          });
        }
        seenPaths.add(path);
      }
    }
  }

  // ── WI-596: deliver block validation (AC2, AC5, FR-13) ───────────────────
  // A `deliver` block must name at least one file, and the flow must declare a
  // delivery-capable egress channel (resolveDeliveryChannel is the single
  // source of truth for what counts as delivery-capable — a hitl-only egress
  // set must not be silently hijacked). `thread_from` naming a field the
  // runtime substrate can't supply is deliberately NOT validated here — the
  // same flow may be Slack- or CLI-triggered (FR-8, decision 6).
  for (const station of stations) {
    const rawDeliver = station.deliver;
    if (rawDeliver === undefined) continue;

    const deliverObj = isMapping(rawDeliver) ? rawDeliver : undefined;
    const files = deliverObj?.files;

    if (!Array.isArray(files) || files.length === 0) {
      errors.push({
        code: 'EMPTY_DELIVER_FILES',
        message:
          `Station '${station.id}' declares a deliver block with no files — ` +
          `deliver.files must be a non-empty list`,
      });
    } else if (files.some((f) => typeof f !== 'string')) {
      // config-is-validated-not-trusted (mirrors INVALID_IMAGE_INPUT_ENTRY /
      // INVALID_PREREQUISITES): every declared file must be a string path —
      // buildStationConfig casts this list `as string[]` and WI-599's executor
      // reads each entry as a path, so a non-string here must be rejected at
      // load rather than shipped through to trip at runtime.
      errors.push({
        code: 'INVALID_DELIVER_FILE_ENTRY',
        message:
          `Station '${station.id}' deliver.files must contain only strings — ` +
          `found a non-string entry`,
      });
    } else {
      // Egress containment (SPEC §7): a delivered file is READ and shipped to
      // an external service, so a `deliver.files` entry must stay under the
      // project root. Reject an absolute path or a `..`-escape at LOAD — the
      // executor's runtime check (deliverPathWithinRoot) also resolves symlinks,
      // but a static literal escape should never reach dispatch. projectRoot is
      // per-run, so containment is checked lexically here (relative to '.') and
      // symlink-resolved at runtime against the real root.
      for (const f of files as string[]) {
        const escapes = isAbsolute(f) || !resolve('/root', f).startsWith('/root/');
        if (escapes) {
          errors.push({
            code: 'DELIVER_FILE_ESCAPES_ROOT',
            message:
              `Station '${station.id}' deliver.files entry '${f}' must be a ` +
              `project-root-relative path — absolute paths and '..' escapes are ` +
              `rejected (delivery reads and ships the file to an external service)`,
          });
        }
      }
    }

    const caption = deliverObj?.caption;
    if (caption !== undefined && typeof caption !== 'string') {
      errors.push({
        code: 'INVALID_DELIVER_CAPTION',
        message: `Station '${station.id}' deliver.caption must be a string when present`,
      });
    }

    const threadFrom = deliverObj?.thread_from;
    if (threadFrom !== undefined && typeof threadFrom !== 'string') {
      errors.push({
        code: 'INVALID_DELIVER_THREAD_FROM',
        message: `Station '${station.id}' deliver.thread_from must be a string when present`,
      });
    }

    if (resolveDeliveryChannel(yaml.channels?.egress) === undefined) {
      errors.push({
        code: 'NO_DELIVERY_CHANNEL',
        message:
          `Station '${station.id}' declares a deliver block but the flow has no ` +
          `delivery-capable egress channel — declare an egress channel with ` +
          `uses: [delivery] (or a single egress channel with no uses declared) ` +
          `so the delivery has a destination`,
      });
    }
  }

  // ── skip_when predicates (issue #32) ──────────────────────────────────────
  errors.push(...validateSkipWhen(stations, yaml.settings));

  // ── worker.fallback (issue #234) ──────────────────────────────────────────
  // In `declared` mode an attempt limit that comes from a setting has no value yet.
  const attemptLimit = yaml.budgets?.per_card?.max_execution_attempts as unknown;
  const maxAttempts = attemptLimit === undefined && options?.settings?.mode === 'declared' ? null : attemptLimit ?? DEFAULT_MAX_EXECUTION_ATTEMPTS;
  const projectRoot = resolve((typeof yaml.project_root === 'string' ? declaredProjectRoot(flowDir, yaml.project_root) : undefined) ?? flowDir);
  for (const station of stations) {
    if (station.worker?.fallback !== undefined) errors.push(...validateFallback(station, flowDir, projectRoot, maxAttempts));
  }

  // ── overlap: true (issue #30, ADR-0012) ───────────────────────────────────
  errors.push(...validateOverlap(stations, yaml.defaults?.enforce_owned_paths === true, harnessRegistry));

  // ── worker.session (issue #180) ───────────────────────────────────────────
  errors.push(...validateHarnessSession(stations, yaml.flow));

  return errors;
}

/** The adapters that can resume a keyed session (issue #180). Every other one is rejected by name. */
export const SESSION_CAPABLE_HARNESS_ADAPTERS: readonly string[] = ['agent-sdk'];

function isRootedJsonPath(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.startsWith('$.') && raw.length > 2;
}

/**
 * Validate every station's `worker.session` (issue #180):
 *
 *   - `{ key: [...] }` and nothing else; `key` is a non-empty list whose parts
 *     are each a '$.'-rooted JSON path or a non-empty list of alternatives,
 *     the form an ingress `run_key` part takes;
 *   - the station is `kind: harness` on an adapter that can resume a session
 *     (`agent-sdk` only), named in the error otherwise;
 *   - it declares an input, which the key is read from;
 *   - it does not set `overlap: true`, since a key is used by one invocation
 *     at a time;
 *   - the flow has a `flow:` name, which is part of what a session is stored
 *     against.
 */
function validateHarnessSession(stations: readonly RawStation[], flowName: unknown): FlowValidationError[] {
  const errors: FlowValidationError[] = [];
  for (const station of stations) {
    const raw = station.worker?.session;
    if (raw === undefined) continue;
    const reject = (code: string, why: string): void => {
      errors.push({ code, message: `Station '${station.id}' sets worker.session but ${why}` });
    };
    const kind = resolveStationKind(station);
    if (kind !== 'harness') {
      reject('INVALID_HARNESS_SESSION', `is kind=${String(kind)}; only a kind: harness station can keep a session`);
      continue;
    }
    const adapter = station.worker?.harness;
    if (adapter === undefined || !SESSION_CAPABLE_HARNESS_ADAPTERS.includes(adapter)) {
      reject(
        'HARNESS_SESSION_UNSUPPORTED',
        `adapter '${String(adapter)}' cannot resume a session; only ${SESSION_CAPABLE_HARNESS_ADAPTERS.join(', ')} can`,
      );
      continue;
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      reject('INVALID_HARNESS_SESSION', 'its value is not a mapping with a key list');
      continue;
    }
    const key = raw.key;
    if (!Array.isArray(key) || key.length === 0) {
      reject('INVALID_HARNESS_SESSION', `its key is not a non-empty list of '$.'-rooted JSON paths`);
      continue;
    }
    const badPart = key.findIndex((part) => {
      const alternatives = Array.isArray(part) ? part : [part];
      return alternatives.length === 0 || !alternatives.every(isRootedJsonPath);
    });
    if (badPart !== -1) {
      reject(
        'INVALID_HARNESS_SESSION',
        `key part ${badPart} (${JSON.stringify(key[badPart])}) is not a '$.'-rooted JSON path or a non-empty list of them`,
      );
      continue;
    }
    if ((station.inputs ?? []).length === 0) {
      reject('INVALID_HARNESS_SESSION', 'declares no inputs; the key is read from its first declared input');
      continue;
    }
    if (station.overlap === true) {
      reject('INVALID_HARNESS_SESSION', 'also sets overlap: true; a session key is used by one invocation at a time');
      continue;
    }
    if (typeof flowName !== 'string' || flowName.trim() === '') {
      reject('INVALID_HARNESS_SESSION', "the flow has no 'flow:' name, which a stored session is keyed by");
    }
  }
  return errors;
}

/** The validated `worker.session` as StationConfig carries it: every part as a list of alternatives. */
function normalizeHarnessSession(raw: unknown): HarnessSessionConfig {
  const key = (raw as { key: unknown[] }).key;
  return { key: key.map((part) => ({ json_path: (Array.isArray(part) ? part : [part]).map(String) })) };
}

/**
 * Validate every station's `overlap` (issue #30, ADR-0012). The static
 * admission conditions are checked here, so a station that could never overlap
 * fails at load instead of running serially without notice:
 *
 *   - the value is a boolean, and the station is `kind: harness`;
 *   - for `overlap: true`: no `check:` block (this covers `rank`), not
 *     effectful, not a fan-out station (any fan-out field declared), no
 *     `deliver:` block, and the flow sets `defaults.enforce_owned_paths: true`,
 *     so the per-call gate confines file-tool writes to the card's owned paths;
 *   - with a registry injected, the adapter has `canGatePerCall`. Without one
 *     the executor re-checks the adapter at dispatch and runs a card whose
 *     adapter cannot gate per call on the serial path.
 */
function validateOverlap(
  stations: readonly RawStation[],
  enforceOwnedPaths: boolean,
  harnessRegistry?: HarnessRegistry,
): FlowValidationError[] {
  const errors: FlowValidationError[] = [];
  for (const station of stations) {
    if (station.overlap === undefined) continue;
    const reject = (why: string): void => {
      errors.push({ code: 'INVALID_OVERLAP', message: `Station '${station.id}' sets overlap but ${why}` });
    };
    if (typeof station.overlap !== 'boolean') {
      reject(`its value '${String(station.overlap)}' is not true or false`);
      continue;
    }
    if (resolveStationKind(station) !== 'harness') {
      reject(
        `is kind=${String(station.worker?.kind ?? 'transform')}; overlap applies only to a kind: harness station ` +
          `(a transform overlaps under --concurrency without declaring anything)`,
      );
      continue;
    }
    if (station.overlap !== true) continue;
    if (station.check !== undefined) {
      reject('declares a check: block; a gated harness station runs one card at a time (ADR-0012)');
    }
    if (station.effectful === true) {
      reject('is effectful; an effectful station runs one card at a time');
    }
    if (station.fan_out !== undefined || station.child_entry !== undefined) {
      reject('is a fan-out station; set overlap on the station its children run at instead');
    }
    if (station.deliver !== undefined) {
      reject('declares a deliver: block; a delivering station runs one card at a time');
    }
    if (!enforceOwnedPaths) {
      reject(
        'the flow does not set defaults.enforce_owned_paths: true; overlapped calls need it so the per-call ' +
          "gate confines each card's file-tool writes to its own owned_paths",
      );
    }
    const adapterName = station.worker?.harness;
    if (harnessRegistry !== undefined && adapterName !== undefined) {
      const resolved = harnessRegistry.resolve(adapterName);
      // An unresolved adapter is already reported as UNKNOWN_HARNESS_ADAPTER.
      if (resolved.ok && resolved.adapter.canGatePerCall !== true) {
        reject(
          `uses adapter '${resolved.adapter.name}', which cannot gate each tool call; overlap needs an adapter ` +
            'with canGatePerCall (agent-sdk, codex-app-server or opencode)',
        );
      }
    }
  }
  return errors;
}

function isSkipWhenScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

/** Copy a validated skip_when block onto a fresh object (no stray keys). */
function copySkipWhen(raw: SkipWhenConfig): SkipWhenConfig {
  return raw.source !== 'output'
    ? { source: raw.source, field: raw.field, equals: raw.equals }
    : { source: 'output', station: raw.station, field: raw.field, equals: raw.equals };
}

/**
 * `worker.host_lock` (issue #230): a lock name, which becomes a file name under
 * CONDUIT_HOST_LOCK_DIR, and an optional limit on the wait. Only a deterministic
 * station that runs its command can hold one.
 */
function validateHostLock(station: RawStation): FlowValidationError[] {
  const bad = (why: string): FlowValidationError[] => [
    { code: 'INVALID_HOST_LOCK', message: `Station '${station.id}' has invalid worker.host_lock: ${why}` },
  ];
  const lock = station.worker?.host_lock;
  const kind = resolveStationKind(station);
  if (kind !== 'deterministic' || station.check?.kind === 'rank') {
    return [{
      code: 'HOST_LOCK_REQUIRES_DETERMINISTIC',
      message:
        `Station '${station.id}' sets worker.host_lock but is a ` +
        `${station.check?.kind === 'rank' ? 'rank' : String(kind ?? station.worker?.kind)} station. ` +
        `Only a deterministic station that runs its command can hold a host lock`,
    }];
  }
  if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) return bad('expected { name, wait_seconds }');
  const { name, wait_seconds: wait } = lock;
  if (typeof name !== 'string' || !/^[a-z0-9-]{1,64}$/.test(name)) {
    return bad(`name '${String(name)}' must be 1 to 64 lowercase letters, digits and '-'`);
  }
  if (wait !== undefined && !(Number.isSafeInteger(wait) && (wait as number) > 0)) {
    return bad(`wait_seconds '${String(wait)}' must be a whole number above 0`);
  }
  return [];
}

const DEFAULT_CONFIRM_TIMEOUT_SECONDS = 30;

/**
 * The `retention` block (issue #222). It decides which files are deleted, so
 * nothing about it is guessed: a value that is not understood is an error.
 */
function validateRetention(yaml: RawYaml): FlowValidationError[] {
  const errors: FlowValidationError[] = [];
  const bad = (why: string): void => { errors.push({ code: 'INVALID_RETENTION', message: `retention${why}` }); };
  const block: unknown = yaml.retention;
  if (!isMapping(block)) {
    bad(' must be a mapping');
    return errors;
  }
  if (yaml.defaults?.workspace !== 'per_run') {
    bad(' needs defaults.workspace: per_run. Runs that share the project root have no folder of their own to remove');
  }
  const { completed_days, failed_days, max_size_gb, keep, confirm } = block as RawRetention;
  if (completed_days === undefined && failed_days === undefined && max_size_gb === undefined) {
    bad(' must set at least one of completed_days, failed_days and max_size_gb');
  }
  const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  for (const [name, days] of Object.entries({ completed_days, failed_days })) {
    if (days !== undefined && !(isNumber(days) && days >= 0)) bad(`.${name} must be a number of days, 0 or more`);
  }
  if (max_size_gb !== undefined && !(isNumber(max_size_gb) && max_size_gb > 0)) bad('.max_size_gb must be a number above 0');
  if (keep !== undefined && !Array.isArray(keep)) bad('.keep must be a list of file patterns');
  for (const [i, pattern] of (Array.isArray(keep) ? keep : []).entries()) {
    const problem = keepPatternProblem(pattern);
    if (problem !== undefined) bad(`.keep[${i}] ${problem}`);
  }
  if (confirm === undefined) return errors;
  if (!isMapping(confirm)) {
    bad('.confirm must be a mapping with a command');
    return errors;
  }
  const timeout = confirm.timeout_seconds;
  if (timeout !== undefined && !(Number.isInteger(timeout) && (timeout as number) >= 1 && (timeout as number) <= 3600)) {
    bad('.confirm.timeout_seconds must be a whole number from 1 to 3600');
  }
  if (confirm.command === undefined || confirm.command === '') {
    bad('.confirm needs a command');
    return errors;
  }
  const unsafe = validateCommandArgs('retention.confirm', confirm.command, confirm.args);
  const allowed = commandAllowlist(yaml);
  if (unsafe.length === 0 && allowed !== undefined && !allowed.includes(confirm.command as string)) {
    errors.push({ code: 'COMMAND_NOT_ALLOWLISTED', message: `retention.confirm command '${String(confirm.command)}' is not in security.bash.allow` });
  }
  return [...errors, ...unsafe];
}

function keepPatternProblem(pattern: unknown): string | undefined {
  if (typeof pattern !== 'string') return 'must be a string';
  if (pattern.startsWith('/')) return `'${pattern}' must be relative to the run folder`;
  // `!` would invert the pattern and keep, or remove, the opposite of what it seems to say.
  if (normalizeKeepPattern(pattern).startsWith('!')) return `'${pattern}' cannot start with '!'`;
  if (/(^|[/{,])\.\.([/},]|$)/.test(pattern)) return `'${pattern}' must stay inside the run folder`;
  if (['', '.'].includes(normalizeKeepPattern(pattern))) return `'${pattern}' names no file`;
  return undefined;
}

function buildRetention(raw: RawRetention): FlowRetention {
  const { completed_days, failed_days, max_size_gb, confirm } = raw as Record<'completed_days' | 'failed_days' | 'max_size_gb', number | undefined> & RawRetention;
  return {
    ...(completed_days !== undefined && { completedDays: completed_days }),
    ...(failed_days !== undefined && { failedDays: failed_days }),
    ...(max_size_gb !== undefined && { maxSizeBytes: max_size_gb * 1e9 }),
    keep: (raw.keep as string[] | undefined) ?? [],
    ...(confirm !== undefined && {
      confirm: {
        command: confirm.command as string,
        args: (confirm.args as string[] | undefined) ?? [],
        timeoutSeconds: (confirm.timeout_seconds as number | undefined) ?? DEFAULT_CONFIRM_TIMEOUT_SECONDS,
      },
    }),
  };
}

/**
 * The project root a flow declares, relative to the flow file's directory.
 * An absolute path is joined to that directory too.
 */
function declaredProjectRoot(flowDir: string, declared: string | undefined): string | undefined {
  return declared === undefined ? undefined : join(flowDir, declared);
}

/**
 * `worker.fallback` (issue #234): the fixed output of an optional harness
 * station. The kernel writes it when every counted attempt failed, so the
 * station must be one whose only product is that output: no gate, no side
 * effect, no delivery and no children.
 */
function validateFallback(
  station: RawStation,
  flowDir: string,
  projectRoot: string,
  /** `budgets.per_card.max_execution_attempts`, or null when it is not known yet. */
  maxAttempts: unknown,
): FlowValidationError[] {
  const errors: FlowValidationError[] = [];
  const bad = (code: string, why: string): void => {
    errors.push({ code, message: `Station '${station.id}' sets worker.fallback but ${why}` });
  };
  const kind = resolveStationKind(station);
  if (kind !== 'harness') {
    bad('FALLBACK_REQUIRES_HARNESS', `is kind=${String(kind ?? station.worker?.kind)}. Only a kind: harness station can have a fallback`);
    return errors;
  }
  const outputs = station.outputs ?? [];
  if (!Array.isArray(outputs) || outputs.length !== 1) bad('INVALID_FALLBACK', 'must declare exactly one output, the one the fallback stands in for');
  if (station.check !== undefined) bad('INVALID_FALLBACK', 'declares a check: block. A fallback would pass or fail a gate meant for the agent');
  if (station.effectful === true) bad('INVALID_FALLBACK', 'is effectful. A failed attempt may already have had its effect');
  if (station.deliver !== undefined) bad('INVALID_FALLBACK', 'declares a deliver: block');
  if (station.fan_out !== undefined || station.child_entry !== undefined) {
    bad('INVALID_FALLBACK', 'is a fan-out station. Set the fallback on the station its children run at');
  }
  const raw = station.worker?.fallback;
  if (!isMapping(raw)) {
    bad('INVALID_FALLBACK', 'it is not a mapping { file, after_attempts }');
    return errors;
  }
  const { file, after_attempts: after } = raw;
  if (!isIntInRange(after, 1)) {
    bad('INVALID_FALLBACK', `after_attempts '${String(after)}' is not a whole number of 1 or more`);
  } else if (typeof maxAttempts === 'number' && (after as number) > maxAttempts) {
    bad('INVALID_FALLBACK', `after_attempts ${String(after)} is above max_execution_attempts ${maxAttempts}, so it would never be used`);
  }
  if (typeof file !== 'string' || file === '') {
    bad('INVALID_FALLBACK', 'file must name a JSON file next to the flow');
    return errors;
  }
  if (typeof outputs[0] === 'string' && resolve(projectRoot, outputs[0]) === resolve(flowDir, file)) {
    bad('INVALID_FALLBACK', `its file '${file}' is also the station's output, which the agent overwrites`);
  }
  const fields: unknown = station.worker?.output_schema?.fields ?? [];
  // A broken schema is reported as INVALID_OUTPUT_SCHEMA; nothing can be checked against it.
  if (outputSchemaProblems(fields).length > 0) return errors;
  const read = readFallbackFile(flowDir, file, fields as StationOutputField[]);
  if (!read.ok) bad('INVALID_FALLBACK_FILE', `its ${read.error}`);
  return errors;
}

/**
 * Validate every station's `skip_when` (issue #32). A skipped station runs no
 * worker and writes none of its outputs, and the kernel moves the card to the
 * station's `next`. The rules follow from that:
 *
 *   - INVALID_SKIP_WHEN: the block is a mapping with a known `source`, a
 *     non-empty `field`, and a string/number/boolean `equals`. validateKeys
 *     handles unknown keys. `source: setting` names a declared setting of the
 *     type of `equals` (UNKNOWN_SETTING when there is none). Only `source: output` names a `transform` station whose
 *     `output_schema` declares `field` and whose `next` chain reaches this
 *     station, so the payload exists by the time the card arrives.
 *   - SKIP_WHEN_WITHOUT_NEXT: the skip target is the station's own `next`.
 *   - SKIP_WHEN_OUTPUTS_CONSUMED: a station reading one of the skipped
 *     station's outputs would find it missing.
 *   - SKIP_WHEN_ON_REWORK_TARGET: a gate that sends a card back here would get
 *     it back unchanged, and the no-progress guard would scrap it after a
 *     wasted rework cycle.
 *   - SKIP_WHEN_READS_SKIPPABLE: a `source: output` predicate names a station
 *     that itself declares skip_when. A skipped station writes no checkpoint,
 *     so readLatestCheckpoint would return that station's older checkpoint on
 *     a pass where it skips, and the predicate would decide on stale data.
 */
function validateSkipWhen(stations: readonly RawStation[], settings: RawYaml['settings']): FlowValidationError[] {
  const errors: FlowValidationError[] = [];
  const byId = new Map(stations.map((s) => [s.id, s]));

  for (const station of stations) {
    const raw = station.skip_when;
    if (raw === undefined) continue;
    const invalid = (why: string): void => {
      errors.push({ code: 'INVALID_SKIP_WHEN', message: `Station '${station.id}' skip_when ${why}` });
    };

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      invalid('must be a mapping { source, field, equals }');
    } else {
      const block = raw;
      const source = block.source;
      if (source !== 'seed' && source !== 'output' && source !== 'setting') {
        invalid(`has unknown source '${String(source)}' — must be one of: seed, output, setting`);
      } else {
        if (source !== 'output' && 'station' in block) {
          invalid("can name a station only for source 'output'");
        }
        const field = block.field;
        if (typeof field !== 'string' || field.length === 0) {
          invalid('must declare a non-empty string field');
        }
        if (!('equals' in block) || !isSkipWhenScalar(block.equals)) {
          invalid('must declare equals as a string, number or boolean');
        }
        if (source === 'output') {
          validateOutputSource(station, block.station, field, byId, errors, invalid);
        } else if (source === 'setting' && typeof field === 'string' && field !== '') {
          validateSettingSource(station, field, block.equals, settings, errors, invalid);
        }
      }
    }

    if (station.next === undefined) {
      errors.push({
        code: 'SKIP_WHEN_WITHOUT_NEXT',
        message: `Station '${station.id}' declares skip_when but no next — a skipped card moves to the station's next`,
      });
    }

    for (const output of station.outputs ?? []) {
      for (const reader of stations) {
        if (reader.id !== station.id && (reader.inputs ?? []).includes(output)) {
          errors.push({
            code: 'SKIP_WHEN_OUTPUTS_CONSUMED',
            message:
              `Station '${station.id}' declares skip_when but station '${reader.id}' reads its output ` +
              `'${output}' — a skipped station writes none of its outputs`,
          });
        }
      }
    }

    for (const gate of stations) {
      if (gate.check?.on_reject === station.id) {
        errors.push({
          code: 'SKIP_WHEN_ON_REWORK_TARGET',
          message:
            `Station '${station.id}' declares skip_when but station '${gate.id}' routes rework to it ` +
            `(check.on_reject) — the card would skip again and return to the gate unchanged`,
        });
      }
    }
  }

  return errors;
}

/** The `source: setting` part of validateSkipWhen (issue #220): the setting exists and `equals` has its type. */
function validateSettingSource(
  station: RawStation,
  name: string,
  equals: unknown,
  settings: RawYaml['settings'],
  errors: FlowValidationError[],
  invalid: (why: string) => void,
): void {
  const declared = isMapping(settings) ? settings : {};
  if (!Object.hasOwn(declared, name)) {
    errors.push(unknownSetting(name, `used in station '${station.id}' skip_when`, Object.keys(declared)));
    return;
  }
  const declaration = declared[name];
  const type = isMapping(declaration) ? declaration.type : undefined;
  const fits = type === 'integer' ? Number.isSafeInteger(equals) : typeof equals === type;
  // A declaration with a bad type has its own error.
  if (!fits && ['string', 'integer', 'number', 'boolean'].includes(type as string)) {
    invalid(`compares setting '${name}', which is ${typeText(type as SettingType)}, to ${JSON.stringify(equals)}`);
  }
}

/** The `source: output` half of validateSkipWhen. */
function validateOutputSource(
  station: RawStation,
  sourceStation: unknown,
  field: unknown,
  byId: ReadonlyMap<string, RawStation>,
  errors: FlowValidationError[],
  invalid: (why: string) => void,
): void {
  if (typeof sourceStation !== 'string' || sourceStation.length === 0) {
    invalid('with source: output must name the upstream transform station');
    return;
  }
  const upstream = byId.get(sourceStation);
  if (upstream === undefined) {
    invalid(`names unknown station '${sourceStation}'`);
    return;
  }
  if (resolveStationKind(upstream) !== 'transform') {
    invalid(`names station '${sourceStation}', which is not a transform station`);
    return;
  }
  const schemaFields = upstream.worker?.output_schema?.fields ?? [];
  if (typeof field === 'string' && !schemaFields.some((f) => f.name === field)) {
    invalid(`reads field '${field}', which station '${sourceStation}' does not declare in its output_schema`);
  }
  // A station whose skip_when is itself skippable writes no checkpoint on a
  // pass where it skips, so readLatestCheckpoint would hand the reader a
  // stale checkpoint from an earlier pass instead of a missing one it could
  // detect. Reject the pairing at load rather than let it decide on stale data.
  if (upstream.skip_when !== undefined) {
    errors.push({
      code: 'SKIP_WHEN_READS_SKIPPABLE',
      message:
        `Station '${station.id}' skip_when reads station '${sourceStation}', which itself declares ` +
        `skip_when. A skipped station writes no checkpoint, so a pass where '${sourceStation}' skips ` +
        `would leave '${station.id}' reading a stale checkpoint from an earlier pass instead of ` +
        `current data.`,
    });
  }
  // Walk the forward `next` chain from the source. It is acyclic once
  // CYCLIC_NEXT passes; the visited set keeps this loop finite when it does not.
  const visited = new Set<string>();
  let cursor = upstream.next;
  while (cursor !== undefined && !visited.has(cursor)) {
    if (cursor === station.id) return;
    visited.add(cursor);
    cursor = byId.get(cursor)?.next;
  }
  invalid(`names station '${sourceStation}', which is not upstream of '${station.id}' in the next chain`);
}

/**
 * Resolve the flow's delivery-capable egress channel (WI-596, FR-2). Pure —
 * mirrors the hitl `uses:` derivation at loadFlow's hasHitlEgress computation.
 *
 * Returns:
 *   - the channel whose `uses` includes 'delivery'; else
 *   - the FIRST channel when NO channel declares any `uses` (fallback — a
 *     flow with a single, unqualified egress channel is delivery-capable by
 *     default); else
 *   - undefined (some channel declares `uses` but none includes 'delivery' —
 *     e.g. a hitl-only egress set — or there is no egress at all).
 */
export function resolveDeliveryChannel(
  egress: FlowEgressChannel[] | undefined,
): FlowEgressChannel | undefined {
  if (!Array.isArray(egress) || egress.length === 0) return undefined;

  const delivery = egress.find((ch) => Array.isArray(ch.uses) && ch.uses.includes('delivery'));
  if (delivery !== undefined) return delivery;

  const anyChannelDeclaresUses = egress.some((ch) => Array.isArray(ch.uses) && ch.uses.length > 0);
  return anyChannelDeclaresUses ? undefined : egress[0];
}

/** True iff `value` is an integer >= `min`. Rejects strings, floats, NaN. */
function isIntInRange(value: unknown, min: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min;
}

/**
 * Detect nodes that participate in a cycle in the forward `next` topology.
 *
 * Each entry in `nextMap` is a directed edge `station → next`. Edges pointing
 * to terminal lanes are exits, not part of any cycle. Because the graph is
 * functional (at most one outgoing edge per node), we can detect cycles by
 * following chains from each unvisited node and checking for revisits within
 * the same traversal path.
 *
 * @param nextMap      - Map of station id → declared `next` target.
 * @param stationIds   - All station ids in the flow (the valid node set).
 * @param terminalLanes - Terminal lane names (treated as exits, not cycle nodes).
 * @returns Set of station ids that participate in at least one cycle.
 */
function findNextCycleNodes(
  nextMap: ReadonlyMap<string, string>,
  stationIds: ReadonlySet<string>,
  terminalLanes: ReadonlySet<string>,
): Set<string> {
  const cycleNodes = new Set<string>();
  // 'done': fully explored, confirmed acyclic path from here.
  // 'active': currently on the traversal stack (may be in a cycle).
  const state = new Map<string, 'active' | 'done'>();

  for (const startNode of nextMap.keys()) {
    if (state.has(startNode)) continue;

    // Walk the chain from startNode, collecting the path in order.
    const path: string[] = [];
    const pathIndex = new Map<string, number>(); // node → index in path

    let current: string | undefined = startNode;
    while (current !== undefined) {
      // Stop at terminals or nodes not in the station set.
      if (!stationIds.has(current) || terminalLanes.has(current)) break;

      if (state.get(current) === 'done') {
        // Already confirmed acyclic from here — safe to stop.
        break;
      }

      if (pathIndex.has(current)) {
        // We've revisited a node on the current path → cycle found.
        // Mark every node from the re-entry point to the end of the path.
        const cycleStart = pathIndex.get(current)!;
        for (let i = cycleStart; i < path.length; i++) {
          cycleNodes.add(path[i]!);
        }
        // The re-entry point itself is in the cycle.
        cycleNodes.add(current);
        break;
      }

      pathIndex.set(current, path.length);
      path.push(current);
      state.set(current, 'active');

      current = nextMap.get(current);
    }

    // Mark all nodes on this path as done (acyclic, or cycle already recorded).
    for (const node of path) {
      state.set(node, 'done');
    }
  }

  return cycleNodes;
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * Load and validate a flow.yaml file synchronously.
 *
 * Returns `{ ok: true, flow }` with a frozen FlowConfig on success, or
 * `{ ok: false, errors }` (no `flow` property) if any semantic rule fails.
 */
/** Maximum subflow nesting depth (the original multi-flow engine work): a top-level flow plus this many
 * levels of children. Deep towers of flows are a smell — the cap keeps a
 * runaway reference chain a load error instead of a runtime surprise. */
const SUBFLOW_MAX_DEPTH = 3;

/**
 * Validate every `kind: subflow` station's child-flow reference (the original multi-flow engine work).
 *
 * Each reference is resolved against the parent flow's directory and loaded
 * TRANSITIVELY (the recursive loadFlow call carries the ancestor chain), so:
 *   - a missing `flow:` field, an unresolvable path, or an invalid child flow
 *     rejects the parent (SUBFLOW_MISSING_FLOW / SUBFLOW_INVALID);
 *   - a reference cycle (A→B→A at any depth, including self-reference) is
 *     named explicitly (SUBFLOW_CYCLE);
 *   - nesting deeper than SUBFLOW_MAX_DEPTH is rejected with the full chain
 *     (SUBFLOW_DEPTH_EXCEEDED).
 */
function validateSubflowReferences(
  yaml: RawYaml,
  absolutePath: string,
  flowDir: string,
  options?: LoadFlowOptions,
): FlowValidationError[] {
  const errors: FlowValidationError[] = [];
  const chain = options?._subflowChain ?? [];
  const callerCostCap = hasCostCap(yaml, options);
  // A child is its own run: it takes values from its environment and defaults
  // (issue #220). A child of a run that already has saved values keeps its
  // own, which this load does not know, so only the declarations are checked.
  const own = options?.settings;
  const childSettings: SettingsInput = own?.mode === 'declared' || own?.saved !== undefined
    ? { mode: 'declared' }
    : { env: own?.env };

  for (const station of yaml.stations ?? []) {
    if (station.worker?.kind !== 'subflow') continue;

    const ref = station.worker.flow;
    if (typeof ref !== 'string' || ref === '') {
      errors.push({
        code: 'SUBFLOW_MISSING_FLOW',
        message:
          `Station '${station.id}' has kind 'subflow' but no worker.flow — ` +
          `a subflow station must name the child flow.yaml it invokes`,
      });
      continue;
    }
    const childPath = isAbsolute(ref) ? ref : resolve(flowDir, ref);

    if (childPath === absolutePath || chain.includes(childPath)) {
      const cycle = [...chain, absolutePath, childPath];
      errors.push({
        code: 'SUBFLOW_CYCLE',
        message:
          `Station '${station.id}' creates a subflow reference cycle: ` +
          cycle.join(' → '),
      });
      continue;
    }

    if (chain.length + 1 >= SUBFLOW_MAX_DEPTH) {
      errors.push({
        code: 'SUBFLOW_DEPTH_EXCEEDED',
        message:
          `Station '${station.id}' nests subflows deeper than ${SUBFLOW_MAX_DEPTH} ` +
          `(chain: ${[...chain, absolutePath, childPath].join(' → ')})`,
      });
      continue;
    }

    const childResult = loadFlow(childPath, {
      ...options,
      _subflowChain: [...chain, absolutePath],
      settings: childSettings,
      callerCostCap,
    });
    if (!childResult.ok) {
      const detail = childResult.errors.map((e) => `[${e.code}] ${e.message}`).join('; ');
      // worker.flow is a path resolved against the parent flow's directory —
      // NOT an engine-manifest flow name, even though `conduit listen
      // --manifest` maps flow names to paths using the same key vocabulary.
      // A FILE_READ_ERROR among the child's errors means the child path
      // didn't resolve at all — the classic "I guessed a manifest name"
      // mistake (child-flow path-diagnostic work review) — so append a hint sentence explaining the
      // distinction. A child that resolved but failed its OWN validation
      // gets no hint: that's a different mistake and the message should say
      // so plainly, without the path-vs-name detour.
      const guessedManifestName = childResult.errors.some((e) => e.code === 'FILE_READ_ERROR');
      const hint = guessedManifestName
        ? ' (note: worker.flow is a path resolved against the parent flow\'s directory — e.g. ../pic-edit/flow.yaml — not an engine-manifest flow name)'
        : '';
      errors.push({
        code: 'SUBFLOW_INVALID',
        message:
          `Station '${station.id}' references child flow '${childPath}' which ` +
          `failed to load: ${detail}${hint}`,
      });
    }
  }

  return errors;
}

/** Is this flow's cost capped, by itself or by a run that calls it? */
function hasCostCap(yaml: RawYaml, options?: LoadFlowOptions): boolean {
  return options?.callerCostCap === true || yaml.budgets?.run?.max_cost_usd !== undefined;
}

/**
 * Issue #236: a cost cap needs stations whose adapter reports a cost, or whose
 * model is known to be free. Codex never reports one, so its calls would add
 * nothing and the cap would not trip. Checked for makers and gate critics here,
 * and for subflow children by their own load.
 *
 * In `declared` mode a model that comes from a setting is not the one a run
 * would use, so it is left to the load that starts the run.
 */
function validateCostReporting(yaml: RawYaml, unresolved: Record<string, unknown>, options?: LoadFlowOptions): FlowValidationError[] {
  const registry = options?.explainHarnessRegistry ?? options?.harnessRegistry;
  if (registry === undefined || !hasCostCap(yaml, options)) return [];
  const written = new Map((Array.isArray(unresolved.stations) ? unresolved.stations : [])
    .filter(isMapping).map((s) => [s.id, s as unknown as RawStation]));
  const errors: FlowValidationError[] = [];
  for (const station of yaml.stations ?? []) {
    const source = written.get(station.id);
    const calls = [
      ...(resolveStationKind(station) === 'harness'
        ? [{ what: 'worker', harness: station.worker?.harness, model: station.worker?.model, writtenModel: source?.worker?.model }]
        : []),
      { what: 'check.critic', harness: station.check?.critic?.harness, model: station.check?.critic?.model, writtenModel: source?.check?.critic?.model },
    ];
    for (const { what, harness, model, writtenModel } of calls) {
      if (typeof harness !== 'string') continue;
      if (options?.settings?.mode === 'declared' && typeof writtenModel === 'string' && writtenModel.includes('${settings.')) continue;
      const resolved = registry.resolve(harness);
      if (!resolved.ok || resolved.adapter.reportsCost?.(model || undefined) !== false) continue;
      errors.push({
        code: 'COST_CAP_WITHOUT_COST',
        message:
          `Station '${station.id}' ${what} uses adapter '${resolved.adapter.name}', which never reports a cost, so ` +
          `budgets.run.max_cost_usd${options?.callerCostCap === true ? ' (here or in a flow that calls this one)' : ''} cannot count its calls. ` +
          'Use budgets.run.max_tokens. If the model costs nothing, set it on the station or the adapter and name it in CONDUIT_FREE_MODELS',
      });
    }
  }
  return errors;
}

export function loadFlow(
  absolutePath: string,
  options?: LoadFlowOptions,
): LoadFlowResult {
  const flowDir = dirname(absolutePath);

  // ── Read ──────────────────────────────────────────────────────────────────
  let content: string;
  try {
    content = readFileSync(absolutePath, 'utf-8');
  } catch (err) {
    return {
      ok: false,
      errors: [
        {
          code: 'FILE_READ_ERROR',
          message: `Cannot read flow file '${absolutePath}': ${String(err)}`,
        },
      ],
    };
  }

  // ── Parse ─────────────────────────────────────────────────────────────────
  let parsed: unknown;
  try {
    parsed = parse(content);
  } catch (err) {
    return {
      ok: false,
      errors: [
        {
          code: 'YAML_PARSE_ERROR',
          message: `Failed to parse YAML at '${absolutePath}': ${String(err)}` +
            // YAML does not read a bare ${...} inside { } or [ ] as text.
            (content.includes('${settings.') ? ' (inside { } or [ ], write a setting in quotes: "${settings.name}")' : ''),
        },
      ],
    };
  }

  if (!isMapping(parsed)) {
    return { ok: false, errors: [{ code: 'INVALID_FLOW', message: 'flow.yaml must be a mapping.' }] };
  }
  // Issue #220: settings first, on the parsed document, so every check below
  // sees the values this load runs with.
  const settings = resolveSettings(parsed.settings, options?.settings);
  const errors: FlowValidationError[] = settings.errors;
  const yaml = substituteSettings(parsed, settings, errors) as RawYaml;

  // Check keys against the original indices. All subsequent passes, including
  // subflow resolution, need a list of mappings even when collecting errors.
  validateKeys(yaml, errors);
  if (yaml.stations !== undefined) {
    if (!Array.isArray(yaml.stations)) {
      errors.push({ code: 'INVALID_STATIONS', message: 'stations must be a list of mappings.' });
      yaml.stations = [];
    } else {
      yaml.stations = yaml.stations.filter((station, index) => {
        if (isMapping(station)) return true;
        errors.push({ code: 'INVALID_STATION', message: `stations[${index}] must be a mapping.` });
        return false;
      });
    }
  }

  // Resolved once per loadFlow call and threaded through validation,
  // composition, and the execution-surface warnings pass below — see
  // resolveSkillCached's doc comment for why this is sound (flowDir and
  // skillsDir are constant across a single call).
  const skillCache: SkillResolutionCache = new Map();

  // ── Validate ──────────────────────────────────────────────────────────────
  errors.push(...collectErrors(yaml, flowDir, skillCache, options));

  // ── Subflow references (the original multi-flow engine work): resolve transitively, fail-closed ─────
  // Runs after collectErrors (which owns per-field shape checks) but folds its
  // errors into the same fail-closed result: an unresolvable child, an invalid
  // child flow, an A→…→A reference cycle, or nesting beyond the depth cap all
  // reject the PARENT at load — composition problems must die at flow load,
  // never at dispatch.
  errors.push(...validateSubflowReferences(yaml, absolutePath, flowDir, options));
  errors.push(...validateCostReporting(yaml, parsed, options));

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  if (yaml.security?.network_egress === 'deny') {
    console.warn(`warning: ${absolutePath} sets security.network_egress: deny. Egress denial is not enforced yet (#173).`);
  }

  // ── Build stations map ────────────────────────────────────────────────────
  // hitlEnabled keys off an egress channel that declares `uses: [hitl]` — a
  // human gate — NOT mere egress presence. A flow can declare a delivery-only
  // egress channel without turning every rank station into a human checkpoint.
  // `?? []` only guards null/undefined; a non-array egress (a YAML mapping) would
  // make `.some()` throw. Array.isArray restores the pre-change tolerance (the old
  // `.length > 0` read undefined → falsy on a non-array) — malformed → no hitl.
  const rawEgress = yaml.channels?.egress;
  const hasHitlEgress = Array.isArray(rawEgress) && rawEgress.some(
    (ch) => Array.isArray(ch.uses) && ch.uses.includes('hitl'),
  );
  const stations: Record<string, StationConfig> = {};
  for (const raw of (yaml.stations ?? [])) {
    stations[raw.id] = buildStationConfig(raw, flowDir, hasHitlEgress, skillCache);
  }

  // ── Build happyPathNext from declared `next` fields (WI-351, FR-2) ────────
  // Only populated when at least one station declares `next`; undefined otherwise
  // so flowToTransitionContext() can fall back to insertion order for pre-WI-351 flows.
  const rawStations = yaml.stations ?? [];
  const hasNextDeclarations = rawStations.some((s) => s.next !== undefined);
  const happyPathNext: Record<string, string | null> | undefined = hasNextDeclarations
    ? Object.fromEntries(rawStations.filter((s) => s.next !== undefined).map((s) => [s.id, s.next!]))
    : undefined;

  // ── Collect back-edges from check.on_reject ───────────────────────────────
  const backEdges: Array<{ from: string; to: string }> = [];
  for (const raw of rawStations) {
    const onReject = raw.check?.on_reject;
    if (onReject !== undefined) {
      backEdges.push({ from: raw.id, to: onReject });
    }
  }

  // ── Map defaults.cap_policy / defaults.on_dep_scrap (fail-closed defaults) ─
  // Both default to 'scrap' when absent — the safest, most conservative choice.
  // By this point collectErrors has already validated that the raw values (if
  // present) are legal strings, so the casts below are sound.
  const flowDefaults: FlowDefaults = {
    capPolicy: (yaml.defaults?.cap_policy as FlowDefaults['capPolicy'] | undefined) ?? 'scrap',
    onDepScrap: (yaml.defaults?.on_dep_scrap as FlowDefaults['onDepScrap'] | undefined) ?? 'scrap',
    // Opt-in owned-paths integrity gate (SPEC §5/§6) — default false; only an
    // explicit `true` enables it (a non-boolean value is treated as off).
    enforceOwnedPaths: yaml.defaults?.enforce_owned_paths === true,
    // Optional run-level concurrency cap (FR-2a). Absent when not declared in YAML.
    // collectErrors has already validated it is an integer >= 1; narrow by runtime
    // type (parse, not assert) so a non-number can never silently flow through.
    ...(typeof yaml.defaults?.concurrency === 'number'
      ? { concurrency: yaml.defaults.concurrency }
      : {}),
    // Optional per-run workspace mode (the original ingress-attribution work step 2). Absent = 'shared'
    // behavior; collectErrors already rejected any value outside the two
    // legal strings, so the narrowing below is sound.
    ...(yaml.defaults?.workspace === 'per_run' || yaml.defaults?.workspace === 'shared'
      ? { workspace: yaml.defaults.workspace }
      : {}),
  };

  // ── Resolve worker.uses skills + collect execution-surface warnings ──────
  // Consume-all-execute-none (FR-7): a skill bundle's scripts/allowed-tools/
  // hooks/command-block surface is never honored, only reported. Unresolvable
  // skills are not a load error here — WI-555 owns composing `uses` into the
  // station's prompt content (where a missing/invalid skill should surface).
  const executionSurfaceWarnings: ExecutionSurfaceWarning[] = [];
  for (const raw of rawStations) {
    for (const name of raw.worker?.uses ?? []) {
      const resolved = resolveSkillCached(skillCache, name, flowDir, DEFAULT_SKILLS_DIR);
      if (!resolved.ok) continue;
      const bundleDir = join(flowDir, DEFAULT_SKILLS_DIR, name);
      const warning = detectExecutionSurface(resolved.skill, bundleDir);
      if (warning !== null) executionSurfaceWarnings.push(warning);
    }
  }

  // ── Assemble and freeze ───────────────────────────────────────────────────
  const flow: FlowConfig = {
    version: yaml.flow_version ?? 1,
    // WI-442: preserve the human-readable flow name (omit when absent — no empty-string fallback).
    ...(yaml.flow !== undefined ? { name: yaml.flow } : {}),
    stations,
    terminal_lanes: yaml.terminal_lanes,
    budgets: yaml.budgets,
    ...(yaml.settings !== undefined && {
      setting_declarations: Object.freeze(settings.declarations),
      settings: Object.freeze(settings.resolved),
    }),
    channels: yaml.channels,
    back_edges: backEdges.length > 0 ? backEdges : undefined,
    happyPathNext,
    project_root: declaredProjectRoot(flowDir, yaml.project_root),
    defaults: flowDefaults,
    ...(yaml.retention !== undefined && { retention: buildRetention(yaml.retention) }),
    prerequisites: Object.freeze(Array.isArray(yaml.prerequisites) ? (yaml.prerequisites as string[]) : []) as string[],
  };

  Object.freeze(flow);
  return executionSurfaceWarnings.length > 0
    ? { ok: true, flow, warnings: executionSurfaceWarnings }
    : { ok: true, flow };
}

// ---------------------------------------------------------------------------
// Harness binary presence probe (WI-563, FR-10)
// ---------------------------------------------------------------------------

/**
 * Probe the configured binary of every harness the flow uses for presence/
 * executability: each `kind: harness` maker and each `check.critic.harness`
 * gate critic, whatever the critic's station kind (issue #35; the list comes
 * from `flowHarnesses`). A SEPARATE async pass over an already-loaded
 * FlowConfig — HarnessAdapter.probeBinary() is async (WI-560) and cannot run
 * inside the synchronous collectErrors/loadFlow. FR-10: caught at
 * load/startup, never at first dispatch. Never invokes the adapter — probe
 * only. Adapters that do not resolve (already reported by loadFlow's
 * UNKNOWN_HARNESS_ADAPTER) are skipped.
 */
export async function probeHarnessBinaries(
  flow: FlowConfig,
  registry: HarnessRegistry,
): Promise<FlowValidationError[]> {
  const errors: FlowValidationError[] = [];
  for (const use of flowHarnesses(flow)) {
    const resolved = registry.resolve(use.adapter);
    if (!resolved.ok) continue;
    const probe = await resolved.adapter.probeBinary();
    if (!probe.present) {
      const which = use.role === 'critic' ? 'critic harness' : 'harness';
      errors.push({
        code: 'HARNESS_BINARY_NOT_FOUND',
        message:
          `Station '${use.stationId}' ${which} adapter '${resolved.adapter.name}' binary not found` +
          (probe.detail !== undefined ? ` at '${probe.detail}'` : ''),
      });
    }
  }
  return errors;
}

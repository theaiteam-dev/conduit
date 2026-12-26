/**
 * conduit CLI lifecycle: run / resume / doctor / journal inspect-tail (WI-306).
 *
 * SPEC §10A/§15, FR-1a/15/17. This is the integration entrypoint — it wires the
 * real kernel modules into a runnable binary:
 *
 *   conduit run <flow.yaml>           — fail-closed validation; drive to terminal; exit 0
 *   conduit resume [--rebind] <flow.yaml> — reconcile dead leases; never blind-retry outbox
 *   conduit doctor                    — run prereq probes; report + exit non-zero on any fail
 *   conduit journal inspect <cardId>  — read-only journal print
 *   conduit journal tail   <cardId>   — read-only journal print
 *   conduit run status|usage|export   — read one run, as text or JSON (issue #216, run-json-commands.ts)
 *   conduit watch [--run <id>]        — read-only War Room TUI (issue #89)
 *
 * The binary wires the real planTick loop as `runEngine`; tests inject a fake so
 * the lifecycle is unit-testable without a full e2e (WI-307 owns the terminal drive).
 */

import { readFileSync, writeFileSync, rmSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Database } from 'bun:sqlite';
import type { Card, FlowConfig } from '../types/kernel';
import { withBusyRetry } from '../persistence/busy-retry';
import type { ConduitDB } from '../persistence/db';
import { bunCommand, checkStartFolder, CHILD_FLAGS, START_FLAGS, type StartFolderCheck } from '../worker/bun-process';
import type { WorkerMessage } from '../worker/ipc-protocol';
import { parseWorkerMessage, serializeWorkerMessage } from '../worker/ipc-protocol';
import { startWorkerMain } from '../worker/worker-entry';
import { protectProcessEnvironment } from './non-dumpable';
import { HARNESS_USER_ENV, lowerSwitchCapabilities, passSwitchCapabilities } from '../worker/run-as';
import { checkRunAs, checkSwitchCaps, credentialCopyNotice } from '../worker/run-as-probe';
import { openConduitDB, DEFAULT_RUN_ID } from '../persistence/db';
import { validateTokenWeights, type FlowTokenWeights } from '../control/token-weights';
import { validateRunId } from '../run/run-id';
import { registerRun, computeFingerprint } from '../run/run-registry';
import { acquireRunLease, cgroupIdentity, releaseRunLease, peekRunLeaseHolder, isLeaseHolderAlive, leaseClaimFor } from '../run/run-lock';
import { acquireResumeLease, hasLiveDriver, isAutomaticResume, runFlowVersion } from '../run/interruption';
import { releaseResume, reserveResume } from '../ingress/gated-resume';
import { dropHarnessSession, harnessSessionKeyJson } from '../run/harness-sessions';
import { harnessSessionDir, harnessSessionsRoot, removeHarnessSessionDir } from '../worker/harness-session-store';
import {
  getRunState,
  getRunStopCause,
  getRunParkedRelease,
  formatParkedRun,
  formatHaltedRun,
  formatLaunchFailedRun,
  isFailedLaunch,
  type RunStateResult,
} from '../run/run-state';
import {
  checkRunAppendable,
  hasLaterPasses,
  nextPassNumber,
  passEntryCardId,
  remainingRunTokens,
  runBudgetTokens,
  runUsageByAdapter,
  EXIT_PASS_REFUSED,
  EXIT_RUN_LEASE_CONFLICT,
} from '../run/run-passes';
import {
  drivenSeconds,
  manualResumeGrant,
  runWallClockSeconds,
  costBeforeAllowance,
  startCostAllowance,
  startTokenAllowance,
  tokensBeforeAllowance,
  trackDriveTime,
} from '../run/run-allowance';
import { cardStop, runStop, safeErrorText, type RunStopCause } from '../run/stop-cause';
import { getHarnessOccupancy, formatHarnessOccupancy } from '../run/harness-occupancy';
import { getCacheUsage, formatCacheUsage, formatSpanCacheSplit } from '../run/cache-usage';
import { costLeft } from '../control/watchdog';
import { formatBudgetTokens, formatCostLine } from '../run/budget-usage';
import { dollars, formatCost, runCost, spanCost } from '../run/run-cost';
import { describeStoppedCard, formatFallback, runFallbacks, type JsonErrorCode } from '../run/run-json';
import { cmdBackup } from './backup';
import { databasePaths, DEFAULT_JOURNAL_DB, DEFAULT_STATE_DB } from './db-paths';
import {
  CliError,
  cmdRunRead,
  driveWithJson,
  errorJsonLine,
  hasFlag,
  parseRunSelector,
  runReadCommand,
  selectRunId,
  wantsJson,
  type DriveReport,
} from './run-json-commands';
import { flushStdout, writeStdout } from './stdout';
import type { ModelAdapter, ModelCall, ModelResponse } from '../worker/adapter';
import {
  buildHarnessDefinitionRegistry,
  bindHarnessDefinitions,
  bindHarnessDefinitionsForIntrospection,
  shippedHarnessAdapterNames,
} from '../worker/harness-adapter';
import type {
  HarnessRegistry,
  HarnessDefinitionRegistry,
  HarnessAdapterDefinition,
} from '../worker/harness-adapter';
import { parseHarnessConfig } from '../worker/harness-config';
import { parseFreeModels } from '../worker/call-cost';
import { describeContainment, resolveContainment, type Containment } from '../worker/cgroup-containment';
import { describeWriteConfinement, resolveWriteConfinement, type WriteConfinement } from '../worker/landlock-confinement';
import { loadFlow, probeHarnessBinaries, type FlowValidationError, type LoadFlowResult } from '../flow/load';
import { formatSetting, parseSetFlag, type SettingsInput } from '../flow/settings';
import { addRunSettings, MANIFEST_SETTINGS_ENV, readRunSettings, saveRunSettings, takeManifestSettings } from '../run/run-settings';
import { formatHostLockWait, hostLockWaits } from '../run/host-lock-waits';
import { resolveHostLockDir } from '../worker/host-lock';
import { flowHarnesses } from '../flow/station-harnesses';
import { reclaimOrphanedWorkers } from '../dispatch/claim';
import { ensureCheckpointSchema, reconcileOnResume } from '../checkpoint/checkpoint';
import { runExecutor, resolveSlackFetchTimeoutMs, resolveSocketConnectionsOpenUrl, type SubflowSeam, type SubflowInvocation } from '../controller/executor';
import { createOpenAiAdapter, ModelGatewayError } from '../worker/openai-adapter';
import { cmdReply } from './reply';
import { renderFlow } from './explain-renderer';
import {
  startListener as startListenerImpl,
  type ListenerConfig,
  type StartListenerResult,
  type Listener,
} from '../ingress/listener';
import { parseEngineManifest } from '../ingress/manifest';
import type { RedriveLaunch } from '../ingress/recovery';
import { drainRuns } from '../ingress/drain';
import { createOwnedRuns, type OwnedRuns } from '../ingress/owned-runs';
import type { SpawnFailedAlert } from '../ingress/spawn';
import { socketDialOptions } from '../ingress/socket-proxy';
import { verifySlackSignature, type HitlResumeSpawn } from '../ingress/adapters/slack-events';
import type { SocketSeam } from '../ingress/adapters/slack-socket';
import { parseIngressBinding } from '../ingress/binding';
import { describeSchedule } from '../ingress/schedule';
import type { PruneSeam } from '../ingress/daily-retention';
import { redriveCapFromEnv } from '../ingress/redrive-cap';
import { clearRunCleanup, finishRunCleanup, formatRunCleanup, getRunCleanup, isRunCleaned } from '../run/run-cleanup';
import { cmdRuns, isPruneDryRun, readPruneOutcome } from './runs-prune';
import { formatHarnessEvent } from '../worker/harness-events-journal';
import type { StoredHarnessEvent, StoredJournalSpan } from '../persistence/db';

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface CliIO {
  out(line: string): void;
  err(line: string): void;
}

/**
 * Render the human-readable ingress failure line consumed by existing local
 * failure relays. Keep the field names and order stable until a delivering
 * alert channel replaces this stderr integration (issue #19 / #18).
 */
export function formatIngressAlert(alert: SpawnFailedAlert): string {
  return `[ingress alert] flow=${alert.flowId} event=${alert.eventId} channel=${alert.channel}: ${alert.reason}`;
}

export interface PrereqProbe {
  name: string;
  check(): { ok: boolean; detail?: string } | Promise<{ ok: boolean; detail?: string }>;
}

export interface SpawnedWorker {
  pid: number;
  send: (msg: WorkerMessage) => void;
  /** Hard-terminate a past-lease worker's subprocess on a planDrain hard_kill action. */
  kill?: () => void;
}

export interface SpawnWorkerArgs {
  cardId: string;
  station: string;
  /** Issue #230: the station's locked host lock file, which the worker inherits on HOST_LOCK_CHILD_FD. */
  hostLockFd?: number;
}

export type SpawnWorker = (args: SpawnWorkerArgs) => SpawnedWorker;

/** A wired worker pool: the spawn + single inbound-IPC seam runExecutor consumes, plus teardown. */
export interface WorkerPool {
  spawn: SpawnWorker;
  /** Register the ONE inbound handler (the kernel is the sole writer; NFR-3). */
  onMessage: (handler: (msg: WorkerMessage) => void) => void;
  /** Kill any workers still alive when the run ends (best-effort cleanup). */
  dispose: () => void;
}

export interface WorkerPoolArgs {
  /** A pooled station must use the cgroup parent recorded on the run lease. */
  cgroupParent?: string;
  /** Project root the worker uses as cwd for deterministic commands. */
  projectRoot: string;
  /** Send the workers' stdout to this process's stderr: with --json, stdout holds one JSON object (issue #216). */
  stdoutToStderr?: boolean;
}

/**
 * Build a real worker pool: one Bun subprocess per dispatched card, running the
 * `__worker <projectRoot>` entry. Each child's IPC is routed into the
 * single handler runExecutor registers via onMessage (the kernel is the sole DB
 * writer; NFR-3). Messages cross the wire as codec-validated strings. Exported so
 * the multi-process integration test drives the exact production spawn path.
 */
export function buildWorkerPool(args: WorkerPoolArgs, io: CliIO): WorkerPool {
  const { projectRoot } = args;
  let handler: ((msg: WorkerMessage) => void) | null = null;
  const live = new Set<ReturnType<typeof Bun.spawn>>();
  return {
    onMessage: (h) => {
      handler = h;
    },
    spawn: ({ cardId, station, hostLockFd }) => {
      const child = Bun.spawn(
        bunCommand(import.meta.path, ['__worker', projectRoot, ...(args.cgroupParent ? [args.cgroupParent] : [])]),
        {
          stdio: [
            'ignore',
            args.stdoutToStderr === true ? 2 : 'inherit',
            'inherit',
            ...(hostLockFd !== undefined ? [hostLockFd] : []),
          ],
          ipc(raw: unknown) {
            if (typeof raw !== 'string' || handler === null) return;
            const parsed = parseWorkerMessage(raw);
            if (parsed.ok) {
              handler(parsed.message);
            } else {
              io.err(
                `[pool] rejected IPC from worker (card ${cardId}, station ${station}): ${parsed.error}`,
              );
            }
          },
        },
      );
      live.add(child);
      void child.exited.then(() => live.delete(child));
      return {
        pid: child.pid,
        send: (msg: WorkerMessage) => child.send(serializeWorkerMessage(msg)),
        kill: () => {
          try {
            child.kill();
          } catch {
            /* already exited */
          }
        },
      };
    },
    dispose: () => {
      for (const c of live) {
        try {
          c.kill();
        } catch {
          /* already exited */
        }
      }
      live.clear();
    },
  };
}

/** Each caller's ceiling for this child, in that caller's token units. */
export interface CallerBudget {
  limit: number;
  weights?: FlowTokenWeights;
}

// Private parent-to-child transport. Consume before starting any workers.
function takeCallerBudgets(): CallerBudget[] {
  const raw = process.env.CONDUIT_SUBFLOW_BUDGETS;
  delete process.env.CONDUIT_SUBFLOW_BUDGETS;
  if (raw === undefined) return [];
  const budgets = JSON.parse(raw);
  if (!Array.isArray(budgets) || budgets.some(b => !b || !Number.isFinite(b.limit) ||
      b.limit < 0 || validateTokenWeights(b.weights).length)) throw new Error('Invalid subflow budget');
  return budgets;
}

type HaltCause = 'budget' | 'hitl';

export interface RunEngineArgs {
  /** Preserve why a driver halted even if a reply changes a card during exit. */
  onHalt?: (cause: HaltCause) => void;
  db: ConduitDB;
  flow: FlowConfig;
  projectRoot?: string;
  now: () => number;
  adapter: ModelAdapter;
  io: CliIO;
  concurrency?: number;
  spawn?: SpawnWorker;
  onMessage?: (handler: (msg: WorkerMessage) => void) => void;
  runId?: string;
  /**
   * Registry of engine-config-defined harness adapters (WI-560), resolved by
   * name at `kind: harness` station dispatch. Optional so pre-harness
   * RunEngineArgs literals keep compiling; buildProductionDeps populates it.
   */
  harnessRegistry?: HarnessRegistry;
  /**
   * Seam that runs a `kind: subflow` station's child flow to terminal state
   * (the original multi-flow engine work). Production spawns a `conduit run` subprocess and reads the
   * child's terminal state + journaled spend back off the shared DB; tests
   * inject fakes. Absent → subflow stations escalate to hold (config failure).
   */
  runSubflow?: SubflowSeam;
  /**
   * Run-budget ceilings imposed by a CALLER (the original multi-flow engine work): when this run is a
   * subflow child, the parent passes its remaining budget here and the
   * executor takes min(flow-declared, caller-imposed) — a child can never
   * out-spend either ceiling. Absent for top-level runs.
   */
  budgetMaxTokens?: number;
  /** The same for `max_cost_usd`. One number does for every caller: a dollar has no weights. */
  budgetMaxCostUsd?: number;
  callerBudgets?: CallerBudget[];
  budgetWallClockSeconds?: number;
  /**
   * Real-time sleep between ticks when the only reason a card can't dispatch is a
   * future release_at gate (the fan-out cache-warming stagger). Defaults to
   * setTimeout; tests inject a fast/immediate sleep so a fake advancing clock can
   * re-tick without burning wall-clock. Never used unless a card is release-gated.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Issue #122: decides whether overlapped harness calls can be write-confined
   * with Landlock on this host. Defaults to the process-wide probe
   * (`resolveWriteConfinement`); tests inject a fixed answer.
   */
  resolveWriteConfinement?: () => Promise<WriteConfinement>;
}

/** The address `conduit listen` binds its HTTP server to when `--bind` is absent (#44). */
export const DEFAULT_LISTEN_BIND = '127.0.0.1';

/** What `conduit listen` asks the serve seam to bind (#44). */
export interface ServeOptions {
  /**
   * The HTTP server to start, or null when no served binding needs an inbound
   * port (every binding is Socket Mode), in which case no port is opened.
   * `explicitBind` is false when `hostname` is the loopback default.
   */
  http: { port: number; hostname: string; explicitBind: boolean } | null;
  /** Issue #223: how long the first SIGTERM or SIGINT waits for live runs. 0 or omitted exits at once. */
  shutdownGraceSeconds?: number;
}

export interface CliDeps {
  /** Test seam for the interrupted driver's pre-dispatch cleanup check. */
  containment?: () => Promise<Containment>;
  io: CliIO;
  now: () => number;
  db: ConduitDB;
  adapter: ModelAdapter;
  /**
   * Drives the run and returns why it stopped, or null when every card is at
   * `done`. A test fake that returns nothing records no cause.
   */
  runEngine: (args: RunEngineArgs) => Promise<RunStopCause | null | void>;
  prereqs: PrereqProbe[];
  /** Checks for `conduit doctor` alone. `prereqs` also run before every run and listen. */
  doctorProbes?: PrereqProbe[];
  /**
   * Optional loader for the `conduit watch` module (issue #89), a test seam so
   * a load failure can be exercised. Defaults to a dynamic import, which keeps
   * the native renderer out of every other command.
   */
  loadWatch?: () => Promise<{ runWatch: (opts: import('../watch/command').RunWatchOptions) => Promise<number> }>;
  /**
   * Registry of engine-config-defined harness adapters (WI-560). Optional so
   * existing CliDeps literals keep compiling; buildProductionDeps populates
   * it. Threaded into RunEngineArgs at cmdRun/cmdResume so the harness
   * execution path (a later item) reads it from the run context.
   */
  harnessRegistry?: HarnessRegistry;
  /** Additional shipped adapter capabilities for cmdExplain only. */
  explainHarnessRegistry?: HarnessRegistry;
  /**
   * Optional per-run binding seam (WI-588): given the run's resolved
   * projectRoot, returns a HarnessRegistry whose adapters are confined to
   * that root. When present, cmdRun/cmdResume call this instead of reusing
   * `harnessRegistry` (which is bound to a load-time placeholder root and
   * must never be invoked) to build the registry threaded into RunEngineArgs.
   * Optional so existing CliDeps literals keep compiling; buildProductionDeps
   * populates it with the real binder.
   */
  bindHarnessRegistry?: (projectRoot: string) => HarnessRegistry;
  /**
   * Optional config-time definition registry (WI-592), exposing envAllowlist +
   * command per adapter — fields `harnessRegistry` deliberately strips (it's
   * bound via bindHarnessDefinitionsForIntrospection for load/probe use only).
   * cmdDoctor's flow-independent adapter listing reads from this so it can
   * warn on env-allowlist/command misconfigurations without weakening the
   * introspection registry's binding. Optional so existing CliDeps literals
   * keep compiling; buildProductionDeps populates it with the same
   * definition registry it already builds.
   */
  harnessDefinitions?: HarnessDefinitionRegistry;
  /**
   * Optional subflow child runner (the original multi-flow engine work): runs a `kind: subflow`
   * station's child flow to terminal state. Production spawns a `conduit run`
   * subprocess and reads the child's terminal state + journaled spend back
   * off the shared DB. Optional so existing CliDeps literals keep compiling.
   */
  runSubflow?: SubflowSeam;
  /**
   * Optional flow-aware probe factory, invoked by cmdDoctor only when a flow arg is
   * provided. Optional so existing CliDeps literals keep compiling; buildProductionDeps
   * populates it with the real factory.
   */
  flowProbes?: (flow: FlowConfig) => PrereqProbe[];
  /** Optional ingress listener seam — present in production; omitted in unit tests. */
  startListener?: (config: ListenerConfig) => Promise<StartListenerResult>;
  /**
   * Optional HTTP-serving seam — present in production, omitted in unit tests.
   *
   * When present, cmdListen hands the booted listener to this seam, which binds
   * an HTTP server when `opts.http` is non-null, starts the Socket Mode clients
   * and the re-drive sweep, and BLOCKS until a shutdown signal (SIGTERM/SIGINT).
   * When absent (the injected-seam test path), cmdListen returns immediately
   * after a successful boot so the lifecycle stays unit-testable without
   * binding a port.
   */
  serve?: (listener: Listener, opts: ServeOptions) => Promise<void>;
  /**
   * Optional worker-pool factory — present in production (real Bun.spawn workers),
   * omitted in unit tests that drive the synchronous path. cmdRun/cmdResume call
   * it only when concurrency > 1, then thread the resulting spawn + onMessage
   * seams into runEngine so deterministic stations run as out-of-process workers.
   */
  makeWorkerPool?: (args: WorkerPoolArgs) => WorkerPool;
  /** Set by `driveWithJson` under --json: how cmdRun and cmdResume say why they refused, or which run they drove. */
  report?: DriveReport;
}

// ---------------------------------------------------------------------------
// Probe builders — individually testable, injectable seams for doctor/pre-flight
// ---------------------------------------------------------------------------

interface StateDirProbeOptions {
  /**
   * Paths under this root must be backed by an actual mount. Defaults to /data,
   * the container state-volume mount point. Custom local DB paths only need the
   * writable probe so non-container development remains ergonomic.
   */
  requireMountRoot?: string;
  /** Test seam for synthetic mount tables. Defaults to /proc/self/mountinfo. */
  mountInfoPath?: string;
}

function decodeMountInfoPath(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_m, octal: string) =>
    String.fromCharCode(parseInt(octal, 8)),
  );
}

function pathIsUnder(root: string, candidate: string): boolean {
  const r = resolve(root);
  const c = resolve(candidate);
  return c === r || c.startsWith(`${r}/`);
}

function stateDirHasDedicatedMount(dir: string, mountInfoPath: string): boolean {
  let mountInfo: string;
  try {
    mountInfo = readFileSync(mountInfoPath, 'utf-8');
  } catch {
    return false;
  }

  const target = resolve(dir);
  for (const line of mountInfo.split('\n')) {
    if (!line.trim()) continue;
    const fields = line.split(' ');
    const mountPoint = fields[4] ? resolve(decodeMountInfoPath(fields[4])) : '';
    if (!mountPoint || mountPoint === '/') continue;
    if (target === mountPoint || target.startsWith(`${mountPoint}/`)) return true;
  }
  return false;
}

/**
 * State-dir write probe: create and immediately delete a temp file in the directory
 * that houses the state DB. A real write test (not a SELECT-1 read) so a read-only
 * bind mount is detected as a FAILURE, satisfying the FR-7 footgun guard.
 *
 * Replaces the legacy SELECT-1 check in buildProductionDeps.
 */
export function buildStateDirProbe(
  stateDbPath: string,
  options: StateDirProbeOptions = {},
): PrereqProbe {
  return {
    name: 'state_db_volume',
    check() {
      const dir = dirname(stateDbPath);
      const requireMountRoot = resolve(options.requireMountRoot ?? '/data');
      const mountInfoPath = options.mountInfoPath ?? '/proc/self/mountinfo';
      const probeFile = join(dir, `.conduit-write-probe-${process.pid}`);
      let created = false;
      try {
        writeFileSync(probeFile, 'probe', 'utf-8');
        created = true;
      } catch {
        return {
          ok: false,
          detail: `state directory is not writable — mount a writable volume at ${dir}`,
        };
      } finally {
        if (created) {
          try {
            rmSync(probeFile);
          } catch {
            /* ignore cleanup errors */
          }
        }
      }

      if (pathIsUnder(requireMountRoot, dir) && !stateDirHasDedicatedMount(dir, mountInfoPath)) {
        return {
          ok: false,
          detail: `state directory is writable but is not a mounted volume — mount a Docker volume at ${requireMountRoot}`,
        };
      }

      return { ok: true };
    },
  };
}

/**
 * Project-root presence probe.
 *
 * Three cases:
 *  - undefined      — env var was never set (missing from environment entirely) → FAIL
 *  - "" (empty)     — env var is set but empty (engine image with no flow baked in) → ok no-op
 *  - non-empty path — CONDUIT_PROJECT_ROOT is configured; FAIL only when that path is absent
 */
export function buildProjectRootProbe(projectRoot: string | undefined): PrereqProbe {
  return {
    name: 'project-root-present',
    check() {
      if (projectRoot === undefined) {
        return { ok: false, detail: 'project root is not configured' };
      }
      if (projectRoot === '') {
        return { ok: true, detail: 'no project root configured' };
      }
      if (!existsSync(projectRoot)) {
        return {
          ok: false,
          detail: `project root directory not found: ${projectRoot} — set CONDUIT_PROJECT_ROOT to an existing path`,
        };
      }
      return { ok: true };
    },
  };
}

/**
 * Process-containment probe (issue #77): reports whether station and harness
 * processes run in a per-invocation cgroup or under the process-group kill
 * alone. Never FAILs: the fallback is a weaker guarantee, not a broken
 * install, and a default Docker container has no writable cgroup. It is
 * reported so the weaker guarantee is visible before anything dispatches.
 */
export function buildProcessContainmentProbe(
  resolveMechanism: () => Promise<Containment> = resolveContainment,
): PrereqProbe {
  return {
    name: 'process-containment',
    async check() {
      const containment = await resolveMechanism();
      const detail = describeContainment(containment);
      return { ok: true, detail: containment.mechanism === 'cgroup' ? detail : `warning: ${detail}` };
    },
  };
}

/**
 * Start-folder probe: whether this Bun leaves the files of the folder it starts
 * in alone, with the flags of the documented start command and with those of the
 * engine's own processes. Never FAILs: a run still works, but a nearby `.env`
 * then reaches the commands of a flow, or a nearby `bunfig.toml` runs code.
 */
export function buildStartFolderProbe(check: (flags: readonly string[]) => Promise<StartFolderCheck> = checkStartFolder): PrereqProbe {
  return {
    name: 'start-folder',
    async check() {
      const [start, child] = [await check(START_FLAGS), await check(CHILD_FLAGS)];
      const error = 'error' in start ? start.error : 'error' in child ? child.error : undefined;
      if (error !== undefined) {
        return { ok: true, detail: `warning: could not check which files Bun ${Bun.version} reads from the folder it starts in: ${error}` };
      }
      const readBy = (found: StartFolderCheck): string => ('read' in found ? found.read.join(' and ') : '');
      if (readBy(child) !== '') {
        return { ok: true, detail: `warning: Bun ${Bun.version} still reads ${readBy(child)} from the folder it starts in, in the engine's own processes too. Use the Bun version the engine image has` };
      }
      if (readBy(start) !== '') {
        return { ok: true, detail: `warning: Bun ${Bun.version} still reads ${readBy(start)} from the folder it starts in when it is started with ${START_FLAGS.join(' ')}. Add --env-file=/dev/null to that command, or use the Bun version the engine image has` };
      }
      return { ok: true, detail: `Bun ${Bun.version} reads no .env or bunfig.toml from the folder it starts in when it is told not to` };
    },
  };
}

/**
 * Write-confinement probe (issue #122): reports whether overlapped harness
 * calls can run under Landlock on this host, through the same once-per-process
 * probe the executor uses. Never FAILs: without it, cards of `overlap: true`
 * stations run one at a time, which is slower but not broken. Reported so an
 * operator who expects overlap sees why it will not happen.
 */
export function buildWriteConfinementProbe(
  resolveConfinement: () => Promise<WriteConfinement> = resolveWriteConfinement,
): PrereqProbe {
  return {
    name: 'write-confinement',
    async check() {
      const confinement = await resolveConfinement();
      const detail = describeWriteConfinement(confinement);
      return { ok: true, detail: confinement.available ? detail : `warning: ${detail}` };
    },
  };
}

/**
 * run_as probe (issue #181): for each login a harness child is configured to
 * run as (the engine default `CONDUIT_HARNESS_USER`, and with a flow argument
 * each station's `worker.run_as`), whether the login exists, the kernel holds
 * the capabilities to switch to it, the kernel's user is in its group, and a
 * process started as it can be ended (./run-as-probe.ts). FAILs with a
 * sentence naming what is missing: a station configured this way would hold.
 * Added to doctor's list only when a login is configured.
 */
export function buildRunAsProbe(
  names: readonly string[],
  check: (name: string) => Promise<{ ok: true; detail: string } | { ok: false; reason: string }> = (name) => checkRunAs(name),
  notice: () => string | undefined = () => undefined,
): PrereqProbe {
  return {
    name: 'run-as',
    async check() {
      const details: string[] = [];
      for (const name of [...new Set(names)]) {
        const result = await check(name);
        if (!result.ok) return { ok: false, detail: `run_as '${name}': ${result.reason}` };
        details.push(result.detail);
      }
      // Issue #181: a notice, not a failure, when a child would authenticate from a copied credentials file.
      const extra = notice();
      return { ok: true, detail: [...details, ...(extra !== undefined ? [extra] : [])].join('; ') };
    },
  };
}

/** The credentials-copy notice for the configured adapters (issue #181), limited to `adapters` when given. */
function runAsCredentialNotice(adapters?: readonly string[]): string | undefined {
  const parsed = parseHarnessConfig(process.env);
  return parsed.ok ? credentialCopyNotice(parsed.defs, process.env, adapters) : undefined;
}

/** The run_as logins a flow's harness stations name (issue #181). */
export function flowRunAsUsers(flow: FlowConfig): string[] {
  return Object.values(flow.stations).flatMap((station) => (station.run_as !== undefined ? [station.run_as] : []));
}

/** The deterministic stations of a flow that keep the switch capabilities (issue #191). */
export function flowSwitchCapsStations(flow: FlowConfig): string[] {
  return Object.entries(flow.stations).flatMap(([id, station]) => (station.switch_caps !== undefined ? [id] : []));
}

/** The deterministic stations of a flow that hold a host lock (issue #230). */
export function flowHostLockStations(flow: FlowConfig): string[] {
  return Object.entries(flow.stations).flatMap(([id, station]) => (station.host_lock !== undefined ? [id] : []));
}

/**
 * host-lock probe (issue #230): for a flow with `worker.host_lock`, whether the
 * folder the lock files live in can be used. `conduit run` and `conduit resume`
 * refuse to start on the same check. Added to doctor's list only for such a flow.
 */
export function buildHostLockProbe(stations: readonly string[], resolveDir = resolveHostLockDir): PrereqProbe {
  const named = `needed by station(s) ${stations.map((id) => `'${id}'`).join(', ')}`;
  return {
    name: 'host-lock',
    check() {
      const result = resolveDir();
      return result.ok ? { ok: true, detail: `lock files in '${result.dir}', ${named}` } : { ok: false, detail: `${result.reason}, ${named}` };
    },
  };
}

/** Refuse a run whose flow uses a host lock it could never take (issue #230). True when refused. */
function refuseWithoutHostLockDir(deps: CliDeps, flow: FlowConfig): boolean {
  const stations = flowHostLockStations(flow);
  const dir = stations.length > 0 ? resolveHostLockDir() : null;
  if (dir === null || dir.ok) return false;
  refuse(deps, 'preflight_failed', `error: worker.host_lock at station(s) ${stations.map((id) => `'${id}'`).join(', ')} cannot be used: ${dir.reason}`);
  return true;
}

export const SWITCH_CAPS_NO_CGROUP_NOTICE =
  'no cgroup containment is available here, so at a timeout the kernel can end only processes of its own user: ' +
  'a descendant the station started as another user outlives the station unless the station ends it';

/**
 * switch_caps probe (issue #191): for a flow whose deterministic stations
 * declare `worker.switch_caps: keep`, whether the kernel can start them with
 * CAP_SETUID and CAP_SETGID (./run-as-probe.ts `checkSwitchCaps`). FAILs with a
 * sentence naming the stations and what is missing: those stations would hold.
 * Added to doctor's list only when a station declares the key. Stays ok without cgroup containment, with a
 * notice that a descendant started as another user outlives the station's timeout.
 */
export function buildSwitchCapsProbe(
  stations: readonly string[],
  check: () => { ok: true; detail: string } | { ok: false; reason: string } = () => checkSwitchCaps(),
  resolveMechanism: () => Promise<Containment> = resolveContainment,
): PrereqProbe {
  const named = `${stations.length === 1 ? 'station' : 'stations'} ${stations.map((id) => `'${id}'`).join(', ')} ${stations.length === 1 ? 'keeps' : 'keep'}`;
  return {
    name: 'switch-caps',
    async check() {
      const result = check();
      if (result.ok) {
        const mechanism = await resolveMechanism();
        const notice = mechanism.mechanism === 'cgroup' ? '' : `. Notice: ${SWITCH_CAPS_NO_CGROUP_NOTICE} (${mechanism.reason})`;
        return { ok: true, detail: `${named} the switch capabilities: ${result.detail}${notice}` };
      }
      return { ok: false, detail: `${named} the switch capabilities (worker.switch_caps: keep), and ${result.reason}` };
    },
  };
}

/**
 * Flow-prerequisites probe: for each name in the prerequisites list (from
 * FlowConfig.prerequisites, WI-434), verify it is present on PATH via Bun.which.
 * Reports FAIL naming every missing package, not just the first.
 */
export function buildFlowPrereqsProbe(prerequisites: readonly string[]): PrereqProbe {
  return {
    name: 'flow-prereqs-present',
    check() {
      const missing = prerequisites.filter((pkg) => Bun.which(pkg) === null);
      if (missing.length > 0) {
        return { ok: false, detail: `missing system packages: ${missing.join(', ')}` };
      }
      return { ok: true };
    },
  };
}

/**
 * Default HTTP connect implementation for buildModelEndpointProbe.
 * Tries HEAD first (lightweight); falls back to GET if HEAD fails.
 */
async function defaultModelEndpointConnect(baseUrl: string): Promise<boolean> {
  const probeUrl = `${baseUrl.replace(/\/+$/, '')}/models`;
  // Bound both probes on the shared network-fetch budget so an unreachable
  // endpoint fails `conduit doctor` fast instead of hanging it (same stall class
  // as the Slack transport fix; SLACK_FETCH_TIMEOUT_MS is the operator knob).
  try {
    const headResp = await fetch(probeUrl, {
      method: 'HEAD',
      signal: AbortSignal.timeout(resolveSlackFetchTimeoutMs()),
    });
    if (headResp.ok) return true;
    const getResp = await fetch(probeUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(resolveSlackFetchTimeoutMs()),
    });
    return getResp.ok;
  } catch {
    return false;
  }
}

/**
 * Model-endpoint reachability probe: attempts an HTTP HEAD/GET to the configured
 * base URL's OpenAI-compatible /models endpoint. The `connect` seam is
 * injectable for unit tests (no real network I/O).
 * When baseUrl is undefined, reports FAIL naming CONDUIT_BASE_URL so the operator
 * knows which env var to set. When connect throws, the error is swallowed and
 * reported as FAIL (never crashes the doctor run).
 */
export function buildModelEndpointProbe(
  baseUrl: string | undefined,
  connect: (url: string) => Promise<boolean> = defaultModelEndpointConnect,
): PrereqProbe {
  return {
    name: 'model-endpoint-reachable',
    async check() {
      if (!baseUrl) {
        return {
          ok: false,
          detail: 'CONDUIT_BASE_URL is not set — configure the model endpoint URL',
        };
      }
      try {
        const reachable = await connect(baseUrl);
        if (!reachable) {
          return { ok: false, detail: `model endpoint unreachable: ${baseUrl}` };
        }
        return { ok: true };
      } catch {
        return { ok: false, detail: `model endpoint unreachable: ${baseUrl}` };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Pre-flight gate — shared by cmdRun and cmdListen (FR-2)
// ---------------------------------------------------------------------------

/**
 * Run all base prereq probes and print each result. Returns true if every probe
 * passes, false if any fails. Used as a pre-flight gate before dispatch/boot so
 * environmental issues are caught before any irreversible work starts.
 */
async function runPreflightGate(deps: CliDeps): Promise<boolean> {
  let anyFail = false;
  for (const probe of deps.prereqs) {
    const result = await probe.check();
    const status = result.ok ? 'ok' : 'FAIL';
    const detail = result.detail ? ` — ${result.detail}` : '';
    deps.io.out(`  ${probe.name}: ${status}${detail}`);
    if (!result.ok) {
      anyFail = true;
      deps.report?.fail('preflight_failed', `${probe.name}${result.detail ? `: ${result.detail}` : ''}`);
    }
  }
  return !anyFail;
}

function reportDriveTimeError(deps: CliDeps, runId: string): (err: unknown) => void {
  return (err) => deps.io.err(`run: could not save the time run ${JSON.stringify(runId)} was driven: ${String(err)}`);
}

/** Say why a run or resume is refused: on stderr, and with a code in the --json error. */
function refuse(deps: CliDeps, code: JsonErrorCode, message: string): void {
  deps.io.err(message);
  deps.report?.fail(code, message);
}

// ---------------------------------------------------------------------------
// run_meta — CLI-managed table for pinned flow version
// ---------------------------------------------------------------------------

function ensureRunMetaTable(stateDb: Database): void {
  stateDb.exec(
    `CREATE TABLE IF NOT EXISTS run_meta (
       key   TEXT PRIMARY KEY,
       value TEXT NOT NULL
     )`,
  );
}

/**
 * Upsert the pinned flow version in the CLI-managed run_meta table.
 * The binary pins the version on each `run` so `resume` can detect schema drift.
 */
export function setPinnedFlowVersion(db: ConduitDB, version: number): void {
  const stateDb = db.getStateDb();
  ensureRunMetaTable(stateDb);
  stateDb
    .prepare(
      `INSERT INTO run_meta (key, value) VALUES ('pinned_flow_version', $value)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run({ $value: String(version) });
}

/**
 * Persist a terminal status + outcome onto the `runs` row (#2).
 *
 * Runs are inserted as status='running' by registerRun and were never advanced,
 * so (a) bare `conduit resume` re-selected completed runs forever and (b)
 * getRunState reported outcome='unknown'. We write a terminal status that the
 * resume-selection query (`status NOT IN ('done', ...)`) excludes — `'done'` for
 * a clean finish, `'halted'` for a stalled/held finish. `'halted'` is left
 * RESUMABLE on purpose (not in the exclude list) so an operator can re-drive it.
 *
 * Done inline (not on ConduitDB) because db.ts is owned by another agent; uses
 * the same prepared-statement seam other run-meta mutations in this file use.
 */
export function updateRunStatus(
  db: ConduitDB,
  runId: string,
  status: string,
  outcome: string | null,
  /** Why the run stopped (issue #217). Null for a run that is starting. */
  stop: RunStopCause | null,
): void {
  db.getStateDb()
    .prepare(`UPDATE runs SET status = $status, outcome = $outcome, stop_cause_json = $stop WHERE run_id = $run_id`)
    .run({ $status: status, $outcome: outcome, $stop: stop === null ? null : JSON.stringify(stop), $run_id: runId });
}

/**
 * The cause for a run the engine never finished driving: it threw, or the
 * launch failed first. A run with no cards has nothing to resume, which
 * `getRunState` reports as `launch_failed`, so its cause says the same.
 */
function failureStop(db: ConduitDB, runId: string, err: unknown): RunStopCause {
  const message = safeErrorText(err);
  if (!db.getStateDb().query('SELECT 1 FROM cards WHERE run_id = ? LIMIT 1').get(runId)) {
    return runStop('launch_failed', {}, message);
  }
  return runStop('engine_error', err instanceof ModelGatewayError ? { http_status: err.httpStatus } : {}, message);
}

/**
 * Record a run whose engine threw while `conduit resume` drove it. The caller
 * still holds the lease and releases it. Never throws, so the error that
 * caused it is the one reported.
 */
function recordEngineFailure(deps: CliDeps, runId: string, err: unknown): void {
  try {
    updateRunStatus(deps.db, runId, 'halted', 'halted', failureStop(deps.db, runId, err));
  } catch (recordErr) {
    deps.io.err(`resume: could not record why run ${JSON.stringify(runId)} stopped: ${String(recordErr)}`);
  }
}

/**
 * Record how the engine left a run, and — when it parked — tell the operator
 * when and how to continue (issue #7).
 *
 * A run whose every unfinished card is waiting on a provider reset stays
 * `'halted'` (so the resume sweep still selects it) but is recorded with
 * outcome `'parked'`: nothing failed, and the andon that stopped it only
 * bounded how long the process would wait. Recording it as a plain halt
 * printed a "did not reach done" failure summary for a run that was merely
 * told to come back later. The predicate lives in one place
 * (getRunParkedRelease) so run and resume cannot drift apart.
 *
 * Returns whether the run parked, so cmdRun can keep its failure summary for
 * the halts that ARE failures.
 */
function recordRunExit(
  deps: CliDeps,
  runId: string,
  completed: boolean,
  flowPath: string,
  /** Why the engine stopped. Not recorded for a completed run. */
  stop: RunStopCause | null,
  cause?: HaltCause,
): { parked: boolean } {
  const parked = completed ? null : getRunParkedRelease(deps.db, runId, deps.now());
  const status = completed ? 'done' : 'halted';
  const outcome = completed ? 'complete' : parked ? 'parked' : 'halted';
  const haltCause = outcome === 'halted' ? cause ?? null : null;
  const stopJson = completed || stop === null ? null : JSON.stringify(stop);
  const state = deps.db.getStateDb();
  // Publish the verdict and release ownership in one write. A later driver
  // must never have its verdict overwritten by the process it replaced.
  try {
    withBusyRetry(() => state.query(`
      UPDATE runs SET status = ?, outcome = ?, halt_cause = ?, stop_cause_json = ?, holder_pid = NULL, holder_start_time = NULL,
                      holder_clock = NULL, holder_cgroup = NULL, lease_acquired_at = NULL
      WHERE run_id = ? AND holder_pid = ?
    `).run(status, outcome, haltCause, stopJson, runId, process.pid));
  } catch (err) {
    // If only the release fails, a dead PID must not turn a deliberate
    // budget halt into another invocation with a fresh budget.
    withBusyRetry(() => state.query(`
      UPDATE runs SET status = ?, outcome = ?, halt_cause = ?, stop_cause_json = ?, resume_stopped = CASE WHEN ? = 'complete' THEN 0 ELSE 1 END
      WHERE run_id = ? AND holder_pid = ?
    `).run(status, outcome, haltCause, stopJson, outcome, runId, process.pid));
    deps.io.err(`run: could not release lease for ${JSON.stringify(runId)}. Check the run manually. ${String(err)}`);
  }
  if (parked !== null) {
    deps.io.err(`run ${JSON.stringify(runId)} ${formatParkedRun(runId, flowPath, parked.releaseAt)}`);
  }
  return { parked: parked !== null };
}

/**
 * Argument vector (after `run`) for a subflow child invocation (the original multi-flow engine work).
 * Pure and exported so the production seam's CLI contract is unit-testable:
 * the child gets its derived run id, the PARENT's project root (v1 contract —
 * the parent reads the child's declared outputs directly), the calling
 * station's input artifact as seed, and the parent's remaining budget as its
 * ceiling (min()ed with the child's own declaration by runExecutor).
 */
export function buildSubflowRunArgv(invocation: SubflowInvocation): string[] {
  return [
    invocation.flowPath,
    '--run-id',
    invocation.runId,
    '--project-root',
    invocation.projectRoot,
    ...(invocation.seedPath !== undefined ? ['--input', invocation.seedPath] : []),
    ...(invocation.budgetMaxTokens !== undefined
      ? ['--budget-tokens', String(invocation.budgetMaxTokens)]
      : []),
    ...(invocation.budgetMaxCostUsd !== undefined ? ['--budget-cost-usd', String(invocation.budgetMaxCostUsd)] : []),
    ...(invocation.budgetWallClockSeconds !== undefined
      ? ['--budget-wall-clock-seconds', String(invocation.budgetWallClockSeconds)]
      : []),
  ];
}

/**
 * Format the operator-facing message for a run-lease conflict (the original run-lock and busy-retry work):
 * names the run id, the live holder's pid, and the remediation (wait, or let
 * the automatic dead-holder reclaim on the next attempt take over).
 */
function formatRunLeaseConflict(runId: string, holderPid: number): string {
  return (
    `error: another conduit process (pid ${holderPid}) is driving run ${JSON.stringify(runId)} ` +
    `on this DB; wait for it to finish, or if it crashed the lease will be reclaimed ` +
    `automatically on the next attempt.`
  );
}

/**
 * Format the operator-facing message when a bare (unscoped) `conduit resume`
 * sweep skips one run because another live process holds its lease. Unlike
 * formatRunLeaseConflict, this is NOT fatal to the sweep — the sweep continues
 * on to the remaining runs, so the message says "skipping" rather than "error".
 */
function formatRunLeaseSkip(runId: string, holderPid: number): string {
  return (
    `warning: skipping run ${JSON.stringify(runId)} — another conduit process ` +
    `(pid ${holderPid}) is driving it on this DB.`
  );
}

/**
 * Render a RunStateResult as a single human-readable line (#5/#11).
 *
 * Replaces the raw `JSON.stringify(state)` dump on the existing-run and
 * `run status` paths with a stable, script-readable summary: run id, status,
 * and either the outcome (terminal) or the held-card count (held). `grant` is
 * what a manual resume adds, shown once the listener has stopped trying.
 */
export function formatRunState(runId: string, state: RunStateResult, grant: string | undefined, canResume: boolean): string {
  switch (state.status) {
    case 'not_found':
      return `run ${runId}: not_found`;
    case 'running':
      return `run ${runId}: running`;
    case 'held':
      return `run ${runId}: held (${state.heldCards.length} held card${state.heldCards.length === 1 ? '' : 's'})`;
    case 'parked':
      return `run ${runId}: ${formatParkedRun(runId, state.flow, state.releaseAt)}`;
    case 'halted':
      if (state.recovery === 'pending') return `run ${runId}: interrupted. The listener will resume this run.`;
      if (state.recovery === 'stopped') {
        return `run ${runId}: the listener stopped trying.${grant && canResume ? ` ${grant}` : ''} ${formatHaltedRun(runId, state, canResume)}`;
      }
      return `run ${runId}: ${formatHaltedRun(runId, state, canResume)}`;
    case 'launch_failed':
      return `run ${runId}: ${formatLaunchFailedRun()}`;
    case 'terminal':
      return `run ${runId}: terminal (outcome=${state.outcome})`;
  }
}

/** The state line of `conduit run status`, and when the run's files were removed (issue #222). */
function printRunState(runId: string, state: RunStateResult, deps: CliDeps): void {
  const cleanup = getRunCleanup(deps.db, runId);
  deps.io.out(formatRunState(runId, state, manualResumeGrant(deps.db, runId), cleanup === null));
  if (cleanup !== null) deps.io.out(formatRunCleanup(cleanup));
}

/**
 * Return the pinned flow version from a prior `run`, or null if none was pinned.
 */
export function getPinnedFlowVersion(db: ConduitDB): number | null {
  const stateDb = db.getStateDb();
  ensureRunMetaTable(stateDb);
  const row = stateDb
    .prepare(`SELECT value FROM run_meta WHERE key = 'pinned_flow_version'`)
    .get() as { value: string } | undefined;
  if (!row) return null;
  return Number(row.value);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/**
 * Parse and validate the --concurrency flag value from an argv array.
 * Returns the parsed integer, or undefined if the flag is absent.
 * Writes an error to io.err and returns null on invalid input.
 */
function parseConcurrencyFlag(
  argv: string[],
  io: { err: (msg: string) => void },
): number | undefined | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--concurrency') {
      if (i + 1 < argv.length) {
        const raw = argv[i + 1]!;
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 1) {
          io.err(`invalid --concurrency value ${JSON.stringify(raw)}: must be an integer ≥ 1`);
          return null;
        }
        return parsed;
      } else {
        io.err('invalid --concurrency flag: a value is required (e.g. --concurrency 4)');
        return null;
      }
    }
  }
  return undefined; // flag not present
}

/** A dollar amount for `--budget-cost-usd`, or undefined when it is not one. */
function parseDollars(text: string): number | undefined {
  const value = text.trim() === '' ? NaN : Number(text);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseProjectRootFlag(
  argv: string[],
  io: { err: (msg: string) => void },
): string | undefined | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--project-root') {
      const raw = argv[i + 1];
      if (raw === undefined || raw.startsWith('--')) {
        io.err('invalid --project-root flag: a directory is required (e.g. --project-root /path/to/project)');
        return null;
      }
      const projectRoot = resolve(raw);
      if (!existsSync(projectRoot)) {
        io.err(`invalid --project-root ${JSON.stringify(raw)}: directory does not exist`);
        return null;
      }
      try {
        if (!statSync(projectRoot).isDirectory()) {
          io.err(`invalid --project-root ${JSON.stringify(raw)}: path is not a directory`);
          return null;
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        io.err(`invalid --project-root ${JSON.stringify(raw)}: ${detail}`);
        return null;
      }
      return projectRoot;
    }
  }
  return undefined;
}

/**
 * Build an operator-facing summary of every card that did NOT reach the
 * 'done' terminal on a halted run (the original silent deterministic-failure work). Exit code 1 alone tells the
 * operator nothing actionable — they were left to go spelunking through
 * `journal inspect` card-by-card. This lists, per non-done card: its id, the
 * lane it ended in (scrap/hold, or the station it's stuck at), the station it
 * was actually working when it stopped, its attempt count, and — when a
 * card_log 'terminal' entry exists — the last recorded failure reason, so the
 * common scrap/hold triage doesn't require a separate round-trip.
 *
 * READ-ONLY: reads `cards` + card_log only, scoped to runId. Mirrors the
 * access pattern `journal inspect` already uses (getCardLogForRun).
 */
export function buildHaltedRunSummary(db: ConduitDB, runId: string): string[] {
  const rows = db
    .getStateDb()
    .prepare("SELECT id, lane, status, attempt, stop_cause_json FROM cards WHERE run_id = $run_id AND lane != 'done' ORDER BY id")
    .all({ $run_id: runId }) as Parameters<typeof describeStoppedCard>[2][];

  return rows.map((row) => {
    const { station, reason } = describeStoppedCard(db, runId, row);
    return `  ${row.id}: lane=${row.lane} station=${station} attempt=${row.attempt}${reason === null ? '' : ` — ${reason}`}`;
  });
}

/**
 * Print the halted-run summary (the original silent deterministic-failure work) to stderr, scoped to the
 * `return 1` path only — a completed run must print nothing new. No-ops
 * when there are no non-done cards (defensive; callers only invoke this when
 * `completed` is already false).
 */
function printHaltedRunSummary(deps: CliDeps, runId: string): void {
  const lines = buildHaltedRunSummary(deps.db, runId);
  if (lines.length === 0) return;
  deps.io.err(`run ${JSON.stringify(runId)} halted — ${lines.length} card(s) did not reach done:`);
  for (const line of lines) deps.io.err(line);
  for (const fallback of runFallbacks(deps.db, runId)) deps.io.err(`  ${formatFallback(fallback)}`);
  const cost = formatCostLine(deps.db, runId);
  if (cost !== null) deps.io.err(`  ${cost}`);
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

type AppendPassAdmission =
  | { ok: true; passNumber: number; budgetMaxTokens?: number; budgetMaxCostUsd?: number }
  | { ok: false; code: number };

/**
 * Every event in `passEvents` already consumed by some earlier pass (issue
 * #36). `recordPassEvents`' `event_id` primary
 * key means launching any of these again would either replay the event or
 * throw a raw constraint violation, so the caller must decide up front.
 */
function findAppliedPassEvents(
  db: ConduitDB,
  passEvents: readonly string[],
): Array<{ eventId: string; runId: string; pass: number }> {
  const applied: Array<{ eventId: string; runId: string; pass: number }> = [];
  for (const eventId of passEvents) {
    const found = db.getPassForEvent(eventId);
    if (found !== null) applied.push({ eventId, runId: found.run_id, pass: found.pass });
  }
  return applied;
}

/**
 * Decide what a `--pass-event` launch should do about events already
 * consumed by an earlier pass (issue #36).
 *
 *   - none of `passEvents` consumed: nothing to decide, returns `null` and
 *     the caller proceeds;
 *   - every one of `passEvents` already consumed: a harmless repeat launch
 *     (e.g. a listener that lost the first launch's exit code) — exit 0,
 *     print which pass already covers them, seed nothing;
 *   - only SOME of `passEvents` already consumed: the launch is ambiguous —
 *     its input already carries a consumed event's content mixed with a new
 *     one, and a pass runs once over one input, so honouring it would
 *     silently drop the new event(s). Refuse loudly (EXIT_PASS_REFUSED)
 *     naming the consumed event(s) and the pass that covers each, rather
 *     than guessing.
 *
 * Shared between `admitAppendPass` (a later pass) and `cmdRun`'s plain
 * `--pass-event` (pass 1 of a fresh run), since the same ambiguity applies to
 * both and `run_pass_events.event_id` is a primary key with no run scoping.
 */
/**
 * The "already consumed … nothing to do" message printed whenever every one
 * of a launch's `--pass-event` ids turns out to have been applied already —
 * whether `decidePassEventAdmission`'s pre-check finds that up front, or the
 * seed transaction's race handler discovers it only after losing a race to a
 * concurrent launch that happened to consume all of them (below).
 */
function formatPassEventNothingToDoMessage(applied: Array<{ eventId: string; runId: string; pass: number }>): string {
  const first = applied[0]!;
  return (
    `event ${JSON.stringify(first.eventId)} was already consumed by pass ${first.pass} of run ` +
    `${JSON.stringify(first.runId)}; nothing to do`
  );
}

function decidePassEventAdmission(deps: CliDeps, passEvents: readonly string[]): number | null {
  if (passEvents.length === 0) return null;
  const applied = findAppliedPassEvents(deps.db, passEvents);
  if (applied.length === 0) return null;

  if (applied.length === passEvents.length) {
    deps.io.out(formatPassEventNothingToDoMessage(applied));
    deps.report?.ran(applied[0]!.runId);
    return 0;
  }

  const detail = applied
    .map(
      (a) =>
        `event ${JSON.stringify(a.eventId)} was already consumed by pass ${a.pass} of run ${JSON.stringify(a.runId)}`,
    )
    .join('; ');
  refuse(
    deps,
    'pass_refused',
    `error: refusing this launch — it mixes ${applied.length} already-consumed --pass-event id(s) with ` +
      `${passEvents.length - applied.length} new one(s) (${detail}); refusing rather than silently dropping ` +
      `the new event(s)`,
  );
  return EXIT_PASS_REFUSED;
}

/**
 * Whether `err` is the raw SQLite PRIMARY KEY violation `recordPassEvents`
 * throws on `run_pass_events.event_id`:
 * a concurrent launch consumed one of `passEvents` in the window between
 * `decidePassEventAdmission`'s pre-check and the seed transaction below. The
 * pass-1 path holds no lease across that window at all; the leased
 * `--append-pass` path re-checks under the lease but is caught here too, as a
 * second line of defense. Matched on both the SQLite error code and the
 * table name so an unrelated PRIMARY KEY violation is never mistaken for this
 * race and silently swallowed.
 */
function isPassEventRaceViolation(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err as { code?: string }).code === 'SQLITE_CONSTRAINT_PRIMARYKEY' &&
    err.message.includes('run_pass_events')
  );
}

/**
 * The same "refuse loudly" message `decidePassEventAdmission` produces, built
 * from a re-query (`findAppliedPassEvents`) after `isPassEventRaceViolation`
 * catches the seed transaction's own constraint violation — the pre-check
 * missed these events because the concurrent launch that consumed them landed
 * after it ran.
 */
function formatPassEventRaceRefusal(applied: Array<{ eventId: string; runId: string; pass: number }>): string {
  const detail = applied
    .map(
      (a) =>
        `event ${JSON.stringify(a.eventId)} was already consumed by pass ${a.pass} of run ${JSON.stringify(a.runId)}`,
    )
    .join('; ');
  return (
    `a concurrent launch consumed ${applied.length} of these --pass-event id(s) between the admission check ` +
    `and this launch's own seed (${detail}); refusing rather than mixing already-consumed input into a new pass`
  );
}

/**
 * Admit a `--append-pass` invocation (issue #36), or say why not.
 *
 *   - the run must exist, recorded against this flow path and project root
 *     (exit 1 otherwise: the invocation names the wrong run);
 *   - the run lease must be free (EXIT_RUN_LEASE_CONFLICT); it is taken here
 *     and held, so the state below cannot change under the pass;
 *   - when EVERY event in `passEvents` was already consumed by a pass, the
 *     invocation is a repeat launch of that pass: it exits 0 without seeding
 *     anything, lease released, so a listener that lost the first launch's
 *     exit can never run the same event twice. When only SOME of them were
 *     already consumed, the launch is ambiguous (its input already carries a
 *     consumed event's content mixed with a new one) — refuse loudly with
 *     EXIT_PASS_REFUSED, lease released, rather than silently dropping the
 *     new event(s) (the listener itself never
 *     sends a mixed set, since it filters consumed events via
 *     run_pass_events, so this only guards a caller outside that contract);
 *   - the run's previous pass must have concluded (run-passes.ts
 *     checkRunAppendable), and the run must have run-token budget
 *     left when the flow declares one (EXIT_PASS_REFUSED, lease released).
 *
 * The input fingerprint is deliberately not compared: every pass has new
 * input. runs.input_fingerprint keeps the first pass's value, so re-running
 * the run's founding command still reports the existing run rather than a
 * conflict.
 */
function admitAppendPass(
  deps: CliDeps,
  runId: string,
  flowPath: string,
  projectRoot: string,
  flow: FlowConfig,
  passEvents: readonly string[],
): AppendPassAdmission {
  const run = deps.db.getRun(runId);
  if (run === null) {
    refuse(deps, 'pass_refused', `error: cannot append a pass to run ${JSON.stringify(runId)}: the run does not exist`);
    return { ok: false, code: 1 };
  }
  if (run.flow !== flowPath) {
    refuse(
      deps,
      'pass_refused',
      `error: cannot append a pass to run ${JSON.stringify(runId)}: it was recorded against a different flow ` +
        `(${JSON.stringify(run.flow)})`,
    );
    return { ok: false, code: 1 };
  }
  if ((run.project_root ?? null) !== projectRoot) {
    refuse(
      deps,
      'pass_refused',
      `error: cannot append a pass to run ${JSON.stringify(runId)}: it was recorded against a different project root ` +
        `(${JSON.stringify(run.project_root)})`,
    );
    return { ok: false, code: 1 };
  }

  const lease = acquireRunLease(deps.db, runId, process.pid, deps.now());
  if (!lease.acquired) {
    refuse(deps, 'run_locked', formatRunLeaseConflict(runId, lease.holderPid));
    return { ok: false, code: EXIT_RUN_LEASE_CONFLICT };
  }

  const refusePass = (detail: string): AppendPassAdmission => {
    releaseRunLease(deps.db, runId, process.pid);
    refuse(deps, 'pass_refused', `error: refusing to append a pass to run ${JSON.stringify(runId)}: ${detail}`);
    return { ok: false, code: EXIT_PASS_REFUSED };
  };

  const passEventExit = decidePassEventAdmission(deps, passEvents);
  if (passEventExit !== null) {
    releaseRunLease(deps.db, runId, process.pid);
    return { ok: false, code: passEventExit };
  }

  if (!isRunCleaned(deps.db, runId) &&
      deps.db.getStateDb().query('SELECT 1 FROM runs WHERE run_id = ? AND resume_stopped = 1').get(runId)) {
    return refusePass('automatic recovery stopped. Review the run before resuming manually.');
  }

  const appendable = checkRunAppendable(deps.db, runId, deps.now());
  if (!appendable.ok) return refusePass(appendable.detail);

  const maxTokens = flow.budgets?.run?.max_tokens;
  const budgetMaxTokens = maxTokens === undefined
    ? undefined : remainingRunTokens(deps.db, runId, maxTokens, flow.budgets?.token_weights);
  if (budgetMaxTokens !== undefined && budgetMaxTokens <= 0) {
    return refusePass(`the run token budget (${maxTokens}) is spent by earlier passes`);
  }
  const maxCostUsd = flow.budgets?.run?.max_cost_usd;
  const budgetMaxCostUsd = maxCostUsd === undefined ? undefined : costLeft(maxCostUsd, runCost(deps.db, runId).usd ?? 0);
  if (budgetMaxCostUsd === 0) return refusePass(`the run cost budget (${dollars(maxCostUsd!)}) is spent by earlier passes`);
  return { ok: true, passNumber: nextPassNumber(deps.db, runId), budgetMaxTokens, budgetMaxCostUsd };
}

/**
 * `conduit run <flow.yaml>` — seed a run (or pick up an existing one by
 * `--run-id`) and drive the engine to a terminal state.
 *
 * Exit code is the run's verdict (FR-12): 0 when the work reached `done`, 1
 * otherwise. "Otherwise" is not always a failure — a run every unfinished card
 * of which is parked behind a provider reset exits 1 too, and is recorded
 * `outcome='parked'` so it stays resumable. Only a genuinely halted run gets
 * the stuck-card summary; a parked one has no failed card to list.
 *
 * `--append-pass` (issue #36) starts the next PASS of an existing, finished
 * run instead of a new run: it seeds `entry-<runId>-p<N>` with the new input
 * and drives the run again. See run/run-passes.ts for the pass model; the
 * refusals exit EXIT_PASS_REFUSED (not finished, or no token budget left) or
 * EXIT_RUN_LEASE_CONFLICT (another live process drives the run), so the
 * ingress listener can tell them from a failed pass.
 */
async function cmdRun(argv: string[], deps: CliDeps): Promise<number> {
  // ── Parse flags: run <flow.yaml> [--input <file>] [--input-inline <text>] [--concurrency <n>] [--run-id <id>] [--project-root <dir>] ──
  let flowPath: string | undefined;
  let inputFilePath: string | undefined;
  let inputInlineText: string | undefined;
  let runIdFlag: string | undefined;
  let budgetTokensFlag: number | undefined;
  let budgetCostFlag: number | undefined;
  let budgetWallClockFlag: number | undefined;
  let appendPass = false;
  const passEvents: string[] = [];
  const setFlags = new Map<string, string>();
  const manifestSettings = takeManifestSettings();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--append-pass') {
      appendPass = true;
    } else if (arg === '--pass-event' && i + 1 < argv.length) {
      passEvents.push(argv[++i]!);
    } else if (arg === '--set' || arg.startsWith('--set=')) {
      const setting = arg === '--set' && i + 1 < argv.length ? parseSetFlag(argv[++i]!) : null;
      if (setting === null) {
        refuse(deps, 'usage', `error: write a setting as --set name=value (got ${JSON.stringify(arg === '--set' ? argv[i] : arg)})`);
        return 1;
      }
      setFlags.set(setting.name, setting.value);
    } else if (arg === '--input' && i + 1 < argv.length) {
      inputFilePath = argv[++i];
    } else if (arg === '--input-inline' && i + 1 < argv.length) {
      inputInlineText = argv[++i];
    } else if (arg === '--run-id' && i + 1 < argv.length) {
      runIdFlag = argv[++i];
    } else if (arg === '--budget-tokens' && i + 1 < argv.length) {
      // Caller-imposed run-budget ceiling (the original multi-flow engine work, subflow composition):
      // min()ed with the flow's own declaration inside runExecutor.
      const parsed = parseInt(argv[++i]!, 10);
      if (Number.isNaN(parsed) || parsed < 0) {
        refuse(deps, 'usage', `invalid --budget-tokens value: ${argv[i]} (expected an integer >= 0)`);
        return 1;
      }
      budgetTokensFlag = parsed;
    } else if (arg === '--budget-cost-usd' && i + 1 < argv.length) {
      budgetCostFlag = parseDollars(argv[++i]!);
      if (budgetCostFlag === undefined) {
        refuse(deps, 'usage', `invalid --budget-cost-usd value: ${argv[i]} (expected dollars, 0 or more)`);
        return 1;
      }
    } else if (arg === '--budget-wall-clock-seconds' && i + 1 < argv.length) {
      const parsed = parseInt(argv[++i]!, 10);
      if (Number.isNaN(parsed) || parsed < 0) {
        refuse(deps, 'usage', `invalid --budget-wall-clock-seconds value: ${argv[i]} (expected an integer >= 0)`);
        return 1;
      }
      budgetWallClockFlag = parsed;
    } else if (arg === '--concurrency') {
      i++; // consumed by parseConcurrencyFlag below
    } else if (arg === '--project-root') {
      i++; // consumed by parseProjectRootFlag below
    } else if (!arg.startsWith('--')) {
      flowPath = arg;
    }
  }

  if (!flowPath) {
    refuse(deps, 'usage', 'usage: conduit run <flow.yaml> [--input <file>] [--input-inline <text>] [--set <name>=<value>] [--project-root <dir>] [--json]');
    return 1;
  }

  // A pass extends a named run with new input; neither half is optional.
  if (appendPass && (runIdFlag === undefined || runIdFlag === DEFAULT_RUN_ID)) {
    // The default run's entry card is 'conduit-run-entry', outside the pass
    // naming scheme, so it cannot take passes.
    refuse(deps, 'usage', 'error: --append-pass requires --run-id naming the run to extend (not the default run)');
    return 1;
  }
  if (appendPass && inputFilePath === undefined && inputInlineText === undefined) {
    refuse(deps, 'usage', 'error: --append-pass requires --input or --input-inline carrying the new pass input');
    return 1;
  }
  // --pass-event names the ingress events a pass covers (issue #36); they are
  // recorded against the pass, which needs a named run and an input to seed.
  if (passEvents.length > 0 && (runIdFlag === undefined || runIdFlag === DEFAULT_RUN_ID)) {
    refuse(deps, 'usage', 'error: --pass-event requires --run-id naming the run (not the default run)');
    return 1;
  }
  if (passEvents.length > 0 && inputFilePath === undefined && inputInlineText === undefined) {
    refuse(deps, 'usage', 'error: --pass-event requires --input or --input-inline carrying the pass input');
    return 1;
  }

  const usageErrors = { err: (msg: string) => refuse(deps, 'usage', msg) };
  const concurrencyFromFlag = parseConcurrencyFlag(argv.slice(1), usageErrors);
  if (concurrencyFromFlag === null) return 1;

  const projectRootOverride = parseProjectRootFlag(argv.slice(1), usageErrors);
  if (projectRootOverride === null) return 1;

  // ── Doctor pre-flight gate (FR-2): abort before dispatch on any probe failure ──
  const preflightOk = await runPreflightGate(deps);
  if (!preflightOk) return 1;

  // ── Fail-closed: validate flow before any dispatch (FR-1) ─────────────────
  const resolvedFlowPath = resolve(flowPath);

  // ── Run-id validation ──────────────────────────────────────────────────────
  // Validate --run-id if supplied; fall back to DEFAULT_RUN_ID otherwise.
  // Before the load, because a run that exists has its setting values saved.
  let effectiveRunId: string = DEFAULT_RUN_ID;
  if (runIdFlag !== undefined) {
    try {
      effectiveRunId = validateRunId(runIdFlag);
    } catch {
      refuse(deps, 'invalid_run_id', `error: invalid run-id ${JSON.stringify(runIdFlag)} — run-id must match [A-Za-z0-9_-]{1..128}`);
      return 1;
    }
  }

  // Issue #220: a run that has started keeps its saved values. A new run, a
  // new pass, and the retry of a launch that seeded nothing resolve them now.
  const existingRun = appendPass ? null : deps.db.getRun(effectiveRunId);
  const startedRun = existingRun !== null && existingRun.flow === resolvedFlowPath && !isFailedLaunch(deps.db, existingRun);
  const result = loadFlow(resolvedFlowPath, {
    harnessRegistry: deps.harnessRegistry,
    settings: {
      set: setFlags,
      manifest: manifestSettings,
      ...(startedRun && { saved: readRunSettings(deps.db.getStateDb(), effectiveRunId) ?? [] }),
    },
    callerCostCap: budgetCostFlag !== undefined,
  });
  if (!result.ok) {
    for (const err of result.errors) {
      refuse(deps, 'invalid_flow', `validation error [${err.code}]: ${err.message}`);
    }
    return 1;
  }

  const flow = result.flow;
  if (refuseWithoutHostLockDir(deps, flow)) return 1;

  // ── Fail-closed: probe declared harness binaries at startup, never at first
  // dispatch (FR-10). Shares the one probeHarnessBinaries source of truth with
  // doctor so "present vs missing/non-executable" cannot drift between them.
  if (deps.harnessRegistry !== undefined) {
    const harnessErrors = await probeHarnessBinaries(flow, deps.harnessRegistry);
    if (harnessErrors.length > 0) {
      for (const err of harnessErrors) {
        refuse(deps, 'preflight_failed', `validation error [${err.code}]: ${err.message}`);
      }
      return 1;
    }
  }

  const flowDir = dirname(resolvedFlowPath);
  const resolvedProjectRoot =
    projectRootOverride ?? (flow.project_root ? resolve(flowDir, flow.project_root) : flowDir);

  // ── Boot-time egress secret validation (fail-loud before engine starts) ────
  // If the flow declares a Slack egress channel, SLACK_BOT_TOKEN must be set.
  // An empty/absent token means every HITL or delivery post will fail with
  // invalid_auth at runtime — fail closed here so the operator is told exactly
  // what to fix before any work is dispatched.
  const hasSlackEgress = (flow.channels?.egress ?? []).some((ch) => ch.type === 'slack');
  if (hasSlackEgress && !process.env.SLACK_BOT_TOKEN) {
    refuse(
      deps,
      'preflight_failed',
      'boot error: this flow declares a Slack egress channel but SLACK_BOT_TOKEN ' +
        'is not set — HITL short-list posts and delivery notifications require a ' +
        'valid bot token. Set SLACK_BOT_TOKEN before running this flow.',
    );
    return 1;
  }

  // Only initial launches update the legacy shared pin. Each pass pins its version at seed time.
  if (!appendPass) setPinnedFlowVersion(deps.db, flow.version);

  // Ensure checkpoint schema exists before the engine loop uses it.
  ensureCheckpointSchema(deps.db.getStateDb());

  // ── Per-run workspace binding (the original ingress-attribution work step 2) ───────────────────────────
  // defaults.workspace: per_run → this run's EFFECTIVE project root is a
  // run-scoped directory under the resolved root. Every per-run path consumer
  // (seed staging, station inputs/outputs, owned_paths resolution, the
  // integrity gate, harness cwd confinement, the worker pool) anchors at
  // `projectRoot` below, so N concurrent runs of this flow are
  // filesystem-disjoint by construction. registerRun records the workspace
  // path, so resume re-anchors here automatically (WI-593 recorded-root).
  //
  // An explicit --project-root override is CALLER-IMPOSED and wins verbatim —
  // no workspace nesting under it. This is what lets a subflow parent (issue
  // multi-flow engine work) call a child flow that declares per_run for its own standalone runs:
  // the parent passes --project-root so the child's outputs land exactly
  // where the parent's station contract reads them, not inside a nested
  // .conduit/runs/ the parent can't see. Ingress-spawned runs never pass
  // --project-root, so their workspace isolation is unaffected.
  let projectRoot = resolvedProjectRoot;
  if (flow.defaults?.workspace === 'per_run' && projectRootOverride === undefined) {
    projectRoot = join(resolvedProjectRoot, '.conduit', 'runs', effectiveRunId);
    try {
      // A run whose folder was removed gets it back below, under the lease: a
      // command that starts nothing must not leave an empty one (issue #222).
      if (!isRunCleaned(deps.db, effectiveRunId)) mkdirSync(projectRoot, { recursive: true });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      refuse(deps, 'engine_error', `error: cannot create per-run workspace '${projectRoot}': ${detail}`);
      return 1;
    }
  }

  // ── Find the entry station (no predecessor in happyPathNext) ──────────────
  // The entry station is the station whose id is NOT a value (successor) in the
  // happyPathNext map — it is the first station in the declared topology.
  // Hoisted above registerRun: the pre-staged-overwrite guard below needs the
  // entry station resolved and the seed bytes read BEFORE the run is
  // registered (see next comment).
  const allSuccessors = new Set(
    Object.values(flow.happyPathNext ?? {}).filter((v): v is string => v !== null),
  );
  const entryStationId = Object.keys(flow.stations).find((id) => !allSuccessors.has(id));
  const entryStation = entryStationId ? flow.stations[entryStationId] : undefined;

  // ── Pre-registration seeding guard (FR-9, safe input-seeding work) ─────────────────────────────
  // This validation MUST run before registerRun below. registerRun commits a
  // status='running' row as soon as it creates a fresh run; if the overwrite
  // refusal fired only after that row existed, the run would be permanently
  // stuck: fixing the file and re-running the identical command recomputes an
  // identical fingerprint, so registerRun would report 'existing' (print
  // state, exit 0) without ever seeding a card or invoking the engine — a
  // silent no-op the operator would read as success. Validating first means a
  // refusal leaves no run-registry row at all, so a corrected retry of the
  // same command lands on registerRun's 'created' path and actually runs.
  let seedBuffer: Buffer | undefined;
  let seedTargetPath: string | undefined;
  let seedTargetPreStaged = false;
  // What was at seedTargetPath before this launch wrote to it, so a refused or
  // lost-race seed transaction (below, in "Card seeding") can put it back
  // rather than leaving the refused pass's input in place. `existed: false`
  // means restore-by-delete; `existed: true` means restore-by-write, even
  // when `content` is empty.
  let seedPriorState: { existed: boolean; content: Buffer } | undefined;
  const artifactName = entryStation?.inputs?.[0];
  if (inputFilePath !== undefined || inputInlineText !== undefined) {
    // Compare raw bytes, never UTF-8-decoded strings: two different invalid-
    // UTF-8 byte sequences can both decode to U+FFFD replacement-character
    // runs and compare equal as strings, which would let a differing
    // pre-staged binary file silently pass the guard.
    seedBuffer = inputFilePath !== undefined ? readFileSync(inputFilePath) : Buffer.from(inputInlineText!, 'utf-8');

    if (artifactName) {
      seedTargetPath = join(projectRoot, artifactName);
      // Fail-closed (safe input-seeding work): a pre-staged, non-empty file at the declared entry
      // input path may be real operator-provided data (e.g. an already-staged
      // image) rather than a leftover seed from a prior run. Silently
      // overwriting it destroys that data and the resulting corruption
      // surfaces far downstream (as a confusing worker/parse failure or a
      // watchdog stall) with no trace back to the seeding step. Only proceed
      // when there is nothing to lose: no file, an empty file, or a file whose
      // bytes are already identical to what we're about to write (an
      // idempotent re-run).
      // Any filesystem error while inspecting the target — a directory, an
      // unreadable file (permissions), a broken symlink, or the path vanishing
      // in the race window between existsSync and stat/read — must fail closed
      // as a clean refusal, never surface as an unhandled crash: "escalate
      // ambiguity, never guess".
      let existingBuffer: Buffer | null = null;
      let existedBefore = false;
      try {
        if (existsSync(seedTargetPath)) {
          existedBefore = true;
          const stat = statSync(seedTargetPath);
          if (!stat.isFile()) {
            refuse(
              deps,
              'engine_error',
              `error: refusing to seed entry input at ${seedTargetPath} — this path exists ` +
                `but is not a regular file (e.g. a directory). Remove it or point the entry ` +
                `input at a readable regular file, then re-run.`,
            );
            return 1;
          }
          if (stat.size > 0) {
            existingBuffer = readFileSync(seedTargetPath);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        refuse(
          deps,
          'engine_error',
          `error: refusing to seed entry input at ${seedTargetPath} — could not inspect the ` +
            `existing file (${message}). Make the entry input path a readable regular file, ` +
            `or remove it, then re-run.`,
        );
        return 1;
      }
      // A pass (issue #36) replaces the previous pass's seed by design: the file
      // at the entry input path is the run's own earlier input, not operator
      // data. The guard keeps protecting every run that is not a pass.
      if (!appendPass && existingBuffer !== null && !existingBuffer.equals(seedBuffer)) {
        refuse(
          deps,
          'engine_error',
          `error: refusing to overwrite pre-staged entry input at ${seedTargetPath} — ` +
            `this file already exists, is non-empty, and its content differs from the ` +
            `--input/--input-inline data being seeded. Seeding would destroy the ` +
            `pre-staged file. Remove or move the existing file if it is stale, or stage ` +
            `the intended content there yourself and re-run without --input/--input-inline.`,
        );
        return 1;
      }
      seedTargetPreStaged = !appendPass && existingBuffer !== null;
      // else: existing content is already byte-identical — proceed without rewriting.
      seedPriorState = { existed: existedBefore, content: existingBuffer ?? Buffer.alloc(0) };
    }
  }

  // Compute fingerprint from the input source for idempotent re-submit detection.
  const inputPayload: Record<string, unknown> =
    inputInlineText !== undefined ? { inline: inputInlineText } :
    inputFilePath !== undefined ? { file: inputFilePath } :
    {};
  const fingerprint = computeFingerprint(resolvedFlowPath, inputPayload, projectRoot);

  const containment = await (deps.containment ?? resolveContainment)();
  const cgroup = cgroupIdentity(containment);
  // ── Append-pass admission (issue #36) ─────────────────────────────────────
  // A pass extends an existing run, so it skips registration: the run must
  // already be recorded against this flow and workspace, and must have
  // finished. The lease is taken BEFORE the state check so no other driver can
  // change the run between the check and the seed.
  let passNumber: number | null = null;
  let passBudgetMaxTokens: number | undefined;
  let passBudgetMaxCostUsd: number | undefined;
  if (appendPass) {
    const admission = admitAppendPass(deps, effectiveRunId, resolvedFlowPath, projectRoot, flow, passEvents);
    if (!admission.ok) return admission.code;
    passNumber = admission.passNumber;
    passBudgetMaxTokens = admission.budgetMaxTokens;
    passBudgetMaxCostUsd = admission.budgetMaxCostUsd;
  }

  // ── Pass-event admission for pass 1 of a fresh run ──
  // `--append-pass` routes through admitAppendPass above; a bare
  // `conduit run --run-id X --pass-event ...` (pass 1) never calls it, but
  // run_pass_events.event_id is a primary key with no run scoping, so a
  // replayed event here would otherwise reach recordPassEvents (below, in
  // "Card seeding") and throw a raw constraint violation instead of a clean,
  // listener-legible exit. Checked BEFORE registerRun so a no-op or refused
  // launch leaves no run row behind.
  if (!appendPass && passEvents.length > 0) {
    const passEventExit = decidePassEventAdmission(deps, passEvents);
    if (passEventExit !== null) return passEventExit;
  }

  // Register the run. On existing → report state and exit. On conflict → error and exit.
  // A fresh registration takes the run lease in the same insert (issue #83), so
  // this process holds it from the moment the row exists: a launch killed
  // before the engine starts leaves its dead pid as holder, which `run status`
  // reports as halted, never a 'running' row that nothing drives. A failed
  // launch (no cards, and halted or left 'running' by a dead holder; see
  // isFailedLaunch) is re-registered in place and comes back 'created' with
  // `retried`, so the same command seeds and drives it.
  const registration = appendPass
    ? ({ kind: 'created', retried: false } as const)
    : registerRun(
        deps.db,
        effectiveRunId,
        resolvedFlowPath,
        fingerprint,
        projectRoot,
        leaseClaimFor(process.pid, deps.now()),
      );
  if (registration.kind === 'existing') {
    // This path never drives the engine (read-only status report), so it must
    // NOT acquire the run lease — but it's still worth refusing loudly if a
    // different live process currently holds it, rather than printing
    // possibly-stale run state out from under an in-progress run (the original run-lock and busy-retry work).
    const holder = peekRunLeaseHolder(deps.db, effectiveRunId);
    if (holder !== null && holder.holderPid !== process.pid && isLeaseHolderAlive(holder)) {
      refuse(deps, 'run_locked', formatRunLeaseConflict(effectiveRunId, holder.holderPid));
      return 1;
    }
    const state = getRunState(deps.db, effectiveRunId, deps.now());
    printRunState(effectiveRunId, state, deps);
    deps.report?.ran(effectiveRunId);
    return 0;
  }
  if (registration.kind === 'conflict') {
    refuse(
      deps,
      'usage',
      `error: run-id conflict — run ${JSON.stringify(effectiveRunId)} already exists with a different flow or input. ` +
        `Use a different --run-id to start a new run.`,
    );
    return 1;
  }
  // kind === 'created' — proceed to seed entry card and run engine.
  if (registration.retried) {
    deps.io.err(
      `run: retrying run ${JSON.stringify(effectiveRunId)}: its earlier launch failed before any card was seeded`,
    );
  }

  // A launch that fails after registering holds the lease on a row that may
  // read 'running', and releasing the lease alone would leave exactly the row
  // `run status` cannot tell from a live run (issue #83). So a failed launch
  // first records the row halted, then releases the lease. The row is kept
  // even when nothing was seeded, so the failure stays on record: a halted row
  // with no cards is a failed launch, which `run status` reports as such and
  // which the same command retries (registerRun), while a run with its entry
  // card seeded is an ordinary halt that `conduit resume` picks up. A row that
  // is not 'running' (an appended pass that failed before its seed
  // transaction reopened the run) is left as it was. Never throws: it runs on
  // the way out of a failure, and an error here must not replace the one that
  // caused it. The record and the release are caught separately, so a failed
  // record still releases the lease.
  const abandonLaunch = (err: unknown): void => {
    try {
      if (deps.db.getRun(effectiveRunId)?.status === 'running') {
        updateRunStatus(deps.db, effectiveRunId, 'halted', 'halted', failureStop(deps.db, effectiveRunId, err));
      }
    } catch (err) {
      deps.io.err(
        `run: could not record the failed launch of run ${JSON.stringify(effectiveRunId)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    try {
      releaseRunLease(deps.db, effectiveRunId, process.pid);
    } catch (err) {
      deps.io.err(
        `run: could not release the run lease of run ${JSON.stringify(effectiveRunId)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  // ── Card seeding (FR-9) ───────────────────────────────────────────────────
  let seededCardId: string | null = null;
  // Declared here (not inside the try below) so they stay in scope for the
  // engine drive that follows it.
  let concurrency: number;
  let runArgs: RunEngineArgs;
  let haltCause: HaltCause | undefined;
  let pool: WorkerPool | undefined;

  try {
    // Issue #222: a cleanup of this run's folder that an earlier process did not
    // finish is finished first, so that the run starts with only the kept files.
    // An explicit --project-root can name the same folder, so the record decides.
    const cleanup = getRunCleanup(deps.db, effectiveRunId);
    if (cleanup?.finishedAt === null) {
      // Without a retention block nothing is deleted, whatever an older flow file began.
      const left = flow.retention === undefined
        ? ["the flow no longer has a retention block; put it back, or remove the run with 'conduit run delete'"]
        : finishRunCleanup(
          { db: deps.db, now: deps.now, cgroup }, resolve(projectRoot, '..', '..', '..'), cleanup.folderRunId, { keepLeaseOf: effectiveRunId },
        ).left.samples;
      if (left.length > 0) {
        // The record stays, so the next pass over the flow tries again.
        const message = `the removal of this run's old files could not be finished: ${left.join(', ')}`;
        abandonLaunch(message);
        refuse(deps, appendPass ? 'pass_refused' : 'engine_error', `error: refusing to start run ${JSON.stringify(effectiveRunId)}: ${message}`);
        return appendPass ? EXIT_PASS_REFUSED : 1;
      }
    }
    if (seedTargetPath !== undefined && cleanup !== null) {
      // It was read before the lease was taken, so a cleanup may have removed it since. A failed seed must not bring it back.
      const existed = existsSync(seedTargetPath);
      seedPriorState = { existed, content: existed ? readFileSync(seedTargetPath) : Buffer.alloc(0) };
      seedTargetPreStaged &&= existed;
    }
    // The folder can have gone since it was created above, before the lease.
    if (projectRoot !== resolvedProjectRoot || cleanup !== null) mkdirSync(projectRoot, { recursive: true });
    if (seedBuffer !== undefined) {
      // Write the entry artifact to the project root, unless the pre-registration
      // guard above already found a byte-identical pre-staged file there (an
      // idempotent re-run) — validation (existence/content) happened above,
      // before registerRun, so there is nothing left to check here.
      // The parent directory is created first: a per-run workspace (the original ingress-attribution work
      // step 2) starts empty, so a nested entry input (`work/in.json`) has no
      // pre-existing directory to land in. No-op for shared roots that already
      // have the directory.
      if (artifactName && seedTargetPath && (!seedTargetPreStaged || !existsSync(seedTargetPath))) {
        mkdirSync(dirname(seedTargetPath), { recursive: true });
        writeFileSync(seedTargetPath, seedBuffer);
      }

      // Seed the entry card at the entry station so the engine can dispatch it.
      // owned_paths must cover ALL stations the root card visits (not just the entry
      // station): follow the next/resume_at chain and collect every input + output
      // along the parent's path.  Child-lane stations (child_entry) are skipped —
      // those get their own owned_paths from the fan-out expansion.
      const rootOwnedPaths = new Set<string>();
      const childEntryIds = new Set(
        Object.values(flow.stations)
          .map((s) => s.child_entry)
          .filter((id): id is string => id !== undefined),
      );
      const terminalSet = new Set(flow.terminal_lanes ?? []);
      // Visited-set guard: a malformed flow with a cycle in resume_at/happyPathNext
      // would otherwise spin forever here at seed time (this runs at the config
      // trust boundary). Stop the first time we revisit a station.
      const visited = new Set<string>();
      let cursor: string | undefined = entryStationId;
      while (cursor !== undefined && !terminalSet.has(cursor) && !visited.has(cursor)) {
        visited.add(cursor);
        const st = flow.stations[cursor];
        if (!st || childEntryIds.has(cursor)) break;
        for (const p of st.inputs ?? []) rootOwnedPaths.add(p);
        for (const p of st.outputs ?? []) rootOwnedPaths.add(p);
        // If this station fans out, the parent card resumes at resume_at after children
        // complete — jump there rather than following child_entry. happyPathNext maps
        // to `string | null`; coalesce null → undefined to exit the walk cleanly.
        cursor = st.resume_at ?? flow.happyPathNext?.[cursor] ?? undefined;
      }
      seededCardId =
        passNumber !== null
          ? passEntryCardId(effectiveRunId, passNumber)
          : effectiveRunId === DEFAULT_RUN_ID
            ? 'conduit-run-entry'
            : `entry-${effectiveRunId}`;
      const entryCard: Card = {
        run_id: effectiveRunId,
        id: seededCardId,
        parent_id: null,
        lane: entryStationId ?? 'intake',
        status: 'ready',
        attempt: 0,
        wave: 0,
        owned_paths: rootOwnedPaths.size > 0 ? [...rootOwnedPaths] : [...(entryStation?.inputs ?? []), ...(entryStation?.outputs ?? [])],
        rework_count: 0,
      };
      // One transaction: the pass's entry card and the record of which ingress
      // events it covers (issue #36) exist together or not at all, so the
      // listener can trust run_pass_events to mean "this pass exists".
      try {
        deps.db.getStateDb().transaction(() => {
          // A concluded pass can be followed by a new version. A failed seed must keep the previous pin.
          // Invalidate the previous supervisor before it can mistake this pass for its own.
          const pin = deps.db.getStateDb().query(`
            UPDATE runs SET flow_version = ?, holder_cgroup = ?, halt_cause = NULL, stop_cause_json = NULL, resume_claim = NULL,
              driven_seconds = 0, tokens_before_allowance = 0, cost_before_allowance = 0
            WHERE run_id = ? AND holder_pid = ?
          `).run(flow.version, cgroup, effectiveRunId, process.pid);
          if (pin.changes !== 1) throw new Error('lost the run lease before seeding the pass');
          clearRunCleanup(deps.db, effectiveRunId);
          deps.db.insertCard(entryCard);
          saveRunSettings(deps.db.getStateDb(), effectiveRunId, passNumber ?? 1, flow.settings ?? []);
          if (passEvents.length > 0) deps.db.recordPassEvents(effectiveRunId, passNumber ?? 1, passEvents);
          // A pass reopens a finished run: 'running' until this process records how
          // the pass ended, exactly as a fresh registration starts.
          if (passNumber !== null) updateRunStatus(deps.db, effectiveRunId, 'running', null, null);
        })();
      } catch (err) {
        // The seed transaction above did not commit — whatever branch got us
        // here, undo the writeFileSync a few lines up so a refused or
        // lost-race launch does not silently leave its own (unrecorded)
        // input sitting at the entry input path: a later resume/retry must
        // read what the last pass that actually committed consumed, not this
        // one's. Applies to the pass-event race below AND to any other throw
        // (e.g. insertCard itself failing) — restore first, then decide how
        // to report the error.
        if (artifactName && seedTargetPath && !seedTargetPreStaged && seedPriorState && seedBuffer) {
          // Only restore when this launch is provably the last writer: on the
          // pass-1 path (no run lease held), a concurrent launch racing the
          // same --pass-event id(s) can win, commit, and write its own seed
          // to this same path before this launch's own transaction fails.
          // Restoring unconditionally would then clobber the winner's input
          // out from under its already-committed entry card. Re-read the
          // file and restore only if it still byte-matches what this launch
          // itself wrote; if something else already overwrote it, leave it.
          let currentContent: Buffer | null = null;
          try {
            currentContent = existsSync(seedTargetPath) ? readFileSync(seedTargetPath) : null;
          } catch {
            currentContent = null;
          }
          if (currentContent !== null && currentContent.equals(seedBuffer)) {
            if (seedPriorState.existed) {
              writeFileSync(seedTargetPath, seedPriorState.content);
            } else {
              rmSync(seedTargetPath, { force: true });
            }
          }
        }
        // A concurrent launch consumed one of passEvents between the
        // admission pre-check and this transaction:
        // recordPassEvents' own PRIMARY KEY on
        // run_pass_events.event_id caught what the pre-check missed. The
        // transaction rolled back the entry card with it. Convert the raw
        // constraint violation into the same loud, listener-legible
        // EXIT_PASS_REFUSED the pre-check itself produces on a mixed set,
        // rather than letting a lost race surface as an uncaught SQLite
        // error.
        if (!isPassEventRaceViolation(err)) throw err;
        const applied = findAppliedPassEvents(deps.db, passEvents);
        if (applied.length === 0) throw err; // not actually about passEvents — surface the real error
        // The lease taken around admitAppendPass's admission check (or, for a
        // fresh run, the run row registerRun just created above) must not
        // outlive this launch either way — a repeat no-op and a genuine
        // refusal both clean up identically. A retried failed launch keeps
        // its row, recorded halted again, since that failure is on record.
        if (appendPass || registration.retried) {
          abandonLaunch('another launch consumed one of the --pass-event ids first');
        } else {
          deps.db.deleteRun(effectiveRunId);
        }
        if (applied.length === passEvents.length) {
          // The concurrent launch we lost the race to happened to consume
          // EVERY --pass-event id this launch named — the same harmless
          // repeat-launch case decidePassEventAdmission's pre-check exits 0
          // on, just discovered one step later. Only a MIXED set (some
          // consumed, some new) is genuinely ambiguous and worth refusing.
          deps.io.out(formatPassEventNothingToDoMessage(applied));
          deps.report?.ran(applied[0]!.runId);
          return 0;
        }
        refuse(deps, 'pass_refused', `error: refusing this launch — ${formatPassEventRaceRefusal(applied)}`);
        return EXIT_PASS_REFUSED;
      }
    } else if (flow.happyPathNext !== undefined && entryStationId !== undefined) {
      // FR-9 fail-closed: applies only to flows with declared entry stations (WI-351+
      // flows that use `next` declarations). If no --input and no runnable card exists,
      // there is nothing to seed — fail loudly rather than silently no-op.
      const stateDb = deps.db.getStateDb();
      // Lane names come from flow.yaml (`terminal_lanes`) with no charset
      // restriction, so they MUST be bound as parameters — never interpolated —
      // to keep an attacker-authored or typo'd flow from injecting SQL.
      const terminalLanes = [...new Set(flow.terminal_lanes ?? ['done', 'scrap', 'hold'])];
      const lanePlaceholders = terminalLanes.map(() => '?').join(', ');
      const { n } = stateDb
        .prepare(
          `SELECT COUNT(*) AS n FROM cards WHERE lane NOT IN (${lanePlaceholders}) AND status NOT IN ('complete', 'scrapped', 'held')`,
        )
        .get(...terminalLanes) as { n: number };

      if (n === 0) {
        const message =
          'no runnable card in DB and no --input/--input-inline provided — ' +
          'nothing to seed for this run (use --input <file> to provide the entry data)';
        refuse(deps, 'usage', message);
        abandonLaunch(message);
        return 1;
      }
      clearRunCleanup(deps.db, effectiveRunId);
      // The cards were seeded by someone else, so the values are saved here.
      saveRunSettings(stateDb, effectiveRunId, 1, flow.settings ?? []);
    }

    // ── Resolve effective concurrency cap: flag > flow default > 1 ───────────
    concurrency = concurrencyFromFlag ?? flow.defaults?.concurrency ?? 1;

    // ── Build the worker pool for real parallelism (concurrency > 1) ───────────
    // Only built when a pool factory is wired (production); the synchronous path
    // (concurrency === 1) and unit-test deps without makeWorkerPool run unchanged.
    runArgs = {
      onHalt: cause => { haltCause = cause; },
      db: deps.db,
      flow,
      projectRoot,
      now: deps.now,
      adapter: deps.adapter,
      io: deps.io,
      concurrency,
      runId: effectiveRunId,
      harnessRegistry: deps.bindHarnessRegistry ? deps.bindHarnessRegistry(projectRoot) : deps.harnessRegistry,
      // The original multi-flow engine work: subflow child runner + any caller-imposed budget ceilings
      // (min()ed with the flow's own declarations inside runExecutor).
      ...(deps.runSubflow !== undefined && { runSubflow: deps.runSubflow }),
      ...(budgetTokensFlag !== undefined && { budgetMaxTokens: budgetTokensFlag }),
      ...(budgetCostFlag !== undefined && { budgetMaxCostUsd: budgetCostFlag }),
      ...(budgetWallClockFlag !== undefined && { budgetWallClockSeconds: budgetWallClockFlag }),
    };
    // A pass spends from the run's one token budget (issue #36): its ceiling is
    // what earlier passes left, min()ed with any caller ceiling. Wall clock stays
    // per invocation, since passes arrive whenever the subject changes.
    if (passBudgetMaxTokens !== undefined) {
      runArgs.budgetMaxTokens = Math.min(runArgs.budgetMaxTokens ?? Infinity, passBudgetMaxTokens);
    }
    if (passBudgetMaxCostUsd !== undefined) {
      runArgs.budgetMaxCostUsd = Math.min(runArgs.budgetMaxCostUsd ?? Infinity, passBudgetMaxCostUsd);
    }
    if (concurrency > 1 && deps.makeWorkerPool) {
      pool = deps.makeWorkerPool({ projectRoot,
        stdoutToStderr: deps.report !== undefined,
        ...(containment.mechanism === 'cgroup' && { cgroupParent: containment.parent }) });
      runArgs.spawn = pool.spawn;
      runArgs.onMessage = pool.onMessage;
    }
  } catch (err) {
    // The lease taken by registerRun (or by admitAppendPass, for a pass) must
    // not be left held if anything above throws before the engine-drive
    // try/finally takes ownership of releasing it, and the row must not be
    // left reading 'running'.
    abandonLaunch(err);
    throw err;
  }

  // ── Acquire the per-run advisory lease (the original run-lock and busy-retry work) ──────────────────────────
  // After registration succeeds, before the engine dispatches any work: fail
  // fast (no wait/poll) if another live process is already driving this run.
  // registerRun (or admitAppendPass) already took the lease for this pid, so
  // this re-entrant acquire refreshes it rather than contending for it.
  const leaseResult = acquireRunLease(deps.db, effectiveRunId, process.pid, deps.now(), {}, cgroup);
  if (!leaseResult.acquired) {
    refuse(deps, 'run_locked', formatRunLeaseConflict(effectiveRunId, leaseResult.holderPid));
    return 1;
  }

  // ── Reclaim orphaned in-flight workers for this run before dispatch ─────────
  // Symmetric with cmdResume (see the reclaim below acquireRunLease there).
  // A plain `conduit run` against a REUSED state DB — the same run_id whose
  // prior process crashed mid-work, or a persistent DB that market-flow drives
  // repeatedly — can inherit `active_workers` rows left behind by that dead
  // process, with `claimed`/`working` cards still holding their slots. Those
  // slots count against the station WIP cap (attemptClaim measures WIP from
  // active_workers, run-scoped), so without a reclaim the very first tick finds
  // the cap already full and the run silently stalls at that station with no
  // diagnostic. Holding the run lease we just acquired guarantees no OTHER live
  // process owns this run, so every in-flight row for effectiveRunId is orphaned
  // by definition and safe to reclaim unconditionally (no isPidAlive predicate),
  // exactly as resume does. Scoped to effectiveRunId so a shared DB's other live
  // runs are untouched. A genuinely fresh run has no such rows → no-op.
  const { reclaimed } = reclaimOrphanedWorkers(deps.db, deps.now(), undefined, effectiveRunId);
  if (reclaimed.length > 0) {
    deps.io.err(
      `run: reclaimed ${reclaimed.length} orphaned in-flight worker(s) for run ` +
        `${JSON.stringify(effectiveRunId)} left by a prior crashed process — the ` +
        `affected card(s) were re-hydrated so this run does not stall at the WIP cap.`,
    );
  }

  // ── Run the engine ─────────────────────────────────────────────────────────
  let stop: RunStopCause | null;
  try {
    const saveDriveTime = trackDriveTime(deps.db, effectiveRunId, deps.now, reportDriveTimeError(deps, effectiveRunId));
    try {
      stop = (await deps.runEngine(runArgs)) ?? null;
    } finally {
      // Before anything below releases the lease, which the save needs.
      saveDriveTime();
    }
  } catch (err) {
    abandonLaunch(err);
    throw err;
  } finally {
    pool?.dispose();
  }

  // The seeded entry card decides a fresh pass. Otherwise inspect all
  // cards of this run. Hold the lease until the verdict is recorded.
  const completed = seededCardId !== null
    ? deps.db.getCard(effectiveRunId, seededCardId)?.lane === 'done'
    : !deps.db.getStateDb().query("SELECT 1 FROM cards WHERE run_id = ? AND lane != 'done' LIMIT 1").get(effectiveRunId);
  const { parked } = recordRunExit(deps, effectiveRunId, completed, resolvedFlowPath, stop, haltCause);
  if (!completed && !parked) printHaltedRunSummary(deps, effectiveRunId);
  deps.report?.ran(effectiveRunId);
  return completed ? 0 : 1;
}

// Specific to the listener. Manual resumes keep their usual exit codes.
const EXIT_RESUME_VERSION_MISMATCH = 3;
const EXIT_RESUME_VERSION_UNKNOWN = 4;
const EXIT_RESUME_NO_CONTAINMENT = 5;
const EXIT_RESUME_BUDGET_SPENT = 6;

/**
 * `conduit resume <flow.yaml>` — re-drive a run that stopped before its work
 * was done, whether it was interrupted, halted, or parked on a rate limit.
 *
 * Resume runs in a FRESH process, so it first repairs what the dead one left
 * behind: orphaned in-flight workers are reclaimed to `interrupted`, and any
 * pending outbox intent is escalated to `hold` rather than blind-retried
 * (SPEC §5) — a human decides whether the effect landed. Then the engine runs.
 *
 * Unlike `cmdRun`, the exit code is NOT the run's verdict: resume returns 0
 * whenever it drove the engine at all, reserving non-zero for the reasons it
 * could not start (an unknown run, a lease conflict, a bad flow). Callers that
 * need the verdict read the `runs` row — which is what the ingress listener's
 * parked-resume supervisor does, precisely because a halted or re-parked run
 * still exits 0 here.
 */
async function cmdResume(argv: string[], deps: CliDeps): Promise<number> {
  const callerBudgets = takeCallerBudgets();
  const manifestSettings = takeManifestSettings();
  // Parse: resume [--rebind] [--run <id>] [--concurrency <n>] [--project-root <dir>] <flow.yaml>
  let hasRebind = false;
  let parentTokens: number | undefined;
  let parentCostUsd: number | undefined;
  let parentSeconds: number | undefined;
  let flowPath: string | undefined;
  let runIdFlag: string | undefined;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--rebind') {
      hasRebind = true;
    } else if (arg === '--set' || arg.startsWith('--set=')) {
      refuse(deps, 'usage', 'error: conduit resume takes no --set. A run keeps the setting values it started with');
      return 1;
    } else if (arg === '--budget-cost-usd') {
      parentCostUsd = parseDollars(argv[++i] ?? '');
      if (parentCostUsd === undefined) {
        refuse(deps, 'usage', 'invalid --budget-cost-usd value (expected dollars, 0 or more)');
        return 1;
      }
    } else if (arg === '--budget-tokens' || arg === '--budget-wall-clock-seconds') {
      // A resumed parent passes the same ceilings to a child as on its first launch.
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value < 0) {
        refuse(deps, 'usage', `invalid ${arg} value (expected an integer >= 0)`);
        return 1;
      }
      if (arg === '--budget-tokens') parentTokens = value;
      else parentSeconds = value;
    } else if (arg === '--concurrency') {
      i++; // consumed by parseConcurrencyFlag below
    } else if ((arg === '--run' || arg === '--run-id') && i + 1 < argv.length) {
      runIdFlag = argv[++i];
    } else if (arg === '--project-root') {
      i++; // consumed by parseProjectRootFlag below
    } else if (!arg.startsWith('--')) {
      flowPath = arg;
    }
  }

  if (!flowPath) {
    refuse(deps, 'usage', 'usage: conduit resume [--rebind] [--run <id>] [--project-root <dir>] [--json] <flow.yaml>');
    return 1;
  }
  if (deps.report !== undefined && runIdFlag === undefined) {
    refuse(deps, 'usage', 'error: resume --json requires --run <id>, because a bare resume can drive several runs');
    return 1;
  }

  // Validate --run id early, before any DB or engine work (fail-closed).
  let scopedRunId: string | undefined;
  if (runIdFlag !== undefined) {
    try {
      scopedRunId = validateRunId(runIdFlag);
    } catch {
      refuse(
        deps,
        'invalid_run_id',
        `error: invalid run-id ${JSON.stringify(runIdFlag)} — run-id must match [A-Za-z0-9_-]{1..128}`,
      );
      return 1;
    }
  }

  const usageErrors = { err: (msg: string) => refuse(deps, 'usage', msg) };
  const concurrencyFromFlagResume = parseConcurrencyFlag(argv.slice(1), usageErrors);
  if (concurrencyFromFlagResume === null) return 1;

  const projectRootOverride = parseProjectRootFlag(argv.slice(1), usageErrors);
  if (projectRootOverride === null) return 1;

  // Issue #222: a run whose files were removed has nothing left to continue from.
  const refuseCleaned = (runId: string): number => {
    refuse(deps, 'pass_refused', `error: cannot resume run ${JSON.stringify(runId)}: its files were removed by the flow's retention rules`);
    return 1;
  };
  if (scopedRunId !== undefined && isRunCleaned(deps.db, scopedRunId)) return refuseCleaned(scopedRunId);

  // Build the list of run ids to resume. With --run: just the one specified run.
  // Without --run: query the runs table for all non-terminal runs.
  const runIdsToResume: string[] = scopedRunId !== undefined
    ? [scopedRunId]
    : (() => {
        const rows = deps.db
          .getStateDb()
          .prepare(
            `SELECT run_id FROM runs WHERE status NOT IN ('done', 'complete', 'terminal', 'scrapped')`,
          )
          .all() as { run_id: string }[];
        return rows.map((r) => r.run_id).filter((runId) => {
          if (!isRunCleaned(deps.db, runId)) return true;
          deps.io.err(`warning: skipping run ${JSON.stringify(runId)}: its files were removed by the flow's retention rules`);
          return false;
        });
      })();

  // If no runs registered (e.g. legacy single-run DB with no runs table rows),
  // fall back to the DEFAULT_RUN_ID sweep for back-compat.
  const effectiveRunIds = runIdsToResume.length > 0 ? runIdsToResume : [DEFAULT_RUN_ID];

  // Issue #220: each run is driven with its own saved setting values, so a
  // sweep loads the flow once per set of values. A failed launch is skipped
  // below, and needs no value for a required setting.
  const loads = new Map<string, LoadFlowResult>();
  const loadForRun = (runId: string): LoadFlowResult => {
    const saved = readRunSettings(deps.db.getStateDb(), runId) ?? [];
    const settings: SettingsInput = isFailedLaunch(deps.db, deps.db.getRun(runId)) ? { mode: 'declared' } : { saved, manifest: manifestSettings };
    const key = JSON.stringify(settings);
    const loaded = loads.get(key) ?? loadFlow(flowPath, { harnessRegistry: deps.harnessRegistry, settings, callerCostCap: parentCostUsd !== undefined });
    loads.set(key, loaded);
    return loaded;
  };
  const refuseLoad = (errors: readonly FlowValidationError[]): void => {
    for (const err of errors) refuse(deps, 'invalid_flow', `validation error [${err.code}]: ${err.message}`);
  };
  // Every run's values must fit before any run is driven.
  for (const runId of effectiveRunIds) {
    const loaded = loadForRun(runId);
    if (loaded.ok) continue;
    refuseLoad(loaded.errors);
    return 1;
  }
  // For what no setting can change: version, project root, harnesses, host locks, concurrency.
  const result = loadForRun(effectiveRunIds[0]!) as Extract<LoadFlowResult, { ok: true }>;

  if (refuseWithoutHostLockDir(deps, result.flow)) return 1;

  // ── Fail-closed: probe declared harness binaries at startup, never at first
  // dispatch (FR-10). Same shared source of truth as cmdRun / doctor.
  if (deps.harnessRegistry !== undefined) {
    const harnessErrors = await probeHarnessBinaries(result.flow, deps.harnessRegistry);
    if (harnessErrors.length > 0) {
      for (const err of harnessErrors) {
        refuse(deps, 'preflight_failed', `validation error [${err.code}]: ${err.message}`);
      }
      return 1;
    }
  }

  // Consume the listener's marker here. A station or subflow must never
  // inherit the parent's reservation.
  const listenerClaim = process.env.CONDUIT_RESUME_CLAIM;
  delete process.env.CONDUIT_RESUME_CLAIM;
  const legacyPin = getPinnedFlowVersion(deps.db);

  ensureCheckpointSchema(deps.db.getStateDb());
  const resumeFlowDir = dirname(resolve(flowPath));
  const defaultResumeProjectRoot = result.flow.project_root
    ? resolve(resumeFlowDir, result.flow.project_root)
    : resumeFlowDir;
  const resumeConcurrency = concurrencyFromFlagResume ?? result.flow.defaults?.concurrency ?? 1;

  const versionMismatch = (pinned: number) => {
    refuse(
      deps,
      'invalid_flow',
      `flow version mismatch: pinned=${pinned}, current=${result.flow.version}. ` +
        `Run with --rebind to re-validate binding stamps and update the pinned version.`,
    );
    return listenerClaim ? EXIT_RESUME_VERSION_MISMATCH : 1;
  };
  // A bare resume must reject a known mismatch before driving any run.
  if (!hasRebind) {
    for (const runId of effectiveRunIds) {
      const runPin = runFlowVersion(deps.db, runId);
      // A different flow may have written the shared pre-v14 pin. It
      // cannot establish which version this run was approved to execute.
      if (listenerClaim && runPin === null) return EXIT_RESUME_VERSION_UNKNOWN;
      const pinned = runPin ?? legacyPin;
      if (pinned !== null && pinned !== result.flow.version) return versionMismatch(pinned);
    }
  }

  for (const runId of effectiveRunIds) {
    const recordedRun = deps.db.getRun(runId);
    const resumeProjectRoot = projectRootOverride ?? recordedRun?.project_root ?? defaultResumeProjectRoot;

    // A launch that failed before seeding (issue #83) has nothing to resume:
    // the engine would find no card, and the exit below would record the run
    // done, which ends any retry of it. The same `conduit run` command is what
    // retries it, so resume says so instead. Checked before the lease, since
    // taking it would make a failed launch's dead holder this live process.
    if (isFailedLaunch(deps.db, recordedRun)) {
      if (scopedRunId !== undefined) {
        refuse(deps, 'pass_refused', `error: run ${JSON.stringify(runId)} has nothing to resume: ${formatLaunchFailedRun()}`);
        return 1;
      }
      deps.io.err(`warning: skipping run ${JSON.stringify(runId)}: ${formatLaunchFailedRun()}`);
      continue;
    }

    // Its folder can be gone without a record of a cleanup: the state database was
    // restored from a backup made before it. Every command would fail to start there.
    if (projectRootOverride === undefined && recordedRun?.project_root != null && !existsSync(recordedRun.project_root)) {
      const why = `its project root '${recordedRun.project_root}' does not exist`;
      if (scopedRunId !== undefined) {
        refuse(deps, 'pass_refused', `error: cannot resume run ${JSON.stringify(runId)}: ${why}`);
        return 1;
      }
      deps.io.err(`warning: skipping run ${JSON.stringify(runId)}: ${why}`);
      continue;
    }

    // WI-593 (FR-9): an explicit --project-root override that RE-ANCHORS
    // containment away from the run's recorded root must never be silent —
    // resume still proceeds with the override, but the operator is told.
    if (
      projectRootOverride !== undefined &&
      recordedRun?.project_root !== undefined &&
      recordedRun.project_root !== null &&
      resolve(projectRootOverride) !== resolve(recordedRun.project_root)
    ) {
      deps.io.err(
        `warning: resume --project-root '${projectRootOverride}' re-anchors run '${runId}' away ` +
          `from its recorded project root '${recordedRun.project_root}' — proceeding with the ` +
          `override; cwd confinement and owned_paths now anchor at the override root`,
      );
    }

    // ── Acquire the per-run advisory lease (the original run-lock and busy-retry work) ────────────────────────
    // Before ANY mutation for this run — including the orphan reclaim below,
    // which would otherwise yank in-flight workers out from under a genuinely
    // live driving process. Fail fast (no wait/poll) on conflict.
    // A dead driver may have left a station running. Resolve containment
    // in the replacement process before reclaiming any of its work.
    const containment = await (deps.containment ?? resolveContainment)();
    const leaseResult = acquireResumeLease(
      deps.db, runId, deps.now(), result.flow.version, listenerClaim, hasRebind, cgroupIdentity(containment),
    );
    if (leaseResult && 'unsafe' in leaseResult) return EXIT_RESUME_NO_CONTAINMENT;
    if (leaseResult && 'cleaned' in leaseResult) return refuseCleaned(runId);
    if (leaseResult && 'pinned' in leaseResult) return versionMismatch(leaseResult.pinned);
    if (leaseResult === null || (listenerClaim && !leaseResult.acquired)) return EXIT_RUN_LEASE_CONFLICT;
    if (!leaseResult.acquired) {
      // An explicit --run request is entirely about this one run: the conflict
      // IS the failure, so fail fast as before. A bare (unscoped) sweep instead
      // treats a live-held run as a normal, expected member of a shared DB
      // (one live run + several crashed-but-resumable ones is the supported
      // shape) — warn and move on to the rest of the sweep rather than
      // abandoning every run it hasn't reached yet.
      if (scopedRunId === undefined) {
        deps.io.err(formatRunLeaseSkip(runId, leaseResult.holderPid));
        continue;
      }
      refuse(deps, 'run_locked', formatRunLeaseConflict(runId, leaseResult.holderPid));
      return 1;
    }

    // Read again under the lease: a driver that finished meanwhile may have saved other values.
    const loaded = loadForRun(runId);
    if (!loaded.ok) {
      releaseRunLease(deps.db, runId, process.pid);
      refuseLoad(loaded.errors);
      return 1;
    }
    const flow = loaded.flow;
    addRunSettings(deps.db, runId, flow.settings ?? []);

    if (hasRebind) setPinnedFlowVersion(deps.db, flow.version);

    // A run that has taken passes (issue #36) has ONE token budget across all
    // of them, so its resume gets only what every earlier invocation left, as
    // --append-pass does. A child also retains its own cap when the parent
    // resumes it. A resume the listener starts gets only what is left of the
    // run's tokens and wall clock, whatever the run's type (issue #226). A
    // manual resume of a standalone single-pass run keeps the full budgets.
    // Refuse when nothing is left because the engine checks the andon after a
    // dispatch, so a zero ceiling would still buy one model call.
    const automatic = isAutomaticResume(listenerClaim);
    const isChild = callerBudgets.length > 0 || parentTokens !== undefined || parentCostUsd !== undefined || parentSeconds !== undefined;
    const sharedTokens = hasLaterPasses(deps.db, runId) || isChild;
    let spent: RunStopCause | undefined;
    let passBudgetMaxTokens: number | undefined;
    const deductedByChild = new Map<string, number>();
    const runMaxTokens = flow.budgets?.run?.max_tokens;
    const tokenWeights = flow.budgets?.token_weights;
    if (runMaxTokens !== undefined && (sharedTokens || automatic)) {
      // Spend from before the last manual resume belongs to an earlier allowance.
      const before = sharedTokens ? 0 : tokensBeforeAllowance(deps.db, runId);
      passBudgetMaxTokens = remainingRunTokens(deps.db, runId, runMaxTokens + before, tokenWeights, deductedByChild);
      if (passBudgetMaxTokens <= 0) {
        spent = runStop('budget_exceeded', { budget: 'tokens', limit: runMaxTokens, used: runMaxTokens - passBudgetMaxTokens },
          `earlier work has spent the run token budget (${runMaxTokens})`);
      }
    } else if (runMaxTokens !== undefined) {
      startTokenAllowance(deps.db, runId, runBudgetTokens(deps.db, runId, tokenWeights));
    }
    // Issue #236: cost follows the token rules above.
    const runMaxCostUsd = flow.budgets?.run?.max_cost_usd;
    const deductedCostByChild = new Map<string, number>();
    let passBudgetMaxCostUsd: number | undefined;
    if (sharedTokens || automatic) {
      // The children's parts are needed for a parent's cap too.
      const reported = runCost(deps.db, runId, deductedCostByChild).usd ?? 0;
      if (runMaxCostUsd !== undefined) {
        const used = reported - (sharedTokens ? 0 : costBeforeAllowance(deps.db, runId));
        passBudgetMaxCostUsd = costLeft(runMaxCostUsd, used);
        if (passBudgetMaxCostUsd === 0) {
          spent ??= runStop('budget_exceeded', { budget: 'cost', limit: runMaxCostUsd, used },
            `earlier work has spent the run cost budget (${dollars(used)} spent, limit ${dollars(runMaxCostUsd)})`);
        }
      }
    } else if (runMaxCostUsd !== undefined) {
      startCostAllowance(deps.db, runId);
    }
    let secondsLeft: number | undefined;
    if (automatic) {
      const limit = runWallClockSeconds(flow);
      const used = drivenSeconds(deps.db, runId);
      secondsLeft = limit - used;
      if (secondsLeft <= 0) {
        spent ??= runStop('budget_exceeded', { budget: 'wall_clock', limit, used },
          `earlier work has spent the run wall-clock budget (${limit} seconds)`);
      }
    }
    if (spent !== undefined) {
      // Taking the lease cleared the last cause, and this is why the run goes no
      // further. A finished run keeps its verdict: it had nothing left to stop.
      const verdict = "status = 'halted', outcome = 'halted', halt_cause = 'budget', stop_cause_json = ?";
      try {
        withBusyRetry(() => deps.db.getStateDb()
          .query(`UPDATE runs SET ${verdict} WHERE run_id = ? AND holder_pid = ? AND status <> 'done'`)
          .run(JSON.stringify(spent), runId, process.pid));
      } catch (recordErr) {
        // The refusal and the lease release must not depend on this write.
        deps.io.err(`resume: could not record why run ${JSON.stringify(runId)} stopped: ${String(recordErr)}`);
      }
      // The listener stops recovery and alerts once this process has exited. If
      // the listener dies first, the dead holder is what makes the next one
      // find the run and refuse it again.
      if (!listenerClaim || isChild) releaseRunLease(deps.db, runId, process.pid);
      refuse(deps, 'pass_refused', `error: refusing to resume run ${JSON.stringify(runId)}: ${spent.message}`);
      if (listenerClaim) return EXIT_RESUME_BUDGET_SPENT;
      if (scopedRunId !== undefined) return 1;
      continue;
    }

    // A listener claim cannot authorize releasing a hold for human review.
    // A manual parent resume may continue a held dependency only after
    // that exact child has finished. Unrelated holds remain untouched.
    if (!listenerClaim) {
      const state = deps.db.getStateDb();
      withBusyRetry(() => state.transaction(() => {
        const repaired = state.query(`
          SELECT h.card_id, h.station, h.attempt FROM subflow_holds h
          JOIN runs r ON r.run_id = h.child_run_id
          WHERE h.run_id = ? AND r.status = 'done' AND r.outcome = 'complete'
            AND r.holder_pid IS NULL
        `).all(runId) as Array<{ card_id: string; station: string; attempt: number }>;
        for (const hold of repaired) {
          if (flow.stations[hold.station]?.kind !== 'subflow') continue;
          // A stale hold cannot rewind an attempt or authorize a different child.
          const restored = state.query(`UPDATE cards SET status = 'ready', lane = ?, attempt = ?, stop_cause_json = NULL
                       WHERE run_id = ? AND id = ? AND lane = 'hold' AND status = 'held' AND attempt <= ?`)
            .run(hold.station, hold.attempt, runId, hold.card_id, hold.attempt);
          if (!restored.changes) continue;
          state.query('DELETE FROM subflow_holds WHERE run_id = ? AND card_id = ?').run(runId, hold.card_id);
        }
      }).immediate());
    }

    // Reclaim orphaned in-flight workers for this run → interrupted.
    // Resume runs in a FRESH process: any card left 'claimed'/'working' by the
    // crashed run is orphaned regardless of its (long) lease, so we reclaim
    // unconditionally — a lease-based reconcile would no-op on an immediate resume
    // and strand the card in 'working', never re-dispatched.
    reclaimOrphanedWorkers(deps.db, deps.now(), undefined, runId);

    // pending-outbox recovery work (SPEC §5): pending outbox intents are NEVER blind-retried — but they
    // must not be silently left stuck either. Enumerate pending intents for this
    // run and ESCALATE: surface an operator-visible signal AND move the affected
    // card to the `hold` lane so a human reconciles it (did the effect land?).
    const escalated = escalatePendingOutboxIntents(deps.db, deps.io, runId);
    if (escalated > 0) {
      deps.io.err(
        `resume: ${escalated} pending outbox intent(s) escalated to hold — ` +
          `reconcile each effect before re-running (never blind-retry; SPEC §5).`,
      );
    }

    // Drive the flow forward so interrupted / re-hydrated cards actually progress.
    let haltCause: HaltCause | undefined;
    const resumeArgs: RunEngineArgs = {
      onHalt: cause => { haltCause = cause; },
      db: deps.db,
      flow,
      projectRoot: resumeProjectRoot,
      ...(deps.runSubflow && { runSubflow: async (invocation: SubflowInvocation) => {
        const deductedTokens = deductedByChild.get(invocation.runId) ?? 0;
        const deductedCostUsd = deductedCostByChild.get(invocation.runId) ?? 0;
        const report = await deps.runSubflow!({ ...invocation, deductedTokens, deductedCostUsd, manualResume: !automatic });
        return { ...report, deductedTokens, deductedCostUsd };
      } }),
      now: deps.now,
      adapter: deps.adapter,
      io: deps.io,
      concurrency: resumeConcurrency,
      runId,
      harnessRegistry: deps.bindHarnessRegistry
        ? deps.bindHarnessRegistry(resumeProjectRoot)
        : deps.harnessRegistry,
    };
    if (parentSeconds !== undefined || secondsLeft !== undefined) {
      resumeArgs.budgetWallClockSeconds = Math.min(parentSeconds ?? Infinity, secondsLeft ?? Infinity);
    }
    if (callerBudgets.length) resumeArgs.callerBudgets = callerBudgets;
    if (parentTokens !== undefined || passBudgetMaxTokens !== undefined) {
      resumeArgs.budgetMaxTokens = Math.min(parentTokens ?? Infinity, passBudgetMaxTokens ?? Infinity);
    }
    if (parentCostUsd !== undefined || passBudgetMaxCostUsd !== undefined) {
      resumeArgs.budgetMaxCostUsd = Math.min(parentCostUsd ?? Infinity, passBudgetMaxCostUsd ?? Infinity);
    }
    let resumePool: WorkerPool | undefined;
    if (resumeConcurrency > 1 && deps.makeWorkerPool) {
      resumePool = deps.makeWorkerPool({ projectRoot: resumeProjectRoot,
        stdoutToStderr: deps.report !== undefined,
        ...(containment.mechanism === 'cgroup' && { cgroupParent: containment.parent }) });
      resumeArgs.spawn = resumePool.spawn;
      resumeArgs.onMessage = resumePool.onMessage;
    }

    let verdictRecorded = false;
    try {
      let stop: RunStopCause | null;
      const saveDriveTime = trackDriveTime(deps.db, runId, deps.now, reportDriveTimeError(deps, runId));
      try {
        stop = (await deps.runEngine(resumeArgs)) ?? null;
      } catch (err) {
        recordEngineFailure(deps, runId, err);
        throw err;
      } finally {
        saveDriveTime();
      }
      // Publish the verdict while still holding the lease. Otherwise a
      // second driver can acquire it before a new park becomes visible.
      const { n: notAtDone } = deps.db
        .getStateDb()
        .prepare("SELECT COUNT(*) AS n FROM cards WHERE run_id = $run_id AND lane != 'done'")
        .get({ $run_id: runId }) as { n: number };
      recordRunExit(deps, runId, notAtDone === 0, resolve(flowPath), stop, haltCause);
      verdictRecorded = true;
      deps.report?.ran(runId);
    } finally {
      resumePool?.dispose();
      if (!verdictRecorded) releaseRunLease(deps.db, runId, process.pid);
    }
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Pending-outbox escalation (pending-outbox recovery work, SPEC §5 — reconcile or hold, never blind-retry)
// ---------------------------------------------------------------------------

interface PendingOutboxRow {
  idempotency_key: string;
  payload_json: string;
}

/**
 * Enumerate every PENDING (delivered_at IS NULL) outbox intent and escalate it.
 *
 * Per SPEC §5 a pending effect on resume must NOT be blind-retried. We surface
 * each one to the operator and route the affected card to the `hold` lane so a
 * human can reconcile the external system. `reconcileOnResume` (with no
 * reconciler) is consulted to confirm the fail-closed `escalate_hold` verdict —
 * we never auto-commit or auto-fire here. A card that has finished or moved on
 * is left alone. Returns the number escalated.
 */
function escalatePendingOutboxIntents(db: ConduitDB, io: CliIO, runId: string): number {
  const stateDb = db.getStateDb();
  ensureCheckpointSchema(stateDb); // outbox table must exist before we read it.

  // Scope to outbox intents on the run_id column (#7).
  // The outbox table carries a `run_id` column, so filter on it directly rather
  // than json_extract-joining payload→cards on '$.card': simpler, faster, and it
  // never drops an intent whose payload happens to lack a `.card` field.
  const rows = stateDb
    .prepare(
      `SELECT idempotency_key, payload_json
       FROM outbox
       WHERE run_id = $run_id AND delivered_at IS NULL
       ORDER BY id ASC`,
    )
    .all({ $run_id: runId }) as PendingOutboxRow[];

  let count = 0;
  for (const row of rows) {
    // Fail-closed reconciliation — no reconciler → escalate_hold (never fire).
    const decision = reconcileOnResume(stateDb, row.idempotency_key, runId);
    if (decision.action === 'skip') continue; // already landed/committed — nothing to do.

    let action: { card?: unknown; station?: unknown; attempt?: unknown } = {};
    try {
      action = JSON.parse(row.payload_json) as typeof action;
    } catch {
      // Reported below without a card.
    }
    const cardId = typeof action.card === 'string' ? action.card : null;
    const intent = `resume: pending outbox intent '${row.idempotency_key}'` + (cardId ? ` (card ${cardId})` : '');

    // An intent outlives its attempt when, for example, the wave budget scraps a
    // card that was held over it. Such a card does no more work on it, so it
    // stays where it is (issue #9).
    const card = cardId === null ? null : db.getCard(runId, cardId);
    const held = card !== null && card.lane === 'hold' && card.status === 'held';
    if (card !== null && !held && (card.status === 'complete' || card.status === 'scrapped'
      || card.lane !== action.station || card.attempt !== action.attempt)) {
      io.err(`${intent} is of an earlier step: the card stays in '${card.lane}'`);
      continue;
    }

    io.err(`${intent} → ${decision.action}`);

    // Move the affected card to the `hold` lane so it is visible and stalls
    // safely rather than progressing on an unreconciled effect.
    // A card that is already held there keeps the cause it was held with.
    if (card !== null && !held) {
      const reason = `pending outbox intent '${row.idempotency_key}' was left by an earlier process: the effect may or may not have happened`;
      const cause = cardStop('effect_unresolved', { idempotency_key: row.idempotency_key }, reason);
      const entry = { runId, cardId: card.id, station: card.lane, attempt: card.attempt };
      // The hold comes first: it must not depend on the journal being writable,
      // and the card carries its own cause.
      stateDb
        .prepare(`UPDATE cards SET lane = 'hold', status = 'held', stop_cause_json = $cause WHERE id = $id AND run_id = $run_id`)
        .run({ $id: card.id, $run_id: runId, $cause: JSON.stringify(cause) });
      db.appendCardLog({ ...entry, kind: 'entered_lane', sourceLane: card.lane, destLane: 'hold', reasonClass: 'hold' });
      db.appendCardLog({ ...entry, kind: 'terminal', reason, cause });
    }
    count++;
  }
  return count;
}

/**
 * conduit explain <flow.yaml> [--color auto|always|never]
 *
 * Read-only: loads the flow and prints the renderFlow() diagram to stdout.
 * Never touches the DB, model adapter, or engine (AC5).
 *
 * Output style follows --color (default auto): on a TTY it draws the compact
 * boxed topology overview, station table, and backflow table with color;
 * piped/redirected (or --color never / NO_COLOR) falls back to clean,
 * script-friendly ASCII.
 */
async function cmdExplain(argv: string[], deps: CliDeps): Promise<number> {
  // Value-consuming parser: --color takes an argument, so the first BAREWORD
  // (never a flag or a flag's value) is the flow path.
  let flowPath: string | undefined;
  let colorMode: 'auto' | 'always' | 'never' = 'auto';
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--color') {
      const val = argv[i + 1];
      if (val === 'auto' || val === 'always' || val === 'never') {
        colorMode = val;
        i++;
      } else {
        colorMode = 'always'; // bare --color
      }
      continue;
    }
    if (arg.startsWith('--color=')) {
      const val = arg.slice('--color='.length);
      if (val === 'auto' || val === 'always' || val === 'never') colorMode = val;
      continue;
    }
    if (!arg.startsWith('--') && flowPath === undefined) flowPath = arg;
  }

  if (!flowPath) {
    deps.io.err('usage: conduit explain <flow.yaml> [--color auto|always|never]');
    return 1;
  }

  // Validate before rendering. The explain registry also describes shipped
  // adapters whose environment config is absent.
  const result = loadFlow(resolve(flowPath), {
    harnessRegistry: deps.harnessRegistry,
    explainHarnessRegistry: deps.explainHarnessRegistry,
    settings: { mode: 'declared' },
  });
  if (!result.ok) {
    for (const err of result.errors) {
      deps.io.err(`validation error [${err.code}]: ${err.message}`);
    }
    return 1;
  }

  // Decide style: rich+color on a TTY by default; clean ASCII when piped or
  // explicitly disabled. NO_COLOR (https://no-color.org) suppresses color.
  const noColorEnv = (process.env.NO_COLOR ?? '') !== '';
  const isTty = Boolean((process.stdout as { isTTY?: boolean }).isTTY);
  const rich = colorMode === 'always' ? true : colorMode === 'never' ? false : isTty;
  const color = rich && !noColorEnv && colorMode !== 'never';

  // Emit the rendered diagram line-by-line via io.out. Thread the harness
  // registry so the usage-blind indicator (NFR-Op-2) can resolve each harness
  // station's adapter capability — the frozen FlowConfig alone cannot carry it.
  const harnessRegistry = deps.explainHarnessRegistry ?? deps.harnessRegistry;
  for (const line of renderFlow(result.flow, { rich, color, harnessRegistry }).split('\n')) {
    deps.io.out(line);
  }
  return 0;
}

/**
 * Emit the two adapter-misconfiguration warnings for one registered harness
 * definition, independent of any flow scope. Shared by both doctor modes
 * (no-flow listing AND flow-scoped probing) so an operator diagnosing a
 * specific flow still learns of a broken allowlist/command — finding #4.
 */
function emitHarnessAdapterWarnings(def: HarnessAdapterDefinition, io: CliIO): void {
  // AC2/FR-7/FR-11: HOME and PATH are the universal env floor — a missing
  // credential var (e.g. ANTHROPIC_API_KEY) is NEVER flagged here; that's
  // the operator's deployment choice, not a doctor concern.
  const missingFloor = ['HOME', 'PATH'].filter((v) => !def.envAllowlist.includes(v));
  if (missingFloor.length > 0) {
    io.out(
      `  warning: harness '${def.name}' env allowlist omits ${missingFloor.join(' and ')} — ` +
        `recommend including HOME and PATH (the universal floor; credential vars are a separate operator choice)`,
    );
  }

  // AC3/FR-7: a RELATIVE _COMMAND override resolves against whatever cwd
  // the process happens to have at probe time vs. dispatch time — those
  // can differ, so it silently doctor-greens then fails at first dispatch.
  // A bare PATH-resolved name (no '/') has no such cwd dependency.
  if (def.command !== undefined && def.command.includes('/') && !isAbsolute(def.command)) {
    io.out(
      `  warning: harness '${def.name}' _COMMAND override '${def.command}' is a relative path — ` +
        `it resolves against different working directories at probe time and at dispatch time; ` +
        `use an absolute path instead`,
    );
  }
}

async function cmdDoctor(argv: string[], deps: CliDeps): Promise<number> {
  // Parse optional positional flow.yaml (argv[1] if present and not a flag).
  const flowPath = argv.length > 1 && argv[1] !== undefined && !argv[1].startsWith('--')
    ? argv[1]
    : undefined;

  // Run base probes first — they must always be reported, even when a flow arg
  // is invalid. An early return before these would suppress diagnostics the
  // operator needs to debug the container environment (AC10).
  let anyFail = false;
  for (const probe of [...deps.prereqs, ...(deps.doctorProbes ?? [])]) {
    const result = await probe.check();
    const status = result.ok ? 'ok' : 'FAIL';
    const detail = result.detail ? ` — ${result.detail}` : '';
    deps.io.out(`  ${probe.name}: ${status}${detail}`);
    if (!result.ok) anyFail = true;
  }

  // Validate and probe the flow when a flow arg is given.
  // Flow validation is unconditional once a path is supplied (invalid flow →
  // non-zero even if no flowProbes are configured). flowProbes are applied only
  // when the flow loads successfully AND the caller registered them.
  if (flowPath !== undefined) {
    const flowResult = loadFlow(resolve(flowPath), { harnessRegistry: deps.harnessRegistry });
    if (!flowResult.ok) {
      for (const err of flowResult.errors) {
        deps.io.err(`validation error [${err.code}]: ${err.message}`);
      }
      // Flow load failed → non-zero even if base probes all passed.
      anyFail = true;
    } else {
      if (deps.flowProbes !== undefined) {
        for (const probe of deps.flowProbes(flowResult.flow)) {
          const result = await probe.check();
          const status = result.ok ? 'ok' : 'FAIL';
          const detail = result.detail ? ` — ${result.detail}` : '';
          deps.io.out(`  ${probe.name}: ${status}${detail}`);
          if (!result.ok) anyFail = true;
        }
      }

      // WI-573 (FR-10): probe each declared harness station's configured binary
      // for presence/invocability — caught at doctor/load time, never at first
      // dispatch. The pass/fail verdict comes SOLELY from probeHarnessBinaries —
      // the same startup gate cmdRun/cmdResume use — so "present vs missing/
      // non-executable" has one source of truth and cannot drift. Doctor only
      // layers per-station present + usage-blind display on top; it does not
      // re-decide the verdict from its own probe.
      if (deps.harnessRegistry !== undefined) {
        const registry = deps.harnessRegistry;
        const harnessErrors = await probeHarnessBinaries(flowResult.flow, registry);
        if (harnessErrors.length > 0) anyFail = true;
        // Issue #35: flowHarnesses lists gate critics too, whatever their station's kind.
        for (const use of flowHarnesses(flowResult.flow)) {
          const resolved = registry.resolve(use.adapter);
          if (!resolved.ok) continue; // load-time UNKNOWN_HARNESS_ADAPTER already covers this
          const probe = await resolved.adapter.probeBinary();
          const status = probe.present ? 'ok' : 'FAIL';
          const pathDetail = probe.detail !== undefined ? ` at '${probe.detail}'` : '';
          const owner = use.role === 'critic' ? `station '${use.stationId}' critic` : `station '${use.stationId}'`;
          deps.io.out(`  harness '${resolved.adapter.name}' (${owner})${pathDetail}: ${status}`);
          if (resolved.adapter.reportsUsage === false) {
            // The maker's line keeps its original shape; the critic's names its station and role.
            const subject = use.role === 'critic' ? ` (${owner})` : '';
            deps.io.out(
              `  harness '${resolved.adapter.name}'${subject} is usage-blind (cannot report token/cost usage)`,
            );
          }
        }
      }

      // finding #4: the adapter allowlist/_COMMAND warnings are NOT flow-scoped
      // — a broken allowlist is broken regardless of which flow is probed. Run
      // them here too (reading the config-time definitions, which carry
      // envAllowlist/command) so a `doctor <flow.yaml>` operator learns of a
      // misconfiguration instead of only seeing a green per-station probe.
      if (deps.harnessDefinitions !== undefined) {
        const definitions = deps.harnessDefinitions;
        for (const name of definitions.list()) {
          const resolved = definitions.resolve(name);
          if (!resolved.ok) continue;
          emitHarnessAdapterWarnings(resolved.adapter, deps.io);
        }
      }
    }
  } else if (deps.harnessDefinitions !== undefined) {
    // WI-592 (FR-7, FR-11): with NO flow arg, list every REGISTERED harness
    // adapter (not scoped to any one flow's stations) so a broken deployment
    // is diagnosed before the first dispatch. Reads envAllowlist/command from
    // the config-time definition registry — `deps.harnessRegistry` (the
    // introspection binding) deliberately strips those fields.
    const definitions = deps.harnessDefinitions;
    for (const name of definitions.list()) {
      const resolved = definitions.resolve(name);
      if (!resolved.ok) continue;
      const def = resolved.adapter;
      const probe = await def.probeBinary();
      const status = probe.present ? 'ok' : 'FAIL';
      const pathDetail = probe.detail !== undefined ? ` at '${probe.detail}'` : '';
      // Per-list expressibility (the original per-list tool-expression work): without this signal an operator
      // reading `canRestrictTools=false` would conclude the adapter can never
      // host a critic — false for lattice adapters like codex-exec.
      const perList = def.canExpressTools !== undefined ? ' perListTools=yes' : '';
      // Issue #21: an adapter that asks the kernel about every tool call reads its `tools` list as the
      // gate's allowlist, which is a different contract from a harness-side restriction.
      const gated = def.canGatePerCall === true ? ' gatesPerCall=yes' : '';
      deps.io.out(
        `  harness '${def.name}' canRestrictTools=${def.canRestrictTools}${perList}${gated} ` +
          `reportsUsage=${def.reportsUsage}${pathDetail}: ${status}`,
      );
      if (!probe.present) anyFail = true;

      emitHarnessAdapterWarnings(def, deps.io);
    }
  }

  return anyFail ? 1 : 0;
}

/** A model call's cost for `journal inspect` (issue #235), or null for any other span. */
function formatSpanCost(span: StoredJournalSpan): string | null {
  const carried = span.attributes['calls_without_cost'];
  const subflow = span.adapter?.startsWith('subflow:') === true;
  const total = spanCost({
    costUsd: span.costUsd ?? null,
    hasUsage: span.inputTokens != null,
    usageUnknown: span.usageUnknown === true,
    tokens: (span.inputTokens ?? 0) + (span.outputTokens ?? 0) + (span.cacheReadInputTokens ?? 0) + (span.cacheCreationInputTokens ?? 0),
    subflow,
    carried: typeof carried === 'number' ? carried : 0,
  });
  // A single call needs no count of what is missing. A subflow span is a sum, so it says how many.
  return !subflow && total.usd === null && total.callsWithoutCost > 0 ? 'unknown' : formatCost(total);
}

/** Default number of trailing spans printed by `journal tail`. */
const JOURNAL_TAIL_DEFAULT = 20;

async function cmdJournal(argv: string[], deps: CliDeps): Promise<number> {
  // argv = ['journal', 'inspect'|'tail', '<cardId>', ['--run', '<id>']]
  const sub = argv[1];

  // journal subcommand-validation work: validate the subcommand explicitly — reject anything but inspect|tail.
  if (sub !== 'inspect' && sub !== 'tail') {
    deps.io.err(
      `unknown journal subcommand: ${sub ?? '(none)'}. ` +
        `Available: inspect, tail. usage: conduit journal <inspect|tail> <cardId> [--run <id>]`,
    );
    return 1;
  }

  // #4: parse an optional --run/--run-id flag and the positional cardId. The
  // journal getters union across all runs; scoping to a run keeps cross-run
  // cards isolated. Default to DEFAULT_RUN_ID when absent (back-compat).
  let cardId: string | undefined;
  let runIdFlag: string | undefined;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if ((arg === '--run' || arg === '--run-id') && i + 1 < argv.length) {
      runIdFlag = argv[++i];
    } else if (!arg.startsWith('--') && cardId === undefined) {
      cardId = arg;
    }
  }

  if (!cardId) {
    deps.io.err('usage: conduit journal <inspect|tail> <cardId> [--run <id>]');
    return 1;
  }

  // Validate --run id when supplied (fail-closed) before any DB read.
  let runId: string = DEFAULT_RUN_ID;
  if (runIdFlag !== undefined) {
    try {
      runId = validateRunId(runIdFlag);
    } catch {
      deps.io.err(
        `error: invalid run-id ${JSON.stringify(runIdFlag)} — run-id must match [A-Za-z0-9_-]{1..128}`,
      );
      return 1;
    }
  }

  // READ-ONLY: never write the state DB. Run-scoped getters keep cross-run
  // journal spans / card-logs isolated (#4).
  const spans = deps.db.getJournalSpansForRun(runId, cardId);

  // journal subcommand-validation work: `inspect` prints the full journal; `tail` prints only the last N spans.
  const printable =
    sub === 'tail' && spans.length > JOURNAL_TAIL_DEFAULT
      ? spans.slice(spans.length - JOURNAL_TAIL_DEFAULT)
      : spans;

  // Issue #71: harness events, grouped by the invocation that produced them.
  // A harness span is followed by its invocation's rows; rows whose
  // invocation has no span print after the spans, labelled `(no span)`. That
  // covers two cases the reader cannot tell apart: a live call, whose span is
  // written when it returns, so re-running tail shows the rows written so
  // far; and a call that never finished (the kernel died mid-call, or the
  // gate threw into escalateToHold), whose span never arrives. READ-ONLY.
  const eventsByInvocation = new Map<string, StoredHarnessEvent[]>();
  for (const event of deps.db.getHarnessEventsForRun(runId, cardId)) {
    const rows = eventsByInvocation.get(event.invocationId) ?? [];
    rows.push(event);
    eventsByInvocation.set(event.invocationId, rows);
  }
  const printEvents = (rows: StoredHarnessEvent[]): void => {
    for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
      deps.io.out(`[${cardId}]   ${formatHarnessEvent(row)}`);
    }
  };

  for (const span of printable) {
    // Issue #156: the cache split, on each span that records one.
    const cacheSplit = formatSpanCacheSplit(span);
    const cost = formatSpanCost(span);
    deps.io.out(
      `[${span.cardId}] ${span.station}@${span.attempt} ${span.name}` +
        `${cacheSplit === null ? '' : ` ${cacheSplit}`}${cost === null ? '' : ` cost ${cost}`}`,
    );
    if (span.invocationId != null) printEvents(eventsByInvocation.get(span.invocationId) ?? []);
  }

  // Built from the full `spans` list, not `printable`: an invocation whose
  // span exists but fell outside the tail window is still spanned, so its
  // rows are hidden along with that span rather than falling into the
  // `(no span)` pass below. `(no span)` stays reserved for an invocation
  // whose span truly does not exist yet (or never will).
  const spannedInvocations = new Set(spans.map((span) => span.invocationId).filter((id) => id != null));
  for (const [invocationId, rows] of eventsByInvocation) {
    if (spannedInvocations.has(invocationId)) continue;
    const first = rows[0]!;
    deps.io.out(`[${cardId}] ${first.station}@${first.attempt} invocation ${invocationId} (no span)`);
    printEvents(rows);
  }

  // FR-9: `inspect` also renders the card transition log so a human can answer
  // "why is this card here?" when triaging scrap/hold lanes.
  //
  // READ-ONLY: getCardLog never writes.  tail keeps its existing span-only
  // behaviour; card_log is inspect-only.
  if (sub === 'inspect') {
    const cardLog = deps.db.getCardLogForRun(runId, cardId);
    for (const entry of cardLog) {
      const p = `[${entry.cardId}]`;
      switch (entry.kind) {
        case 'entered_lane':
          deps.io.out(
            `${p} entered_lane: ${entry.sourceLane} → ${entry.destLane} (${entry.reasonClass})`,
          );
          break;
        case 'gate_verdict':
          deps.io.out(`${p} gate_verdict: ${entry.verdict}`);
          for (const finding of entry.findings) {
            deps.io.out(`${p}   ${finding}`);
          }
          break;
        case 'terminal':
          deps.io.out(`${p} terminal: ${entry.reason}`);
          break;
        case 'skip':
          deps.io.out(`${p} skip: ${entry.station}: ${entry.reason}`);
          break;
        case 'fallback':
          deps.io.out(`${p} fallback: ${entry.station}: ${entry.reason}`);
          break;
      }
    }
  }

  return 0;
}

/**
 * conduit watch [--run <id>] (issue #89): the War Room as a terminal UI.
 *
 * READ-ONLY. It never touches deps.db: the production entry routes `watch`
 * through buildReadOnlyProductionDeps, whose db throws on any use, and the
 * watch reader opens both files itself with SQLite's read-only flag. The DB
 * paths resolve from the same env vars and defaults as every other command.
 * Without --run it watches the newest run in the state DB.
 */
async function cmdWatch(argv: string[], deps: CliDeps): Promise<number> {
  let runId: string | null = null;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--run' || arg === '--run-id') {
      if (i + 1 >= argv.length) {
        deps.io.err(`error: ${arg} needs a run id. usage: conduit watch [--run <id>]`);
        return 1;
      }
      const raw = argv[++i]!;
      try {
        runId = validateRunId(raw);
      } catch {
        deps.io.err(`error: invalid run-id ${JSON.stringify(raw)}: run-id must match [A-Za-z0-9_-]{1..128}`);
        return 1;
      }
    } else {
      deps.io.err(`unknown watch argument: ${arg}. usage: conduit watch [--run <id>]`);
      return 1;
    }
  }
  try {
    // Loaded here, inside the try, so a module that fails to resolve (the
    // native renderer) is reported like any other watch failure.
    const { runWatch } = await (deps.loadWatch ?? (() => import('../watch/command')))();
    return await runWatch({
      ...databasePaths(),
      runId,
      err: deps.io.err,
    });
  } catch (err) {
    deps.io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

/**
 * conduit listen --flows <name=path>[,...] | --manifest <engine.yaml>
 *
 * Boots the ingress listener assembly (WI-410) over an explicit per-flow
 * allowlist and keeps the process alive to serve webhook and Slack events.
 *
 * Two config surfaces (mutually exclusive):
 *   --flows     inline name=path list — single-flow / dev use. Boot is
 *               fail-closed: any flow error withholds the listener (FR-9).
 *   --manifest  engine manifest file (the original multi-flow engine work) — the N-flow engine. Flows
 *               that fail validation are QUARANTINED per-flow (reported
 *               loudly, excluded from routing) while the rest serve; boot
 *               still fails when zero flows survive.
 *
 * --validate boots strictly (no quarantine) and exits without serving —
 * the CI/deploy-time gate that keeps quarantine from hiding config rot.
 *
 * --max-concurrent-runs <n> (the original listener-backpressure work): listener-wide run backpressure — at
 * most n spawned `conduit run` processes in flight at once. Precedence: flag >
 * manifest max_concurrent_runs > CONDUIT_MAX_CONCURRENT_RUNS env. Omitted →
 * unlimited (before listener backpressure behavior).
 *
 * --port <n> / --bind <addr> (#44): the HTTP server listens on <addr>:<n>,
 * default 127.0.0.1:3000. It is started only when a served binding receives
 * events over inbound HTTP (a webhook route or a Slack Events API binding); a
 * listener with only Socket Mode and schedule bindings opens no port.
 */
async function cmdListen(argv: string[], deps: CliDeps): Promise<number> {
  // ── Parse: listen [--flows <name=path>[...]] [--manifest <file>] [--validate]
  //           [--port <n>] [--bind <addr>] [--global-alert-channel <c>]
  //           [--max-concurrent-runs <n>] ──
  let flowsValue: string | undefined;
  let manifestPath: string | undefined;
  let validateOnly = false;
  let port = 3000;
  let portExplicit = false;
  let bind: string | undefined;
  let globalAlertChannel: string | undefined;
  let maxConcurrentRuns: number | undefined;
  let shutdownGraceSeconds: number | undefined;
  let settings: ListenerConfig['settings'];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--flows' && i + 1 < argv.length) {
      flowsValue = argv[++i];
    } else if (arg === '--manifest' && i + 1 < argv.length) {
      manifestPath = argv[++i];
    } else if (arg === '--validate') {
      validateOnly = true;
    } else if (arg === '--port' && i + 1 < argv.length) {
      const parsed = parseInt(argv[++i]!, 10);
      if (Number.isNaN(parsed)) {
        deps.io.err(`invalid --port value: ${argv[i]} (expected an integer)`);
        return 1;
      }
      port = parsed;
      portExplicit = true;
    } else if (arg === '--bind') {
      // #44: the HTTP server binds loopback unless the operator names another
      // address. A missing or malformed value fails loud rather than falling
      // back to a default the operator did not choose.
      const value = argv[++i];
      if (value === undefined || value.length === 0 || /\s/.test(value) || value.startsWith('-')) {
        deps.io.err(`invalid --bind value: '${value ?? ''}' (expected an address such as 0.0.0.0)`);
        return 1;
      }
      bind = value;
    } else if (arg === '--global-alert-channel' && i + 1 < argv.length) {
      globalAlertChannel = argv[++i];
    } else if (arg === '--max-concurrent-runs' && i + 1 < argv.length) {
      // The original listener-backpressure work: run backpressure. Fail loud here — a malformed cap must
      // never silently mean "unlimited" against a serial model endpoint.
      const parsed = parseInt(argv[++i]!, 10);
      if (Number.isNaN(parsed) || parsed < 1 || String(parsed) !== argv[i]) {
        deps.io.err(`invalid --max-concurrent-runs value: ${argv[i]} (expected a positive integer)`);
        return 1;
      }
      maxConcurrentRuns = parsed;
    }
  }

  const usage =
    'usage: conduit listen (--flows <name=path>[,<name=path>...] | --manifest <engine.yaml>) ' +
    '[--validate] [--port <n>] [--bind <addr>] [--max-concurrent-runs <n>]';

  if (flowsValue !== undefined && manifestPath !== undefined) {
    deps.io.err(`--flows and --manifest are mutually exclusive. ${usage}`);
    return 1;
  }
  if (!flowsValue?.trim() && manifestPath === undefined) {
    deps.io.err(usage);
    return 1;
  }

  // ── Build the allowlist: manifest file or comma-separated name=path list ──
  let allowlist: Record<string, string> = {};
  if (manifestPath !== undefined) {
    let manifestText: string;
    try {
      manifestText = readFileSync(resolve(manifestPath), 'utf-8');
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.io.err(`cannot read engine manifest '${manifestPath}': ${detail}`);
      return 1;
    }
    const parsed = parseEngineManifest(manifestText, dirname(resolve(manifestPath)));
    if (!parsed.ok) {
      for (const e of parsed.errors) {
        deps.io.err(`manifest error [${e.code}]: ${e.message}`);
      }
      return 1;
    }
    allowlist = parsed.manifest.flows;
    // CLI flag wins over the manifest's channel (mirrors the env fallback order).
    globalAlertChannel ??= parsed.manifest.globalAlertChannel;
    // The original listener-backpressure work: same precedence for the run backpressure cap.
    maxConcurrentRuns ??= parsed.manifest.maxConcurrentRuns;
    shutdownGraceSeconds = parsed.manifest.shutdownGraceSeconds;
    settings = parsed.manifest.settings;
  } else {
    for (const entry of flowsValue!.split(',')) {
      const eqIdx = entry.indexOf('=');
      if (eqIdx > 0) {
        const name = entry.slice(0, eqIdx).trim();
        const path = entry.slice(eqIdx + 1).trim();
        if (name && path) {
          allowlist[name] = path;
        }
      }
    }
  }

  // ── Doctor pre-flight gate (FR-2): abort before boot on any probe failure ────
  const listenPreflightOk = await runPreflightGate(deps);
  if (!listenPreflightOk) return 1;

  if (!deps.startListener) {
    deps.io.err('startListener is not available in this environment');
    return 1;
  }

  // ── Boot the listener ─────────────────────────────────────────────────────
  // The CLI passes the allowlist and (optional) CLI-supplied global alert
  // channel; buildProductionDeps' wrapper enriches this config with the Slack
  // signing secret, per-binding secrets, and the env fallback for the alert
  // channel before delegating to the real startListener.
  //
  // Manifest mode serves with per-flow quarantine (the original multi-flow engine work); --flows and
  // --validate boot strictly (fail-closed, FR-9).
  const quarantine = manifestPath !== undefined && !validateOnly;
  const result = await deps.startListener({
    allowlist,
    ...(globalAlertChannel !== undefined && { globalAlertChannel }),
    ...(quarantine && { quarantine }),
    ...(validateOnly && { validateOnly }),
    ...(maxConcurrentRuns !== undefined && { maxConcurrentRuns }),
    ...(shutdownGraceSeconds !== undefined && { shutdownGraceSeconds }),
    ...(settings !== undefined && { settings }),
  });

  if (!result.ok) {
    for (const bootError of result.errors) {
      deps.io.err(bootError.message);
    }
    return 1;
  }

  const printSchedules = (times: number): void => {
    for (const { flow, schedule, poll } of result.listener.schedules ?? []) {
      deps.io.out(`conduit listen: flow '${flow}' ${poll ? 'polls' : 'runs'} on ${describeSchedule(schedule, Date.now(), times)}`);
    }
  };

  // ── --validate: strict dry boot, report, exit without serving ────────────
  if (validateOnly) {
    printSchedules(3);
    deps.io.out(
      `conduit listen --validate: all ${Object.keys(allowlist).length} flow(s) valid`,
    );
    return 0;
  }

  // ── Quarantine report (the original multi-flow engine work): loud, per flow, before serving ────────
  // (?? {} keeps older test fakes of the Listener shape working.)
  const quarantinedFlows = Object.entries(result.listener.quarantined ?? {});
  if (quarantinedFlows.length > 0) {
    for (const [flowName, errors] of quarantinedFlows) {
      for (const e of errors) {
        deps.io.err(`[engine] flow '${flowName}' QUARANTINED [${e.code}]: ${e.message}`);
      }
    }
    deps.io.err(
      `[engine] ${quarantinedFlows.length} flow(s) quarantined; ` +
        `${Object.keys(allowlist).length - quarantinedFlows.length} serving. ` +
        `Run 'conduit listen --manifest <file> --validate' to fail on these errors at deploy time.`,
    );
  }

  // ── Serve and block until shutdown (#1) ───────────────────────────────────
  // In production, deps.serve binds an HTTP server routing webhook/Slack POSTs
  // to the booted listener and blocks until SIGTERM/SIGINT. In unit tests the
  // serve seam is absent, so cmdListen returns immediately after a clean boot.
  //
  // #44: no HTTP server when no served binding receives events over HTTP, and loopback
  // unless --bind names another address.
  const needsHttp = result.listener.needsHttp === true;
  if (!needsHttp && (bind !== undefined || portExplicit)) {
    const ignoredFlags =
      portExplicit && bind !== undefined
        ? `--port ${port} and --bind ${bind}`
        : portExplicit
          ? `--port ${port}`
          : `--bind ${bind}`;
    deps.io.err(
      `conduit listen: ${ignoredFlags} ignored: no served binding needs an inbound HTTP port`,
    );
  }
  printSchedules(1);
  if (deps.serve) {
    await deps.serve(result.listener, {
      http: needsHttp
        ? { port, hostname: bind ?? DEFAULT_LISTEN_BIND, explicitBind: bind !== undefined }
        : null,
      ...(shutdownGraceSeconds !== undefined && { shutdownGraceSeconds }),
    });
  }

  return 0;
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

/**
 * Pure, exported Dockerfile generator for `conduit build`.
 *
 * Produces a Dockerfile that:
 *   1. Starts FROM the tagged conduit engine image.
 *   2. Copies the flow directory into the image so the flow is baked in.
 *   3. Installs exactly the packages listed in `flow.prerequisites` via a
 *      single `apt-get install` step — omitted entirely when the list is
 *      empty or absent (AC4).
 *
 * Pure: no I/O, no side effects. The result is deterministic for a given
 * (flow, opts) pair, which makes unit testing trivial.
 */
export function generateFlowDockerfile(
  flow: FlowConfig,
  opts: { flowDir: string },
): string {
  const engineImage = 'conduit-engine:latest';
  // Use || instead of ?? so an empty string after split (trailing slash) also
  // falls back to 'flow' rather than producing an empty source token.
  const flowDirName = opts.flowDir.replace(/\\/g, '/').split('/').pop() || 'flow';

  const lines: string[] = [
    `FROM ${engineImage}`,
    '',
    `# Temporarily regain root for image-build steps; the final runtime user is conduit.`,
    `USER root`,
    '',
    `# Bake the flow directory into the image so conduit run can locate it.`,
    // JSON-exec form keeps the source as a single token even when the directory
    // name contains spaces — shell form would tokenize "my flow/" as two args.
    `COPY --chown=conduit:conduit ["${flowDirName}/", "/flow/"]`,
    // Point CONDUIT_PROJECT_ROOT at the baked-in flow directory so the
    // project-root-present doctor probe finds it and reports ok.
    `ENV CONDUIT_PROJECT_ROOT=/flow`,
  ];

  const prereqs = flow.prerequisites ?? [];
  if (prereqs.length > 0) {
    lines.push('');
    lines.push('# Install flow-declared prerequisites (from flow.yaml prerequisites field).');
    lines.push(
      `RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\`,
    );
    for (const pkg of prereqs) {
      // Every package line ends with ' \' so the next line (another package or
      // the cleanup '&& rm -rf') is a valid continuation of the RUN instruction.
      lines.push(`    ${pkg} \\`);
    }
    lines.push('    && rm -rf /var/lib/apt/lists/*');
  }

  lines.push('');
  lines.push('# Drop back to least-privilege runtime after build-time package install.');
  lines.push('USER conduit');
  lines.push('');
  return lines.join('\n');
}

async function cmdBuild(argv: string[], deps: CliDeps): Promise<number> {
  // argv[0] = 'build', argv[1] = optional flow path
  const flowArg = argv[1] !== undefined && !argv[1].startsWith('--') ? argv[1] : undefined;

  if (flowArg === undefined) {
    deps.io.err('usage: conduit build <flow.yaml>');
    return 1;
  }

  const flowResult = loadFlow(resolve(flowArg), { harnessRegistry: deps.harnessRegistry, settings: { mode: 'declared' } });
  if (!flowResult.ok) {
    for (const err of flowResult.errors) {
      deps.io.err(`validation error [${err.code}]: ${err.message}`);
    }
    return 1;
  }

  const dockerfile = generateFlowDockerfile(flowResult.flow, { flowDir: dirname(resolve(flowArg)) });
  deps.io.out(dockerfile);
  return 0;
}

/** The text form of `conduit run status`. A run that does not exist is a lookup miss, exit 1. */
function printRunStatus(runId: string, deps: CliDeps): number {
  const state = getRunState(deps.db, runId, deps.now());
  printRunState(runId, state, deps);
  for (const setting of readRunSettings(deps.db.getStateDb(), runId) ?? []) deps.io.out(formatSetting(setting));
  // Issue #230: which cards wait for a host lock, also when another card is held.
  const holder = peekRunLeaseHolder(deps.db, runId);
  if (holder !== null && isLeaseHolderAlive(holder)) for (const wait of hostLockWaits(deps.db, runId)) deps.io.out(formatHostLockWait(wait));
  // Issue #234: a run can complete with these, so they are not in the state line.
  for (const fallback of runFallbacks(deps.db, runId)) deps.io.out(formatFallback(fallback));
  // Issue #30: a run with harness spans also reports how much of its wall
  // clock each harness station held the serial dispatch path. A run with
  // none prints only the line above.
  const occupancy = state.status === 'not_found' ? null : getHarnessOccupancy(deps.db, runId);
  if (occupancy !== null) {
    for (const line of formatHarnessOccupancy(occupancy)) deps.io.out(line);
  }
  // Issue #156: a run with usage spans reports cache reads per station, for
  // harness and transform spans alike. A station whose spans record no split
  // prints "no cache figure" rather than 0%.
  const cache = state.status === 'not_found' ? null : getCacheUsage(deps.db, runId);
  if (cache !== null) {
    for (const line of formatCacheUsage(cache)) deps.io.out(line);
  }
  // Issue #235: the reported cost, and how many calls reported none.
  const costLine = state.status === 'not_found' ? null : formatCostLine(deps.db, runId);
  if (costLine !== null) deps.io.out(costLine);
  // Issue #125: when cache weighting makes the budget figure differ from
  // raw tokens, say both, with the weights from the run's flow file.
  const budgetLine = state.status === 'not_found' ? null : formatBudgetTokens(deps.db, runId);
  if (budgetLine !== null) deps.io.out(budgetLine);
  // A not_found run is a non-zero (lookup miss) outcome; everything else is 0.
  return state.status === 'not_found' ? 1 : 0;
}

/**
 * conduit run delete --run <id>   — delete every row owned by a run (#5).
 * conduit run status --run <id>   — print a run's state summary (#5). With
 *   --json, main() sends it to cmdRunRead instead.
 *
 * Both REQUIRE an explicit --run id (delete refuses to wipe a run without one;
 * status needs to know which run to report). The run id is validated fail-closed
 * before any DB access.
 */
async function cmdRunManage(argv: string[], deps: CliDeps): Promise<number> {
  const sub = argv[1]; // 'delete' | 'status' (gated by the dispatcher)

  // Issue #216: status also finds a run by its binding's run_key.
  if (sub === 'status' && (hasFlag(argv, '--flow') || hasFlag(argv, '--run-key'))) {
    try {
      return printRunStatus(selectRunId(deps.db, parseRunSelector('status', argv.slice(2), ['--json'])), deps);
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      deps.io.err(`error: ${err.message}`);
      return 1;
    }
  }

  // Parse the required --run/--run-id flag.
  let runIdFlag: string | undefined;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if ((arg === '--run' || arg === '--run-id') && i + 1 < argv.length) {
      runIdFlag = argv[++i];
    }
  }

  if (runIdFlag === undefined) {
    deps.io.err(`usage: conduit run ${sub} --run <id>`);
    return 1;
  }

  let runId: string;
  try {
    runId = validateRunId(runIdFlag);
  } catch {
    deps.io.err(
      `error: invalid run-id ${JSON.stringify(runIdFlag)} — run-id must match [A-Za-z0-9_-]{1..128}`,
    );
    return 1;
  }

  if (sub === 'status') return printRunStatus(runId, deps);

  // sub === 'delete'
  // Issue #125: a parent's journal budget reads its subflow child's spans in
  // place of the roll-up span. Deleting a child a parent still references
  // would let a resumed parent reuse the child id and count the new child's
  // spans in place of the original spend, so delete the parent first.
  const parents = deps.db.getRunsReferencingChild(runId);
  if (parents.length > 0) {
    deps.io.err(
      `error: run ${runId} is a subflow child of ${parents.join(', ')}; ` +
        `delete ${parents.length === 1 ? 'that run' : 'those runs'} first`,
    );
    return 1;
  }
  // Issue #222: with the lease, no process can start to drive the run, or be cleaning it, while its rows go.
  // One transaction, so a failed delete also puts the previous holder back: `run status` reads from a dead one why the run stopped.
  const lease = withBusyRetry(() => deps.db.getStateDb().transaction(() => {
    const taken = acquireRunLease(deps.db, runId, process.pid, deps.now());
    if (taken.acquired) deps.db.deleteRun(runId);
    return taken;
  }).immediate());
  if (!lease.acquired) {
    deps.io.err(formatRunLeaseConflict(runId, lease.holderPid));
    return EXIT_RUN_LEASE_CONFLICT;
  }
  deps.io.out(`run ${runId}: deleted`);
  return 0;
}

// ---------------------------------------------------------------------------
// session drop (issue #180)
// ---------------------------------------------------------------------------

const SESSION_USAGE = 'usage: conduit session drop <flow> <station> <key part>...';

/**
 * `conduit session drop <flow> <station> <key part>...`: forget the session a
 * keyed harness station keeps for one key, so the key's next invocation starts
 * fresh. `<flow>` is the flow's `flow:` name and the key parts are the values
 * the station's `session.key` paths resolved to, in order. The stored id and
 * the key's session files are both removed; files a run_as login owns are
 * removed as that login (issue #182). Refused while an invocation holds the
 * key.
 */
async function cmdSession(argv: string[], deps: CliDeps): Promise<number> {
  if (argv[1] !== 'drop') {
    deps.io.err(`unknown session subcommand: ${argv[1] ?? '(none)'}. ${SESSION_USAGE}`);
    return 1;
  }
  const [flowName, station, ...parts] = argv.slice(2);
  if (flowName === undefined || station === undefined || parts.length === 0) {
    deps.io.err(SESSION_USAGE);
    return 1;
  }
  const ref = { flow: flowName, station, key: harnessSessionKeyJson(parts) };
  // Files are removed inside the drop's write transaction, also when the DB has no row, so a store left by a
  // lost write does not outlive the drop and no invocation can take the key between the check and the removal.
  const root = harnessSessionsRoot(deps.db.getStateDb().filename);
  let result: ReturnType<typeof dropHarnessSession>;
  try {
    result = dropHarnessSession(
      deps.db,
      ref,
      {},
      root === undefined ? undefined : () => removeHarnessSessionDir(harnessSessionDir(root, ref.flow, ref.station, ref.key)),
    );
  } catch (err) {
    // Issue #182: a run_as login's files are removed as that login, which needs the switch capabilities. The
    // stored id is kept when a removal fails, but a key with more than one login's directory may have lost
    // some of its files before the failure, so the message does not say the files are intact.
    deps.io.err(
      `error: could not remove all the session files of ${flowName}/${station} ${ref.key}, so its stored id was ` +
        `kept and some files may already be gone; run the drop again once this is fixed: ` +
        `${(err as Error).message.replace(/^run_as: /, '')}`,
    );
    return 1;
  }
  if (!result.dropped && result.reason === 'in_use') {
    deps.io.err(
      `error: session ${flowName}/${station} ${ref.key} is in use by process ${result.holderPid}; ` +
        `drop it after that invocation ends`,
    );
    return 1;
  }
  if (!result.dropped) {
    deps.io.err(`error: no stored session for ${flowName}/${station} ${ref.key}`);
    return 1;
  }
  deps.io.out(
    `session ${flowName}/${station} ${ref.key}: dropped${result.sessionId !== null ? ` (was ${result.sessionId})` : ''}`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/**
 * CLI entry point.
 *
 * @param argv  - Command-line arguments (starting with the sub-command).
 * @param deps  - Injected seams for io, clock, db, adapter, engine, prereqs.
 * @returns     - Exit code (0 = success, non-zero = failure).
 */
export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const cmd = argv[0];

  switch (cmd) {
    case 'run': {
      // Issue #216: these open the databases read-only themselves and never touch deps.db.
      const read = runReadCommand(argv);
      if (read !== null) return cmdRunRead(read, argv, deps);
      // #5: `run delete` / `run status` are management subcommands; everything
      // else (`run <flow.yaml> ...`) drives a flow. The subcommand keywords are
      // reserved — a flow path is always a *.yaml file, never a bare keyword.
      if (argv[1] === 'delete' || argv[1] === 'status') {
        return cmdRunManage(argv, deps);
      }
      return wantsJson(argv) ? driveWithJson(deps, (d) => cmdRun(argv, d)) : cmdRun(argv, deps);
    }

    case 'resume':
      return wantsJson(argv) ? driveWithJson(deps, (d) => cmdResume(argv, d)) : cmdResume(argv, deps);

    case 'doctor':
      return cmdDoctor(argv, deps);

    case 'journal':
      return cmdJournal(argv, deps);

    case 'reply':
      return cmdReply(argv, deps);

    case 'listen':
      return cmdListen(argv, deps);

    case 'build':
      return cmdBuild(argv, deps);

    case 'explain':
      return cmdExplain(argv, deps);

    case 'watch':
      return cmdWatch(argv, deps);

    case 'session':
      return cmdSession(argv, deps);

    case 'runs':
      return cmdRuns(argv, deps);

    case 'backup':
      // Issue #232: opens the databases itself, without migrating them, and never touches deps.db.
      return cmdBackup(argv, deps);

    default:
      deps.io.err(
        `unknown command: ${cmd ?? '(none)'}. Available: run, run delete, run status, ` +
          `run usage, run export, resume, doctor, journal, reply, listen, build, explain, watch, session drop, runs prune, backup, backup verify`,
      );
      return 1;
  }
}

// ---------------------------------------------------------------------------
// Production wiring (#3) — the real binary entrypoint.
//
// `package.json` points `bin` at this file, but the module only EXPORTED main()
// — so `conduit run flow.yaml` used to execute the module and exit 0 doing
// NOTHING. The `import.meta.main` block below builds PRODUCTION CliDeps (on-disk
// DB from a mounted path/env var, a lazily-constructed real ModelAdapter, the
// real planTick-driven engine loop, and default prereq probes) and runs main().
//
// The injected-seam design is preserved: tests still import and call main(argv,
// deps) with stubs. Only the binary path uses buildProductionDeps().
// ---------------------------------------------------------------------------

/**
 * Construct a real ModelAdapter LAZILY. Conduit drives any provider per station;
 * the API key is read from the environment only when a call is actually made, so
 * `--help`, `doctor`, and fail-closed validation paths work WITHOUT a key (#3).
 */
function buildLazyModelAdapter(): ModelAdapter {
  return {
    async call(_req: ModelCall): Promise<ModelResponse> {
      const apiKey = process.env.CONDUIT_API_KEY ?? process.env.OPENAI_API_KEY;
      if (!apiKey) {
        throw new Error(
          'no model API key available (set CONDUIT_API_KEY / OPENAI_API_KEY). ' +
            'The adapter is constructed lazily so validation and doctor run without one.',
        );
      }
      // The concrete provider transport is wired by the worker layer (WI-296);
      // the binary deliberately fails loudly rather than silently no-op a billed
      // call. A real provider HTTP client is dropped in here when configured.
      throw new Error('production ModelAdapter transport is not configured in this build');
    },
  };
}

/** Build the PRODUCTION CliDeps for the real binary (mounted DB, lazy adapter). */
export function buildProductionDeps(): CliDeps {
  const { stateDbPath, journalDbPath } = databasePaths();

  // (a pre-public engine review finding 4a): both DB defaults are Docker paths (/data/...), so a
  // bare-metal boot with no env vars set hits ENOENT here with no clue which
  // var to set. openConduitDB's error already names the resolved path; add
  // the controlling env var and a one-line bare-metal hint on top of it — this
  // is the only caller that knows which env var supplied which path.
  let db: ConduitDB;
  try {
    db = openConduitDB({ stateDbPath, journalDbPath });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes(`'${stateDbPath}'`)) {
      throw new Error(
        `${msg} (set CONDUIT_STATE_DB to a writable path when running bare-metal — ` +
          `the default ${DEFAULT_STATE_DB} only exists inside the Docker image)`,
      );
    }
    if (msg.includes(`'${journalDbPath}'`)) {
      throw new Error(
        `${msg} (set CONDUIT_JOURNAL_DB to a writable path when running bare-metal — ` +
          `the default ${DEFAULT_JOURNAL_DB} only exists inside the Docker image)`,
      );
    }
    throw err;
  }
  ensureCheckpointSchema(db.getStateDb());

  const io: CliIO = {
    out: (line: string) => writeStdout(line + '\n'),
    err: (line: string) => process.stderr.write(line + '\n'),
  };

  // Issue #182: the run_as check also makes sure a keyed session can be kept for the login, next to the state DB.
  const sessionsRoot = harnessSessionsRoot(stateDbPath);
  const checkRunAsWithSessions = (name: string) => checkRunAs(name, sessionsRoot !== undefined ? { sessionsRoot } : {});

  // buildStateDirProbe replaces the legacy SELECT-1 read check with a real write
  // test so a read-only bind mount (FR-7 footgun) is detected at doctor time.
  const prereqs: PrereqProbe[] = [
    buildStateDirProbe(stateDbPath),
    buildProjectRootProbe(process.env.CONDUIT_PROJECT_ROOT),
    buildProcessContainmentProbe(),
    buildWriteConfinementProbe(),
    // Issue #181: only when an engine default is configured, so doctor's output is otherwise unchanged.
    ...(process.env[HARNESS_USER_ENV]?.trim()
      ? [buildRunAsProbe([process.env[HARNESS_USER_ENV]!.trim()], checkRunAsWithSessions, () => runAsCredentialNotice())]
      : []),
    {
      name: 'model_api_key',
      check: () => {
        const key = process.env.CONDUIT_API_KEY ?? process.env.OPENAI_API_KEY;
        return key
          ? { ok: true }
          : { ok: false, detail: 'CONDUIT_API_KEY / OPENAI_API_KEY not set' };
      },
    },
    {
      name: 'gateway_base_url',
      check: () => {
        const baseUrl = process.env.CONDUIT_BASE_URL;
        return baseUrl
          ? { ok: true, detail: 'CONDUIT_BASE_URL is configured' }
          : { ok: false, detail: 'CONDUIT_BASE_URL not set (required for model gateway)' };
      },
    },
  ];

  const redriveCap = redriveCapFromEnv(io.err);

  // Issue #223: set when this process is a listener with a shutdown grace. The
  // runs it launches then get their own session, and it ends them itself.
  let ownedRuns: OwnedRuns | undefined;

  // ── #3: spawn `conduit run` as a child of the same Bun binary ─────────────
  // Shared by the accept-spawn seam and the boot re-drive seam so both launch
  // through one well-tested path.
  //
  // The original acknowledgement-on-accept work: launch and completion are separate events. launchConduitRun
  // returns as soon as the child is live and hands back its exit as a promise;
  // the ingress seams ack on launch and supervise the exit asynchronously, while
  // callers that genuinely need the terminal state (subflow children) await it
  // through driveSubflow. Bun.spawn throws synchronously when the binary
  // cannot be exec'd — inside the async seams that surfaces as a rejected
  // promise, which runSpawnPath already treats as a spawn failure.
  const launchConduitRun = (
    args: string[], command: 'run' | 'resume' = 'run', claim?: string, budgets: CallerBudget[] = [],
    env: Record<string, string> = {},
  ): { exited: Promise<{ code: number }> } => {
    // Issue #181: a child kernel gets this kernel's switch capabilities, when it holds them, so its
    // run_as stations can switch too. It lowers them from its ambient set at start.
    const proc = passSwitchCapabilities(() =>
      Bun.spawn(bunCommand(import.meta.path, [command, ...args]), {
        stdout: null,
        stderr: null,
        ...(ownedRuns && { detached: true }),
        // The child's lease is independent of the parent's reservation.
        env: {
          ...process.env,
          ...(claim && { CONDUIT_RESUME_CLAIM: claim }),
          ...(budgets.length && { CONDUIT_SUBFLOW_BUDGETS: JSON.stringify(budgets) }),
          ...env,
        },
      }),
    );
    ownedRuns?.add(proc);
    return { exited: proc.exited.then((code) => ({ code })) };
  };

  const driveSubflow = async (invocation: SubflowInvocation) => {
    // Only the parent drives this child. Its old driver may have survived
    // the parent. Wait for it instead of dispatching another attempt.
    const { runId } = invocation;
    const deadline = performance.now() + (invocation.budgetWallClockSeconds ?? 600) * 1000;
    let waited = false;
    while (hasLiveDriver(db, runId)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        return { ok: false, interrupted: true, error: 'parent deadline reached waiting for the child driver' };
      }
      waited = true;
      await Bun.sleep(Math.min(250, remaining));
    }
    if (waited) {
      const seconds = Math.floor((deadline - performance.now()) / 1000);
      if (seconds <= 0) return { ok: false, interrupted: true, error: 'parent deadline reached' };
      invocation = { ...invocation, budgetWallClockSeconds: seconds };
    }
    const input = invocation.seedPath === undefined ? {} : { file: invocation.seedPath };
    const fingerprint = computeFingerprint(resolve(invocation.flowPath), input, invocation.projectRoot);
    const child = db.getRun(runId);
    if (child && child.input_fingerprint !== fingerprint) {
      return { ok: false, interrupted: true, error: 'child input or workspace changed' };
    }
    if (child?.status === 'done') return { ok: true, interrupted: false };
    if (child?.outcome === 'parked') {
      return { ok: false, interrupted: true, error: 'child is parked behind its release gate' };
    }
    // A crash can land between the last card commit and recordRunExit.
    // Finish that verdict under the writer lock before considering a retry.
    if (child) {
      const state = db.getStateDb();
      const completed = withBusyRetry(() => state.transaction(() => {
        if (hasLiveDriver(db, runId)) return false;
        return state.query(`
          UPDATE runs SET status = 'done', outcome = 'complete', stop_cause_json = NULL,
            holder_pid = NULL, holder_start_time = NULL, holder_clock = NULL, holder_cgroup = NULL, lease_acquired_at = NULL
          WHERE run_id = ? AND input_fingerprint = ?
            AND EXISTS (SELECT 1 FROM cards WHERE run_id = ?)
            AND NOT EXISTS (SELECT 1 FROM cards WHERE run_id = ? AND (lane != 'done' OR status != 'complete'))
        `).run(runId, fingerprint, runId, runId).changes > 0;
      }).immediate());
      if (completed) return { ok: true, interrupted: false };
    }
    // Read the verdict and lease from the same snapshot. A clean halt
    // released its lease. A fresh child could repeat effects or exceed
    // the original budget. A racing driver must also keep ownership.
    const { status, holder } = db.getStateDb().transaction(() => ({
      status: getRunState(db, runId).status,
      holder: peekRunLeaseHolder(db, runId),
    }))();
    if (status === 'held' || status === 'running' || (status === 'halted' && !holder)) {
      return { ok: false, interrupted: true, error: 'child stopped for manual review' };
    }
    const interrupted = status === 'halted';
    if (interrupted && runFlowVersion(db, runId) === null) {
      return { ok: false, interrupted, error: 'child flow version is unknown' };
    }
    const budgets = interrupted ? [...(invocation.callerBudgets ?? [])] : [];
    if (interrupted && invocation.budgetMaxTokens !== undefined) {
      const limit = invocation.budgetMaxTokens + (invocation.deductedTokens ?? 0);
      budgets.push({ limit, weights: invocation.parentTokenWeights });
      // The parent died before it received this child's usage. Its remaining
      // allowance must cover the work the child has already journaled too.
      const remaining = remainingRunTokens(
        db, runId, limit, invocation.parentTokenWeights,
      );
      if (remaining <= 0) return { ok: false, interrupted, error: 'child spent the remaining parent token budget' };
    }
    // A dollar has no weights, so what is left of the parent's cap is one number.
    let budgetMaxCostUsd = invocation.budgetMaxCostUsd;
    if (interrupted && budgetMaxCostUsd !== undefined) {
      budgetMaxCostUsd = costLeft(budgetMaxCostUsd + (invocation.deductedCostUsd ?? 0), runCost(db, runId).usd ?? 0);
      if (budgetMaxCostUsd === 0) return { ok: false, interrupted, error: 'child spent the remaining parent cost budget' };
    }
    let claim: string | undefined;
    try {
      if (interrupted) {
        const reservation = reserveResume(db, runId, 'subflow', undefined, invocation.manualResume);
        if ('reason' in reservation) {
          return { ok: false, interrupted, error: 'child recovery is ' + reservation.reason };
        }
        claim = reservation.claim;
      }
      const command = interrupted ? 'resume' : 'run';
      // Keep the existing numeric cap for a fresh child, including one
      // started from a resumed child. Only resume carries separate weights.
      const freshLimit = !interrupted && invocation.callerBudgets?.length
        ? Math.min(invocation.budgetMaxTokens ?? Infinity, ...invocation.callerBudgets.map(c => Math.floor(c.limit)))
        : invocation.budgetMaxTokens;
      const args = buildSubflowRunArgv(interrupted
        ? { ...invocation, budgetMaxTokens: undefined, budgetMaxCostUsd, seedPath: undefined }
        : { ...invocation, budgetMaxTokens: freshLimit });
      const { code } = await launchConduitRun(args, command, claim, budgets).exited;
      if (interrupted && code === EXIT_RESUME_NO_CONTAINMENT) {
        return { ok: false, interrupted, error: 'cannot confirm child station cleanup' };
      }
      if (interrupted && code === EXIT_RESUME_BUDGET_SPENT) {
        return { ok: false, interrupted, error: `the child was not resumed: ${getRunStopCause(db, runId)?.message ?? 'its budget is spent'}` };
      }
      return code === 0 ? { ok: true, interrupted }
        : { ok: false, interrupted, error: `conduit ${command} exited with code ${code}` };
    } catch (err) {
      return { ok: false, interrupted, error: String(err) };
    } finally {
      if (claim) releaseResume(db, runId, claim);
    }
  };

  // Issue #220: the engine manifest's setting values, by the listener's flow
  // name. A run or resume the listener starts gets those of its own flow, apart
  // from --set so that the environment variable still wins over them. Always
  // set, so that a value in the listener's own environment is not passed on.
  let listenerSettings: ListenerConfig['settings'];
  const manifestEnv = (flowName: string | null): Record<string, string> => ({
    [MANIFEST_SETTINGS_ENV]: JSON.stringify((flowName === null ? undefined : listenerSettings?.[flowName]) ?? {}),
  });

  // The original HITL reply-and-resume work: relaunch a parked run after a HITL reply — same child-process
  // discipline as driveSubflow, `resume` subcommand. The run's recorded
  // project root re-anchors automatically (WI-593), so no --project-root here.
  const spawnConduitResume: HitlResumeSpawn = async (req) => {
    const proc = passSwitchCapabilities(() =>
      Bun.spawn(
        bunCommand(import.meta.path, ['resume', req.flowPath, '--run', req.runId]),
        {
          stdout: null, stderr: null,
          ...(ownedRuns && { detached: true }),
          env: { ...process.env, CONDUIT_RESUME_CLAIM: req.claim, ...manifestEnv(db.getFlowIdForRun(req.runId)) },
        },
      ),
    );
    ownedRuns?.add(proc);
    const exitCode = await proc.exited;
    if (exitCode === EXIT_RESUME_NO_CONTAINMENT) {
      return { ok: false, error: 'Cannot confirm station cleanup for the previous driver. Stop any surviving commands before resuming.' };
    }
    if (exitCode === EXIT_RESUME_BUDGET_SPENT) {
      const cause = getRunStopCause(db, req.runId);
      return { ok: false, error: `The resume was refused: ${cause?.message ?? 'its budget is spent'}.` };
    }
    if (exitCode === EXIT_RESUME_VERSION_UNKNOWN) {
      return { ok: false, error: 'This run predates per-run version pins. Verify its flow before resuming manually.' };
    }
    if (exitCode === EXIT_RESUME_VERSION_MISMATCH) {
      return { ok: false, error: 'Flow version changed. Restore the original version or review the change before using --rebind.' };
    }
    if (proc.signalCode) return { ok: false, interrupted: true };
    if (exitCode === EXIT_RUN_LEASE_CONFLICT) return { ok: false, superseded: true };
    return exitCode === 0
      ? { ok: true }
      : { ok: false, error: `conduit resume exited with code ${exitCode}` };
  };

  // Issue #222: the listener's daily cleanup, in its own process. Its lines go
  // to the listener's stderr, and its JSON object comes back here.
  const spawnRunsPrune: PruneSeam = async ({ flowId, flowPath }, signal) => {
    const proc = Bun.spawn(bunCommand(import.meta.path, ['runs', 'prune', flowPath, '--json']), {
      stdin: 'ignore', stdout: 'pipe', stderr: 'inherit', signal, env: { ...process.env, ...manifestEnv(flowId) },
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return readPruneOutcome(stdout, exitCode);
  };

  // Harness adapter registry (WI-560/586/587/588): engine-config-defined,
  // env/DI adapter definitions — never a flow-supplied command line. Parsed
  // from CONDUIT_HARNESS_* (WI-586); an unshipped adapter name or a malformed
  // allowlist/collision FAILS BOOT here, never deferred to first dispatch
  // (FR-8) — no CONDUIT_HARNESS_* configured yields the same empty,
  // fail-closed registry as before this item (zero behavior change).
  // `harnessRegistry` is the LOAD-TIME-ONLY registry: its only consumers
  // (loadFlow, probeHarnessBinaries, explain, doctor, build) introspect
  // caps/probeBinary/name and never call invoke(). It is NEVER bound to a
  // real filesystem root at boot (FR-4: the confinement root comes from the
  // run being executed) — invoke() on it fails closed with a named error
  // instead. The run path (cmdRun/cmdResume) instead calls
  // `bindHarnessRegistry` with the run's real resolved projectRoot to get a
  // genuinely invocable registry (WI-588).
  const parsedHarnessConfig = parseHarnessConfig(process.env);
  if (!parsedHarnessConfig.ok) {
    throw new Error(parsedHarnessConfig.error);
  }
  const harnessDefinitionRegistry = buildHarnessDefinitionRegistry(parsedHarnessConfig.defs);
  const harnessRegistry = bindHarnessDefinitionsForIntrospection(harnessDefinitionRegistry);

  return {
    io,
    now: () => Math.floor(Date.now() / 1000),
    db,
    // createOpenAiAdapter reads credentials from env at each call() invocation —
    // construction without a key never throws (doctor + validation run key-free).
    adapter: createOpenAiAdapter(),
    harnessRegistry,
    harnessDefinitions: harnessDefinitionRegistry,
    bindHarnessRegistry: (projectRoot: string) => bindHarnessDefinitions(harnessDefinitionRegistry, projectRoot),
    runEngine: runExecutor,
    prereqs,
    doctorProbes: [buildStartFolderProbe()],
    // Flow-aware probes: run only when a flow arg is provided (conduit doctor <flow.yaml>
    // or during run/listen). Reads CONDUIT_BASE_URL at probe time, not at construction,
    // so env changes between doctor invocations are reflected correctly.
    flowProbes: (flow: FlowConfig): PrereqProbe[] => [
      buildFlowPrereqsProbe(flow.prerequisites ?? []),
      buildModelEndpointProbe(process.env.CONDUIT_BASE_URL),
      // Issue #181: the logins this flow's stations name, when any do.
      ...(flowRunAsUsers(flow).length > 0
        ? [
            buildRunAsProbe(flowRunAsUsers(flow), checkRunAsWithSessions, () =>
              runAsCredentialNotice(
                Object.values(flow.stations).flatMap((s) => (s.run_as !== undefined && s.harness !== undefined ? [s.harness] : [])),
              ),
            ),
          ]
        : []),
      // Issue #191: only when a station keeps the switch capabilities.
      ...(flowSwitchCapsStations(flow).length > 0 ? [buildSwitchCapsProbe(flowSwitchCapsStations(flow))] : []),
      // Issue #230: only when a station holds a host lock.
      ...(flowHostLockStations(flow).length > 0 ? [buildHostLockProbe(flowHostLockStations(flow))] : []),
    ],
    // Real worker pool: one Bun subprocess per dispatched card (see buildWorkerPool).
    makeWorkerPool: (args) => buildWorkerPool(args, io),
    // The original multi-flow engine work: subflow child runner — spawn a `conduit run` subprocess for
    // the child flow (the same supervisor pattern the ingress spawn path
    // uses), then read the child's terminal state and journaled spend back
    // off the shared DB. The child holds its own run lease; its per-run
    // tables are namespaced by its derived run id.
    runSubflow: async (invocation: SubflowInvocation) => {
      const spawnResult = await driveSubflow(invocation);
      const childRun = db.getRun(invocation.runId);
      // Issue #125: the child's spend grouped by the adapter that billed it,
      // grandchildren included, so the parent weights each adapter's share
      // with its own budgets.token_weights over that adapter's defaults.
      const usage = db.getRunUsageTotals(invocation.runId);
      const byAdapter = runUsageByAdapter(db, invocation.runId);
      const cost = runCost(db, invocation.runId);
      const spend = { tokens: usage.tokens, costUsd: cost.usd, callsWithoutCost: cost.callsWithoutCost, byAdapter };
      // Issue #217: read before the outcomes below, all of which carry it.
      const cause = getRunStopCause(db, invocation.runId);

      if (childRun === null) {
        return {
          outcome: 'error' as const,
          reason: `child run '${invocation.runId}' was never registered` +
            (spawnResult.ok ? '' : ` (${spawnResult.error})`),
          ...spend,
        };
      }
      if (!spawnResult.ok && spawnResult.interrupted) {
        return { outcome: 'held' as const, reason: `child run '${invocation.runId}' needs review: ${spawnResult.error}`, cause, ...spend };
      }
      if (childRun.status === 'done') {
        return { outcome: 'done' as const, ...spend };
      }
      if (spawnResult.interrupted || getRunState(db, invocation.runId).status === 'held') {
        return {
          outcome: 'held' as const,
          reason: `child run '${invocation.runId}' needs review: ${spawnResult.error ?? 'unfinished work'}`,
          cause,
          ...spend,
        };
      }
      // Distinguish scrap (a card reached the scrap terminal) from a stall/hold.
      const scrapCount = db
        .getStateDb()
        .prepare(`SELECT COUNT(*) AS n FROM cards WHERE run_id = $run_id AND lane = 'scrap'`)
        .get({ $run_id: invocation.runId }) as { n: number };
      if (scrapCount.n > 0) {
        return {
          outcome: 'scrap' as const,
          reason: `child run '${invocation.runId}' scrapped (${scrapCount.n} card(s) in scrap)`,
          cause,
          ...spend,
        };
      }
      return {
        outcome: 'halted' as const,
        reason: `child run '${invocation.runId}' terminated with status '${childRun.status}'`,
        cause,
        ...spend,
      };
    },
    // #1: real HTTP server — binds a port (when a binding needs one, #44),
    // routes webhook/Slack POSTs to the booted listener, and blocks until
    // SIGTERM/SIGINT, stopping gracefully.
    serve: (listener, opts) => serveListener(listener, opts, io, ownedRuns),
    // Wire the real WI-410 listener assembly with production I/O seams.
    startListener: (config) => {
      // #3: resolve secrets, the Slack signing secret, and the global alert
      // channel from the environment, then merge them into the boot config.
      const slackSigningSecret = process.env.CONDUIT_SLACK_SIGNING_SECRET ?? '';
      if ((config.shutdownGraceSeconds ?? 0) > 0) ownedRuns = createOwnedRuns();
      listenerSettings = config.settings;
      const { secrets, hasSlackEventsBinding } = resolveIngressSecrets(config.allowlist);

      if (hasSlackEventsBinding && !process.env.CONDUIT_SLACK_SIGNING_SECRET) {
        io.err(
          'warning: a Slack ingress binding is configured but ' +
            'CONDUIT_SLACK_SIGNING_SECRET is not set — Slack signature verification ' +
            'will reject every request (set the signing secret to enable Slack ingress)',
        );
      }

      // CLI --global-alert-channel (in config) wins; otherwise fall back to env.
      // The listener hard-fails at boot (NO_ALERT_CHANNEL) if a no-egress flow is
      // present and neither source supplied a channel.
      const globalAlertChannel =
        config.globalAlertChannel ?? process.env.CONDUIT_GLOBAL_ALERT_CHANNEL;

      // The original listener-backpressure work: run backpressure cap — CLI flag / manifest (in config) wins;
      // otherwise fall back to env. An unparseable env value warns and is
      // ignored (mirrors CONDUIT_REDRIVE_CAP) — explicit config sources instead
      // fail loud at parse/boot.
      let maxConcurrentRuns = config.maxConcurrentRuns;
      const envMaxRaw = process.env.CONDUIT_MAX_CONCURRENT_RUNS;
      if (maxConcurrentRuns === undefined && envMaxRaw !== undefined) {
        const envMax = parseInt(envMaxRaw, 10);
        if (Number.isNaN(envMax) || envMax < 1 || String(envMax) !== envMaxRaw) {
          io.err(
            `warning: CONDUIT_MAX_CONCURRENT_RUNS='${envMaxRaw}' is not a positive ` +
              `integer — ignoring it (runs stay uncapped)`,
          );
        } else {
          maxConcurrentRuns = envMax;
        }
      }

      const enrichedConfig: ListenerConfig = {
        ...config,
        slackSigningSecret,
        secrets,
        ...(globalAlertChannel !== undefined && { globalAlertChannel }),
        ...(maxConcurrentRuns !== undefined && { maxConcurrentRuns }),
      };

      return startListenerImpl(
        {
          db,
          // Spawn seam: launch `conduit run <flowPath> --input-inline <json>
          // --run-id <derived>` (the original ingress-attribution work: the derived run id keeps concurrent
          // events from colliding on the default run). Resolves on LAUNCH so the
          // webhook acks immediately (the original acknowledgement-on-accept work); the child's exit rides back on
          // `exited` for the spawn path's async supervision.
          spawn: async (invocation) => ({
            ok: true,
            ...launchConduitRun([
              invocation.flowPath,
              '--input-inline',
              invocation.inputInline,
              '--run-id',
              invocation.runId,
              // Issue #36: the next pass of an existing keyed run.
              ...(invocation.appendPass === true ? ['--append-pass'] : []),
              ...(invocation.passEvents ?? []).flatMap((eventId) => ['--pass-event', eventId]),
            ], 'run', undefined, [], manifestEnv(db.getFlowIdForRun(invocation.runId))),
          }),
          // The original HITL reply-and-resume work: HITL replies relaunch the parked run via `conduit resume`.
          resumeSpawn: spawnConduitResume,
          pruneRuns: spawnRunsPrune,
          // Alert seam: surface spawn failures to stderr.
          alert: async (a) => {
            io.err(formatIngressAlert(a));
          },
          // WI-576: registry-aware so a malformed harness station in an
          // ingress-triggered flow fails boot (FLOW_LOAD_FAILED) rather than
          // reaching a spawned run.
          loadFlow: (path, manifest) => loadFlow(path, { harnessRegistry, settings: { manifest } }),
          // Webhook HMAC-SHA256 verification (GitHub-style X-Hub-Signature-256).
          verifyWebhookAuth: (secret, req) => {
            const sigHeader = req.headers['X-Hub-Signature-256'];
            if (!sigHeader) return false;
            const expected =
              'sha256=' + createHmac('sha256', secret).update(req.rawBody).digest('hex');
            const expectedBuf = Buffer.from(expected, 'utf8');
            const sigBuf = Buffer.from(sigHeader, 'utf8');
            if (expectedBuf.length !== sigBuf.length) return false;
            return timingSafeEqual(expectedBuf, sigBuf);
          },
          // Slack request-signing verification (v0 HMAC-SHA256, constant-time).
          verifySlackAuth: (signingSecret, req) => verifySlackSignature(signingSecret, req),
          // ingress secret-resolution and event-isolation work: Respawn seam — re-drive a recoverable event by relaunching
          // its OWNING flow with its ORIGINAL payload and derived run id, all
          // read from the v9-attributed ingress_events row. Reusing the run id
          // makes re-drive idempotent: if the original run already exists with
          // an identical fingerprint, `conduit run` reports its state and exits
          // 0 (served → 'spawned'); if another live process holds the run's
          // lease it exits non-zero ('transient_failure', retried later). A
          // run whose launch failed before seeding (issue #83) is retried in
          // place by registerRun, so re-driving its event seeds and drives it.
          //
          // Pre-v9 rows have no attribution, so the owning flow can only be
          // recovered when the allowlist is unambiguous:
          //   - single-flow allowlist → re-drive that flow (transient on
          //     failure so a later sweep can retry up to the cap);
          //   - multi-flow allowlist → fail PERMANENTLY so the row stops
          //     re-driving every sweep instead of looping forever.
          //
          // The original acknowledgement-on-accept work: like the hot path, this reports the LAUNCH and hands the
          // child's exit back on `exited`, so a sweep no longer runs as long as
          // the run it recovered. A synchronous Bun.spawn throw (bad binary) is a
          // transient failure — the sweep must survive it and retry within cap.
          respawn: async (event) => {
            const launch = (args: string[], flowName: string | null): RedriveLaunch => {
              try {
                return { result: 'spawned', ...launchConduitRun(args, 'run', undefined, [], manifestEnv(flowName)) };
              } catch (err) {
                io.err(
                  `[ingress] re-drive launch for event '${event.event_id}' failed: ` +
                    `${err instanceof Error ? err.message : String(err)}`,
                );
                return { result: 'transient_failure' };
              }
            };

            if (event.flow_path !== null && event.substrate_json !== null && event.run_id !== null) {
              return launch([
                event.flow_path,
                '--input-inline',
                event.substrate_json,
                '--run-id',
                event.run_id,
              ], event.flow_id);
            }
            const flows = Object.entries(config.allowlist);
            if (flows.length !== 1) {
              io.err(
                `[ingress] cannot re-drive event '${event.event_id}': the pre-v9 record ` +
                  `carries no flow attribution and the allowlist has ${flows.length} ` +
                  `flows — marking permanently failed`,
              );
              return 'permanent_failure';
            }
            return launch([flows[0]![1]], flows[0]![0]);
          },
          redriveCap,
          // The original ingress-attribution work FR-3: periodic re-drive sweep interval (default 60s);
          // override via CONDUIT_REDRIVE_INTERVAL_MS for tests/tuning.
          ...(Number(process.env.CONDUIT_REDRIVE_INTERVAL_MS) > 0 && {
            redriveIntervalMs: Number(process.env.CONDUIT_REDRIVE_INTERVAL_MS),
          }),
          onRedriveSweep: (report) => {
            const total =
              report.spawned.length + report.failed.length + report.permanentlyFailed.length;
            if (total > 0) {
              // The original listener-backpressure work burst visibility: deferred events are queued behind
              // busy run slots, not failed — say so instead of staying silent.
              const deferredSuffix =
                report.deferred.length > 0
                  ? ` (${report.deferred.length} queued behind busy run slots)`
                  : '';
              io.out(
                `[ingress redrive] re-drove ${total} event(s): ` +
                  `${report.spawned.length} spawned, ${report.failed.length} transient, ` +
                  `${report.permanentlyFailed.length} permanent${deferredSuffix}`,
              );
            } else if (report.deferred.length > 0) {
              io.out(
                `[ingress redrive] ${report.deferred.length} event(s) queued behind busy run slots`,
              );
            }
          },
          now: () => Date.now(),
          // Socket Mode transport (the original Slack Socket Mode work): real apps.connections.open +
          // Bun-native WebSocket. Only exercised when a flow declares a slack
          // binding with transport: 'socket'.
          socket: buildProductionSocketSeam(),
          onSocketLifecycle: (event) => {
            switch (event.kind) {
              case 'connected':
                io.out('[slack socket] connected');
                break;
              case 'refresh':
                io.out('[slack socket] Slack requested a connection refresh — opening replacement');
                break;
              case 'open_failed':
                io.err(`[slack socket] apps.connections.open failed: ${event.error}`);
                break;
              case 'reconnect_scheduled':
                io.err(
                  `[slack socket] reconnecting (attempt ${event.attempt}) in ${event.delayMs}ms`,
                );
                break;
              case 'terminal':
                io.err(
                  `[slack socket] TERMINAL disconnect (${event.reason}) — Socket Mode stopped; ` +
                    'the Slack app appears to be disabled',
                );
                break;
              case 'stopped':
                io.out('[slack socket] stopped');
                break;
            }
          },
        },
        enrichedConfig,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Slack Socket Mode production seam (the original Slack Socket Mode work)
// ---------------------------------------------------------------------------

/**
 * The real Socket Mode I/O: apps.connections.open over fetch with the
 * app-level token, and Bun's native WebSocket for the wss connection. All
 * lifecycle logic (ack, refresh handoff, backoff) lives in the seam's consumer
 * (createSocketModeClient) — this is delivery only.
 */
/** Bun's proxy-capable WebSocket constructor — see the cast in `connect`. */
type ProxyCapableWebSocket = new (url: string, options: { proxy: string }) => WebSocket;

function buildProductionSocketSeam(): SocketSeam {
  return {
    openConnection: async (appToken) => {
      try {
        const res = await fetch(resolveSocketConnectionsOpenUrl(), {
          method: 'POST',
          headers: { authorization: `Bearer ${appToken}` },
          // Bound the open handshake (same stall class as the transport fix): a
          // hung connection would otherwise wedge the Socket Mode listener. The
          // try/catch below converts the abort throw into the seam's normal
          // {ok:false} failure, which the client retries with backoff.
          signal: AbortSignal.timeout(resolveSlackFetchTimeoutMs()),
        });
        const json = (await res.json()) as { ok?: boolean; url?: string; error?: string };
        return json.ok === true && typeof json.url === 'string'
          ? { ok: true, url: json.url }
          : { ok: false, error: json.error ?? `HTTP ${res.status}` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    connect: (url, handlers) => {
      // The original Socket Mode proxy work: `fetch` honours HTTPS_PROXY/HTTP_PROXY/NO_PROXY; Bun's
      // WebSocket accepts a `proxy` option but does NOT read those variables.
      // Without this the Socket Mode dial silently bypasses an operator's
      // egress proxy while every other outbound call respects it — which makes
      // domain-level egress allowlisting (deployment-hardening rule 9)
      // impossible: closing the last direct hole kills the listener.
      const dialOptions = socketDialOptions(url, process.env);
      // Bun's WebSocket accepts `{ proxy }` at runtime (verified on 1.3.11),
      // but the ambient DOM lib's constructor signature wins at type level and
      // types the second argument as protocols only. Narrow, local cast rather
      // than dropping DOM from the project's `lib`, which would re-type
      // everything else too.
      const ws =
        dialOptions === undefined
          ? new WebSocket(url)
          : new (WebSocket as unknown as ProxyCapableWebSocket)(url, dialOptions);
      ws.onmessage = (event) => {
        handlers.onMessage(typeof event.data === 'string' ? event.data : String(event.data));
      };
      ws.onclose = () => handlers.onClose();
      return {
        send: (data) => ws.send(data),
        close: () => ws.close(),
      };
    },
  };
}

/** Give explain the real capabilities of shipped adapters, including unregistered ones. */
function buildExplainHarnessRegistry(configured: HarnessRegistry, freeModels: string[]): HarnessRegistry {
  const registered = new Set(configured.list());
  const shipped = bindHarnessDefinitionsForIntrospection(
    buildHarnessDefinitionRegistry(
      shippedHarnessAdapterNames()
        .filter((name) => !registered.has(name))
        .map((name) => ({ name, envAllowlist: [], freeModels })),
    ),
  );
  return {
    resolve(name) {
      return registered.has(name) ? configured.resolve(name) : shipped.resolve(name);
    },
    list() {
      return [...configured.list(), ...shipped.list()];
    },
  };
}

/**
 * Build minimal production deps for commands that must not open the state DB.
 * `env` is where the harness adapters are configured: the run read commands
 * pass an empty one, since a malformed adapter setting is no reason to refuse
 * to report on a run (issue #216).
 */
export function buildReadOnlyProductionDeps(env: Record<string, string | undefined> = process.env): CliDeps {
  const io: CliIO = {
    out: (line: string) => writeStdout(line + '\n'),
    err: (line: string) => process.stderr.write(line + '\n'),
  };

  const db = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'close') return () => {};
        throw new Error(`read-only command unexpectedly touched deps.db (.${String(prop)})`);
      },
    },
  ) as unknown as ConduitDB;

  // WI-588 fix (Amy FLAG on WI-588 review): `explain` routes through THIS deps
  // builder, not buildProductionDeps — it must build an equivalent config-
  // driven, load-time-only harness registry from the same config source (the
  // CONDUIT_HARNESS_* env), or a malformed/unshipped harness adapter silently
  // passes explain's validation (loadFlow treats an undefined registry as
  // "skip harness checks entirely", not fail-closed). The separate explain
  // registry describes shipped adapters without registering them for other commands.
  const parsedHarnessConfig = parseHarnessConfig(env);
  if (!parsedHarnessConfig.ok) {
    throw new Error(parsedHarnessConfig.error);
  }
  const harnessRegistry = bindHarnessDefinitionsForIntrospection(buildHarnessDefinitionRegistry(parsedHarnessConfig.defs));

  return {
    io,
    now: () => Math.floor(Date.now() / 1000),
    db,
    adapter: {
      call: async () => {
        throw new Error('read-only command unexpectedly called the model adapter');
      },
    },
    runEngine: async () => {
      throw new Error('read-only command unexpectedly started the engine');
    },
    prereqs: [],
    harnessRegistry,
    explainHarnessRegistry: buildExplainHarnessRegistry(harnessRegistry, parseFreeModels(env)),
  };
}

// ---------------------------------------------------------------------------
// #3 — Ingress secret resolution (secret_env → process.env value)
// ---------------------------------------------------------------------------

/**
 * Walk each allowlisted flow's ingress binding, find every `auth.secret_env`
 * and `app_token_env` reference, and resolve them from the environment into a
 * `secrets` record keyed by the env-var name (the shape the listener consumes
 * via config.secrets).
 *
 * Also reports whether any flow declares an EVENTS-transport Slack binding, so
 * the caller can warn when CONDUIT_SLACK_SIGNING_SECRET is missing — a
 * socket-transport binding (the original Slack Socket Mode work) never verifies request signatures (the
 * wss connection is the auth), so it must not trigger that warning. Flow-load
 * failures are ignored here — the listener boot re-loads every flow and fails
 * closed with a precise FLOW_LOAD_FAILED error, so this resolution pass stays
 * best-effort.
 */
function resolveIngressSecrets(
  allowlist: Record<string, string>,
): { secrets: Record<string, string>; hasSlackEventsBinding: boolean } {
  const secrets: Record<string, string> = {};
  let hasSlackEventsBinding = false;

  for (const flowPath of Object.values(allowlist)) {
    // No setting can change a channel, and the listener's own load reports what is wrong with one.
    const loaded = loadFlow(flowPath, { settings: { mode: 'declared' } });
    if (!loaded.ok) continue;

    const parsed = parseIngressBinding(loaded.flow.channels?.ingress as unknown);
    if (!parsed.ok) continue;

    const { binding } = parsed;
    if (binding.type === 'schedule') continue;
    if (binding.type === 'slack' && binding.transport !== 'socket') {
      hasSlackEventsBinding = true;
    }

    const auth = binding.auth as Record<string, unknown> | undefined;
    const secretEnv = typeof auth?.['secret_env'] === 'string' ? auth['secret_env'] : undefined;
    if (secretEnv !== undefined) {
      const value = process.env[secretEnv];
      if (value !== undefined) {
        secrets[secretEnv] = value;
      }
      // A referenced-but-unset secret_env is left absent: the listener resolves
      // config.secrets?.[secretEnv] ?? '' and webhook auth then fails closed.
    }

    if (binding.app_token_env !== undefined) {
      const value = process.env[binding.app_token_env];
      if (value !== undefined) {
        secrets[binding.app_token_env] = value;
      }
      // A referenced-but-unset app_token_env is left absent: the listener boot
      // fails LOUD with MISSING_APP_TOKEN_SECRET (a socket client cannot
      // fail-close per request — there is no request).
    }
  }

  return { secrets, hasSlackEventsBinding };
}

// ---------------------------------------------------------------------------
// #1 — HTTP server: bind a port, route webhook/Slack POSTs, block on signal
// ---------------------------------------------------------------------------

/** How long a listener with a shutdown grace waits for the runs it ended to exit. */
const END_RUNS_WAIT_MS = 5_000;

/** The Slack Events API route served by the listener. */
const SLACK_EVENTS_ROUTE = '/slack/events';

/**
 * Serve the booted listener until a shutdown signal arrives.
 *
 * When `opts.http` is non-null, an HTTP server listens on its hostname and
 * port. Routing (POST only):
 *   - POST /slack/events → listener.handleSlack (ack-fast, processes async)
 *   - POST <any other path> → listener.handleWebhook (the adapter resolves the
 *     route and itself returns 404 for an unwatched path)
 *   - everything else → 404
 * When it is null (#44), no port is opened; the Socket Mode clients and the
 * re-drive sweep still run. The startup log line names which case applied.
 *
 * Resolves (allowing cmdListen to return 0) once SIGTERM or SIGINT is received
 * and the server has been stopped gracefully. With a shutdown grace (issue
 * #223) it first waits for live runs, still accepting events, then ends the
 * runs that are left through `ownedRuns`. A second signal skips the wait.
 */
async function serveListener(listener: Listener, opts: ServeOptions, io: CliIO, ownedRuns: OwnedRuns | undefined): Promise<void> {
  const server = opts.http === null ? null : startIngressHttpServer(listener, opts.http);

  if (server === null || opts.http === null) {
    io.out('conduit listen: no HTTP listener (no served flow receives events over HTTP)');
  } else {
    const host = opts.http.hostname.includes(':') ? `[${opts.http.hostname}]` : opts.http.hostname;
    const scope = opts.http.explicitBind
      ? `--bind ${opts.http.hostname}`
      : `loopback only by default; pass --bind 0.0.0.0 to accept connections from other hosts`;
    io.out(`conduit listen: serving ingress on http://${host}:${server.port} (${scope})`);
  }

  // Socket Mode transport (the original Slack Socket Mode work): open outbound wss connections for any
  // socket-transport slack flows. Deliberately NOT awaited — an unreachable
  // Slack retries with backoff forever, and the HTTP transports must serve
  // regardless. A listener with no socket flows makes this a no-op. The catch
  // covers failures OUTSIDE the client's own retry loop (e.g. a WebSocket
  // constructor throw on a malformed URL) so they surface as a log line, not
  // an unhandled rejection.
  listener.sockets.start().catch((err) => {
    io.err(
      `[slack socket] failed to start socket clients: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });

  // Periodic re-drive sweep (the original ingress-attribution work, FR-3): recover transiently-failed
  // events while the listener is up, not only at the next boot.
  listener.redrive.start();

  // Block until SIGTERM/SIGINT, then stop the server gracefully.
  const grace = opts.shutdownGraceSeconds ?? 0;
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let signals = 0;
  const onSignal = (sig: NodeJS.Signals) => {
    signals += 1;
    if (signals === 1) {
      io.err(`conduit listen: received ${sig}, shutting down`);
      // In the handler itself, so nothing can start between the signal and here.
      if (grace > 0) listener.shutdown.begin();
      first.resolve();
    } else if (signals === 2) {
      io.err(`conduit listen: received ${sig} again, exiting now`);
      second.resolve();
    }
    // Without a grace, a second signal keeps its default action.
    if (grace === 0) {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  await first.promise;

  if (grace > 0) {
    const liveRuns = () => listener.shutdown.liveRuns();
    await drainRuns({ graceSeconds: grace, liveRuns, log: io.err, interrupted: second.promise });
    ownedRuns?.end();
    // Give the ended runs and their subflow children a moment to kill their
    // stations, so the next start finds nothing running. A second signal skips
    // this too.
    const ending = () => ownedRuns?.ending() ?? [];
    const until = performance.now() + END_RUNS_WAIT_MS;
    while (signals < 2 && (liveRuns().length > 0 || ending().length > 0) && performance.now() < until) {
      await Promise.race([second.promise, Bun.sleep(50)]);
    }
    // No SIGKILL: only the run's own handler kills its station commands, which
    // have groups of their own. It still does when the run gets to the signal.
    if (signals < 2) {
      for (const { pgid, runExited } of ending()) {
        if (!runExited) continue; // Named below.
        io.err(`conduit listen: a run has exited, but its process group ${pgid} has not ${END_RUNS_WAIT_MS / 1000}s after SIGTERM; a subflow child may still be running`);
      }
      for (const { runId, flow } of liveRuns()) {
        io.err(`conduit listen: run ${runId} (flow ${flow}) has not exited ${END_RUNS_WAIT_MS / 1000}s after SIGTERM; it may still be running`);
      }
    }
    listener.sockets.stop();
    await Promise.race([server?.stop(), second.promise.then(() => server?.stop(true))]);
    // From here a signal takes its default action again, as on the path below.
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    return;
  }

  listener.redrive.stop();
  listener.sockets.stop();
  await server?.stop();
}

/** Bind the ingress HTTP server routing webhook and Slack Events API POSTs. */
function startIngressHttpServer(
  listener: Listener,
  http: { port: number; hostname: string },
): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: http.port,
    hostname: http.hostname,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);

      if (req.method !== 'POST') {
        return new Response('Not Found', { status: 404 });
      }

      // Slack Events API — verify-then-ack-fast, async processing.
      if (url.pathname === SLACK_EVENTS_ROUTE) {
        const rawBody = await req.text();
        const slackResp = listener.handleSlack({
          headers: headersToRecord(req.headers),
          rawBody,
        });
        // Let the async accept/spawn run in the background; do not block the ack.
        void slackResp.processed;
        // body is only set for synchronous protocol replies (e.g. url_verification).
        // Normal event acks carry no body (null).
        return new Response(slackResp.body ?? null, {
          status: slackResp.status,
          headers: slackResp.body !== undefined
            ? { 'Content-Type': 'application/json' }
            : undefined,
        });
      }

      // All other POST paths → webhook adapter (it 404s unknown routes itself).
      // The original acknowledgement-on-accept work: this resolves once the event is accepted and its run is
      // launched — not when the run finishes — so the caller gets its ack in
      // milliseconds and can read the outcome off the JSON body.
      const rawBody = await req.text();
      const webhookResp = await listener.handleWebhook({
        route: url.pathname,
        headers: headersToRecord(req.headers),
        rawBody,
      });
      return new Response(webhookResp.body ?? null, {
        status: webhookResp.status,
        headers: webhookResp.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      });
    },
  });
}

/**
 * Flatten a Fetch Headers object into the plain record the adapters expect.
 *
 * The Fetch Headers object lowercases every name, but the auth seams and the
 * event-id deriver look up canonically-cased names (e.g. 'X-Hub-Signature-256',
 * 'X-Slack-Signature', 'X-GitHub-Delivery'). HTTP header names are
 * case-insensitive, so we return a case-insensitive view: a Proxy that lowercases
 * every string key before reading from the underlying lowercased record.
 */
function headersToRecord(headers: Headers): Record<string, string> {
  const lower: Record<string, string> = {};
  headers.forEach((value, key) => {
    lower[key.toLowerCase()] = value;
  });
  return new Proxy(lower, {
    get(target, prop) {
      if (typeof prop === 'string') {
        return target[prop.toLowerCase()];
      }
      return Reflect.get(target, prop);
    },
    has(target, prop) {
      if (typeof prop === 'string') {
        return prop.toLowerCase() in target;
      }
      return Reflect.has(target, prop);
    },
  });
}

/** Build the deps the command needs, run it and close the databases. Returns the exit code and never throws. */
async function runBinary(args: string[]): Promise<number> {
  // Amy's WI-594 FLAG: buildProductionDeps()/buildReadOnlyProductionDeps()
  // throw SYNCHRONOUSLY on a malformed CONDUIT_HARNESS_* config (WI-588
  // fail-at-boot). Constructing deps outside a try/catch let that throw
  // escape as a raw uncaught exception (a scary Bun stack trace exposing
  // internal file paths) instead of the same clean `fatal: <message>`
  // formatting the second catch below already gives every other
  // startup failure. deps.io doesn't exist yet at this point, so this
  // branch writes to stderr directly rather than through deps.io.err.
  let deps: CliDeps;
  try {
    // `watch`, `backup`, `runs prune --dry-run` and the run read commands open their own DB handles;
    // the read-write open in buildProductionDeps migrates the schema, which
    // they must not do.
    if (runReadCommand(args) !== null || isPruneDryRun(args) || args[0] === 'backup') deps = buildReadOnlyProductionDeps({});
    else if (args[0] === 'explain' || args[0] === 'watch') deps = buildReadOnlyProductionDeps();
    else deps = buildProductionDeps();
  } catch (err) {
    process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    if (wantsJson(args)) writeStdout(errorJsonLine(err) + '\n');
    return 1;
  }
  try {
    const code = await main(args, deps);
    deps.db.close();
    return code;
  } catch (err) {
    deps.io.err(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    try {
      deps.db.close();
    } catch {
      /* already closed */
    }
    return 1;
  }
}

// The real binary entrypoint. Without this, `conduit run flow.yaml` was a no-op.
if (import.meta.main) {
  // Before anything else, in the kernel and in every worker: harness children run as the same
  // user, so this process's /proc/<pid>/environ must not be readable to them (non-dumpable.ts).
  protectProcessEnvironment();
  // Issue #181: a kernel granted CAP_SETUID and CAP_SETGID for run_as holds them in its ambient set,
  // which every child would inherit. Take them out now; run_as raises them around its own spawns only.
  lowerSwitchCapabilities();
  // Worker subprocess entry — intercepted BEFORE buildProductionDeps so a worker
  // never opens the state DB (NFR-3: workers do no DB I/O). startWorkerMain wires
  // the harness to real process IPC + timers and self-exits after one task.
  if (process.argv[2] === '__worker') {
    startWorkerMain(process.argv.slice(3));
  } else {
    const args = process.argv.slice(2);
    void runBinary(args).then(async (code) => {
      const failed = await flushStdout();
      if (failed !== undefined) process.stderr.write(`fatal: cannot write to stdout: ${failed.message}\n`);
      // The exit codes of the text commands describe the run (the listener reads them), so only a lost JSON object changes one.
      process.exit(failed !== undefined && code === 0 && wantsJson(args) ? 1 : code);
    });
  }
}

/**
 * Worker subprocess entry — the out-of-process side of the pool (SPEC §10A).
 *
 * The controller spawns one of these PER dispatched card (the makeWorkerPool
 * seam), passing the project root and optional cgroup parent on argv. The worker:
 *   1. waits for a single START_WORK over Bun IPC;
 *   2. runs the command it carries (plain, pure deterministic) via the worker harness;
 *   3. reports exactly one MARK_DONE, then self-exits.
 *
 * It never opens flow.yaml (issue #240). The command, its arguments, timeout and
 * allowlist come from the flow the kernel validated at run start, so an edit or a
 * broken file during a run changes nothing a worker does.
 *
 * NFR-3: NO state-DB import and NO DB I/O — the kernel is the SOLE writer. All
 * results flow over IPC. NFR-4: MARK_DONE carries an outcome + token counts only,
 * never artifact bytes (artifacts land on disk under owned_paths).
 *
 * The controller only ever routes PLAIN PURE deterministic stations here
 * (transform/agentic/fan-out/effectful/enforce_owned_paths stations stay on the
 * in-process path), so this runner deliberately handles only that case.
 */

import { CgroupUnavailableError, resolveContainment } from './cgroup-containment';
import { runDeterministic, deterministicCardEnv } from './deterministic';
import { HOST_LOCK_CHILD_FD } from './host-lock';
import { handleStartWork } from './harness';
import type { HarnessTimers, StationRunResult } from './harness';
import { parseWorkerMessage, serializeWorkerMessage, sanitizeStderrTail } from './ipc-protocol';
import type { StartWorkMessage, WorkerMessage } from './ipc-protocol';

/** Injected I/O seams so the worker loop is unit-testable without a real subprocess. */
export interface WorkerProcessIO {
  /** Register the inbound-IPC handler (raw payloads from the controller). */
  onMessage: (handler: (raw: unknown) => void) => void;
  /** Send a serialized message back to the controller. */
  send: (raw: string) => void;
  /** Diagnostics channel (stderr in production — never stdout, which is IPC-adjacent). */
  err: (line: string) => void;
  /** Heartbeat timer seam (real timers in production). */
  timers: HarnessTimers;
  /** Self-terminate after the one task completes (process.exit in production). */
  exit: (code: number) => void;
}

export interface WorkerProcessConfig {
  cgroupParent?: string;
  projectRoot: string;
}

/**
 * Build the station runner. The kernel sends the command with the work, and the
 * allowlist check still happens here, in runDeterministic, before the spawn.
 */
function makeRunStation(
  projectRoot: string,
  err: (line: string) => void,
  cgroupParent?: string,
): (start: StartWorkMessage) => Promise<StationRunResult> {
  return async (start: StartWorkMessage): Promise<StationRunResult> => {
    // A process-group fallback here could leave an invisible station
    // behind when a later driver sweeps the recorded cgroup parent.
    if (cgroupParent) {
      const containment = await resolveContainment();
      if (containment.mechanism !== 'cgroup' || containment.parent !== cgroupParent) {
        const why = containment.mechanism === 'cgroup' ? `the worker is in ${containment.parent}` : containment.reason;
        const message = `cannot use the engine's cgroup ${cgroupParent}: ${why}`;
        err(`worker: ${message}`);
        throw new CgroupUnavailableError(message);
      }
    }
    const { command, args, allowlist, timeoutMs, hostLock, settings } = start.run;

    // Inject the same per-card env the synchronous path builds (PATCH 2), sourced
    // from START_WORK. Without this a pool-eligible (plain pure) deterministic
    // station would see CONDUIT_REWORK_COUNT/CONDUIT_ATTEMPT only at concurrency=1
    // and get empty strings under `--concurrency K>1`. reworkCount is optional on
    // the message → coalesce to 0.
    const result = await runDeterministic(
      { command, args },
      {
        allowlist,
        station: start.station,
        cwd: projectRoot,
        timeoutMs,
        env: deterministicCardEnv(start.reworkCount ?? 0, start.attempt, settings),
        ...(hostLock === true && { hostLockFd: HOST_LOCK_CHILD_FD }),
      },
    );

    // exit 0 → success. Any failure (nonzero exit or timeout) → 'failed' with
    // diagnostic detail (the original deterministic failure-reporting work / the pre-public deterministic failure-reporting review): the KERNEL applies the
    // attempt-cap accounting — retry below per_card.max_execution_attempts,
    // named scrap at it — exactly as the synchronous path does, so the same
    // flaky command behaves identically at concurrency=1 and K>1. The worker
    // never decides terminality for a command failure; it only reports.
    if (!result.ok) {
      // Sanitized (control chars stripped) + sliced to the codec cap — the tail
      // lands in kernel reason strings and journal rows, never raw.
      const stderrTail = sanitizeStderrTail(result.stderr);
      return {
        outcome: 'failed',
        attempt: start.attempt,
        usage: { tokens: 0 },
        failure: {
          exitCode: result.exitCode,
          ...(result.timedOut !== undefined && { timedOut: result.timedOut }),
          ...(stderrTail.length > 0 && { stderrTail }),
        },
      };
    }
    return {
      outcome: 'success',
      attempt: start.attempt,
      // Deterministic stations never call the model, so spend is zero. The field
      // is carried explicitly so the kernel's token attribution is uniform across
      // the pool (a future transform-capable worker reports real spend here).
      usage: { tokens: 0 },
    };
  };
}

/**
 * Drive one worker subprocess: wire the IPC handler, run the single assigned
 * station, and self-exit once its MARK_DONE has been sent. Resolves when the
 * handler has been registered (the process then lives until `exit` is called).
 */
export function runWorkerProcess(config: WorkerProcessConfig, io: WorkerProcessIO): void {
  const runStation = makeRunStation(config.projectRoot, io.err, config.cgroupParent);

  io.onMessage((raw) => {
    if (typeof raw !== 'string') {
      io.err('worker: ignoring non-string IPC payload');
      return;
    }
    const parsed = parseWorkerMessage(raw);
    if (!parsed.ok) {
      // No MARK_DONE: a message that cannot be read is no verdict on the card.
      // The kernel checks each START_WORK before it sends it, so this is a
      // backstop; the card's lease expires and the kernel readies it again.
      io.err(`worker: rejected IPC message: ${parsed.error}`);
      return;
    }
    // Workers only ever receive START_WORK; ignore anything else defensively.
    if (parsed.message.type !== 'START_WORK') return;

    const start = parsed.message;
    // handleStartWork never throws — a body that throws becomes a 'hold' MARK_DONE.
    void handleStartWork(start, {
      runStation,
      send: (msg: WorkerMessage) => {
        io.send(serializeWorkerMessage(msg));
        if (msg.type === 'MARK_DONE') {
          // One-shot: this worker handled its single assigned card. Exit so the
          // process is reaped immediately (Bun flushes the IPC send before exit).
          io.exit(0);
        }
      },
      timers: io.timers,
    });
  });
}

/**
 * Production entry: wire `runWorkerProcess` to the real Bun process IPC + timers.
 * Invoked by the `__worker <projectRoot>` CLI subcommand.
 */
export function startWorkerMain(argv: string[]): void {
  const projectRoot = argv[0];
  if (!projectRoot) {
    process.stderr.write('worker: usage: __worker <projectRoot> [cgroupParent]\n');
    process.exit(1);
    return;
  }

  runWorkerProcess(
    { projectRoot, cgroupParent: argv[1] },
    {
      onMessage: (handler) => {
        process.on('message', handler);
      },
      send: (raw) => {
        // process.send exists only when spawned with an IPC channel.
        process.send?.(raw);
      },
      err: (line) => process.stderr.write(line + '\n'),
      timers: {
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
      },
      exit: (code) => process.exit(code),
    },
  );
}

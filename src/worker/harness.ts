/**
 * Worker harness subprocess — SPEC §10A, NFR-3 / NFR-4.
 *
 * Receives a START_WORK, runs the station body via the injected `runStation`
 * seam, emits periodic HEARTBEATs while in flight, and reports exactly one
 * MARK_DONE when the body settles. Never throws — a body that throws is caught
 * and reported as a 'hold' MARK_DONE with the error.
 *
 * NFR-3: this module has NO ConduitDB import and NO DB I/O. All results flow
 * over the injected `send` seam.
 * NFR-4: MARK_DONE carries outcome + references only, never artifact bytes.
 */

import { CgroupUnavailableError } from './cgroup-containment';
import { sanitizeStderrTail } from './ipc-protocol';
import type { MarkDoneMessage, StartWorkMessage, WorkerMessage, WorkerUsage, WorkerFailureDetail, WorkerHoldDetail } from './ipc-protocol';

// Lease is 600 s (LEASE_SECONDS in executor.ts); this heartbeat interval keeps
// the lease live with ~120× margin — tune both if either changes.
const DEFAULT_HEARTBEAT_MS = 5_000;

export interface StationRunResult {
  outcome: MarkDoneMessage['outcome'];
  attempt: number;
  /** Model spend to attribute to this card (NFR-4: counts only). Omit for deterministic stations. */
  usage?: WorkerUsage;
  /** Diagnostic detail for a 'failed' outcome (the original deterministic failure-reporting work) — forwarded verbatim in MARK_DONE. */
  failure?: WorkerFailureDetail;
  /** Why the station could not run, for a 'hold' outcome (issue #244) — forwarded verbatim in MARK_DONE. */
  hold?: WorkerHoldDetail;
}

export type StationRunner = (start: StartWorkMessage) => Promise<StationRunResult>;

export interface HarnessTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface HarnessDeps {
  runStation: StationRunner;
  send: (msg: WorkerMessage) => void;
  timers: HarnessTimers;
  heartbeatMs?: number;
}

export async function handleStartWork(start: StartWorkMessage, deps: HarnessDeps): Promise<void> {
  const { runStation, send, timers, heartbeatMs } = deps;
  const cadence = heartbeatMs !== undefined && heartbeatMs > 0 ? heartbeatMs : DEFAULT_HEARTBEAT_MS;

  const handle = timers.setInterval(() => {
    send({ type: 'HEARTBEAT', cardId: start.cardId, station: start.station });
  }, cadence);

  let result: StationRunResult;
  try {
    result = await runStation(start);
  } catch (err) {
    // Nothing the command did ends here: runDeterministic returns a failed or
    // timed-out command. The kernel holds the card for a person (issue #244).
    result = {
      outcome: 'hold',
      attempt: start.attempt,
      hold: {
        what: err instanceof CgroupUnavailableError ? 'containment' : 'worker',
        reason: sanitizeStderrTail(err instanceof Error ? err.message : String(err)) || 'unknown error',
      },
    };
  }

  timers.clearInterval(handle);
  const done: WorkerMessage = {
    type: 'MARK_DONE',
    cardId: start.cardId,
    station: start.station,
    attempt: result.attempt,
    outcome: result.outcome,
  };
  if (result.usage !== undefined) done.usage = result.usage;
  if (result.failure !== undefined) done.failure = result.failure;
  if (result.hold !== undefined) done.hold = result.hold;
  send(done);
}

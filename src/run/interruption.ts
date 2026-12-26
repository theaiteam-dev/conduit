import type { Database } from 'bun:sqlite';
import type { ConduitDB } from '../persistence/db';
import { withBusyRetry } from '../persistence/busy-retry';
import { isRunCleaned } from './run-cleanup';
import { acquireRunLease, cgroupCleared, cgroupIdentity, stationGroupsEmpty, initStartedAfterHolder, isLeaseHolderAlive, peekRunLeaseHolder, type LeaseLiveness, type RunLeaseHolder } from './run-lock';

export const RESUME_LIMIT = 3;

type ResumeClaim = Pick<RunLeaseHolder, 'holderPid' | 'holderStartTime' | 'holderClock'> & { id: string; parked: boolean; selection?: boolean; manual?: boolean };

function parseResumeClaim(claim: string | null): ResumeClaim | null {
  if (!claim) return null;
  try {
    const value = JSON.parse(claim);
    if (!value || !Number.isSafeInteger(value.holderPid) || value.holderPid <= 0 ||
        (value.holderStartTime !== null && (!Number.isSafeInteger(value.holderStartTime) || value.holderStartTime < 0)) ||
        (value.selection !== undefined && typeof value.selection !== 'boolean') ||
        (value.manual !== undefined && typeof value.manual !== 'boolean') ||
        typeof value.id !== 'string' || !value.id || typeof value.parked !== 'boolean') return null;
    return value;
  } catch {
    return null;
  }
}

export function claimIsLive(claim: string | null): boolean {
  const owner = parseResumeClaim(claim);
  return owner !== null && isLeaseHolderAlive(owner);
}

/**
 * A resume no person asked for, which gets only what is left of the run's
 * allowance (issue #226). A subflow child follows the resume of its parent.
 */
export function isAutomaticResume(claim: string | undefined): boolean {
  return claim !== undefined && !parseResumeClaim(claim)?.manual;
}

export function runFlowVersion(db: ConduitDB, runId: string): number | null {
  const row = db.getStateDb().query('SELECT flow_version FROM runs WHERE run_id = ?')
    .get(runId) as { flow_version: number | null } | null;
  return row?.flow_version ?? null;
}

/** Called in the transaction that commits the station's result. */
export function resetResumeAttempts(state: Database, runId: string): void {
  state.query('UPDATE runs SET resume_attempts = 0 WHERE run_id = ? AND resume_attempts > 0').run(runId);
}

// A pooled worker owns its own station cgroup. The driver may have
// died after sending START_WORK, leaving that worker free to dispatch.
function sweptRunIsClear(state: Database, runId: string, driver: number, group: string): boolean {
  const workers = state.query(`
    SELECT pid AS holderPid, pid_start_time AS holderStartTime
    FROM active_workers WHERE run_id = ? AND pid IS NOT NULL
  `).all(runId) as Array<{ holderPid: number; holderStartTime: number | null }>;
  if (workers.some(worker => isLeaseHolderAlive(worker))) return false;
  const owners = new Set([driver, ...workers.map(worker => worker.holderPid)]);
  try {
    const { path } = JSON.parse(group);
    return cgroupIdentity({ mechanism: 'cgroup', parent: path }) === group && stationGroupsEmpty(path, owners);
  } catch {
    return false;
  }
}

/**
 * Is it proven that nothing the run's dead driver started still runs? True for
 * a run with no recorded holder. `cgroup` is this process's own station cgroup.
 */
export function deadDriverIsClear(state: Database, runId: string, cgroup: string | null): boolean {
  const row = state.query(`
    SELECT holder_pid AS holderPid, holder_start_time AS holderStartTime, holder_clock AS clock, holder_cgroup AS cgroup
    FROM runs WHERE run_id = ?
  `).get(runId) as { holderPid: number | null; holderStartTime: number | null; clock: string | null; cgroup: string | null } | null;
  if (row === null || row.holderPid === null) return true;
  const cleared = cgroup !== null && cgroup === row.cgroup
    ? sweptRunIsClear(state, runId, row.holderPid, cgroup)
    : cgroupCleared(row.cgroup);
  return cleared || initStartedAfterHolder(row.holderStartTime, row.clock);
}

/**
 * A newer reservation or manual resume invalidates a child still loading
 * its flow. Check the reservation and take the lease under one write lock.
 * A manual resume clears the limit only once it owns the run.
 */
export function acquireResumeLease(
  db: ConduitDB, runId: string, now: number, version: number, claim?: string, rebind = false,
  cgroup: string | null = null,
) {
  const state = db.getStateDb();
  return withBusyRetry(() => state.transaction(() => {
    const reservation = parseResumeClaim(claim ?? null);
    if (claim !== undefined) {
      const row = state.query(`
        SELECT holder_pid AS holderPid, holder_start_time AS holderStartTime, holder_clock AS clock
        FROM runs WHERE run_id = ? AND resume_claim = ?
      `).get(runId, claim) as { holderPid: number | null; holderStartTime: number | null; clock: string | null } | null;
      if (!reservation || !row) return null;
      if (row.holderPid !== null) {
        if (isLeaseHolderAlive({ holderPid: row.holderPid, holderStartTime: row.holderStartTime, holderClock: row.clock })) return null;
        if (!deadDriverIsClear(state, runId, cgroup)) return { acquired: false as const, unsafe: true };
      }
    }
    // The run's files were removed (issue #222), so nothing it would continue from is there.
    if (isRunCleaned(db, runId)) return { acquired: false as const, cleaned: true };
    // Recheck after the CLI preflight in case a concurrent rebind won.
    const pinned = runFlowVersion(db, runId);
    if (!rebind && pinned !== null && pinned !== version) return { acquired: false as const, pinned };
    // bun:sqlite uses a savepoint inside an existing transaction. A failed
    // write below rolls the lease back with the reservation and version.
    const lease = acquireRunLease(db, runId, process.pid, now, {}, cgroup);
    if (!lease.acquired) return lease;
    // This driver will see every selection committed before acquisition.
    state.query('DELETE FROM pending_hitl_resumes WHERE run_id = ?').run(runId);
    if (!claim) {
      state.query('DELETE FROM resume_notices WHERE run_id = ?').run(runId);
      state.query('UPDATE runs SET resume_attempts = 0, resume_stopped = 0, resume_claim = NULL WHERE run_id = ?')
        .run(runId);
    }
    // A manual resume grants a new wall-clock allowance (issue #226).
    if (!isAutomaticResume(claim)) state.query('UPDATE runs SET driven_seconds = 0 WHERE run_id = ?').run(runId);
    // A park or reply spends no attempt once the child owns its lease.
    // Later deaths leave a dead holder for interruption recovery.
    if (reservation?.parked || reservation?.selection) {
      state.query('UPDATE runs SET resume_attempts = MAX(0, resume_attempts - 1) WHERE run_id = ?').run(runId);
    }
    // A crash while driving a previously parked run is an interruption.
    state.query(`UPDATE runs SET flow_version = ?, halt_cause = NULL, stop_cause_json = NULL, outcome = CASE WHEN outcome = 'parked' THEN NULL ELSE outcome END
                 WHERE run_id = ?`).run(version, runId);
    return lease;
  }).immediate());
}

/** A failed launch with a live driver must wait for that driver to exit. */
export function hasLiveDriver(db: ConduitDB, runId: string, liveness: LeaseLiveness = {}): boolean {
  const holder = peekRunLeaseHolder(db, runId);
  return holder !== null && isLeaseHolderAlive(holder, liveness);
}

/**
 * A failed launch can be retried until it seeds a card. A clean budget
 * halt has work left but released its lease. Leave it for the operator.
 * Parked resumes have their own bounded failure handling in parked.ts.
 */
export function skipFailedRelaunch(db: ConduitDB, runId: string): boolean {
  if (hasLiveDriver(db, runId)) return true;
  const run = db.getRun(runId);
  if (!run || (run.status === 'halted' && run.outcome === 'parked')) return false;
  return db.getStateDb().query('SELECT 1 FROM cards WHERE run_id = ? LIMIT 1').get(runId) !== null;
}

export interface InterruptedRun {
  runId: string;
  eventId: string;
  flowId: string | null;
  flowPath: string;
  receivedAt: number;
  attempts: number;
  stopped: number;
  claim: string | null;
  releaseAt: number | null;
}

/**
 * Shared by status, keyed routing and the sweep. Use the latest launch of a
 * keyed run. A queued or folded event belongs to a future pass. A failed row
 * can predate automatic recovery, when exit watchers marked crashes failed.
 * A run whose files were removed (issue #222) cannot resume, so it is not one.
 */
export function interruptedRun(
  db: ConduitDB,
  runId: string,
  liveness: LeaseLiveness = {},
): InterruptedRun | null {
  if (hasLiveDriver(db, runId, liveness)) return null;
  const state = db.getStateDb();
  const run = state.query(`
    SELECT r.run_id AS runId, e.event_id AS eventId, e.flow_id AS flowId,
           e.flow_path AS flowPath, e.received_at AS receivedAt,
           r.resume_attempts AS attempts, r.resume_stopped AS stopped, r.resume_claim AS claim
    FROM runs r JOIN ingress_events e ON e.run_id = r.run_id
    WHERE r.run_id = ? AND e.flow_path IS NOT NULL
      AND e.spawn_state IN ('spawned', 'failed')
      AND (r.holder_pid IS NOT NULL OR r.resume_stopped = 1)
      AND NOT (r.status = 'halted' AND r.outcome IS 'parked')
      AND NOT EXISTS (SELECT 1 FROM run_cleanups c WHERE c.run_id = r.run_id)
    ORDER BY e.received_at DESC, e.event_id DESC LIMIT 1
  `).get(runId) as Omit<InterruptedRun, 'releaseAt'> | null;
  if (!run) return null;
  // Only wait when all independent work is gated. A sibling working at
  // the crash still needs reclaim even if another card has a future gate.
  const cards = state.query(`
    SELECT status, release_at FROM cards WHERE run_id = ? AND status NOT IN ('complete', 'scrapped')
  `).all(runId) as Array<{ status: string; release_at: number | null }>;
  if (!cards.length || cards.some(c => c.status === 'held')) return null;
  let releaseAt: number | null = null;
  for (const card of cards) {
    if (card.status === 'waiting' || card.status === 'awaiting_children') continue;
    if (card.status !== 'ready' || card.release_at === null) return { ...run, releaseAt: null };
    releaseAt = Math.min(releaseAt ?? Infinity, card.release_at);
  }
  return { ...run, releaseAt };
}

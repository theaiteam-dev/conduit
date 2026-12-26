import type { RedriveAlerting } from './alert-channel';
import type { ConduitDB } from '../persistence/db';
import { claimIsLive, hasLiveDriver, interruptedRun, RESUME_LIMIT, type InterruptedRun } from '../run/interruption';
import { isFailedLaunch, resumeCommand } from '../run/run-state';
import { newResumeClaim, releaseResume, resumeInFlight } from './gated-resume';
import { flushResumeNotices, stopRecovery, launchResumes, reportPark, reportResumeFailure, type ParkedResumeDeps, type ResumeTarget } from './parked';
import { keyedRunSlotId, type RunSlots } from './run-slots';

const SOURCE = 'interrupted-resume';

/** Launches recorded as spawned whose run has no card: candidates for `requeueFailedLaunches`. */
export function unseededLaunches(db: ConduitDB, runId?: string): Array<{ run_id: string; event_id: string; spawn_attempts: number }> {
  return db.getStateDb().query(`
    SELECT r.run_id, e.event_id, e.spawn_attempts FROM runs r JOIN ingress_events e ON e.run_id = r.run_id
    WHERE (r.holder_pid IS NOT NULL OR r.status = 'halted') AND e.flow_path IS NOT NULL AND e.spawn_state = 'spawned'
      AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.run_id = r.run_id) AND (? IS NULL OR r.run_id = ?)
  `).all(runId ?? null, runId ?? null) as Array<{ run_id: string; event_id: string; spawn_attempts: number }>;
}

/** A spawned launch killed before seeding needs its original substrate and launch cap. */
export function requeueFailedLaunches(db: ConduitDB, slots: RunSlots, cap: number, source: string, alerts?: RedriveAlerting): void {
  for (const { run_id, event_id } of unseededLaunches(db)) {
    if (slots.inFlight(event_id) || slots.inFlight(keyedRunSlotId(run_id)) || resumeInFlight(slots, run_id)) continue;
    const event = db.getStateDb().transaction(() => {
      const row = db.getIngressEvent(event_id);
      if (!row || row.spawn_state !== 'spawned' || hasLiveDriver(db, run_id)) return null;
      if (!isFailedLaunch(db, db.getRun(run_id))) return null;
      db.markIngressFailed(event_id);
      return row;
    }).immediate();
    if (!event) continue;
    if (event.spawn_attempts >= cap) {
      reportResumeFailure({ db, alerts }, { flowId: event.flow_id, eventId: event_id },
        source, `Run '${run_id}' died before seeding. The launch limit was reached.`);
    }
  }
}

/** Let the recovery sweep handle a crash only if a resume launcher is wired. */
export function exitFailure(reason: string, interrupted: InterruptedRun | null, canResume?: boolean): string | null {
  if (!interrupted) return reason;
  if (canResume) return null;
  return `${reason}. Resume manually with ${resumeCommand(interrupted.runId, interrupted.flowPath)}`;
}

interface InterruptedResumeDeps extends ParkedResumeDeps {
  /** Only bindings that passed validation and quarantine checks at boot. */
  allowedFlows?: ReadonlyMap<string, string>;
}

/**
 * A resume can outlive the listener that started it and then halt on its
 * budget. The engine released the lease, but the reservation is still on the
 * run, and the listener that made it is dead. Record the stop and send the
 * alert that listener would have sent (issue #226). A resume that was refused
 * kept its lease instead, and the sweep below resumes it to be refused again.
 */
function stopUnsupervisedBudgetHalts(deps: InterruptedResumeDeps): void {
  const rows = deps.db.getStateDb().query(`
    SELECT r.run_id AS runId, r.resume_claim AS claim, e.event_id AS eventId, e.flow_id AS flowId, e.flow_path AS flowPath
    FROM runs r JOIN ingress_events e ON e.rowid = (
      SELECT rowid FROM ingress_events WHERE run_id = r.run_id AND flow_path IS NOT NULL
      ORDER BY received_at DESC, event_id DESC LIMIT 1)
    WHERE r.status = 'halted' AND r.halt_cause = 'budget' AND r.holder_pid IS NULL
      AND r.resume_claim IS NOT NULL AND r.resume_stopped = 0
  `).all() as Array<ResumeTarget & { claim: string }>;
  for (const { claim, ...run } of rows) {
    if (claimIsLive(claim) || resumeInFlight(deps.slots, run.runId)) continue;
    stopRecovery(deps, run, SOURCE, claim, 'halt', 'The run halted.');
  }
}

export function resumeInterruptedRuns(deps: InterruptedResumeDeps) {
  stopUnsupervisedBudgetHalts(deps);
  flushResumeNotices(deps);
  const { db, slots } = deps;
  const now = Math.floor(deps.now() / 1000);
  const rows = db.getStateDb().query(`
    SELECT run_id FROM runs WHERE holder_pid IS NOT NULL AND resume_stopped = 0
  `).all() as Array<{ run_id: string }>;
  const due: InterruptedRun[] = [];
  for (const { run_id } of rows) {
    const run = interruptedRun(db, run_id);
    if (!run || run.stopped || claimIsLive(run.claim) || resumeInFlight(slots, run_id)) continue;
    if (slots.inFlight(run.eventId) || slots.inFlight(keyedRunSlotId(run_id))) continue;
    if (run.attempts >= RESUME_LIMIT) {
      stopRecovery(deps, run, SOURCE, run.claim, 'limit', `${RESUME_LIMIT} automatic resumes were interrupted without a station completing.`);
    } else if (run.releaseAt === null || run.releaseAt <= now) {
      due.push(run);
    }
  }
  due.sort((a, b) => a.receivedAt - b.receivedAt || a.eventId.localeCompare(b.eventId));
  return launchResumes(deps, due, SOURCE, run => supervise(deps, run));
}

async function supervise(deps: InterruptedResumeDeps, run: InterruptedRun): Promise<void> {
  const { db } = deps;
  const { runId, flowPath, eventId } = run;
  const state = db.getStateDb();
  const claim = newResumeClaim();
  const attempt = state.transaction(() => {
    const fresh = interruptedRun(db, runId);
    if (!fresh || fresh.eventId !== eventId || fresh.stopped || claimIsLive(fresh.claim) || fresh.attempts >= RESUME_LIMIT ||
        (fresh.releaseAt !== null && fresh.releaseAt > Math.floor(deps.now() / 1000))) return null;
    state.query('UPDATE runs SET resume_attempts = resume_attempts + 1, resume_claim = ? WHERE run_id = ?')
      .run(claim, runId);
    db.markIngressSpawned(eventId);
    return fresh.attempts + 1;
  }).immediate();
  if (attempt === null) return;
  try {
    db.appendIngressLog({ source: SOURCE, eventId, outcome: 'accepted', reason: `Resuming run '${runId}', attempt ${attempt}` });
    let result;
    try {
      if (deps.allowedFlows && (!run.flowId || deps.allowedFlows.get(run.flowId) !== flowPath)) {
        result = { ok: false, error: 'The recorded flow name and path do not match the current listener allowlist.' };
      } else {
        result = await deps.resumeSpawn({ flowPath, runId, claim });
      }
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (result.interrupted || result.superseded) return;
    if (hasLiveDriver(db, runId)) return;
    if (result.ok && db.getRun(runId)?.status === 'done') {
      db.appendIngressLog({
        source: 'interrupted-resume-complete', eventId, outcome: 'accepted',
        reason: `conduit resume completed interrupted run '${runId}'`,
      });
      return;
    }
    if (await reportPark(deps, run, SOURCE)) return;
    stopRecovery(deps, run, SOURCE, claim, result.ok ? 'halt' : 'refusal', result.error ?? 'The run halted.');
  } finally {
    releaseResume(db, runId, claim);
  }
}

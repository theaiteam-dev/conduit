import type { RedriveAlerting } from './alert-channel';
import type { ConduitDB } from '../persistence/db';
import { hasLiveDriver, interruptedRun, RESUME_LIMIT, type InterruptedRun } from '../run/interruption';
import { isLeaseHolderAlive, leaseClaimFor, type RunLeaseHolder } from '../run/run-lock';
import { isFailedLaunch, resumeCommand } from '../run/run-state';
import { resumeInFlight } from './gated-resume';
import { launchResumes, reportPark, reportResumeFailure, type ParkedResumeDeps } from './parked';
import { keyedRunSlotId, type RunSlots } from './run-slots';

const SOURCE = 'interrupted-resume';

/** A spawned launch killed before seeding needs its original substrate and launch cap. */
export function requeueFailedLaunches(db: ConduitDB, slots: RunSlots, cap: number, source: string, alerts?: RedriveAlerting): void {
  const rows = db.getStateDb().query(`
    SELECT r.run_id, e.event_id FROM runs r JOIN ingress_events e ON e.run_id = r.run_id
    WHERE (r.holder_pid IS NOT NULL OR r.status = 'halted') AND e.flow_path IS NOT NULL AND e.spawn_state = 'spawned'
      AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.run_id = r.run_id)
  `).all() as Array<{ run_id: string; event_id: string }>;
  for (const { run_id, event_id } of rows) {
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
      reportResumeFailure({ db, alerts }, { runId: run_id, flowId: event.flow_id, flowPath: event.flow_path!, eventId: event_id },
        source, `Run '${run_id}' died before seeding. The launch limit was reached.`);
    }
  }
}

/**
 * A listener owns a reservation from before spawn until the child exits.
 * If the listener dies first, another listener can take over once the run
 * lease is dead too. The nonce invalidates a slow child still in preflight.
 */
function reserved(run: InterruptedRun): boolean {
  return run.claim !== null && isLeaseHolderAlive(JSON.parse(run.claim) as RunLeaseHolder);
}

function giveUp(deps: ParkedResumeDeps, run: InterruptedRun, detail: string): void {
  const state = deps.db.getStateDb();
  const changed = state.transaction(() => {
    if (hasLiveDriver(deps.db, run.runId)) return false;
    return state.query(`
      UPDATE runs SET resume_stopped = 1, resume_claim = NULL
      WHERE run_id = ? AND resume_claim IS ? AND resume_stopped = 0
        AND (resume_claim IS NOT NULL OR resume_attempts >= ?)
    `).run(run.runId, run.claim, RESUME_LIMIT).changes;
  }).immediate();
  if (changed) {
    const reason = `Listener stopped trying to resume run '${run.runId}'. ${detail} Check the run before running ${resumeCommand(run.runId, run.flowPath)}`;
    reportResumeFailure(deps, run, SOURCE, reason);
  }
}

export function resumeInterruptedRuns(deps: ParkedResumeDeps) {
  const { db, slots } = deps;
  const now = Math.floor(deps.now() / 1000);
  const rows = db.getStateDb().query(`
    SELECT run_id FROM runs WHERE holder_pid IS NOT NULL AND resume_stopped = 0
  `).all() as Array<{ run_id: string }>;
  const due: InterruptedRun[] = [];
  for (const { run_id } of rows) {
    const run = interruptedRun(db, run_id);
    if (!run || run.stopped || reserved(run) || resumeInFlight(slots, run_id)) continue;
    if (slots.inFlight(run.eventId) || slots.inFlight(keyedRunSlotId(run_id))) continue;
    if (run.attempts >= RESUME_LIMIT) {
      giveUp(deps, run, `${RESUME_LIMIT} automatic resumes were interrupted without a station completing.`);
    } else if (run.releaseAt === null || run.releaseAt <= now) {
      due.push(run);
    }
  }
  due.sort((a, b) => a.receivedAt - b.receivedAt || a.eventId.localeCompare(b.eventId));
  return launchResumes(deps, due, SOURCE, run => supervise(deps, run));
}

async function supervise(deps: ParkedResumeDeps, run: InterruptedRun): Promise<void> {
  const { db } = deps;
  const { runId, flowPath, eventId } = run;
  const state = db.getStateDb();
  const owner = leaseClaimFor(process.pid, deps.now());
  const claim = JSON.stringify({ holderPid: owner.pid, holderStartTime: owner.startTime, id: crypto.randomUUID() });
  const attempt = state.transaction(() => {
    const fresh = interruptedRun(db, runId);
    if (!fresh || fresh.eventId !== eventId || fresh.stopped || reserved(fresh) || fresh.attempts >= RESUME_LIMIT ||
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
      result = await deps.resumeSpawn({ flowPath, runId, claim });
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (result.interrupted || result.superseded) return;
    if (hasLiveDriver(db, runId)) return;
    if (result.ok && db.getRun(runId)?.status === 'done') return;
    if (await reportPark(deps, run, SOURCE)) return;
    giveUp(deps, { ...run, claim }, result.error ?? 'The run halted.');
  } finally {
    state.query('UPDATE runs SET resume_claim = NULL WHERE run_id = ? AND resume_claim = ?').run(runId, claim);
  }
}

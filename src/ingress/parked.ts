/**
 * Parked runs under the ingress listener (issue #7).
 *
 * A run the consumption andon halts while every unfinished card waits on a
 * provider reset exits 1 — "did not complete" — and is recorded
 * `runs.status='halted', outcome='parked'` by the CLI (run/run-state.ts). To
 * the listener that exit looked like any other failure: the row went 'failed',
 * the channel was told "exited with code 1", and the boot sweep then
 * "re-drove" it with `conduit run --run-id <same>` — which, for an existing
 * run, only prints the run state and exits 0. The run was never resumed.
 *
 * A park is a RUN-level fact, so the ingress_events spawn_state machine stays
 * untouched: the row stays 'spawned' (its launch succeeded) and the ledger
 * keeps tracking launches. This module owns the two things the listener needs
 * on top of that:
 *
 *   - recognising a park at child exit (inspectParkedRun) and telling the
 *     channel ONCE per event that the run is waiting and will resume on its own
 *     (recordPark) — the MAX park cap chunks a long reset into several
 *     resume/park cycles, and the channel should not hear each chunk;
 *   - sharing the slot gate and reporting with interrupted.ts (#221), and
 *     resuming what is due with `conduit resume` on every sweep
 *     (resumeDueParkedRuns), slot-gated WITHOUT the HITL bypass: a rate limit is
 *     precisely the wrong moment to let N parked runs stampede a saturated box.
 *
 * A park preflight reserves one attempt. The lease transaction refunds it.
 * Repeated deaths before taking the lease therefore reach the same limit
 * as interrupted runs. Refusals stop recovery and leave a manual command.
 */
import type { ConduitDB } from '../persistence/db';
import { hasLiveDriver, RESUME_LIMIT } from '../run/interruption';
import { manualResumeGrant } from '../run/run-allowance';
import { formatReleaseAt, getRunParkedRelease, resumeCommand } from '../run/run-state';
import type { HitlResumeSpawn } from './adapters/slack-events';
import {
  resolveAlertChannel,
  UNATTRIBUTED_FLOW_ID,
  type RedriveAlerting,
} from './alert-channel';
import { hasPendingSelection, hasResumeReservation, releaseResume, reserveResume, resumeInFlight, startGatedResume } from './gated-resume';
import { keyedRunSlotId, type RunSlots } from './run-slots';
import type { AlertSeam, SpawnFailedAlert } from './spawn';

/** ingress_log source for the sweep-driven resumes. */
const PARKED_RESUME_SOURCE = 'parked-resume';

/** The gate a confirmed parked run is waiting on, epoch seconds. */
export interface ParkedRunGate {
  releaseAt: number;
}

/**
 * Is `runId` parked right now? The runs row must say so AND the cards must
 * still agree — an operator may have changed a card after the park. `nowSeconds` is in the run
 * clock's frame (epoch seconds), which is what `release_at` was stamped in.
 */
export function inspectParkedRun(db: ConduitDB, runId: string, nowSeconds: number): ParkedRunGate | null {
  const run = db.getRun(runId);
  if (run === null || run.status !== 'halted' || run.outcome !== 'parked') return null;
  return getRunParkedRelease(db, runId, nowSeconds);
}

/**
 * The gate a run is parked behind, judged by its SHAPE rather than the clock:
 * the same predicate the CLI stamped the row with, evaluated as of the run's
 * own soonest gate. A run whose gate has already passed is exactly the one the
 * sweep must resume — but to the predicate at wall-clock `now` a past gate is
 * a stall, so the due check cannot ask it about `now` directly.
 */
function parkedGateByShape(db: ConduitDB, runId: string): number | null {
  const { soonest } = db
    .getStateDb()
    .prepare(
      `SELECT MIN(release_at) AS soonest FROM cards
       WHERE run_id = $r AND status = 'ready' AND release_at IS NOT NULL`,
    )
    .get({ $r: runId }) as { soonest: number | null };
  if (soonest === null) return null;
  return getRunParkedRelease(db, runId, soonest - 1)?.releaseAt ?? null;
}

export interface ParkNotice {
  source: string;
  eventId: string;
  flowId: string;
  channel: string;
  runId: string;
  releaseAt: number;
}

/**
 * Record a park: an ingress_log 'parked' entry EVERY time, the alert ONCE per
 * event — for the life of the event, not per park sequence. "Once" is keyed on
 * the log itself, so it survives a listener restart and needs no state of its
 * own. Informational — it never marks the event failed, and a dead alert
 * transport never throws past here. A caller with no alert seam (a unit-level
 * re-drive driver) just gets the log entry.
 *
 * Per-event rather than per-sequence is deliberate, and it is the weaker of two
 * bad options. The MAX park cap chunks one long reset into several
 * resume/park cycles, and by the time a chunk re-parks the previous chunk's
 * gate has always passed — so any "has the last gate expired?" rule re-alerts
 * on every chunk, which is the noise this suppression exists to prevent.
 * Nothing here can separate a chunk from a genuinely new cap without asking
 * whether the run made progress in between.
 *
 * What keeps that from meaning "the operator is told once and then never
 * again" is the kernel, not the listener: MAX_CONSECUTIVE_RATE_LIMIT_PARKS
 * (controller/executor.ts) escalates a card that keeps parking without progress
 * to `hold`. A held card is not parked, so the run stops being auto-resumed and
 * its next exit takes the FAILURE path — mark, alert, log — which is the loud
 * ending a cap that never clears is supposed to get.
 *
 * Resolves once the LOG is durable; the alert is started but not awaited, so a
 * transport that never settles cannot hold up the caller (see below).
 */
export async function recordPark(db: ConduitDB, alert: AlertSeam | undefined, notice: ParkNotice): Promise<void> {
  const { source, eventId, flowId, channel, runId, releaseAt } = notice;
  const gate = formatReleaseAt(releaseAt);
  const alreadyTold = db.getIngressLog({ outcome: 'parked', eventId, limit: 1 }).length > 0;
  db.appendIngressLog({
    source,
    eventId,
    outcome: 'parked',
    reason: `run '${runId}' parked behind a provider rate limit until ${gate} — the listener resumes it once the gate passes`,
  });
  if (alreadyTold || alert === undefined) return;
  // Started, NOT awaited — the same rule the failure path follows in
  // recovery.ts's watchRedrivenChildExit, which calls this and then releases the
  // run slot in a finally. A transport that never SETTLES (not merely one that
  // throws) would otherwise pin that slot for the life of the listener and
  // defer every later launch. The ingress_log entry above is already durable,
  // so waiting for the send buys nothing.
  void fireAlert(alert, {
    flowId,
    channel,
    eventId,
    reason: `parked: run '${runId}' is waiting on a provider rate limit until ${gate} and will resume on its own`,
  });
}

/**
 * Send one channel alert — best effort, and never rejects on its caller.
 *
 * Both callers here (a park, and a resume that gave up) start this WITHOUT
 * awaiting it, so the rejection has to be contained at the source or it becomes
 * an unhandled rejection with no caller left to catch it. The durable record in
 * either case is the ingress_log entry the caller writes, not the send.
 */
async function fireAlert(alert: AlertSeam, notice: SpawnFailedAlert): Promise<void> {
  try {
    await alert(notice);
  } catch {
    // Best effort — the ingress_log entry is the durable record.
  }
}

/** A parked ingress run whose gate has passed, with what the resume needs. */
export interface DueParkedRun {
  runId: string;
  eventId: string;
  /** Null on a pre-v9 row — the alert then goes to the global channel. */
  flowId: string | null;
  flowPath: string;
  releaseAt: number;
}

/**
 * Which parked ingress runs may be resumed now? Candidates come from the runs
 * table joined to their ingress attribution (a CLI-triggered run has none and
 * is not the listener's to resume — a wrong flow path would re-anchor its
 * workspace), restricted to events still 'spawned' (a 'failed' row is the
 * attempt-capped re-drive sweep's — see the header); each is confirmed against
 * its cards, and is due once its soonest gate is at or before `nowSeconds`.
 * Soonest gate first.
 */
export function listDueParkedRuns(db: ConduitDB, nowSeconds: number): DueParkedRun[] {
  const candidates = db
    .getStateDb()
    .prepare(
      `SELECT r.run_id, e.event_id, e.flow_id, e.flow_path, e.received_at
       FROM runs r
       JOIN ingress_events e ON e.run_id = r.run_id AND e.flow_path IS NOT NULL
       WHERE r.status = 'halted' AND r.outcome = 'parked' AND r.resume_stopped = 0 AND e.spawn_state = 'spawned'
       ORDER BY e.received_at DESC`,
    )
    .all() as Array<{ run_id: string; event_id: string; flow_id: string | null; flow_path: string }>;

  const due: DueParkedRun[] = [];
  const seen = new Set<string>();
  for (const row of candidates) {
    // One run per sweep, attributed to its LATEST accepting event (the same
    // choice getFlowPathForRun makes).
    if (seen.has(row.run_id)) continue;
    seen.add(row.run_id);
    if (hasLiveDriver(db, row.run_id)) continue;
    const releaseAt = parkedGateByShape(db, row.run_id);
    if (releaseAt === null || releaseAt > nowSeconds) continue;
    due.push({ runId: row.run_id, eventId: row.event_id, flowId: row.flow_id, flowPath: row.flow_path, releaseAt });
  }
  return due.sort((a, b) => a.releaseAt - b.releaseAt);
}

export interface ParkedResumeDeps {
  db: ConduitDB;
  slots: RunSlots;
  /** Spawns `conduit resume <flowPath> --run <runId>` and settles on the child's exit. */
  resumeSpawn: HitlResumeSpawn;
  /** Failure + park alerting, resolved the way the re-drive path resolves it. */
  alerts?: RedriveAlerting;
  /** Listener clock, unix MILLISECONDS (the ingress frame). */
  now: () => number;
}

export interface ParkedResumeReport {
  /** Run ids whose resume was started (it keeps its slot until the child exits). */
  resumed: string[];
  /** Run ids left for a later sweep: resume already in flight, or no free slot. */
  deferred: string[];
}

/**
 * Resume every due parked run — launch-only, like a re-drive sweep: each
 * resume is supervised detached so a sweep finishes in milliseconds rather
 * than as long as the runs it resumed. Slot-gated in gate order; the first
 * run to find no free slot ends the sweep (the release kick or the next tick
 * resumes the rest). Never rejects.
 */
export async function resumeDueParkedRuns(deps: ParkedResumeDeps): Promise<ParkedResumeReport> {
  const due = listDueParkedRuns(deps.db, Math.floor(deps.now() / 1000))
    .filter(run => {
      if (resumeInFlight(deps.slots, run.runId)) return true;
      if (hasResumeReservation(deps.db, run.runId)) return false;
      const exhausted = deps.db.getStateDb().query(
        'SELECT resume_claim FROM runs WHERE run_id = ? AND resume_attempts >= ?',
      ).get(run.runId, RESUME_LIMIT) as { resume_claim: string | null } | null;
      if (!exhausted) return true;
      stopRecovery(deps, run, PARKED_RESUME_SOURCE, exhausted.resume_claim, 'limit',
        'Automatic recovery reached its interruption limit before the parked run could start.');
      return false;
    });
  return launchResumes(deps, due, PARKED_RESUME_SOURCE, run => superviseResume(deps, run));
}

export type ResumeTarget = Omit<DueParkedRun, 'releaseAt'>;

/** Shared ordered slot gate. No await between checking an event and registering its resume. */
export function launchResumes<T extends ResumeTarget>(
  deps: ParkedResumeDeps,
  due: T[],
  source: string,
  supervise: (run: T) => Promise<void>,
): ParkedResumeReport {
  const { db, slots } = deps;
  const report: ParkedResumeReport = { resumed: [], deferred: [] };

  for (const [index, run] of due.entries()) {
    // A launch for this EVENT may already be live in this process: redriveOnBoot
    // resolves on launch and marks the row 'spawned' before afterSweep runs, so
    // a row it just re-drove is immediately a resume candidate here. The
    // re-drive sweep guards the same way (slots.tryAcquire(event_id) ->
    // 'duplicate'), but it registers under the EVENT id while a resume
    // registers under `parked-resume:<runId>`, so that guard cannot see this
    // one. Without the check both drivers race: the resume loses the run lease,
    // exits 1, and — its gate being in the past, which is why it was due —
    // reads as neither complete nor parked, so a healthy run collects a false
    // 'did not complete' alert and a burned re-drive attempt.
    // A keyed run's pass launch (issue #36) registers under the RUN, not the
    // event, so it needs its own check for the same race.
    if (slots.inFlight(run.eventId) || slots.inFlight(keyedRunSlotId(run.runId))) {
      report.deferred.push(run.runId);
      continue;
    }
    const started = startGatedResume(
      slots,
      db,
      {
        slotId: `${source}:${run.runId}`,
        runId: run.runId,
        source,
        bypassWhenSaturated: false,
      },
      () => supervise(run),
    );
    if (started.outcome === 'duplicate') {
      report.deferred.push(run.runId);
      continue;
    }
    if (started.outcome === 'full') {
      report.deferred.push(...due.slice(index).map((r) => r.runId));
      break;
    }
    // Deliberately not awaited (the sweep is launch-only), so the rejection
    // path has to be closed here rather than relying on superviseResume's own
    // try/catch — a throw from slots.release would otherwise surface as an
    // unhandled rejection with no caller left to see it.
    started.done.catch(() => {});
    report.resumed.push(run.runId);
  }
  return report;
}

/**
 * Drive one resume to its exit and read what the run became. Three honest
 * endings, none of which is "the resume exited nonzero": `conduit resume`
 * exits 0 even for a halted run, so the runs row is the authority.
 */
async function superviseResume(deps: ParkedResumeDeps, run: DueParkedRun): Promise<void> {
  const { db } = deps;
  const { runId, eventId, flowPath } = run;
  const reservation = reserveResume(db, runId, 'parked');
  if ('reason' in reservation) return;
  const { claim } = reservation;
  try {
    let result: Awaited<ReturnType<HitlResumeSpawn>>;
    try {
      result = await deps.resumeSpawn({ flowPath, runId, claim });
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (result.interrupted || result.superseded) return;
    const after = db.getRun(runId);
    if (after !== null && after.status === 'done') {
      db.appendIngressLog({
        source: PARKED_RESUME_SOURCE,
        eventId,
        outcome: 'accepted',
        reason: `conduit resume completed run '${runId}' after its rate-limit park`,
      });
      return;
    }

    if (hasLiveDriver(db, runId)) return;
    if (await reportPark(deps, run, PARKED_RESUME_SOURCE)) return;

    const reason = `conduit resume of run '${runId}' did not complete: ` +
      (result.error ?? (result.ok ? 'the run halted' : 'unknown'));
    stopRecovery(deps, run, PARKED_RESUME_SOURCE, claim, result.ok ? 'halt' : 'refusal', reason);
  } catch {
    // Persistence failure in a detached supervisor — nothing left to report to.
  } finally {
    releaseResume(db, runId, claim);
  }
}

export async function reportPark(deps: ParkedResumeDeps, run: ResumeTarget, source: string): Promise<boolean> {
  const parked = inspectParkedRun(deps.db, run.runId, Math.floor(deps.now() / 1000));
  if (!parked) return false;
  await recordPark(deps.db, deps.alerts?.alert, {
    source, eventId: run.eventId, runId: run.runId, releaseAt: parked.releaseAt,
    flowId: run.flowId ?? UNATTRIBUTED_FLOW_ID,
    channel: resolveAlertChannel(deps.alerts, run.flowId),
  });
  return true;
}

export function reportResumeFailure(deps: Pick<ParkedResumeDeps, 'db' | 'alerts'>, run: Pick<ResumeTarget, 'flowId' | 'eventId'>, source: string, reason: string): void {
  const { alerts, db } = deps;
  const { flowId, eventId } = run;
  db.appendIngressLog({ source, eventId, outcome: 'spawn_failed', reason });
  if (alerts) {
    void fireAlert(alerts.alert, {
      flowId: flowId ?? UNATTRIBUTED_FLOW_ID,
      channel: resolveAlertChannel(alerts, flowId),
      eventId,
      reason,
    });
  }
}

// The executor reports held cards as 'hitl' even for an escalation.
// Only an ask for this station and attempt can be answered by a later pick.
function waitingForSelection(db: ConduitDB, runId: string): boolean {
  const held = db.getStateDb().query("SELECT id, lane, attempt FROM cards WHERE run_id = ? AND status = 'held'")
    .all(runId) as Array<{ id: string; lane: string; attempt: number }>;
  if (!held.length) return hasPendingSelection(db, runId);
  return held.every(card => {
    const entry = db.getCardLogForRun(runId, card.id).at(-1);
    return entry?.kind === 'terminal' && entry.station === card.lane &&
      entry.attempt === card.attempt && entry.reason.startsWith('hitl::');
  });
}

/** Save the operator handoff with the decision, before touching the separate journal. */
export function stopRecovery(
  deps: Pick<ParkedResumeDeps, 'db' | 'alerts'>, run: ResumeTarget, source: string, claim: string | null,
  cause: 'limit' | 'refusal' | 'halt', detail: string,
): void {
  const state = deps.db.getStateDb();
  const reason = `Listener stopped trying to resume run '${run.runId}'. ${detail} ${manualResumeGrant(deps.db, run.runId)} Check the run before running ${resumeCommand(run.runId, run.flowPath)}`;
  state.transaction(() => {
    if (hasLiveDriver(deps.db, run.runId)) return;
    // The reply can arrive on either side of this transaction.
    if (cause === 'halt' &&
        state.query("SELECT 1 FROM runs WHERE run_id = ? AND halt_cause = 'hitl'").get(run.runId) &&
        waitingForSelection(deps.db, run.runId)) return;
    const changed = state.query(`
      UPDATE runs SET resume_stopped = 1, resume_claim = NULL,
        outcome = CASE WHEN outcome = 'parked' THEN 'halted' ELSE outcome END
      WHERE run_id = ? AND resume_claim IS ? AND resume_stopped = 0
        AND (? != 'limit' OR resume_attempts >= ?)
    `).run(run.runId, claim, cause, RESUME_LIMIT).changes;
    if (changed) {
      state.query('DELETE FROM pending_hitl_resumes WHERE run_id = ?').run(run.runId);
      if (source === PARKED_RESUME_SOURCE && cause !== 'limit') deps.db.markIngressFailed(run.eventId);
      state.query('INSERT OR REPLACE INTO resume_notices (run_id, source, event_id, flow_id, reason) VALUES (?, ?, ?, ?, ?)')
        .run(run.runId, source, run.eventId, run.flowId, reason);
    }
  }).immediate();
  flushResumeNotices(deps);
}

/** Replay a committed stop after a listener crash. Serialize dispatch across listeners. */
export function flushResumeNotices(deps: Pick<ParkedResumeDeps, 'db' | 'alerts'>): void {
  const state = deps.db.getStateDb();
  if (!state.query('SELECT 1 FROM resume_notices LIMIT 1').get()) return;
  state.transaction(() => {
    const notices = state.query(`
      SELECT run_id AS runId, source, event_id AS eventId, flow_id AS flowId, reason FROM resume_notices
    `).all() as Array<Pick<ResumeTarget, 'runId' | 'eventId' | 'flowId'> & { source: string; reason: string }>;
    for (const notice of notices) {
      reportResumeFailure(deps, notice, notice.source, notice.reason);
      state.query('DELETE FROM resume_notices WHERE run_id = ?').run(notice.runId);
    }
  }).immediate();
}

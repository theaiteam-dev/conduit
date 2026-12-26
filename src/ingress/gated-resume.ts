/**
 * Slot-gated `conduit resume` (the pre-public run-slot and HITL review; issue #7).
 *
 * A resume is a real process against the same serial model box as a launch, so
 * it draws from the listener's run-slot pool — but callers want different
 * behaviour when the pool is saturated:
 *
 *   - a HITL reply (runGatedHitlResume) BYPASSES the gate: a human's pick
 *     resumes work that was already admitted once, arrives at human latency,
 *     and queueing it behind a photo backlog reads as a broken reply loop.
 *   - a parked or interrupted resume must NOT bypass: a provider rate
 *     limit is exactly the moment a stampede of resumes is wrong, and nothing
 *     is waiting on the other end.
 *
 * All suppress a resume for a run whose resume is already in flight (the
 * double-driver failure mode — the run lease would reject the loser anyway,
 * so suppression only saves the doomed spawn).
 */
import type { ConduitDB } from '../persistence/db';
import type { RunSlots } from './run-slots';
import { leaseClaimFor, leaseClock } from '../run/run-lock';
import { claimIsLive, hasLiveDriver, RESUME_LIMIT } from '../run/interruption';

export function newResumeClaim(parked = false, selection = false, manual = false): string {
  const owner = leaseClaimFor(process.pid, Date.now());
  return JSON.stringify({ parked, selection, manual, holderPid: owner.pid, holderStartTime: owner.startTime, holderClock: leaseClock(), id: crypto.randomUUID() });
}

export function hasResumeReservation(db: ConduitDB, runId: string): boolean {
  const row = db.getStateDb().query('SELECT resume_claim FROM runs WHERE run_id = ?')
    .get(runId) as { resume_claim: string | null } | null;
  return claimIsLive(row?.resume_claim ?? null);
}

export function hasPendingSelection(db: ConduitDB, runId: string): boolean {
  return !!db.getStateDb().query(`
    SELECT 1 FROM pending_hitl_resumes p JOIN cards c ON c.run_id = p.run_id AND c.id = p.card_id
    WHERE p.run_id = ? AND c.lane = p.station AND c.attempt = p.attempt
      AND c.status = 'ready' AND c.release_at IS NULL LIMIT 1
  `).get(runId);
}

/** A park or queued selection reserves an attempt only until the child takes its lease. */
export function reserveResume(
  db: ConduitDB, runId: string, source: 'parked' | 'hitl' | 'subflow',
  selection?: { allowedFlows: ReadonlyMap<string, string>; flowPath: string },
  /** A person resumed the parent of this subflow child. */
  manual = false,
): { claim: string } | { reason: 'busy' | 'stopped' | 'unavailable' | 'consumed' | 'unbound' }
  | { reason: 'limit'; priorClaim: string | null; eventId: string; flowId: string } {
  const state = db.getStateDb();
  return state.transaction(() => {
    if (hasLiveDriver(db, runId) || hasResumeReservation(db, runId)) return { reason: 'busy' as const };
    const run = db.getRun(runId);
    if (!run || (source === 'parked' && (run.status !== 'halted' || run.outcome !== 'parked'))) return { reason: 'unavailable' as const };
    if (source === 'subflow' && (run.holder_pid == null || run.status === 'done' || run.outcome === 'parked' ||
        state.query("SELECT 1 FROM cards WHERE run_id = ? AND status = 'held'").get(runId))) {
      return { reason: 'unavailable' as const };
    }
    if (selection) {
      // A dead holder belongs to bounded interruption recovery. A clean
      // exit after the final poll leaves no holder and needs this queue.
      if (run.holder_pid != null) return { reason: 'busy' as const };
      const ready = hasPendingSelection(db, runId);
      const binding = state.query(`
        SELECT event_id, flow_id, flow_path FROM ingress_events WHERE run_id = ? AND flow_path IS NOT NULL
        ORDER BY received_at DESC, rowid DESC LIMIT 1
      `).get(runId) as { event_id: string; flow_id: string | null; flow_path: string } | null;
      if (!ready || run.status === 'done' || !binding?.flow_id || binding.flow_path !== selection.flowPath ||
          selection.allowedFlows.get(binding.flow_id) !== selection.flowPath) {
        state.query('DELETE FROM pending_hitl_resumes WHERE run_id = ?').run(runId);
        return { reason: !ready || run.status === 'done' ? 'consumed' as const : 'unbound' as const };
      }
      // Losing both processes before lease acquisition leaves the selection
      // queued. Bound repeated preflight deaths across listener restarts.
      const exhausted = state.query(`
        SELECT resume_claim FROM runs WHERE run_id = ? AND resume_stopped = 0 AND resume_attempts >= ?
      `).get(runId, RESUME_LIMIT) as { resume_claim: string | null } | null;
      if (exhausted) return { reason: 'limit' as const, priorClaim: exhausted.resume_claim,
        eventId: binding.event_id, flowId: binding.flow_id };
    }
    const parked = source === 'parked';
    const claim = newResumeClaim(parked, !!selection, manual);
    const changed = state.query(`
      UPDATE runs SET resume_claim = ?, resume_attempts = resume_attempts + ?
      WHERE run_id = ? AND resume_stopped = 0 AND resume_attempts < ?
        AND (? != 'hitl' OR halt_cause IS NOT 'budget')
    `).run(claim, Number(parked || !!selection), runId, RESUME_LIMIT, source).changes;
    if (!changed && selection) state.query('DELETE FROM pending_hitl_resumes WHERE run_id = ?').run(runId);
    return changed ? { claim } : { reason: 'stopped' as const };
  }).immediate();
}

export function releaseResume(db: ConduitDB, runId: string, claim: string): void {
  db.getStateDb().query('UPDATE runs SET resume_claim = NULL WHERE run_id = ? AND resume_claim = ?').run(runId, claim);
}

export function resumeInFlight(slots: RunSlots, runId: string): boolean {
  return ['hitl-resume', 'parked-resume', 'interrupted-resume'].some(source => slots.inFlight(`${source}:${runId}`));
}

export interface GatedResumeOptions {
  /** Slot registration id, e.g. `hitl-resume:<runId>`. */
  slotId: string;
  runId: string;
  /** ingress_log source for the suppression entry. */
  source: string;
  /** Run even when every slot is busy. */
  bypassWhenSaturated: boolean;
}

export type GatedResumeStart =
  /** The resume is running; `done` settles when it finishes and the slot (if any) is released. */
  | { outcome: 'ran'; done: Promise<void> }
  /** A resume for this run is already in flight — suppressed and logged. */
  | { outcome: 'duplicate' }
  /** No free slot and no bypass, or the gate is closed. Not started; a later sweep or the next start retries. */
  | { outcome: 'full' };

/**
 * Acquire (or bypass) a slot SYNCHRONOUSLY and start the resume. The
 * acquisition is reported immediately so a sweep can move on while the
 * resumed run executes; `done` is for callers that want to wait it out.
 */
export function startGatedResume(
  slots: RunSlots,
  db: ConduitDB,
  opts: GatedResumeOptions,
  resume: () => Promise<void>,
): GatedResumeStart {
  const acquisition = resumeInFlight(slots, opts.runId)
    ? 'duplicate'
    : slots.tryAcquire(opts.slotId, { bypass: opts.bypassWhenSaturated, runId: opts.runId });
  if (acquisition === 'duplicate') {
    db.appendIngressLog({
      source: opts.source,
      eventId: null,
      outcome: 'duplicate',
      reason: `a resume for run '${opts.runId}' is already in flight — suppressed`,
    });
    return { outcome: 'duplicate' };
  }
  // With the bypass this means the gate is closed: the listener is shutting
  // down. The selection stays queued and the next start resumes the run.
  if (acquisition === 'full') return { outcome: 'full' };

  // `resume()` is invoked inside the try, not just awaited: a closure that
  // throws SYNCHRONOUSLY never produces a promise, so a bare
  // `resume().finally(...)` would propagate past the release and strand the
  // slot for the process lifetime (run slots are never persisted or reaped).
  // The inline version this replaced used try/finally around `await resume()`,
  // which covered that; keep the guarantee rather than relying on both callers
  // happening to be `async`.
  let running: Promise<void>;
  try {
    running = resume();
  } catch (err) {
    slots.release(opts.slotId);
    throw err;
  }
  const done = running.finally(() => slots.release(opts.slotId));
  return { outcome: 'ran', done };
}

/**
 * Run a HITL-reply resume with OPPORTUNISTIC slot participation — a deliberate
 * decision from the pre-public run-slot and HITL review, not an accident of wiring:
 *
 *   - Slot free   → the resume claims it (`hitl-resume:<runId>`), so run-slot
 *     accounting stays honest in the common case.
 *   - Saturated   → the resume proceeds ANYWAY (bypass). Under saturation
 *     `max_concurrent_runs` can therefore be exceeded by in-flight resumes —
 *     bounded by the number of held runs. Keep the registration so sweeps
 *     and other replies still see a bypassed resume.
 *   - A resume for the SAME run already in flight → suppressed (logged as
 *     'duplicate').
 *   - Gate closed → not started. The listener is shutting down (issue #223);
 *     the selection is already in pending_hitl_resumes, which the next start
 *     reads.
 */
export async function runGatedHitlResume(
  slots: RunSlots,
  db: ConduitDB,
  runId: string,
  resume: () => Promise<void>,
): Promise<void> {
  const started = startGatedResume(
    slots,
    db,
    { slotId: `hitl-resume:${runId}`, runId, source: 'slack-hitl-reply', bypassWhenSaturated: true },
    resume,
  );
  if (started.outcome === 'ran') await started.done;
}

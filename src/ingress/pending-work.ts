/**
 * Will the listener still launch or resume this run? Built from the predicates
 * the listener itself decides with, so the answer cannot differ from what it
 * does. Used before a run's files are removed (issue #222).
 *
 * Whether an interrupted or parked run resumes is in `getRunState`, which the
 * caller reads as well.
 */
import type { ConduitDB } from '../persistence/db';
import { isFailedLaunch } from '../run/run-state';
import { hasPendingSelection, hasResumeReservation } from './gated-resume';
import { unseededLaunches } from './interrupted';
import { leftToResume } from './recovery';

export interface PendingWork {
  reason: 'queued' | 'pending_pass';
  detail: string;
}

/** `redriveCap` is the listener's `CONDUIT_REDRIVE_CAP`. */
export function pendingListenerWork(db: ConduitDB, runId: string, redriveCap: number): PendingWork | null {
  if (hasResumeReservation(db, runId)) return { reason: 'queued', detail: 'the listener is about to resume it' };
  if (hasPendingSelection(db, runId)) return { reason: 'queued', detail: 'a reply is waiting to resume it' };

  const events = db.getStateDb().query(`
    SELECT event_id FROM ingress_events
    WHERE run_id = ? AND spawn_state IN ('accepted', 'failed') AND spawn_attempts < ? ORDER BY received_at
  `).all(runId, redriveCap) as Array<{ event_id: string }>;
  const event = events.find(({ event_id }) => {
    const row = db.getIngressEvent(event_id);
    // Gone since the query above: the next look decides.
    return row === null || !leftToResume(db, row);
  });
  if (event !== undefined) return { reason: 'queued', detail: `event '${event.event_id}' is waiting to be launched` };

  if (isFailedLaunch(db, db.getRun(runId)) && unseededLaunches(db, runId).some((l) => l.spawn_attempts < redriveCap)) {
    return { reason: 'queued', detail: 'its launch failed and will be tried again' };
  }

  const pending = db.getKeyedRun(runId)?.pending_event_id;
  if (pending) return { reason: 'pending_pass', detail: `event '${pending}' is waiting to be its next pass` };
  return null;
}

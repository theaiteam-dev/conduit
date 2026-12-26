/**
 * Which cards of a run wait for a host lock (issue #230). The executor writes a
 * `<station>.host-lock-wait` journal span when a card starts to wait and a
 * `<station>.host-lock` span when it gets the lock. A card waits while it is
 * `ready` and the first is its latest of the two at this station and attempt.
 */
import type { ConduitDB } from '../persistence/db';

export const HOST_LOCK_WAIT_SPAN = 'host-lock-wait';
export const HOST_LOCK_SPAN = 'host-lock';

export interface HostLockWait {
  cardId: string;
  station: string;
  lock: string;
  /** Epoch seconds, the run clock. */
  since: number;
}

/** Meaningful only while a process drives the run: a killed driver leaves its last wait behind. */
export function hostLockWaits(db: ConduitDB, runId: string): HostLockWait[] {
  const ready = db
    .getStateDb()
    .prepare("SELECT id, lane, attempt FROM cards WHERE run_id = $r AND status = 'ready' ORDER BY id")
    .all({ $r: runId }) as Array<{ id: string; lane: string; attempt: number }>;
  return ready.flatMap(({ id, lane, attempt }) => {
    const names = [`${lane}.${HOST_LOCK_WAIT_SPAN}`, `${lane}.${HOST_LOCK_SPAN}`];
    const last = db.getJournalSpansForRun(runId, id).findLast((span) => span.attempt === attempt && names.includes(span.name));
    if (last === undefined || last.name !== names[0]) return [];
    return [{ cardId: id, station: lane, lock: String(last.attributes.host_lock), since: Number(last.attributes.since) }];
  });
}

export function formatHostLockWait(wait: HostLockWait): string {
  return `  card ${wait.cardId} waits for host lock '${wait.lock}' at station '${wait.station}' since ${new Date(wait.since * 1000).toISOString()}`;
}

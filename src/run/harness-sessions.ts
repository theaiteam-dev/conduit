/**
 * Keyed harness sessions in the state DB (issue #180).
 *
 * One `harness_sessions` row per (flow name, station, key) holds the id of
 * the session the key's last invocation ended in, and a lease that one
 * invocation holds for its whole length, so two cards with the same key
 * never use the session at once, whichever run or process they belong to.
 *
 * The lease follows the run lease (run-lock.ts): the holder is a pid and its
 * process start time, taken and released inside `BEGIN IMMEDIATE`, and a
 * holder that `isLeaseHolderAlive` says is gone is replaced. A live holder's
 * lease is never taken. The same pid re-takes its own lease, since one
 * process runs harness calls one at a time (a keyed station may not set
 * `overlap: true`).
 *
 * The session's files are not here: harness-session-store.ts keeps them on
 * disk, in the directory `harnessSessionDir` names for the same triple.
 */

import type { ConduitDB } from '../persistence/db';
import { withBusyRetry } from '../persistence/busy-retry';
import { isLeaseHolderAlive, leaseClaimFor, type LeaseLiveness } from './run-lock';

/** What these functions need of the database. `conduit backup` has only an open state DB, which it must not migrate. */
export type SessionDb = Pick<ConduitDB, 'getStateDb'>;

/** Which stored session: the flow's `flow:` name, the station id, and the resolved key parts as a JSON array. */
export interface HarnessSessionRef {
  flow: string;
  station: string;
  key: string;
}

/** The key parts as the `session_key` column and the store directory name hold them. */
export function harnessSessionKeyJson(parts: readonly string[]): string {
  return JSON.stringify(parts);
}

export interface StoredHarnessSession {
  sessionId: string | null;
  updatedAt: number | null;
  holderPid: number | null;
  holderStartTime: number | null;
}

interface Row {
  session_id: string | null;
  updated_at: number | null;
  holder_pid: number | null;
  holder_start_time: number | null;
  lease_acquired_at: number | null;
}

const WHERE = 'flow = $flow AND station = $station AND session_key = $key';
const params = (ref: HarnessSessionRef) => ({ $flow: ref.flow, $station: ref.station, $key: ref.key });

/** The stored row for `ref`, or null when the key has never been used. */
export function readHarnessSession(db: SessionDb, ref: HarnessSessionRef): StoredHarnessSession | null {
  const row = db
    .getStateDb()
    .prepare(`SELECT session_id, updated_at, holder_pid, holder_start_time, lease_acquired_at FROM harness_sessions WHERE ${WHERE}`)
    .get(params(ref)) as Row | null | undefined;
  if (row === null || row === undefined) return null;
  return {
    sessionId: row.session_id,
    updatedAt: row.updated_at,
    holderPid: row.holder_pid,
    holderStartTime: row.holder_start_time,
  };
}

export type AcquireHarnessSessionLeaseResult =
  | { acquired: true; sessionId: string | null }
  | { acquired: false; holderPid: number };

/**
 * Take the key's lease for `pid`, creating the row when the key is new, and
 * return the stored session id read in the same transaction. Refused only
 * while a different, live process holds it.
 */
export function acquireHarnessSessionLease(
  db: SessionDb,
  ref: HarnessSessionRef,
  pid: number,
  now: number,
  liveness: LeaseLiveness = {},
): AcquireHarnessSessionLeaseResult {
  const stateDb = db.getStateDb();
  const claim = leaseClaimFor(pid, now, liveness.processStartTime);
  return withBusyRetry(() =>
    stateDb
      .transaction((): AcquireHarnessSessionLeaseResult => {
        const row = stateDb
          .prepare(`SELECT session_id, holder_pid, holder_start_time FROM harness_sessions WHERE ${WHERE}`)
          .get(params(ref)) as Pick<Row, 'session_id' | 'holder_pid' | 'holder_start_time'> | null | undefined;
        if (
          row !== null && row !== undefined && row.holder_pid !== null && row.holder_pid !== pid &&
          isLeaseHolderAlive({ holderPid: row.holder_pid, holderStartTime: row.holder_start_time }, liveness)
        ) {
          return { acquired: false, holderPid: row.holder_pid };
        }
        stateDb
          .prepare(
            `INSERT INTO harness_sessions (flow, station, session_key, holder_pid, holder_start_time, lease_acquired_at)
             VALUES ($flow, $station, $key, $pid, $start, $now)
             ON CONFLICT (flow, station, session_key) DO UPDATE SET
               holder_pid = $pid, holder_start_time = $start, lease_acquired_at = $now`,
          )
          .run({ ...params(ref), $pid: claim.pid, $start: claim.startTime, $now: claim.acquiredAt });
        return { acquired: true, sessionId: row?.session_id ?? null };
      })
      .immediate(),
  );
}

/**
 * Release `pid`'s lease on the key. Never throws: it runs from a `finally`
 * after a billed call, and a lease left behind is reclaimed once its holder
 * is found gone. Returns false when the write failed.
 */
export function releaseHarnessSessionLease(db: SessionDb, ref: HarnessSessionRef, pid: number): boolean {
  try {
    withBusyRetry(() =>
      db
        .getStateDb()
        .prepare(
          `UPDATE harness_sessions SET holder_pid = NULL, holder_start_time = NULL, lease_acquired_at = NULL
           WHERE ${WHERE} AND holder_pid = $pid`,
        )
        .run({ ...params(ref), $pid: pid }),
    );
    return true;
  } catch {
    return false;
  }
}

/** Record the session the key's last invocation ended in. Creates the row when the key is new. */
export function recordHarnessSessionId(db: ConduitDB, ref: HarnessSessionRef, sessionId: string, now: number): void {
  withBusyRetry(() =>
    db
      .getStateDb()
      .prepare(
        `INSERT INTO harness_sessions (flow, station, session_key, session_id, updated_at)
         VALUES ($flow, $station, $key, $id, $now)
         ON CONFLICT (flow, station, session_key) DO UPDATE SET session_id = $id, updated_at = $now`,
      )
      .run({ ...params(ref), $id: sessionId, $now: now }),
  );
}

export type DropHarnessSessionResult =
  | { dropped: true; sessionId: string | null }
  | { dropped: false; reason: 'not_found' }
  | { dropped: false; reason: 'in_use'; holderPid: number };

/**
 * Forget the key's session, so its next invocation starts fresh. Refused
 * while a live process holds the lease, since that invocation would store its
 * session again when it ends. `removeFiles` removes the key's files and runs
 * inside the same write transaction as the check, also when no row exists, so
 * no other process can take the key's lease between the check and the removal.
 */
export function dropHarnessSession(
  db: ConduitDB,
  ref: HarnessSessionRef,
  liveness: LeaseLiveness = {},
  removeFiles?: () => void,
): DropHarnessSessionResult {
  const stateDb = db.getStateDb();
  return withBusyRetry(() =>
    stateDb
      .transaction((): DropHarnessSessionResult => {
        const row = stateDb
          .prepare(`SELECT session_id, holder_pid, holder_start_time FROM harness_sessions WHERE ${WHERE}`)
          .get(params(ref)) as Pick<Row, 'session_id' | 'holder_pid' | 'holder_start_time'> | null | undefined;
        if (row === null || row === undefined) {
          removeFiles?.();
          return { dropped: false, reason: 'not_found' };
        }
        if (
          row.holder_pid !== null &&
          isLeaseHolderAlive({ holderPid: row.holder_pid, holderStartTime: row.holder_start_time }, liveness)
        ) {
          return { dropped: false, reason: 'in_use', holderPid: row.holder_pid };
        }
        removeFiles?.();
        stateDb.prepare(`DELETE FROM harness_sessions WHERE ${WHERE}`).run(params(ref));
        return { dropped: true, sessionId: row.session_id };
      })
      .immediate(),
  );
}

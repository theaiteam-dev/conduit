/**
 * Graceful shutdown of the listener (issue #223): with `shutdown_grace_seconds`
 * above 0, the first SIGTERM or SIGINT closes the slot gate (launch-gate.ts) and
 * the listener waits here for the runs it started.
 */
import type { ConduitDB } from '../persistence/db';
import { subflowChildRunId } from '../run/run-cleanup';
import { hostLockWaits } from '../run/host-lock-waits';
import { getRunParkedRelease } from '../run/run-state';
import type { RunSlots } from './run-slots';

/** A run this listener started that has not exited. */
export interface LiveRun {
  runId: string;
  flow: string;
  /** Stations with a card at work now. Empty while the run starts or ends, or between stations. */
  stations: string[];
  /** Everything left in the run waits on a provider rate limit or a host lock, so ending it loses no work. */
  waiting: boolean;
}

type OpenCard = { id: string; status: string; lane: string; attempt: number; release_at: number | null };

/** The run a subflow station's card is waiting for: the latest attempt that was started. */
function subflowChild(db: ConduitDB, runId: string, card: OpenCard): string | null {
  let child: string | null = null;
  for (let attempt = card.attempt; ; attempt++) {
    const id = subflowChildRunId(db, runId, card.lane, attempt);
    if (db.getRun(id) === null) return child;
    child = id;
  }
}

/**
 * Did a card just become runnable? The executor marks a card that advanced
 * `waiting` until its next tick makes it `ready`, and leaves a fan-out parent
 * `awaiting_children` for a moment after its last child finishes. A poll can land
 * in between, while the only other card is behind a rate limit.
 */
function hasCardAboutToRun(db: ConduitDB, runId: string): boolean {
  return db.getStateDb().query(`
    SELECT 1 FROM cards c WHERE c.run_id = ? AND c.lane != 'done' AND (
      c.status = 'waiting' OR (c.status = 'awaiting_children' AND NOT EXISTS (
        SELECT 1 FROM cards k WHERE k.run_id = c.run_id AND k.parent_id = c.id AND k.lane != 'done')))
    LIMIT 1`).get(runId) !== null;
}

/**
 * Is every unfinished card behind a rate limit's `release_at` or waiting for a
 * host lock (issue #230), or dependent on one that is? A card at a subflow
 * station is `working` while its child run waits, so it is judged by that child,
 * and the executor starts no other card until the child ends. A run with no card
 * at work, no rate limit and no lock wait is starting, finishing or between
 * ticks, so it is not waiting. A held card is not counted as waiting: recovery
 * does not resume an interrupted run that has one.
 */
export function isOnlyWaiting(db: ConduitDB, runId: string, now: number): boolean {
  if (getRunParkedRelease(db, runId, now) !== null) return !hasCardAboutToRun(db, runId);
  const open = db.getStateDb()
    .query("SELECT id, status, lane, attempt, release_at FROM cards WHERE run_id = ? AND lane != 'done'")
    .all(runId) as OpenCard[];
  const working = open.filter((card) => card.status === 'working');
  const locked = new Set(hostLockWaits(db, runId).map((wait) => wait.cardId));
  if (working.length === 0 && (locked.size === 0 || hasCardAboutToRun(db, runId))) return false;
  return open.every((card) => {
    if (card.status === 'waiting' || card.status === 'awaiting_children') return true;
    if (locked.has(card.id)) return true;
    if (card.status === 'ready') return card.release_at !== null && card.release_at > now;
    if (card.status !== 'working') return false;
    const child = subflowChild(db, runId, card);
    return child !== null && isOnlyWaiting(db, child, now);
  });
}

/** `now` is in epoch seconds, the frame `release_at` is stamped in. */
export function listLiveRuns(db: ConduitDB, slots: RunSlots, now: number): LiveRun[] {
  return slots.held().map(({ slotId, runId }) => {
    // A slot without a run id belongs to a row recorded before run ids were stored.
    const run: LiveRun = { runId: runId ?? `(event ${slotId})`, flow: 'unknown', stations: [], waiting: false };
    if (runId === null) return run;
    try {
      const state = db.getStateDb();
      const event = state
        .query('SELECT flow_id FROM ingress_events WHERE run_id = ? AND flow_id IS NOT NULL ORDER BY received_at DESC, rowid DESC LIMIT 1')
        .get(runId) as { flow_id: string } | null;
      run.flow = event?.flow_id ?? db.getRun(runId)?.flow ?? run.flow;
      run.stations = (state
        .query("SELECT DISTINCT lane FROM cards WHERE run_id = ? AND status IN ('claimed', 'working', 'done_pending_ack') ORDER BY lane")
        .all(runId) as Array<{ lane: string }>).map((row) => row.lane);
      run.waiting = isOnlyWaiting(db, runId, now);
    } catch {
      // A read error must not end the wait. The run counts as working.
    }
    return run;
  });
}

function describe({ runId, flow, stations }: LiveRun): string {
  const at = stations.length === 0 ? 'no station running' : `station${stations.length > 1 ? 's' : ''} ${stations.join(', ')}`;
  return `run ${runId} (flow ${flow}, ${at})`;
}

export interface DrainOptions {
  graceSeconds: number;
  liveRuns(): LiveRun[];
  log(line: string): void;
  /** Settles on the second signal. */
  interrupted: Promise<void>;
  /** Monotonic milliseconds. Tests inject it with `sleep`. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const POLL_MS = 250;
const REPORT_MS = 60_000;

/**
 * Wait until no live run has work to lose. `drained`: only runs that wait on a
 * rate limit or a host lock, or none, are left. `timeout`: the grace is over.
 * `interrupted`: a second signal arrived.
 */
export async function drainRuns(options: DrainOptions): Promise<'drained' | 'timeout' | 'interrupted'> {
  const { graceSeconds, liveRuns, log, interrupted, now = () => performance.now(), sleep = Bun.sleep } = options;
  const start = now();
  const deadline = start + graceSeconds * 1000;
  let nextReport = start;
  for (;;) {
    const live = liveRuns();
    const working = live.filter((run) => !run.waiting);
    if (working.length === 0) {
      for (const run of live) {
        log(`conduit listen: not waiting for ${describe(run)}: it only waits on a rate limit or a host lock and resumes after the restart`);
      }
      return 'drained';
    }
    const at = now();
    if (at >= deadline) {
      log(`conduit listen: shutdown_grace_seconds (${graceSeconds}) is over, stopping ${live.length} live run(s). The next start resumes them:`);
      for (const run of live) log(`conduit listen:   ${describe(run)}`);
      return 'timeout';
    }
    if (at >= nextReport) {
      log(`conduit listen: waiting up to ${Math.ceil((deadline - at) / 1000)}s for ${working.length} live run(s):`);
      for (const run of working) log(`conduit listen:   ${describe(run)}`);
      nextReport += REPORT_MS;
    }
    const signalled = await Promise.race([
      interrupted.then(() => true),
      sleep(Math.min(POLL_MS, deadline - at)).then(() => false),
    ]);
    if (signalled) return 'interrupted';
  }
}

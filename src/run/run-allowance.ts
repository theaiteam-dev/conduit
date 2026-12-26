/**
 * What an automatic resume may still spend (issues #226 and #236).
 *
 * A run gets a token, a cost and a wall-clock allowance when it is launched
 * and again at each manual `conduit resume`. A resume the listener starts gets
 * no new allowance: it deducts what the current one has already used. Tokens
 * and cost used come from the journal. Time used comes from
 * `runs.driven_seconds`, which the driving process saves while it runs, so the
 * time between a driver's death and the resume is never in it.
 *
 * Tokens and cost are one budget over all passes of a run (run-passes.ts).
 * Wall clock is per pass, so seeding a pass resets `driven_seconds`.
 */
import type { ConduitDB } from '../persistence/db';
import { withBusyRetry } from '../persistence/busy-retry';
import type { FlowConfig } from '../types/kernel';
import { runCost } from './run-cost';
import { hasLaterPasses } from './run-passes';

/** How often a driver saves its time. A killed driver loses at most about this much. */
export const DRIVE_SAVE_SECONDS = 5;

const DEFAULT_WALL_CLOCK_MINUTES = 10;

/** The flow's `budgets.run.wall_clock_minutes` in seconds. */
export function runWallClockSeconds(flow: FlowConfig): number {
  return (flow.budgets?.run?.wall_clock_minutes ?? DEFAULT_WALL_CLOCK_MINUTES) * 60;
}

/** Seconds the run has been driven since its current wall-clock allowance began. */
export function drivenSeconds(db: ConduitDB, runId: string): number {
  const row = db.getStateDb().query('SELECT driven_seconds AS n FROM runs WHERE run_id = ?')
    .get(runId) as { n: number } | null;
  return row?.n ?? 0;
}

/** Budget tokens the run had spent when its current token allowance began. */
export function tokensBeforeAllowance(db: ConduitDB, runId: string): number {
  const row = db.getStateDb().query('SELECT tokens_before_allowance AS n FROM runs WHERE run_id = ?')
    .get(runId) as { n: number } | null;
  return row?.n ?? 0;
}

/** A manual resume of a single-pass run: only spend after this counts against its new allowance. */
export function startTokenAllowance(db: ConduitDB, runId: string, spentTokens: number): void {
  withBusyRetry(() => db.getStateDb()
    .query('UPDATE runs SET tokens_before_allowance = ? WHERE run_id = ?').run(spentTokens, runId));
}

/** Dollars the run's calls had reported when its current cost allowance began (issue #236). */
export function costBeforeAllowance(db: ConduitDB, runId: string): number {
  const row = db.getStateDb().query('SELECT cost_before_allowance AS n FROM runs WHERE run_id = ?')
    .get(runId) as { n: number } | null;
  return row?.n ?? 0;
}

/** As startTokenAllowance, for cost. A call with no reported cost adds nothing: `run status` counts those apart. */
export function startCostAllowance(db: ConduitDB, runId: string): void {
  const spent = runCost(db, runId).usd ?? 0;
  withBusyRetry(() => db.getStateDb()
    .query('UPDATE runs SET cost_before_allowance = ? WHERE run_id = ?').run(spent, runId));
}

/**
 * Save the time this process drives `runId`, every DRIVE_SAVE_SECONDS and once
 * more when the returned function is called. It also records when the run was
 * last active, which its retention is counted from (issue #222). The caller holds the run lease,
 * and a process that lost it writes nothing. A failed periodic save is made up
 * by the next one, since each writes the whole time so far.
 *
 * A SIGTERM saves too, because a listener that shuts down ends its runs with
 * one and the next start resumes them (issue #223). SIGINT and SIGHUP are left
 * alone: a shell can start a program with them ignored, and a handler would
 * undo that.
 */
export function trackDriveTime(
  db: ConduitDB,
  runId: string,
  now: () => number,
  onError: (err: unknown) => void,
  saveEveryMs = DRIVE_SAVE_SECONDS * 1000,
): () => void {
  const before = drivenSeconds(db, runId);
  const startedAt = now();
  // MAX: a clock set back must not return time already counted.
  const save = () => db.getStateDb().query(`
    UPDATE runs SET driven_seconds = MAX(driven_seconds, ?), last_active_at = ? WHERE run_id = ? AND holder_pid = ?
  `).run(before + now() - startedAt, Math.floor(now()), runId, process.pid);
  const trySave = () => {
    try { save(); } catch { /* The next save covers this one. */ }
  };
  const onTerm = () => {
    trySave();
    process.off('SIGTERM', onTerm);
    // Let the signal end the process, unless another listener has that job.
    if (process.listenerCount('SIGTERM') === 0) process.kill(process.pid, 'SIGTERM');
  };
  const timer = setInterval(trySave, saveEveryMs);
  timer.unref();
  process.on('SIGTERM', onTerm);
  return () => {
    clearInterval(timer);
    process.off('SIGTERM', onTerm);
    try { withBusyRetry(save); } catch (err) { onError(err); }
  };
}

/** What a manual `conduit resume` grants, for the listener's alert and `run status`. */
export function manualResumeGrant(db: ConduitDB, runId: string): string {
  return hasLaterPasses(db, runId)
    ? 'A manual resume grants a new wall-clock allowance. Tokens and cost stay shared by all passes of the run.'
    : 'A manual resume grants a new token, cost and wall-clock allowance.';
}

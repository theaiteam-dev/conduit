/**
 * Which run folders a flow's `retention` block removes, and one pass over them
 * (issue #222, SPEC §5A). A flow without the block is never looked at.
 *
 * A folder is removed only when every rule says so. A state that cannot be
 * read, or that this code does not know, keeps the run. The rules are checked
 * twice: once to choose, before `confirm` runs, and again in the write
 * transaction that takes the leases (src/run/run-cleanup.ts).
 *
 * A subflow child works in its parent's folder and has none of its own. So the
 * folder is judged by every run that uses it: while any of them is live, held,
 * parked, queued or waiting to resume, the folder stays, and its age is counted
 * from the last activity of all of them.
 *
 * A later change in the folder is activity too. Apps write marker files into
 * finished run folders, and a database restored from a backup does not know
 * what a later pass wrote there.
 */
import { dirname, join, resolve } from 'node:path';
import type { ConduitDB, RunRecord } from '../persistence/db';
import { withBusyRetry } from '../persistence/busy-retry';
import type { FlowConfig, FlowRetention, Status } from '../types/kernel';
import { pendingListenerWork } from '../ingress/pending-work';
import { settingsEnv } from '../flow/settings';
import type { Containment } from '../worker/cgroup-containment';
import { runDeterministic } from '../worker/deterministic';
import { beginRunCleanup, cleanedElsewhere, filesNewerThan, finishRunCleanup, getRunCleanup, isRunCleaned, realPathOf, RunInUseError, undoRunCleanup } from './run-cleanup';
import { cleanRunFolder, emptyReport, listRunFolders, openRunFolder, RUNS_DIR, type FolderReport, type LinkedFile } from './run-folder';
import { deadDriverIsClear } from './interruption';
import { isLeaseHolderAlive, leaseClaimFor, leaseClock, peekRunLeaseHolder } from './run-lock';
import { readRunSettings } from './run-settings';
import { getRunState } from './run-state';
import { safeErrorText } from './stop-cause';

const DAY_SECONDS = 86_400;
/** `confirm` exits with this for "not yet". */
export const CONFIRM_NOT_YET = 10;
const MAX_CONFIRM_STDOUT_BYTES = 1024 * 1024;
/** After this many `confirm` failures in a row the pass stops asking, so a broken command cannot hold it for hours. */
const MAX_CONFIRM_FAILURES = 10;
/** The clock of the file system may be ahead of the engine's by this much. */
const CLOCK_SLACK_SECONDS = 60;
/** More blocked runs than this, with nothing removed, is worth an alert. */
const BLOCKED_ALERT_THRESHOLD = 10;

export type RetentionKind = 'completed' | 'failed';

export type KeepReason =
  | 'live_process'
  | 'held'
  | 'parked'
  | 'queued'
  | 'pending_pass'
  | 'waiting_for_resume'
  | 'within_limit'
  | 'confirm_not_yet'
  | 'confirm_failed'
  | 'unknown_state'
  | 'folder_refused'
  | 'folder_newer'
  | 'nothing_to_remove'
  | 'not_removable'
  | 'changed';

/** Reasons that are the rules working as written, not something in the way of a run past its limit. */
const NOT_BLOCKED: ReadonlySet<KeepReason> = new Set<KeepReason>(['within_limit', 'nothing_to_remove']);

export interface Keep {
  reason: KeepReason;
  detail: string;
}

export interface RemovedRun {
  runId: string;
  kind: RetentionKind;
  lastActiveAt: number;
  report: FolderReport;
}

export interface KeptRun extends Keep {
  runId: string;
  lastActiveAt: number;
  pastLimit: boolean;
}

export interface PruneResult {
  dryRun: boolean;
  /** Removed, or on a dry run what would be. */
  removed: RemovedRun[];
  kept: KeptRun[];
  /** Folders that belong to no recorded run. They are left alone. */
  unknownFolders: string[];
  /** Size of the flow's run folders. Null when the flow sets no `max_size_gb`, since measuring reads every folder. */
  sizeBefore: number | null;
  sizeAfter: number | null;
  maxSizeBytes: number | null;
  /** What to tell the flow's alert channel, or null. */
  alert: string | null;
}

export type ConfirmVerdict = { verdict: 'yes' } | { verdict: 'not_yet' } | { verdict: 'failed'; detail: string };

export interface ConfirmInput {
  run_id: string;
  event_id: string | null;
  outcome: RetentionKind;
}

type Confirm = (
  confirm: NonNullable<FlowRetention['confirm']>, input: ConfirmInput, cwd: string, env: Record<string, string>, signal?: AbortSignal,
) => Promise<ConfirmVerdict>;

export interface RetentionDeps {
  db: ConduitDB;
  /** Epoch seconds. */
  now: () => number;
  /** The listener's CONDUIT_REDRIVE_CAP: a failed event under it will be launched again. */
  redriveCap: number;
  /** This process's station cgroup (`cgroupIdentity`), or null. */
  cgroup: string | null;
  /** Test seams. */
  confirm?: Confirm;
  clean?: typeof cleanRunFolder;
  /** Ends the pass: kills a running `confirm`, and starts no other cleanup. */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// One run's state
// ---------------------------------------------------------------------------

const CARD_STATUSES: ReadonlySet<string> = new Set<Status>([
  'waiting', 'ready', 'claimed', 'working', 'done_pending_ack', 'interrupted', 'held', 'awaiting_children', 'complete', 'scrapped',
]);
const RUN_STATUSES: ReadonlySet<string> = new Set(['running', 'done', 'halted']);
const RUN_OUTCOMES: ReadonlySet<string | null> = new Set([null, 'complete', 'halted', 'parked']);

type RunVerdict = { kind: RetentionKind } | { keep: Keep };

const keep = (reason: KeepReason, detail: string): { keep: Keep } => ({ keep: { reason, detail } });

/** Has this run ended for good, and how? Every other answer keeps it. */
function judgeRun(deps: RetentionDeps, run: RunRecord): RunVerdict {
  const { db } = deps;
  const runId = run.run_id;
  const state = db.getStateDb();

  const holder = peekRunLeaseHolder(db, runId);
  if (holder !== null && isLeaseHolderAlive(holder)) return keep('live_process', `process ${holder.holderPid} holds its lease`);
  const workers = state.query('SELECT pid AS holderPid, pid_start_time AS holderStartTime FROM active_workers WHERE run_id = ? AND pid IS NOT NULL')
    .all(runId) as Array<{ holderPid: number; holderStartTime: number | null }>;
  const worker = workers.find((w) => isLeaseHolderAlive(w));
  if (worker !== undefined) return keep('live_process', `worker process ${worker.holderPid} is still running`);

  if (!RUN_STATUSES.has(run.status) || !RUN_OUTCOMES.has(run.outcome)) {
    return keep('unknown_state', `its recorded status is '${run.status}' with outcome '${run.outcome}'`);
  }
  const cards = state.query('SELECT id, lane, status FROM cards WHERE run_id = ?').all(runId) as Array<{ id: string; lane: string; status: string }>;
  const strange = cards.find((c) => !CARD_STATUSES.has(c.status));
  if (strange !== undefined) return keep('unknown_state', `card '${strange.id}' has the unknown status '${strange.status}'`);
  const held = cards.find((c) => c.status === 'held' || c.lane === 'hold');
  if (held !== undefined) return keep('held', `card '${held.id}' waits for a person`);

  const pending = pendingListenerWork(db, runId, deps.redriveCap);
  if (pending !== null) return keep(pending.reason, pending.detail);

  const current = getRunState(db, runId, deps.now());
  if (current.status === 'parked' || run.outcome === 'parked') return keep('parked', 'it waits for a provider rate limit to clear');
  if (current.status === 'halted' && current.recovery === 'pending') return keep('waiting_for_resume', 'the listener will resume it');
  // Its last command can outlive a driver that died, and still write to the folder.
  if (!deadDriverIsClear(state, runId, deps.cgroup)) {
    return keep('live_process', `its driver (pid ${holder?.holderPid}) died, and a command it started may still be running`);
  }
  switch (current.status) {
    case 'halted':
    case 'launch_failed':
      if (run.status !== 'done') return { kind: 'failed' };
      break;
    case 'terminal':
      if (run.status === 'done' && run.outcome === 'complete') return { kind: 'completed' };
      // 'running' here: the driver died after the last card and before it recorded how the run ended.
      if (run.status === 'halted' || (run.status === 'running' && holder !== null)) return { kind: 'failed' };
  }
  return keep('unknown_state', `it is recorded as '${run.status}', and no process drives it`);
}

/** Epoch seconds. */
function lastActivity(db: ConduitDB, runId: string): number {
  const run = db.getStateDb().query(`
    SELECT MAX(created_at, COALESCE(last_active_at, 0), COALESCE(lease_acquired_at, 0),
      COALESCE((SELECT MAX(received_at) FROM ingress_events e WHERE e.run_id = r.run_id), 0) / 1000) AS at
    FROM runs r WHERE run_id = ?
  `).get(runId) as { at: number };
  return Math.max(run.at, db.getHarnessTimingsForRun(runId).lastSpanAt ?? 0);
}

// ---------------------------------------------------------------------------
// One folder's state
// ---------------------------------------------------------------------------

interface FolderVerdict {
  verdict: RunVerdict;
  /** How the run counts for the limits: a run that has not ended counts as failed. */
  limitKind: RetentionKind;
  /** The last activity in the databases. */
  recordedAt: number;
  /** Every run that worked in the folder and has not been cleaned already. */
  runs: string[];
}

/** The runs that work in each run folder or in something inside it, by the folder's name. */
type RunsByFolder = ReadonlyMap<string, string[]>;

/** Reads every path again, because a recorded path that is a link can lead elsewhere later in the same pass. */
function readRunsByFolder(db: ConduitDB, projectRoot: string): RunsByFolder {
  const real = new Map<string, string>();
  const byFolder = new Map<string, string[]>();
  const runsDir = realPathOf(join(projectRoot, ...RUNS_DIR));
  if (runsDir === null) return byFolder;
  const rows = db.getStateDb().query(`
    SELECT run_id AS runId, project_root AS root FROM runs r
    WHERE project_root IS NOT NULL AND NOT EXISTS (SELECT 1 FROM run_cleanups c WHERE c.run_id = r.run_id)
  `).all() as Array<{ runId: string; root: string }>;
  for (const { runId, root } of rows) {
    const path = real.get(root) ?? realPathOf(root);
    if (path === null) continue;
    real.set(root, path);
    if (!path.startsWith(`${runsDir}/`)) continue;
    const name = path.slice(runsDir.length + 1).split('/', 1)[0]!;
    const runs = byFolder.get(name);
    if (runs === undefined) byFolder.set(name, [runId]);
    else runs.push(runId);
  }
  return byFolder;
}

const recordedKind = (run: RunRecord): RetentionKind => (run.status === 'done' && run.outcome === 'complete' ? 'completed' : 'failed');

/** Judge the folder named after `run` by the run itself and every other run in it: its subflow children. */
function judgeFolder(deps: RetentionDeps, run: RunRecord, byFolder: RunsByFolder): FolderVerdict {
  const { db } = deps;
  const others = (byFolder.get(run.run_id) ?? []).filter((id) => id !== run.run_id).flatMap((id) => db.getRun(id) ?? []);
  let verdict: RunVerdict;
  let limitKind = recordedKind(run);
  try {
    verdict = judgeRun(deps, run);
    if ('kind' in verdict) {
      limitKind = verdict.kind;
      for (const other of others) {
        const child = judgeRun(deps, other);
        if ('kind' in child) continue;
        verdict = keep(child.keep.reason, `run '${other.run_id}' works in its folder: ${child.keep.detail}`);
        break;
      }
    }
  } catch (err) {
    verdict = keep('unknown_state', `its state could not be read (${safeErrorText(err)})`);
  }
  const runs = [run.run_id, ...others.map((o) => o.run_id)];
  return { verdict, limitKind, runs, recordedAt: Math.max(...runs.map((id) => lastActivity(db, id))) };
}

/** A modification time in the future says nothing about the folder's age. */
function changedInTheFuture(plan: FolderReport, now: number): Keep | null {
  if (plan.newestEntryMs / 1000 <= now + CLOCK_SLACK_SECONDS) return null;
  return { reason: 'folder_newer', detail: `something in it has the modification time ${new Date(plan.newestEntryMs).toISOString()}, which is in the future` };
}

// ---------------------------------------------------------------------------
// confirm
// ---------------------------------------------------------------------------

function confirmInput(db: ConduitDB, runId: string, outcome: RetentionKind): ConfirmInput {
  const event = db.getStateDb().query('SELECT event_id FROM ingress_events WHERE run_id = ? ORDER BY received_at DESC, event_id DESC LIMIT 1')
    .get(runId) as { event_id: string } | null;
  return { run_id: runId, event_id: event?.event_id ?? null, outcome };
}

/** A dry run passes `containment`, because looking for the cgroup kills what a dead engine left running. */
const runConfirm = (containment?: Containment): Confirm => async (confirm, input, cwd, env, signal) => {
  try {
    const result = await runDeterministic(
      { command: confirm.command, args: confirm.args },
      { allowlist: [confirm.command], cwd, env, stdin: JSON.stringify(input), maxStdoutBytes: MAX_CONFIRM_STDOUT_BYTES, timeoutMs: confirm.timeoutSeconds * 1000, ...(signal !== undefined && { signal }), ...(containment !== undefined && { containment }) },
    );
    if (result.timedOut === true) return { verdict: 'failed', detail: `it did not finish in ${confirm.timeoutSeconds} seconds` };
    if (result.stdoutTooLong === true) return { verdict: 'failed', detail: 'it printed more than 1 MiB to stdout' };
    if (result.exitCode === 0) return { verdict: 'yes' };
    if (result.exitCode === CONFIRM_NOT_YET) return { verdict: 'not_yet' };
    const said = result.stderr.trim().split('\n').at(-1)!;
    return { verdict: 'failed', detail: `it exited with ${result.exitCode}${said === '' ? '' : `: ${safeErrorText(said)}`}` };
  } catch (err) {
    return { verdict: 'failed', detail: `it could not run: ${safeErrorText(err)}` };
  }
};

// ---------------------------------------------------------------------------
// One pass
// ---------------------------------------------------------------------------

/** The folder that holds `.conduit/runs` for this flow. */
export function retentionProjectRoot(flow: FlowConfig, flowPath: string): string {
  return flow.project_root ?? dirname(flowPath);
}

interface Candidate extends FolderVerdict {
  run: RunRecord;
  path: string;
  /** Epoch seconds: the newest of `recordedAt` and what changed in the folder. */
  lastActiveAt: number;
  /** What a removal would do, from a walk that changes nothing. */
  plan: FolderReport;
}

/**
 * Disk use of the flow's run folders. A file with hard links in several of them
 * counts once, and is freed when its last link goes.
 */
class DiskUse {
  total = 0;
  unread = 0;
  /** By inode. */
  private readonly linksLeft = new Map<string, number>();

  add(report: FolderReport): void {
    this.total += report.totalBytes;
    this.unread += report.unread;
    for (const [id, file] of report.linked) {
      if (this.linksLeft.has(id)) this.total -= file.bytes;
      else this.linksLeft.set(id, file.links);
    }
  }

  private left(id: string, file: LinkedFile): number {
    return this.linksLeft.get(id) ?? file.links;
  }

  /** What a removal frees, given what went before it. A plan made earlier does not know that. */
  freedBy(report: FolderReport): number {
    let freed = report.freedBytes;
    for (const [id, file] of report.linked) {
      if (file.gone > 0 && file.gone < file.links && file.gone >= this.left(id, file)) freed += file.bytes;
    }
    return freed;
  }

  remove(report: FolderReport): number {
    const freed = this.freedBy(report);
    for (const [id, file] of report.linked) this.linksLeft.set(id, this.left(id, file) - file.gone);
    this.total -= freed;
    return freed;
  }

  /** Does the folder hold a file whose links left are all in folders that can go? `evictable` counts those links by inode. */
  sharesOnlyWith(report: FolderReport, evictable: ReadonlyMap<string, number>): boolean {
    return [...report.linked].some(([id, file]) => file.gone > 0 && (evictable.get(id) ?? 0) >= this.left(id, file));
  }
}

function countLinks(counts: Map<string, number>, report: FolderReport, sign: 1 | -1): void {
  for (const [id, file] of report.linked) counts.set(id, (counts.get(id) ?? 0) + sign * file.gone);
}

/**
 * Remove what the flow's `retention` block allows. The caller holds the flow's
 * prune lock, except for a dry run, which writes nothing.
 */
export async function pruneRunFolders(
  deps: RetentionDeps, flow: FlowConfig, flowPath: string, dryRun: boolean,
): Promise<PruneResult> {
  const { db } = deps;
  const rules = flow.retention;
  if (rules === undefined) throw new Error('the flow has no retention block');
  const projectRoot = retentionProjectRoot(flow, resolve(flowPath));
  const result: PruneResult = {
    dryRun, removed: [], kept: [], unknownFolders: [], sizeBefore: null, sizeAfter: null, maxSizeBytes: rules.maxSizeBytes ?? null, alert: null,
  };
  const measured = rules.maxSizeBytes !== undefined;
  const disk = new DiskUse();
  const byFolder = readRunsByFolder(db, projectRoot);
  const limitDays = (kind: RetentionKind): number | undefined => (kind === 'completed' ? rules.completedDays : rules.failedDays);
  const isPastLimit = (kind: RetentionKind, lastActiveAt: number): boolean => {
    const days = limitDays(kind);
    return days !== undefined && deps.now() - lastActiveAt >= days * DAY_SECONDS;
  };
  const keepRun = (c: Pick<Candidate, 'run' | 'lastActiveAt'>, why: Keep, pastLimit: boolean): void => {
    result.kept.push({ runId: c.run.run_id, lastActiveAt: c.lastActiveAt, pastLimit, ...why });
  };

  const runs = db.getStateDb().query('SELECT run_id FROM runs WHERE flow = ? ORDER BY created_at, run_id').all(resolve(flowPath)) as Array<{ run_id: string }>;
  const due: Candidate[] = [];
  const early: Candidate[] = [];
  const unfinished: Array<Pick<Candidate, 'run' | 'lastActiveAt'> & { left: FolderReport }> = [];

  for (const { run_id } of runs) {
    const run = db.getRun(run_id);
    if (run === null) continue;
    const opened = openRunFolder(projectRoot, run_id);
    const cleanup = getRunCleanup(db, run_id);
    if (opened.status === 'missing') {
      // A process died after the last file went and before it recorded that.
      if (cleanup !== null && cleanup.finishedAt === null) {
        deps.signal?.throwIfAborted();
        if (dryRun) {
          const elsewhere = cleanedElsewhere(db, projectRoot, run_id, opened);
          if (elsewhere !== null) {
            const report = { ...emptyReport(), left: { count: 1, samples: [elsewhere] } };
            settle(result, { run, lastActiveAt: lastActivity(db, run_id) }, recordedKind(run), report, true);
          }
          continue;
        }
        const report = finishIfFree(deps, projectRoot, run_id);
        if (!('reason' in report) && report.left.count > 0) settle(result, { run, lastActiveAt: lastActivity(db, run_id) }, recordedKind(run), report, false);
      }
      continue;
    }
    if (opened.status === 'refused') {
      const { limitKind, recordedAt } = judgeFolder(deps, run, byFolder);
      keepRun({ run, lastActiveAt: recordedAt }, { reason: 'folder_refused', detail: opened.reason }, cleanup === null && isPastLimit(limitKind, recordedAt));
      continue;
    }
    const { folder } = opened;
    try {
      const recorded = run.project_root === null ? null : realPathOf(run.project_root);
      const elsewhere: Keep = { reason: 'folder_refused', detail: `the run is recorded with the project root '${run.project_root}'` };
      if (cleanup !== null) {
        if (cleanup.finishedAt !== null && !measured) continue;
        // Cleaned before. What is left is what `keep` matches, or a removal that did not finish.
        const left = (deps.clean ?? cleanRunFolder)(folder, cleanup.keep, true);
        disk.add(left);
        if (cleanup.finishedAt !== null) continue;
        const lastActiveAt = lastActivity(db, run_id);
        const newer = filesNewerThan(cleanup.startedAt, left);
        if (recorded !== folder.path) keepRun({ run, lastActiveAt }, elsewhere, true);
        else if (newer !== null) keepRun({ run, lastActiveAt }, { reason: 'folder_newer', detail: newer }, true);
        else unfinished.push({ run, lastActiveAt, left });
        continue;
      }

      const judged = judgeFolder(deps, run, byFolder);
      const plan = (deps.clean ?? cleanRunFolder)(folder, rules.keep, true);
      disk.add(plan);
      const future = changedInTheFuture(plan, deps.now());
      const lastActiveAt = future === null ? Math.max(judged.recordedAt, Math.floor(plan.newestEntryMs / 1000)) : judged.recordedAt;
      const candidate: Candidate = { ...judged, run, path: folder.path, lastActiveAt, plan };
      const pastLimit = isPastLimit(judged.limitKind, lastActiveAt);
      if (recorded !== folder.path) {
        keepRun(candidate, elsewhere, pastLimit);
      } else if ('keep' in judged.verdict) {
        keepRun(candidate, judged.verdict.keep, pastLimit);
      } else if (future !== null) {
        keepRun(candidate, future, pastLimit);
      } else if (plan.removedFiles === 0 && !plan.gone && plan.left.count === 0) {
        keepRun(candidate, { reason: 'nothing_to_remove', detail: 'every file matches a keep pattern' }, pastLimit);
      } else {
        (pastLimit ? due : early).push(candidate);
      }
    } finally {
      folder.close();
    }
  }

  // Nothing is removed before every folder is measured: a removal lowers the link counts the others report.
  if (measured) result.sizeBefore = disk.total;

  for (const { run, lastActiveAt, left } of unfinished) {
    deps.signal?.throwIfAborted();
    const report = dryRun ? left : finishIfFree(deps, projectRoot, run.run_id);
    if ('reason' in report) keepRun({ run, lastActiveAt }, report, true);
    else settle(result, { run, lastActiveAt }, recordedKind(run), { ...report, freedBytes: disk.remove(report) }, dryRun);
  }

  const oldestFirst = (a: Candidate, b: Candidate): number => a.lastActiveAt - b.lastActiveAt;
  let confirmFailures = 0;
  const remove = async (c: Candidate, pastLimit: boolean): Promise<void> => {
    deps.signal?.throwIfAborted();
    const kind = c.limitKind;
    if (rules.confirm !== undefined) {
      if (confirmFailures >= MAX_CONFIRM_FAILURES) {
        return keepRun(c, { reason: 'confirm_failed', detail: `not asked: confirm failed for ${MAX_CONFIRM_FAILURES} runs in a row` }, pastLimit);
      }
      const answer = await (deps.confirm ?? runConfirm(dryRun ? { mechanism: 'process-group', reason: 'a dry run changes nothing' } : undefined))(
        rules.confirm, confirmInput(db, c.run.run_id, kind), c.path,
        // `git status` would write to the index, and that would count as a change in the folder.
        { ...settingsEnv(readRunSettings(db.getStateDb(), c.run.run_id) ?? []), GIT_OPTIONAL_LOCKS: '0' }, deps.signal,
      );
      deps.signal?.throwIfAborted();
      confirmFailures = answer.verdict === 'failed' ? confirmFailures + 1 : 0;
      if (answer.verdict === 'not_yet') return keepRun(c, { reason: 'confirm_not_yet', detail: 'confirm answered not yet' }, pastLimit);
      if (answer.verdict === 'failed') return keepRun(c, { reason: 'confirm_failed', detail: `confirm failed: ${answer.detail}` }, pastLimit);
    }
    if (dryRun) return settle(result, c, kind, { ...c.plan, freedBytes: disk.remove(c.plan) }, true);

    const { run_id } = c.run;
    const begun = beginRunCleanup<Keep>(deps, run_id, rules.keep, () => {
      const run = db.getRun(run_id);
      if (run === null || isRunCleaned(db, run_id)) return { refused: { reason: 'changed', detail: 'it changed during this pass' } };
      const again = judgeFolder(deps, run, readRunsByFolder(db, projectRoot));
      if ('keep' in again.verdict) return { refused: again.verdict.keep };
      if (again.limitKind !== kind || again.recordedAt !== c.recordedAt) return { refused: { reason: 'changed', detail: 'it was active during this pass' } };
      return { runs: again.runs };
    });
    if ('refused' in begun) return keepRun(c, begun.refused, pastLimit);
    const report = finishRunCleanup(deps, projectRoot, run_id, { plannedNewestMs: c.plan.newestEntryMs, ...(deps.clean !== undefined && { clean: deps.clean }) });
    if (report.removedFiles === 0 && report.left.count > 0) undoRunCleanup(db, run_id);
    if (report.changed !== undefined) return keepRun(c, { reason: 'changed', detail: report.changed }, pastLimit);
    settle(result, c, kind, { ...report, freedBytes: disk.remove(report) }, false);
  };

  for (const c of due.sort(oldestFirst)) await remove(c, true);
  // Over the limit, completed runs go before their age limit. Failed ones never do.
  const evictable = new Map<string, number>();
  for (const c of early) if (c.limitKind === 'completed') countLinks(evictable, c.plan, 1);
  for (const c of early.sort(oldestFirst)) {
    const useful = c.limitKind === 'completed' && (disk.freedBy(c.plan) > 0 || disk.sharesOnlyWith(c.plan, evictable));
    if (c.limitKind === 'completed') countLinks(evictable, c.plan, -1);
    if (measured && disk.total > rules.maxSizeBytes! && useful) await remove(c, false);
    else keepRun(c, { reason: 'within_limit', detail: describeLimit(c.limitKind, limitDays(c.limitKind)) }, false);
  }

  result.unknownFolders = listRunFolders(projectRoot).filter((name) => db.getRun(name) === null);
  if (measured) result.sizeAfter = disk.total;
  result.kept.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
  result.alert = alertText(result, measured ? disk.unread : 0);
  return result;
}

function describeLimit(kind: RetentionKind, days: number | undefined): string {
  return days === undefined ? `the flow sets no ${kind}_days` : `${kind}_days is ${days}`;
}

/** Finish an earlier process's cleanup, unless another live process has one of the runs. */
function finishIfFree(deps: RetentionDeps, projectRoot: string, runId: string): FolderReport | Keep {
  try {
    return finishRunCleanup(deps, projectRoot, runId, { ...(deps.clean !== undefined && { clean: deps.clean }) });
  } catch (err) {
    if (!(err instanceof RunInUseError)) throw err;
    return { reason: 'live_process', detail: err.message };
  }
}

/** File one cleanup's result: files that could not go keep the run on the list. */
function settle(
  result: PruneResult, c: Pick<Candidate, 'run' | 'lastActiveAt'>, kind: RetentionKind, report: FolderReport, dryRun: boolean,
): void {
  const { run, lastActiveAt } = c;
  if (report.left.count > 0) {
    const { count, samples } = report.left;
    result.kept.push({
      runId: run.run_id, lastActiveAt, pastLimit: true, reason: 'not_removable',
      detail: `${count} entr${count === 1 ? 'y' : 'ies'} ${dryRun ? 'cannot' : 'could not'} be removed: ${samples.join(', ')}${count > samples.length ? ', ...' : ''}`,
    });
  }
  if (report.removedFiles > 0 || report.gone) result.removed.push({ runId: run.run_id, kind, lastActiveAt, report });
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1e9).toFixed(bytes < 1e8 ? 3 : 1)} GB`;
}

function alertText(result: PruneResult, unread: number): string | null {
  const blocked = result.kept.filter((k) => k.pastLimit && !NOT_BLOCKED.has(k.reason));
  const problems: string[] = [];
  if (result.removed.length === 0 && blocked.length > BLOCKED_ALERT_THRESHOLD) {
    problems.push(`${blocked.length} runs are past their retention limit and none could be removed`);
  }
  if (result.sizeAfter !== null && result.maxSizeBytes !== null && result.sizeAfter > result.maxSizeBytes) {
    problems.push(`run folders still use ${gigabytes(result.sizeAfter)}, over max_size_gb (${gigabytes(result.maxSizeBytes)})`);
  }
  if (unread > 0) problems.push(`max_size_gb cannot be checked fully: ${unread} director${unread === 1 ? 'y' : 'ies'} in the run folders could not be read`);
  if (problems.length === 0) return null;
  const first = blocked[0] ?? result.kept[0];
  return `${problems.join('. ')}.${first === undefined ? '' : ` First kept run: '${first.runId}' (${first.reason}: ${first.detail}).`}`;
}

// ---------------------------------------------------------------------------
// One pass at a time, once a day
// ---------------------------------------------------------------------------

/** Take the flow's prune lock. Returns the pid of the live process that has it, or null when it is ours. */
export function takePruneLock(db: ConduitDB, flowPath: string, now: number): number | null {
  const state = db.getStateDb();
  const claim = leaseClaimFor(process.pid, now);
  return withBusyRetry(() => state.transaction(() => {
    const row = state.query(`SELECT holder_pid AS holderPid, holder_start_time AS holderStartTime, holder_clock AS holderClock
      FROM retention_passes WHERE flow = ?`).get(flowPath) as { holderPid: number | null; holderStartTime: number | null; holderClock: string | null } | null;
    if (row !== null && row.holderPid !== null && row.holderPid !== process.pid && isLeaseHolderAlive({ ...row, holderPid: row.holderPid })) return row.holderPid;
    state.query(`INSERT INTO retention_passes (flow, holder_pid, holder_start_time, holder_clock) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(flow) DO UPDATE SET holder_pid = ?2, holder_start_time = ?3, holder_clock = ?4`)
      .run(flowPath, claim.pid, claim.startTime, leaseClock());
    return null;
  }).immediate());
}

export function releasePruneLock(db: ConduitDB, flowPath: string): void {
  withBusyRetry(() => db.getStateDb().query(`
    UPDATE retention_passes SET holder_pid = NULL, holder_start_time = NULL, holder_clock = NULL WHERE flow = ? AND holder_pid = ?
  `).run(flowPath, process.pid));
}

/** Is the listener's daily pass over this flow due? Answers yes once a day, across restarts. */
export function claimDailyPass(db: ConduitDB, flowPath: string, now: number): boolean {
  // A time in the future is from a clock that was set back since.
  return withBusyRetry(() => db.getStateDb().query(`
    INSERT INTO retention_passes (flow, last_pass_at) VALUES (?1, ?2)
    ON CONFLICT(flow) DO UPDATE SET last_pass_at = ?2
      WHERE last_pass_at IS NULL OR last_pass_at <= ?2 - ${DAY_SECONDS} OR last_pass_at > ?2
  `).run(flowPath, now)).changes > 0;
}

/** The listener stopped before the pass ended, so the next start runs it again. */
export function forgetDailyPass(db: ConduitDB, flowPath: string): void {
  withBusyRetry(() => db.getStateDb().query('UPDATE retention_passes SET last_pass_at = NULL WHERE flow = ?').run(flowPath));
}

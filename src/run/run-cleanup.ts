/**
 * The record that a run's files were removed, and the removal itself
 * (issue #222). src/run/retention.ts decides which runs may be cleaned.
 *
 * Order of one cleanup:
 *   1. One write transaction checks again that the run may be cleaned, takes
 *      its lease and the leases of the subflow children that worked in its
 *      folder, and records the cleanup for each (`run_cleanups`). From here no
 *      process can drive or resume any of them.
 *   2. The files go, with the leases held.
 *   3. One transaction marks the record finished and puts each lease back as it
 *      was. A run whose driver died keeps that dead holder, because
 *      `run status` reads why the run stopped from it.
 *
 * A process that dies in step 2 leaves an unfinished record. The next pass, or
 * the next `conduit run` that uses the folder, finishes it with the `keep`
 * patterns the record holds.
 *
 * A database restored from a backup can hold such a record while a later pass
 * of the run has filled the folder again. So nothing goes when a file is newer
 * than the record.
 */
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { ConduitDB } from '../persistence/db';
import { withBusyRetry } from '../persistence/busy-retry';
import { cleanRunFolder, emptyReport, openRunFolder, RUNS_DIR, type FolderReport, type OpenedRunFolder } from './run-folder';
import { deriveSubflowRunId } from './run-id';
import { acquireRunLease } from './run-lock';
import { nextPassNumber } from './run-passes';

export interface RunCleanup {
  runId: string;
  /** The run the folder is named after. A subflow child's files are in its parent's. */
  folderRunId: string;
  /** Epoch seconds. */
  startedAt: number;
  /** Null while files that should go are left. */
  finishedAt: number | null;
  keep: string[];
}

const COLUMNS = `run_id AS runId, folder_run_id AS folderRunId, started_at AS startedAt, finished_at AS finishedAt, keep_json AS keepJson`;

export function getRunCleanup(db: ConduitDB, runId: string): RunCleanup | null {
  const row = db.getStateDb().query(`SELECT ${COLUMNS} FROM run_cleanups WHERE run_id = ?`)
    .get(runId) as (Omit<RunCleanup, 'keep'> & { keepJson: string }) | null;
  if (row === null) return null;
  const { keepJson, ...cleanup } = row;
  return { ...cleanup, keep: JSON.parse(keepJson) as string[] };
}

/** Were this run's files removed, or is that under way? Such a run cannot be resumed. */
export function isRunCleaned(db: ConduitDB, runId: string): boolean {
  return db.getStateDb().query('SELECT 1 FROM run_cleanups WHERE run_id = ?').get(runId) !== null;
}

export function formatRunCleanup({ startedAt, finishedAt }: RunCleanup): string {
  const at = new Date((finishedAt ?? startedAt) * 1000).toISOString();
  return finishedAt === null
    ? `files: removal started ${at} and is not finished; the run cannot be resumed`
    : `files: removed ${at} by the flow's retention rules; the run cannot be resumed`;
}

/**
 * A new pass, or the retry of a failed launch, starts to fill the folder again.
 * Automatic recovery that had stopped belongs to the work whose files are gone.
 */
export function clearRunCleanup(db: ConduitDB, runId: string): void {
  const state = db.getStateDb();
  state.transaction(() => {
    const cleared = state.query('DELETE FROM run_cleanups WHERE run_id = ?').run(runId).changes;
    if (cleared > 0) state.query('UPDATE runs SET resume_stopped = 0, resume_attempts = 0 WHERE run_id = ?').run(runId);
  })();
}

/**
 * The run id of a subflow station's child. A child whose files were removed
 * with its parent's folder still reads as done, but its outputs are gone, so a
 * later pass of the parent runs a new child, named after that pass.
 */
export function subflowChildRunId(db: ConduitDB, runId: string, station: string, attempt: number): string {
  const id = deriveSubflowRunId(runId, station, attempt);
  return isRunCleaned(db, id) ? deriveSubflowRunId(`${runId}-p${nextPassNumber(db, runId) - 1}`, station, attempt) : id;
}

const LEASE_COLUMNS = 'holder_pid, lease_acquired_at, holder_start_time, holder_clock, holder_cgroup';

interface CleanupContext {
  db: ConduitDB;
  /** Epoch seconds. */
  now: () => number;
  /** This process's station cgroup, recorded with the lease. */
  cgroup?: string | null;
}

/**
 * Step 1. `check` runs inside the write transaction. It answers with the runs
 * to take, none of which has a live driver, or with why the folder may not be
 * cleaned after all.
 */
export function beginRunCleanup<Refusal>(
  { db, now, cgroup = null }: CleanupContext, folderRunId: string, keep: readonly string[],
  check: () => { runs: string[] } | { refused: Refusal },
): { runs: string[] } | { refused: Refusal } {
  const state = db.getStateDb();
  return withBusyRetry(() => state.transaction(() => {
    const checked = check();
    if ('refused' in checked) return checked;
    for (const runId of checked.runs) {
      const prior = state.query(`SELECT ${LEASE_COLUMNS} FROM runs WHERE run_id = ?`).get(runId);
      state.query('INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json, prior_lease_json) VALUES (?, ?, ?, ?, ?)')
        .run(runId, folderRunId, now(), JSON.stringify(keep), JSON.stringify(prior));
      takeLease(db, runId, now(), cgroup);
    }
    return checked;
  }).immediate());
}

function takeLease(db: ConduitDB, runId: string, now: number, cgroup: string | null): void {
  const lease = acquireRunLease(db, runId, process.pid, now, {}, cgroup);
  if (!lease.acquired) throw new RunInUseError(runId, lease.holderPid);
}

/** Another live process holds the lease of a run whose cleanup should be finished. */
export class RunInUseError extends Error {
  constructor(runId: string, readonly holderPid: number) {
    super(`process ${holderPid} holds the lease of run ${runId}`);
    this.name = 'RunInUseError';
  }
}

interface CleanupRow { run_id: string; prior_lease_json: string | null; keep_json: string; started_at: number }

/**
 * Steps 2 and 3, for a cleanup this process began or one that an earlier
 * process left unfinished. Throws `RunInUseError` when another live process has
 * one of the runs. `keepLeaseOf` is a run this process goes on to drive.
 * `plannedNewestMs` is the folder's newest modification time when the caller
 * decided. With a newer one nothing is removed, and `changed` says why.
 */
export function finishRunCleanup(
  { db, now, cgroup = null }: CleanupContext, projectRoot: string, folderRunId: string,
  opts: { keepLeaseOf?: string; clean?: typeof cleanRunFolder; plannedNewestMs?: number } = {},
): FolderReport & { changed?: string } {
  const state = db.getStateDb();
  const rows = withBusyRetry(() => state.transaction(() => {
    const unfinished = state.query('SELECT run_id, prior_lease_json, keep_json, started_at FROM run_cleanups WHERE folder_run_id = ? AND finished_at IS NULL')
      .all(folderRunId) as CleanupRow[];
    for (const { run_id } of unfinished) takeLease(db, run_id, now(), cgroup);
    return unfinished;
  }).immediate());

  const nothing: FolderReport = { ...emptyReport(), gone: true };
  const failed = (why: string): FolderReport => ({ ...nothing, gone: false, left: { count: 1, samples: [why] } });
  let report: FolderReport & { changed?: string } = nothing;
  const opened = openRunFolder(projectRoot, folderRunId);
  try {
    // The record allows a removal in the run's own folder only. The flow can name another project root since.
    const elsewhere = cleanedElsewhere(db, projectRoot, folderRunId, opened);
    if (elsewhere !== null) report = failed(elsewhere);
    else if (opened.status === 'refused') report = failed(opened.reason);
    else if (opened.status === 'open' && rows.length > 0) {
      // One cleanup writes the same patterns on every record. If they ever differ, a file that any of them keeps stays.
      const keep = [...new Set(rows.flatMap((row) => JSON.parse(row.keep_json) as string[]))];
      const clean = opts.clean ?? cleanRunFolder;
      const found = clean(opened.folder, keep, true);
      const changed = found.newestEntryMs > (opts.plannedNewestMs ?? Infinity)
        ? `something in the folder changed ${new Date(found.newestEntryMs).toISOString()}, during this pass`
        : opts.plannedNewestMs === undefined ? filesNewerThan(Math.max(...rows.map((row) => row.started_at)), found) : null;
      report = changed === null ? clean(opened.folder, keep, false) : { ...failed(changed), changed };
    }
  } catch (err) {
    report = failed(err instanceof Error ? err.message : String(err));
  } finally {
    if (opened.status === 'open') opened.folder.close();
  }
  endRunCleanup(db, rows, now(), report, opts.keepLeaseOf);
  return report;
}

/**
 * Why the files are not the ones that a removal started at `startedAt` was for,
 * or null. The removal itself changes the times of directories, not of files.
 * The record holds whole seconds, so a file written in that same second counts
 * as newer.
 */
export function filesNewerThan(startedAt: number, { newestFileMs }: FolderReport): string | null {
  if (newestFileMs < startedAt * 1000) return null;
  return `a file was written ${new Date(newestFileMs).toISOString()}, after this removal started or in the same second, so the state database is older than the folder`;
}

/** Why the folder found is not the one the run worked in, or null. Without a folder, the empty place must be the recorded one. */
function cleanedElsewhere(db: ConduitDB, projectRoot: string, runId: string, opened: OpenedRunFolder): string | null {
  // For a run with a folder of its own, its recorded project root is that folder.
  const recorded = db.getRun(runId)?.project_root ?? null;
  const why = `the run is recorded with the project root '${recorded}'`;
  if (opened.status === 'open') return recorded !== null && realPathOf(recorded) === opened.folder.path ? null : why;
  if (opened.status === 'refused') return null;
  const runsDir = join(resolve(projectRoot), ...RUNS_DIR);
  const real = realPathOf(runsDir);
  // Its volume may not be mounted.
  if (real === null) return `'${runsDir}' does not exist`;
  return recorded !== null && basename(recorded) === runId && realPathOf(dirname(recorded)) === real ? null : why;
}

export function realPathOf(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** Step 3. Without a complete removal the record stays unfinished, and a later pass tries again. */
function endRunCleanup(db: ConduitDB, rows: readonly CleanupRow[], now: number, report: FolderReport, keepLeaseOf?: string): void {
  const state = db.getStateDb();
  withBusyRetry(() => state.transaction(() => {
    for (const { run_id, prior_lease_json } of rows) {
      if (report.left.count === 0) state.query('UPDATE run_cleanups SET finished_at = ? WHERE run_id = ?').run(now, run_id);
      if (run_id === keepLeaseOf) continue;
      const prior = (JSON.parse(prior_lease_json ?? 'null') ?? {}) as Record<string, number | string | null>;
      state.query(`UPDATE runs SET (${LEASE_COLUMNS}) = (?, ?, ?, ?, ?) WHERE run_id = ? AND holder_pid = ?`).run(
        prior.holder_pid ?? null, prior.lease_acquired_at ?? null, prior.holder_start_time ?? null,
        prior.holder_clock ?? null, prior.holder_cgroup ?? null, run_id, process.pid,
      );
    }
  }).immediate());
}

/** Forget a cleanup that removed nothing, so the run can still be resumed. */
export function undoRunCleanup(db: ConduitDB, folderRunId: string): void {
  withBusyRetry(() => db.getStateDb().query('DELETE FROM run_cleanups WHERE folder_run_id = ? AND finished_at IS NULL').run(folderRunId));
}

/**
 * `conduit backup` (issue #232): a copy of the state database, the journal and
 * the keyed agent sessions that belongs together. docs/backup.md describes it
 * for operators.
 *
 * Order matters:
 *   1. The state database, as of one moment.
 *   2. The journal. The kernel journals before it moves a card, so a later
 *      copy of the journal has the rows behind everything in the state copy.
 *   3. Each session that the state copy names, under its lease. A session
 *      may have moved on since step 1. The copy of its row is then set to the id
 *      of the files that were copied, so that the restored key resumes them.
 *   4. The manifest, and the rename into place.
 *
 * Runs go on meanwhile. The live databases are never migrated, and the only
 * thing written to them is the session leases.
 */
import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, constants, fsyncSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { version } from '../../package.json';
import { DatabaseNotFoundError, openReadOnly } from '../persistence/read-only';
import {
  acquireHarnessSessionLease, readHarnessSession, releaseHarnessSessionLease, type HarnessSessionRef, type SessionDb,
} from '../run/harness-sessions';
import { copySessionForBackup, HARNESS_SESSIONS_DIRNAME, harnessSessionDir, harnessSessionsRoot } from '../worker/harness-session-store';
import { assertIntact, BUSY_TIMEOUT_MS, copyDatabase, hasTable, userVersion } from './databases';
import { openDestination, type Destination } from './destination';
import {
  formatManifest, hashFile, JOURNAL_FILE, listTree, MANIFEST_FILE, MANIFEST_SCHEMA, STATE_FILE, type BackupManifest, type SkippedSession,
} from './manifest';

/** How long all busy sessions together are waited for. */
const SESSION_WAIT_MS = 15_000;
const SESSION_POLL_MS = 500;
/** Tries at a pair of copies with no `conduit run delete` in between. */
const COPY_ATTEMPTS = 3;

export interface BackupPaths {
  stateDbPath: string;
  journalDbPath: string;
}

/** Test seams. Each step is announced before it starts. */
export interface BackupDeps {
  onStep?: (step: 'state' | 'journal' | 'sessions' | 'manifest' | 'commit') => void;
  sessionWaitMs?: number;
  copySession?: typeof copySessionForBackup;
  openDestination?: typeof openDestination;
}

export interface BackupResult {
  path: string;
  manifest: BackupManifest;
}

/** Make the backup at `folder`, or throw with the one before it untouched. */
export function createBackup(paths: BackupPaths, folder: string, deps: BackupDeps = {}): BackupResult {
  const stateDbPath = resolve(paths.stateDbPath);
  const journalDbPath = resolve(paths.journalDbPath);
  assertOwner(stateDbPath);
  if (statSync(journalDbPath, { throwIfNoEntry: false }) === undefined) throw new DatabaseNotFoundError('journal database', journalDbPath);
  const sessionsRoot = harnessSessionsRoot(stateDbPath)!;

  const destination = (deps.openDestination ?? openDestination)(folder, [stateDbPath, journalDbPath, sessionsRoot]);
  try {
    const manifest = fillBackup({ stateDbPath, journalDbPath }, sessionsRoot, destination, deps);
    deps.onStep?.('commit');
    destination.commit();
    return { path: destination.path, manifest };
  } finally {
    destination.close();
  }
}

/**
 * Another user, root included, would leave files beside the databases that the
 * engine cannot open, and a backup that it cannot read.
 */
function assertOwner(stateDbPath: string): void {
  const st = statSync(stateDbPath, { throwIfNoEntry: false });
  if (st === undefined) throw new DatabaseNotFoundError('state database', stateDbPath);
  const me = process.geteuid?.();
  if (me !== undefined && st.uid !== me) {
    throw new Error(
      `the state database at ${stateDbPath} belongs to uid ${st.uid} and this process runs as uid ${me}; ` +
        `run the backup as the user that runs the engine (in a container: exec --user conduit)`,
    );
  }
}

function fillBackup(live: BackupPaths, sessionsRoot: string, { staging }: Destination, deps: BackupDeps): BackupManifest {
  const startedAt = new Date().toISOString();
  const copy = { stateDbPath: join(staging, STATE_FILE), journalDbPath: join(staging, JOURNAL_FILE) };
  copyDatabases(live, copy, deps);

  deps.onStep?.('sessions');
  const stateCopy = new Database(copy.stateDbPath, { readwrite: true, create: false });
  let sessions: BackupManifest['sessions'];
  let stateVersion: number;
  try {
    stateVersion = userVersion(stateCopy);
    if (stateVersion === 0 && !hasTable(stateCopy, 'cards')) throw new Error(`${live.stateDbPath} is not a Conduit state database`);
    sessions = copySessions(live.stateDbPath, sessionsRoot, stateCopy, join(staging, HARNESS_SESSIONS_DIRNAME), deps);
    assertIntact(stateCopy, 'state database');
  } finally {
    stateCopy.close();
  }
  const journalCopy = openReadOnly(copy.journalDbPath, 'journal database');
  let journalVersion: number;
  try {
    journalVersion = userVersion(journalCopy);
    assertIntact(journalCopy, 'journal database');
  } finally {
    journalCopy.close();
  }

  deps.onStep?.('manifest');
  const { files, dirs } = listTree(staging);
  const manifest: BackupManifest = {
    schema: MANIFEST_SCHEMA,
    complete: sessions.skipped.length === 0,
    engine_version: version,
    started_at: startedAt,
    finished_at: '',
    databases: {
      state: { file: STATE_FILE, schema_version: stateVersion },
      journal: { file: JOURNAL_FILE, schema_version: journalVersion === 0 ? null : journalVersion },
    },
    sessions,
    files: files.map((path) => {
      chmodSync(join(staging, path), 0o600);
      return { path, ...hashFile(join(staging, path), true) };
    }),
  };
  manifest.finished_at = new Date().toISOString();
  const manifestPath = join(staging, MANIFEST_FILE);
  writeFileSync(manifestPath, formatManifest(manifest), { mode: 0o600, flag: 'wx' });
  hashFile(manifestPath, true);
  for (const dir of ['', ...dirs]) syncDirectory(join(staging, dir));
  return manifest;
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// The databases
// ---------------------------------------------------------------------------

function copyDatabases(live: BackupPaths, copy: BackupPaths, deps: BackupDeps): void {
  for (let attempt = 1; ; attempt++) {
    const before = journaledRuns(live);
    deps.onStep?.('state');
    copyDatabase(live.stateDbPath, copy.stateDbPath, 'state database');
    deps.onStep?.('journal');
    copyDatabase(live.journalDbPath, copy.journalDbPath, 'journal database');
    const deleted = deletedMeanwhile(before, live, copy);
    if (deleted === undefined) return;
    if (attempt === COPY_ATTEMPTS) {
      throw new Error(`runs were being deleted (the last one: ${deleted}), so the two copies do not match; try again when that is done`);
    }
    rmSync(copy.stateDbPath);
    rmSync(copy.journalDbPath);
  }
}

/** Run ids in the state database, or null where it is older than the `runs` table. */
function runIds(stateDbPath: string): Set<string> | null {
  const db = openReadOnly(stateDbPath, 'state database', BUSY_TIMEOUT_MS);
  try {
    if (!hasTable(db, 'runs')) return null;
    return new Set((db.query('SELECT run_id FROM runs').all() as Array<{ run_id: string }>).map((row) => row.run_id));
  } finally {
    db.close();
  }
}

/** The runs that have journal rows. */
function journaledRuns({ stateDbPath, journalDbPath }: BackupPaths): Set<string> {
  const runs = runIds(stateDbPath);
  if (runs === null) return new Set();
  const db = openReadOnly(journalDbPath, 'journal database', BUSY_TIMEOUT_MS);
  try {
    const query = db.query('SELECT 1 FROM card_log WHERE run_id = ? LIMIT 1');
    return new Set([...runs].filter((run) => query.get(run) !== null));
  } finally {
    db.close();
  }
}

/**
 * `conduit run delete` removes a run's journal rows first. Between the two
 * copies, that would leave a run in the state copy with no journal. Returns
 * such a run.
 */
function deletedMeanwhile(before: Set<string>, live: BackupPaths, copy: BackupPaths): string | undefined {
  const copied = runIds(copy.stateDbPath);
  if (copied === null) return undefined;
  const now = runIds(live.stateDbPath) ?? new Set();
  const journaled = journaledRuns(copy);
  return [...copied].find((run) => !now.has(run) || (before.has(run) && !journaled.has(run)));
}

// ---------------------------------------------------------------------------
// Keyed sessions
// ---------------------------------------------------------------------------

const SESSION_COLUMNS = ['flow', 'station', 'session_key', 'session_id', 'updated_at', 'holder_pid', 'holder_start_time', 'lease_acquired_at'];

function copySessions(
  stateDbPath: string, root: string, copy: Database, target: string, deps: BackupDeps,
): BackupManifest['sessions'] {
  const result: BackupManifest['sessions'] = { included: 0, skipped: [] };
  // Before schema version 13 there are no keyed sessions.
  if (!hasTable(copy, 'harness_sessions')) return result;
  const refs = copy.query('SELECT flow, station, session_key AS key FROM harness_sessions WHERE session_id IS NOT NULL ORDER BY 1, 2, 3')
    .all() as HarnessSessionRef[];
  if (refs.length === 0) return result;
  const skip = (ref: HarnessSessionRef, reason: string): void => void result.skipped.push({ ...ref, reason } satisfies SkippedSession);

  const columns = (copy.query('PRAGMA table_info(harness_sessions)').all() as Array<{ name: string }>).map((column) => column.name);
  if (SESSION_COLUMNS.some((column) => !columns.includes(column))) {
    for (const ref of refs) skip(ref, 'this conduit binary cannot take a session lease in a database of this schema version');
    return result;
  }

  // Opened as it is: openConduitDB would migrate it.
  const liveDb = new Database(stateDbPath, { readwrite: true, create: false });
  try {
    liveDb.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const db: SessionDb = { getStateDb: () => liveDb };
    const deadline = Date.now() + (deps.sessionWaitMs ?? SESSION_WAIT_MS);
    // The free sessions first, so that one long call does not use up the wait of the others.
    for (let waiting = refs; waiting.length > 0;) {
      const busy: Array<HarnessSessionRef & { holderPid: number }> = [];
      for (const ref of waiting) {
        const outcome = copyOneSession(db, copy, ref, root, target, deps.copySession ?? copySessionForBackup);
        if (outcome === 'included') result.included += 1;
        else if (typeof outcome === 'object' && 'busy' in outcome) busy.push({ ...ref, holderPid: outcome.busy });
        else if (typeof outcome === 'object') skip(ref, outcome.failed);
      }
      if (busy.length > 0 && Date.now() >= deadline) {
        for (const { holderPid, ...ref } of busy) skip(ref, `it is in use by process ${holderPid}`);
        break;
      }
      if (busy.length > 0) Bun.sleepSync(SESSION_POLL_MS);
      waiting = busy.map(({ flow, station, key }) => ({ flow, station, key }));
    }
  } finally {
    liveDb.close();
  }
  return result;
}

type SessionOutcome = 'included' | 'nothing_stored' | { busy: number } | { failed: string };

function copyOneSession(
  db: SessionDb, copy: Database, ref: HarnessSessionRef, root: string, target: string, copyFiles: typeof copySessionForBackup,
): SessionOutcome {
  const row = 'WHERE flow = $flow AND station = $station AND session_key = $key';
  const params = { $flow: ref.flow, $station: ref.station, $key: ref.key };
  const forget = (): SessionOutcome => {
    copy.query(`DELETE FROM harness_sessions ${row}`).run(params);
    return 'nothing_stored';
  };
  // `conduit session drop` removed it after the state copy. Taking the lease would create the row again.
  if (readHarnessSession(db, ref) === null) return forget();
  const lease = acquireHarnessSessionLease(db, ref, process.pid, Math.floor(Date.now() / 1000));
  if (!lease.acquired) return { busy: lease.holderPid };
  const source = harnessSessionDir(root, ref.flow, ref.station, ref.key);
  const files = join(target, basename(source));
  try {
    if (lease.sessionId === null) return forget();
    const copied = copyFiles(source, lease.sessionId, files);
    copy.query(`UPDATE harness_sessions SET session_id = $id, updated_at = $at ${row}`)
      .run({ ...params, $id: lease.sessionId, $at: readHarnessSession(db, ref)?.updatedAt ?? null });
    if (copied === 'copied') return 'included';
    // The live store has no files for this id either. The row stays, so that the engine reports the lost
    // session (`session-lost`) after a restore as it does before one.
    rmSync(files, { recursive: true, force: true });
    return 'nothing_stored';
  } catch (err) {
    rmSync(files, { recursive: true, force: true });
    // A full disk would fail the next file too: the whole backup fails then.
    if (['ENOSPC', 'EDQUOT', 'EIO', 'EROFS'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    return { failed: (err as Error).message };
  } finally {
    releaseHarnessSessionLease(db, ref, process.pid);
  }
}

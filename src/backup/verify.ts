/** `conduit backup verify` (issue #232): is this folder a whole backup without damage? It only reads. */
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openReadOnly } from '../persistence/read-only';
import { assertIntact, userVersion } from './databases';
import { previousFolder } from './destination';
import { hashFile, JOURNAL_FILE, listTree, MANIFEST_FILE, parseManifest, STATE_FILE, type BackupManifest } from './manifest';

export type BackupProblemCode =
  | 'not_a_backup'
  | 'manifest_invalid'
  | 'file_missing'
  | 'file_changed'
  | 'file_unexpected'
  | 'database_damaged';

export interface BackupProblem {
  code: BackupProblemCode;
  /** The file, relative to the backup folder. */
  path: string;
  message: string;
}

export interface VerifyResult {
  path: string;
  /** Null when there is no manifest that can be read. */
  manifest: BackupManifest | null;
  /** Empty for a good backup. */
  problems: BackupProblem[];
}

export function verifyBackup(folder: string): VerifyResult {
  const path = resolve(folder);
  const stop = (code: BackupProblemCode, message: string): VerifyResult =>
    ({ path, manifest: null, problems: [{ code, path: MANIFEST_FILE, message }] });

  if (statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) {
    const previous = previousFolder(path);
    const hint = existsSync(join(previous, MANIFEST_FILE)) ? `; a backup that was killed left the one before it at ${previous}` : '';
    return stop('not_a_backup', `there is no folder at ${path}${hint}`);
  }
  if (lstatSync(join(path, MANIFEST_FILE), { throwIfNoEntry: false })?.isFile() !== true) {
    return stop('not_a_backup', `${path} has no ${MANIFEST_FILE}, so it is not a finished backup`);
  }
  let manifest: BackupManifest;
  try {
    manifest = parseManifest(readFileSync(join(path, MANIFEST_FILE), 'utf8'));
  } catch (err) {
    return stop('manifest_invalid', (err as Error).message);
  }

  const problems: BackupProblem[] = [];
  const report = (code: BackupProblemCode, file: string, message: string): void => void problems.push({ code, path: file, message });
  const expected = new Map(manifest.files.map((file) => [file.path, file]));
  const present = new Set(listTree(path).files);
  for (const file of present) {
    if (file !== MANIFEST_FILE && !expected.has(file)) report('file_unexpected', file, 'is not in the manifest');
  }
  for (const [file, want] of expected) {
    if (!present.has(file)) {
      report('file_missing', file, 'is missing');
      continue;
    }
    try {
      const { size, sha256 } = hashFile(join(path, file));
      if (size !== want.size) report('file_changed', file, `has ${size} bytes, and the manifest says ${want.size}`);
      else if (sha256 !== want.sha256) report('file_changed', file, 'has other contents than when the backup was made');
    } catch (err) {
      report('file_changed', file, `cannot be read: ${(err as Error).message}`);
    }
  }

  // The file names are ours, not the manifest's, so that no manifest can name a file outside the folder.
  for (const [label, file, { schema_version }] of [
    ['state', STATE_FILE, manifest.databases.state], ['journal', JOURNAL_FILE, manifest.databases.journal],
  ] as const) {
    // A stray -wal would be read as part of the database, and a changed file is reported already.
    if (problems.some((problem) => problem.path.startsWith(file))) continue;
    try {
      const db = openReadOnly(join(path, file), `${label} database`);
      try {
        assertIntact(db, `${label} database`);
        if (userVersion(db) !== (schema_version ?? 0)) {
          report('database_damaged', file, `is at schema version ${userVersion(db)}, and the manifest says ${schema_version}`);
        }
      } finally {
        db.close();
      }
    } catch (err) {
      report('database_damaged', file, (err as Error).message);
    }
  }
  return { path, manifest, problems };
}

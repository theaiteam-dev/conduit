/**
 * `conduit backup <folder> [--json]` and `conduit backup verify <folder> [--json]`
 * (issue #232, docs/backup.md). Exit codes: 0 done, 1 failed, 3 done but some
 * keyed sessions are not in the backup.
 */
import { createBackup } from '../backup/backup';
import type { BackupManifest } from '../backup/manifest';
import { verifyBackup } from '../backup/verify';
import { SCHEMA_VERSION } from '../persistence/db';
import { CliError, errorJsonLine } from './run-json-commands';
import { databasePaths } from './db-paths';

const EXIT_INCOMPLETE = 3;
const USAGE = 'usage: conduit backup <folder> [--json] | conduit backup verify <folder> [--json]';

interface BackupIO {
  out(line: string): void;
  err(line: string): void;
}

export function cmdBackup(argv: readonly string[], { io }: { io: BackupIO }): number {
  const json = argv.includes('--json');
  const args = argv.slice(1).filter((arg) => arg !== '--json');
  const verify = args[0] === 'verify';
  if (verify) args.shift();
  try {
    const [folder] = args;
    if (folder === undefined || args.length !== 1 || folder.startsWith('-')) throw new CliError('usage', USAGE);
    return verify ? runVerify(folder, json, io) : runBackup(folder, json, io);
  } catch (err) {
    if (json) io.out(errorJsonLine(err));
    else io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function runBackup(folder: string, json: boolean, io: BackupIO): number {
  const { path, manifest } = createBackup(databasePaths(), folder);
  if (json) {
    io.out(JSON.stringify({ schema: 'conduit.backup_result/v1', path, ...summary(manifest) }));
  } else {
    io.out(`backup written to ${path}`);
    describe(manifest, io);
  }
  return manifest.complete ? 0 : EXIT_INCOMPLETE;
}

function runVerify(folder: string, json: boolean, io: BackupIO): number {
  const { path, manifest, problems } = verifyBackup(folder);
  const ok = problems.length === 0;
  if (json) {
    io.out(JSON.stringify({ schema: 'conduit.backup_verify/v1', path, ok, ...(manifest === null ? null : summary(manifest)), problems }));
  } else if (ok) {
    io.out(`backup at ${path} is intact`);
    describe(manifest!, io);
  } else {
    for (const problem of problems) io.err(`error: ${problem.path}: ${problem.message}`);
    io.err(`backup at ${path} must not be restored`);
  }
  if (!ok) return 1;
  return manifest!.complete ? 0 : EXIT_INCOMPLETE;
}

function summary(manifest: BackupManifest) {
  return {
    complete: manifest.complete,
    engine_version: manifest.engine_version,
    state_schema_version: manifest.databases.state.schema_version,
    journal_schema_version: manifest.databases.journal.schema_version,
    started_at: manifest.started_at,
    finished_at: manifest.finished_at,
    files: manifest.files.length,
    bytes: manifest.files.reduce((sum, file) => sum + file.size, 0),
    sessions: manifest.sessions,
  };
}

function describe(manifest: BackupManifest, io: BackupIO): void {
  const { files, bytes, sessions, state_schema_version: found, engine_version, started_at, finished_at } = summary(manifest);
  io.out(`  made ${started_at} to ${finished_at} by conduit ${engine_version}`);
  io.out(
    `  state database at schema version ${found}` +
      (found > SCHEMA_VERSION ? `; this conduit binary supports up to version ${SCHEMA_VERSION}, so restore it with a newer one` : ''),
  );
  io.out(`  ${files} files, ${bytes} bytes, keyed sessions: ${sessions.included}`);
  if (manifest.complete) return;
  io.err(`INCOMPLETE: ${sessions.skipped.length} keyed session(s) are not in this backup, and would start fresh after a restore:`);
  for (const { flow, station, key, reason } of sessions.skipped) io.err(`  ${flow}/${station} ${key}: ${reason}`);
}

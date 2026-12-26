/**
 * What a backup folder holds (issue #232, docs/backup.md):
 *
 *   manifest.json            written last; it lists every other file
 *   conduit.sqlite           the state database
 *   conduit.journal.sqlite   the journal database
 *   harness-sessions/        keyed agent sessions, in the layout of the store
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';

export const MANIFEST_FILE = 'manifest.json';
export const STATE_FILE = 'conduit.sqlite';
export const JOURNAL_FILE = 'conduit.journal.sqlite';
export const MANIFEST_SCHEMA = 'conduit.backup/v1';

export interface BackupFile {
  /** Relative to the backup folder, with `/`. */
  path: string;
  size: number;
  sha256: string;
}

/** A keyed session that is not in the backup. */
export interface SkippedSession {
  flow: string;
  station: string;
  /** The key parts, as a JSON array. */
  key: string;
  reason: string;
}

export interface BackupManifest {
  schema: typeof MANIFEST_SCHEMA;
  /** False when `sessions.skipped` is not empty. */
  complete: boolean;
  engine_version: string;
  started_at: string;
  finished_at: string;
  databases: {
    state: { file: typeof STATE_FILE; schema_version: number };
    /** The journal carries no version of its own: it goes with the state database. */
    journal: { file: typeof JOURNAL_FILE; schema_version: number | null };
  };
  sessions: { included: number; skipped: SkippedSession[] };
  files: BackupFile[];
}

/** The text of `manifest.json`. Its last field is the SHA-256 of the rest, so a damaged manifest is noticed too. It has no key: who can write the backup can also write a matching digest. */
export function formatManifest(manifest: BackupManifest): string {
  return `${JSON.stringify({ ...manifest, manifest_sha256: digestOf(manifest) }, null, 2)}\n`;
}

/** Parse `manifest.json`. Throws a sentence that says what is wrong with it. */
export function parseManifest(text: string): BackupManifest {
  let doc: Record<string, unknown> | null;
  try {
    doc = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    throw new Error(`${MANIFEST_FILE} is not valid JSON`);
  }
  if (typeof doc !== 'object' || doc === null) throw new Error(`${MANIFEST_FILE} is not a Conduit backup manifest`);
  const { manifest_sha256: digest, ...rest } = doc;
  if (rest.schema !== MANIFEST_SCHEMA) {
    throw new Error(
      typeof rest.schema === 'string' && rest.schema.startsWith('conduit.backup/')
        ? `${MANIFEST_FILE} has the format ${rest.schema}, and this conduit binary reads ${MANIFEST_SCHEMA}`
        : `${MANIFEST_FILE} is not a Conduit backup manifest`,
    );
  }
  if (digest !== digestOf(rest)) throw new Error(`${MANIFEST_FILE} was changed after the backup was made`);
  if (!hasManifestShape(rest)) throw new Error(`${MANIFEST_FILE} lacks fields that every Conduit backup manifest has`);
  return rest;
}

/** Whether the fields that `verify` reads are there. The digest alone can be made for any document. */
function hasManifestShape(doc: object): doc is BackupManifest {
  const { databases, sessions, files } = doc as Partial<BackupManifest>;
  return typeof databases?.state?.schema_version === 'number' && databases.journal?.schema_version !== undefined &&
    Array.isArray(sessions?.skipped) && sessions.skipped.every((session) => typeof session === 'object' && session !== null) &&
    Array.isArray(files) && files.every((file) => typeof file?.path === 'string');
}

function digestOf(manifest: object): string {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

const HASH_CHUNK_BYTES = 1 << 20;

/** Size and SHA-256 of a regular file, never through a link. With `sync` it is also flushed to disk. */
export function hashFile(path: string, sync = false): { size: number; sha256: string } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`'${path}' is not a regular file`);
    if (sync) fsyncSync(fd);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let size = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) return { size, sha256: hash.digest('hex') };
      hash.update(buf.subarray(0, n));
      size += n;
    }
  } finally {
    closeSync(fd);
  }
}

/** Every entry below `dir` that is not a directory, sorted, and every directory. Links are listed, not followed. */
export function listTree(dir: string): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  const walk = (prefix: string): void => {
    for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        dirs.push(path);
        walk(`${path}/`);
      } else {
        files.push(path);
      }
    }
  };
  walk('');
  return { files: files.sort(), dirs };
}

/**
 * Opening a kernel database without being able to change it. Used by `conduit
 * watch` (src/watch/reader.ts) and by the JSON read commands
 * (`withReadOnlyConduitDB` in db.ts).
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';

const DEFAULT_BUSY_TIMEOUT_MS = 2000;

/** The file to read does not exist. A reader never creates it. */
export class DatabaseNotFoundError extends Error {
  constructor(label: string, path: string) {
    super(`${label} not found: ${path}`);
    this.name = 'DatabaseNotFoundError';
  }
}

/** Open one database file read-only, refusing to create it. */
export function openReadOnly(path: string, label: string, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS): Database {
  if (!existsSync(path)) {
    throw new DatabaseNotFoundError(label, path);
  }
  const db = new Database(path, { readonly: true });
  try {
    db.exec('PRAGMA query_only = 1');
    // The kernel holds the write lock in short transactions; wait for it rather
    // than fail the read.
    db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

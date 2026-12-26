/** Opening the databases of a backup, and the live ones, without migrating them (issue #232). */
import { Database } from 'bun:sqlite';
import { openReadOnly } from '../persistence/read-only';

/** The schema version stamped on a database. 0 when it has none. */
export function userVersion(db: Database): number {
  return (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
}

export function hasTable(db: Database, name: string): boolean {
  return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

/** Throw when SQLite finds the database damaged. */
export function assertIntact(db: Database, label: string): void {
  const rows = db.query('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
  if (rows.length === 1 && rows[0]!.integrity_check === 'ok') return;
  throw new Error(`the copy of the ${label} is damaged: ${rows.slice(0, 3).map((row) => row.integrity_check).join('; ')}`);
}

/**
 * Write a copy of the database at `from` to the new file `to`: one complete
 * file, with no -wal beside it. The copy is of one moment. Other processes
 * read and write the source meanwhile, because in WAL mode a reader blocks no
 * writer.
 */
export function copyDatabase(from: string, to: string, label: string): void {
  const db = openReadOnly(from, label, BUSY_TIMEOUT_MS);
  try {
    // With query_only set, VACUUM INTO refuses. The source is still open read-only.
    db.exec('PRAGMA query_only = 0');
    db.query('VACUUM INTO ?').run(to);
  } finally {
    db.close();
  }
}

export const BUSY_TIMEOUT_MS = 10_000;

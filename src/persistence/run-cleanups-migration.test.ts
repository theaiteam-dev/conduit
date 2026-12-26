/** The v20 migration (issue #222): what records a run whose files were removed. */
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, SCHEMA_VERSION } from './db';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'conduit-v20-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it.each([18, 19])('migrates a v%i state DB and keeps its rows', (from) => {
  const paths = { stateDbPath: join(dir, 'state.db'), journalDbPath: join(dir, 'journal.db') };
  const fresh = openConduitDB(paths);
  const columns = (db: Database) => db.query("SELECT name, type FROM pragma_table_info('runs') ORDER BY name").all();
  const tables = (db: Database) => db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
  const wanted = { columns: columns(fresh.getStateDb()), tables: tables(fresh.getStateDb()).map((t) => t.name) };
  fresh.insertRun({ run_id: 'r1', flow: '/f.yaml', input_fingerprint: 'fp', status: 'done', outcome: 'complete' });
  fresh.close();

  const raw = new Database(paths.stateDbPath);
  raw.exec('DROP TABLE run_cleanups; DROP TABLE retention_passes; ALTER TABLE runs DROP COLUMN last_active_at;');
  if (from < 19) raw.exec('DROP TABLE ingress_schedules');
  raw.exec(`PRAGMA user_version = ${from}`);
  raw.close();

  for (let i = 0; i < 2; i++) { // The second open finds nothing to migrate.
    const migrated = openConduitDB(paths);
    const state = migrated.getStateDb();
    expect(state.query('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
    expect({ columns: columns(state), tables: tables(state).map((t) => t.name) }).toEqual(wanted);
    expect(state.query('SELECT run_id, status, last_active_at FROM runs').all()).toEqual([{ run_id: 'r1', status: 'done', last_active_at: null }]);
    expect(state.query('SELECT * FROM run_cleanups').all()).toEqual([]);
    migrated.close();
  }
});

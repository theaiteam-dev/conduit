/** Storage of a run's setting values (issue #220): the v17 table, its migration and the listener's variable. */
import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, SCHEMA_VERSION } from '../persistence/db';
import { readRunSettings, saveRunSettings, takeManifestSettings } from './run-settings';

it('a v16 database gains the table and keeps its runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'conduit-settings-db-'));
  const paths = { stateDbPath: join(dir, 's.db'), journalDbPath: join(dir, 'j.db') };
  try {
    const db = openConduitDB(paths);
    db.insertRun({ run_id: 'r', flow: '/f.yaml', input_fingerprint: 'x', status: 'halted' });
    db.close();
    const raw = new Database(paths.stateDbPath);
    raw.exec('DROP TABLE run_settings; PRAGMA user_version = 16');
    raw.close();

    const upgraded = openConduitDB(paths);
    try {
      const state = upgraded.getStateDb();
      expect(state.query('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(upgraded.getRun('r')).not.toBeNull();
      expect(readRunSettings(state, 'r')).toBeNull();
      saveRunSettings(state, 'r', 9, [{ name: 'a', value: 1.5, source: 'env' }]);
      saveRunSettings(state, 'r', 10, [{ name: 'a', value: 'x\n"y"', source: 'set' }]);
      expect(readRunSettings(state, 'r')).toEqual([{ name: 'a', value: 'x\n"y"', source: 'set' }]);
      for (const broken of ['[{"na', '{}']) {
        state.query('UPDATE run_settings SET settings_json = ? WHERE pass = 10').run(broken);
        expect(() => readRunSettings(state, 'r')).toThrow("corrupt run_settings row for run 'r'");
      }
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("takeManifestSettings reads and removes the listener's variable", () => {
  const env: Record<string, string | undefined> = { CONDUIT_MANIFEST_SETTINGS: '{"depth":"deep"}' };
  expect(takeManifestSettings(env)).toEqual({ depth: 'deep' });
  expect('CONDUIT_MANIFEST_SETTINGS' in env).toBe(false);
  expect(takeManifestSettings(env)).toEqual({});
  for (const broken of ['[1]', '{"depth"']) {
    expect(() => takeManifestSettings({ CONDUIT_MANIFEST_SETTINGS: broken })).toThrow('Invalid CONDUIT_MANIFEST_SETTINGS');
  }
});

/** prepareHarnessSession (issue #180): the key's directory exists once the lease is held. */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import type { FlowConfig, StationConfig } from '../types/kernel';
import { acquireHarnessSessionLease, harnessSessionKeyJson, releaseHarnessSessionLease } from '../run/harness-sessions';
import { harnessSessionDir, harnessSessionsRoot } from '../worker/harness-session-store';
import { prepareHarnessSession } from './harness-session';

let dir: string;
let db: ConduitDB;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-prepare-session-'));
  mkdirSync(join(dir, 'project'));
  writeFileSync(join(dir, 'project', 'in.json'), JSON.stringify({ repo: 'acme/repo', number: 7 }));
  db = openConduitDB({ stateDbPath: join(dir, 'conduit.sqlite'), journalDbPath: join(dir, 'journal.sqlite') });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('prepareHarnessSession', () => {
  it('makes the key\'s directory after waiting for the lease, so a drop that ran during the wait does not lose it', async () => {
    const flow = { name: 'f' } as unknown as FlowConfig;
    const stationConfig = { inputs: ['in.json'], session: { key: [{ json_path: ['$.repo'] }, { json_path: ['$.number'] }] } } as unknown as StationConfig;
    const ref = { flow: 'f', station: 's', key: harnessSessionKeyJson(['acme/repo', '7']) };
    const root = harnessSessionsRoot(db.getStateDb().filename)!;
    const storeDir = harnessSessionDir(root, ref.flow, ref.station, ref.key);
    // Another live process (the test runner's parent) holds the key.
    expect(acquireHarnessSessionLease(db, ref, process.ppid, 1).acquired).toBe(true);
    const result = await prepareHarnessSession({
      db, stateDb: db.getStateDb(), flow, stationId: 's', stationConfig, projectRoot: join(dir, 'project'),
      ownedPaths: undefined, timeoutMs: 1000,
      // The holder lets go, and a `session drop` removes the directory, while this call waits.
      sleep: async () => {
        releaseHarnessSessionLease(db, ref, process.ppid);
        rmSync(storeDir, { recursive: true, force: true });
      },
    });
    expect(result.ok).toBe(true);
    expect(existsSync(join(storeDir, 'key.json'))).toBe(true);
  });
});

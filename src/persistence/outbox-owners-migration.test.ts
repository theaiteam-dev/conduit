/** The v21 migration (issue #9): which run gets an outbox row that was stored under the default run. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Status } from '../types/kernel';
import { DEFAULT_RUN_ID, openConduitDB, SCHEMA_VERSION } from './db';

const WRITTEN = 1_000_000;
const KEY = '1:part-1:publish:1';
type CardAt = { run: string; lane: string; status: Status; attempt?: number; id?: string; started?: number | null };
type OldRow = { key: string; payload: string; delivered?: number | null; run?: string };

let dir: string;
let paths: { stateDbPath: string; journalDbPath: string };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-v21-'));
  paths = { stateDbPath: join(dir, 'state.db'), journalDbPath: join(dir, 'journal.db') };
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const row = (key = KEY, action: object = { flow: '1', card: 'part-1', station: 'publish', attempt: 1 }): OldRow =>
  ({ key, payload: JSON.stringify(action), delivered: WRITTEN + 1 });

/** A v20 database. `started: null` is a card whose run has no `runs` row. */
function buildV20(cards: CardAt[], rows: OldRow[]): void {
  const db = openConduitDB(paths);
  const state = db.getStateDb();
  for (const { run, lane, status, attempt = 1, id = 'part-1', started = WRITTEN - 60 } of cards) {
    db.insertCard({ run_id: run, id, parent_id: null, lane, status, attempt, wave: 0, owned_paths: [], rework_count: 0 });
    if (started !== null) {
      state.query("INSERT OR IGNORE INTO runs (run_id, flow, input_fingerprint, status, created_at) VALUES (?, '/f.yaml', 'fp', 'done', ?)").run(run, started);
    }
  }
  for (const { key, payload, delivered = null, run = DEFAULT_RUN_ID } of rows) {
    state.query('INSERT INTO outbox (run_id, idempotency_key, payload_json, created_at, delivered_at) VALUES (?, ?, ?, ?, ?)')
      .run(run, key, payload, WRITTEN, delivered);
  }
  state.exec('DROP TABLE outbox_unresolved; PRAGMA user_version = 20');
  db.close();
}

function upgraded(): { owners: string[]; notes: string[] } {
  openConduitDB(paths).close();
  const raw = new Database(paths.stateDbPath, { readonly: true });
  try {
    expect(raw.query('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
    return {
      owners: (raw.query('SELECT run_id FROM outbox ORDER BY id').all() as Array<{ run_id: string }>).map((r) => r.run_id),
      notes: (raw.query('SELECT run_id, idempotency_key AS k FROM outbox_unresolved ORDER BY run_id').all() as Array<{ run_id: string; k: string }>)
        .map(({ run_id, k }) => (k === KEY ? run_id : `${run_id} ${k}`)),
    };
  } finally {
    raw.close();
  }
}

describe('a row with one possible owner', () => {
  // lane, status, attempt of the card (the row is of attempt 1 at 'publish'), then the expected owner and note.
  it.each([
    ['done', 'complete', 1, true, false],
    ['scrap', 'scrapped', 1, true, false],
    ['hold', 'complete', 1, true, false],
    ['draft', 'ready', 2, true, false],
    ['publish', 'waiting', 2, true, false],
    ['hold', 'held', 2, true, false],
    ['publish', 'working', 1, true, false],
    ['publish', 'interrupted', 1, true, false],
    ['publish', 'done_pending_ack', 1, true, false],
    ['publish', 'awaiting_children', 1, true, false],
    ['publish', 'ready', 1, false, true],
    ['publish', 'claimed', 1, false, true],
    ['publish', 'held', 1, false, true],
    ['hold', 'held', 1, false, true],
    ['publish', 'waiting', 1, false, false],
    ['draft', 'working', 1, false, false],
    ['review', 'held', 1, false, false],
    ['publish', 'ready', 0, false, false],
  ] as Array<[string, Status, number, boolean, boolean]>)('card in %s, %s, attempt %i: owned %p, noted %p', (lane, status, attempt, owned, noted) => {
    buildV20([{ run: 'one', lane, status, attempt }], [row()]);
    expect(upgraded()).toEqual({ owners: [owned ? 'one' : ''], notes: noted ? ['one'] : [] });
  });

  it('stays with the default run when that is the one', () => {
    buildV20([{ run: DEFAULT_RUN_ID, lane: 'done', status: 'complete' }], [row()]);
    expect(upgraded()).toEqual({ owners: [DEFAULT_RUN_ID], notes: [] });
  });

  it('is not claimed by a run that started more than five minutes after it was written', () => {
    buildV20([
      { run: 'one', lane: 'done', status: 'complete' },
      { run: 'late', lane: 'publish', status: 'ready', started: WRITTEN + 301 },
    ], [row()]);
    expect(upgraded()).toEqual({ owners: ['one'], notes: [] });
  });

  it('is set aside when its run already has a row with that key', () => {
    buildV20([{ run: 'one', lane: 'done', status: 'complete' }], [row(), { ...row(), run: 'one' }]);
    expect(upgraded()).toEqual({ owners: ['', 'one'], notes: [] });
  });
});

describe('a row that more than one run can own is set aside', () => {
  it.each([
    ['the other finished', { lane: 'done', status: 'complete' }, []],
    ['the other has not reached the station', { lane: 'draft', status: 'ready' }, []],
    ['the other waits before the station', { lane: 'publish', status: 'waiting' }, []],
    ['the other is about to act', { lane: 'publish', status: 'ready' }, ['two']],
    ['the other was interrupted while it acted', { lane: 'publish', status: 'interrupted' }, ['two']],
    ['the other is held', { lane: 'hold', status: 'held' }, ['two']],
    ['the other started five minutes later', { lane: 'publish', status: 'ready', started: WRITTEN + 300 }, ['two']],
    ['the other has no known start', { lane: 'publish', status: 'ready', started: null }, ['two']],
  ] as Array<[string, Omit<CardAt, 'run'>, string[]]>)('%s', (_name, other, notes) => {
    buildV20([{ run: 'one', lane: 'done', status: 'complete' }, { run: 'two', ...other }], [row()]);
    expect(upgraded()).toEqual({ owners: [''], notes });
  });

  it('the default run is a candidate like any other', () => {
    buildV20([{ run: 'one', lane: 'done', status: 'complete' }, { run: DEFAULT_RUN_ID, lane: 'publish', status: 'ready' }], [row()]);
    expect(upgraded()).toEqual({ owners: [''], notes: [DEFAULT_RUN_ID] });
  });
});

it('a row whose run was deleted is set aside, and nobody is held', () => {
  buildV20([{ run: 'one', lane: 'publish', status: 'ready', id: 'part-2' }], [row()]);
  expect(upgraded()).toEqual({ owners: [''], notes: [] });
});

it.each(['not json', 'null', '{}', '{"card":"part-1","station":"publish"}'])('a payload of %s does not stop the upgrade, and gives the row to nobody', (payload) => {
  buildV20([
    { run: 'one', lane: 'done', status: 'complete' },
    { run: 'two', lane: 'publish', status: 'ready' },
  ], [{ key: KEY, payload }, { key: 'no-action', payload }]);
  expect(upgraded()).toEqual({ owners: ['', ''], notes: ['two'] });
});

it('a question goes to the run its key names, an older key to nobody, and a file upload keeps its run', () => {
  const sent = (station: string) => ({ flow: 'egress', card: '#channel', station, attempt: 0 });
  buildV20([
    { run: 'one', lane: 'pick', status: 'held', id: 'entry' },
    // A run named like the card of the older key.
    { run: 'entry', lane: 'pick', status: 'held', id: 'pick' },
  ], [
    row('hitl::one::entry::pick::0', sent('slack')),
    row('hitl::gone::entry::pick::0', sent('slack')),
    row('hitl::entry::pick::0', sent('slack')),
    row('hitl::entry::nonce', sent('slack')),
    row('one/1/entry/ship/0/a.txt', sent('slack_file')),
  ]);
  expect(upgraded()).toEqual({ owners: ['one', '', '', '', DEFAULT_RUN_ID], notes: [] });
});

it('an upgrade that fails halfway changes nothing, and the next one does it all', () => {
  const second = '1:part-2:publish:1';
  buildV20([
    { run: 'one', lane: 'done', status: 'complete' },
    { run: 'one', lane: 'publish', status: 'ready', id: 'part-2' },
  ], [row(), row(second, { flow: '1', card: 'part-2', station: 'publish', attempt: 1 })]);
  const raw = new Database(paths.stateDbPath);
  raw.exec(`CREATE TRIGGER stop BEFORE UPDATE ON outbox WHEN OLD.idempotency_key = '${second}' BEGIN SELECT RAISE(ABORT, 'power cut'); END`);
  expect(() => openConduitDB(paths)).toThrow('power cut');
  expect(raw.query('PRAGMA user_version').get()).toEqual({ user_version: 20 });
  expect(raw.query('SELECT DISTINCT run_id FROM outbox').all()).toEqual([{ run_id: DEFAULT_RUN_ID }]);
  expect(raw.query('SELECT * FROM outbox_unresolved').all()).toEqual([]);
  raw.exec('DROP TRIGGER stop');
  raw.close();

  const done = { owners: ['one', ''], notes: [`one ${second}`] };
  expect(upgraded()).toEqual(done);
  expect(upgraded()).toEqual(done); // A later open finds nothing to do.
});

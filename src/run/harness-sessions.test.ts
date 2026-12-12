/** Keyed harness sessions in the state DB (issue #180): the stored id and the per-key lease. */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, SCHEMA_VERSION, type ConduitDB } from '../persistence/db';
import {
  acquireHarnessSessionLease, dropHarnessSession, harnessSessionKeyJson, readHarnessSession, recordHarnessSessionId,
  releaseHarnessSessionLease, type HarnessSessionRef,
} from './harness-sessions';

const REF: HarnessSessionRef = { flow: 'orchestrator', station: 'wake', key: harnessSessionKeyJson(['acme/repo', '7']) };
const alive = { isPidAlive: () => true, processStartTime: () => 100 };
const dead = { isPidAlive: () => false, processStartTime: () => undefined };

let db: ConduitDB;
beforeEach(() => {
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
});
afterEach(() => {
  db.close();
});

describe('harness session id', () => {
  it('reads null for a key never used, then the id last recorded', () => {
    expect(readHarnessSession(db, REF)).toBeNull();
    recordHarnessSessionId(db, REF, 'sess-1', 10);
    recordHarnessSessionId(db, REF, 'sess-2', 20);
    expect(readHarnessSession(db, REF)).toMatchObject({ sessionId: 'sess-2', updatedAt: 20 });
    expect(readHarnessSession(db, { ...REF, key: harnessSessionKeyJson(['acme/repo', '8']) })).toBeNull();
    expect(readHarnessSession(db, { ...REF, station: 'other' })).toBeNull();
    expect(readHarnessSession(db, { ...REF, flow: 'other' })).toBeNull();
  });
});

describe('harness session lease', () => {
  it('is taken with the stored id, refused to another live process, and free again once released', () => {
    recordHarnessSessionId(db, REF, 'sess-1', 10);
    expect(acquireHarnessSessionLease(db, REF, 111, 20, alive)).toEqual({ acquired: true, sessionId: 'sess-1' });
    expect(acquireHarnessSessionLease(db, REF, 222, 21, alive)).toEqual({ acquired: false, holderPid: 111 });
    expect(releaseHarnessSessionLease(db, REF, 222)).toBe(true);
    // Release by a non-holder changes nothing.
    expect(acquireHarnessSessionLease(db, REF, 222, 22, alive)).toEqual({ acquired: false, holderPid: 111 });
    releaseHarnessSessionLease(db, REF, 111);
    expect(acquireHarnessSessionLease(db, REF, 222, 23, alive)).toEqual({ acquired: true, sessionId: 'sess-1' });
  });

  it('creates the row for a new key, with no session id', () => {
    expect(acquireHarnessSessionLease(db, REF, 111, 20, alive)).toEqual({ acquired: true, sessionId: null });
    expect(readHarnessSession(db, REF)).toMatchObject({ sessionId: null, holderPid: 111 });
  });

  it('replaces a holder that is gone', () => {
    acquireHarnessSessionLease(db, REF, 111, 20, alive);
    expect(acquireHarnessSessionLease(db, REF, 222, 21, dead)).toEqual({ acquired: true, sessionId: null });
    expect(readHarnessSession(db, REF)!.holderPid).toBe(222);
  });

  it('lets the holding process take its own lease again', () => {
    acquireHarnessSessionLease(db, REF, 111, 20, alive);
    expect(acquireHarnessSessionLease(db, REF, 111, 21, alive).acquired).toBe(true);
  });

  it('keeps the stored id across lease changes', () => {
    acquireHarnessSessionLease(db, REF, 111, 20, alive);
    recordHarnessSessionId(db, REF, 'sess-9', 21);
    releaseHarnessSessionLease(db, REF, 111);
    expect(readHarnessSession(db, REF)).toMatchObject({ sessionId: 'sess-9', holderPid: null });
  });
});

describe('dropHarnessSession', () => {
  it('forgets the key, so the next lease reads no session id', () => {
    recordHarnessSessionId(db, REF, 'sess-1', 10);
    expect(dropHarnessSession(db, REF, alive)).toEqual({ dropped: true, sessionId: 'sess-1' });
    expect(readHarnessSession(db, REF)).toBeNull();
    expect(acquireHarnessSessionLease(db, REF, 111, 20, alive)).toEqual({ acquired: true, sessionId: null });
  });

  it('refuses while a live invocation holds the key, and says nothing is there for an unknown key', () => {
    acquireHarnessSessionLease(db, REF, 111, 20, alive);
    expect(dropHarnessSession(db, REF, alive)).toEqual({ dropped: false, reason: 'in_use', holderPid: 111 });
    expect(dropHarnessSession(db, REF, dead)).toMatchObject({ dropped: true });
    expect(dropHarnessSession(db, REF, alive)).toEqual({ dropped: false, reason: 'not_found' });
  });
});

describe('a lease whose pid was reused', () => {
  const recycled = { isPidAlive: () => true, processStartTime: () => 999 };

  it('is taken over when the live pid started at another time than the holder recorded', () => {
    expect(acquireHarnessSessionLease(db, REF, 111, 20, alive).acquired).toBe(true);
    // Another process now has pid 111, started later: the recorded holder is gone.
    expect(acquireHarnessSessionLease(db, REF, 222, 21, recycled)).toMatchObject({ acquired: true });
  });

  it('is not taken over while the pid still has the recorded start time, and drop refuses it too', () => {
    acquireHarnessSessionLease(db, REF, 111, 20, alive);
    expect(acquireHarnessSessionLease(db, REF, 222, 21, alive)).toMatchObject({ acquired: false, holderPid: 111 });
    expect(dropHarnessSession(db, REF, recycled)).toMatchObject({ dropped: true });
  });
});

describe('dropHarnessSession removeFiles', () => {
  it('runs inside the write transaction, for a known key and for one with no row', () => {
    const inTx: boolean[] = [];
    const removeFiles = (): void => {
      inTx.push(db.getStateDb().inTransaction);
    };
    recordHarnessSessionId(db, REF, 'sess-1', 10);
    expect(dropHarnessSession(db, REF, alive, removeFiles)).toMatchObject({ dropped: true });
    expect(dropHarnessSession(db, REF, alive, removeFiles)).toEqual({ dropped: false, reason: 'not_found' });
    expect(inTx).toEqual([true, true]);
  });

  it('does not run while a live invocation holds the key', () => {
    acquireHarnessSessionLease(db, REF, 111, 20, alive);
    let ran = false;
    dropHarnessSession(db, REF, alive, () => {
      ran = true;
    });
    expect(ran).toBe(false);
  });
});

describe('state DB v12 → v13 migration', () => {
  it('adds harness_sessions to a v12 state DB and stamps the current version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conduit-v13-'));
    try {
      const statePath = join(dir, 'state.sqlite');
      const journalPath = join(dir, 'journal.sqlite');
      openConduitDB({ stateDbPath: statePath, journalDbPath: journalPath }).close();
      const raw = new Database(statePath);
      raw.exec('DROP TABLE harness_sessions');
      raw.exec('PRAGMA user_version = 12');
      raw.close();

      const migrated = openConduitDB({ stateDbPath: statePath, journalDbPath: journalPath });
      try {
        recordHarnessSessionId(migrated, REF, 'sess-1', 1);
        expect(readHarnessSession(migrated, REF)!.sessionId).toBe('sess-1');
        const { user_version } = migrated.getStateDb().query('PRAGMA user_version').get() as { user_version: number };
        expect(user_version).toBe(SCHEMA_VERSION);
        expect(SCHEMA_VERSION).toBe(13);
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([5, 9, 11, 12])(
    'does not stamp the version before the whole ladder has run, so an interrupted upgrade from v%d is retried',
    (from) => {
      const dir = mkdtempSync(join(tmpdir(), 'conduit-v13-interrupt-'));
      try {
        const statePath = join(dir, 'state.sqlite');
        const journalPath = join(dir, 'journal.sqlite');
        openConduitDB({ stateDbPath: statePath, journalDbPath: journalPath }).close();
        const raw = new Database(statePath);
        raw.exec('DROP TABLE harness_sessions');
        // An index of that name makes the last migration step fail, as a crash after the earlier steps would.
        raw.exec('CREATE INDEX harness_sessions ON runs(holder_start_time)');
        raw.exec(`PRAGMA user_version = ${from}`);
        raw.close();

        expect(() => openConduitDB({ stateDbPath: statePath, journalDbPath: journalPath })).toThrow();
        const after = new Database(statePath);
        const { user_version } = after.query('PRAGMA user_version').get() as { user_version: number };
        expect(user_version).toBe(from);
        after.exec('DROP INDEX harness_sessions');
        after.close();

        const retried = openConduitDB({ stateDbPath: statePath, journalDbPath: journalPath });
        try {
          recordHarnessSessionId(retried, REF, 'sess-2', 1);
          expect(readHarnessSession(retried, REF)!.sessionId).toBe('sess-2');
          const v = retried.getStateDb().query('PRAGMA user_version').get() as { user_version: number };
          expect(v.user_version).toBe(SCHEMA_VERSION);
        } finally {
          retried.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

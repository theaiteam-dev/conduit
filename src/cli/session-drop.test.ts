/**
 * `conduit session drop <flow> <station> <key part>...` (issue #180): forget a
 * keyed harness station's session for one key, the stored id and its files,
 * so the next invocation with that key starts fresh.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import type { ModelAdapter } from '../worker/adapter';
import { main, type CliDeps, type CliIO } from './main';
import {
  acquireHarnessSessionLease, harnessSessionKeyJson, readHarnessSession, recordHarnessSessionId,
} from '../run/harness-sessions';
import { ensureHarnessSessionDir, harnessSessionDir, HARNESS_SESSIONS_DIRNAME } from '../worker/harness-session-store';

function makeIO(): CliIO & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l) };
}

const stubAdapter: ModelAdapter = {
  async call() {
    return { text: '{}', inputTokens: 1, outputTokens: 1, costUsd: 0 };
  },
};

let dir: string;
let db: ConduitDB;
let io: ReturnType<typeof makeIO>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-session-drop-'));
  db = openConduitDB({ stateDbPath: join(dir, 'conduit.sqlite'), journalDbPath: join(dir, 'journal.sqlite') });
  io = makeIO();
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function deps(): CliDeps {
  return {
    io, now: () => 1_000, db, adapter: stubAdapter, runEngine: async () => {},
    prereqs: [{ name: 'noop', check: () => ({ ok: true }) }],
  };
}

const REF = { flow: 'orchestrator', station: 'wake', key: harnessSessionKeyJson(['acme/repo', '7']) };
const storeDir = (): string => harnessSessionDir(join(dir, HARNESS_SESSIONS_DIRNAME), REF.flow, REF.station, REF.key);

describe('conduit session drop (issue #180)', () => {
  it('removes the stored id and the key\'s files, and says which session it was', async () => {
    recordHarnessSessionId(db, REF, 'sess-1', 10);
    ensureHarnessSessionDir(storeDir(), REF);
    const code = await main(['session', 'drop', 'orchestrator', 'wake', 'acme/repo', '7'], deps());
    expect(code).toBe(0);
    expect(io.lines.join('\n')).toContain('dropped (was sess-1)');
    expect(readHarnessSession(db, REF)).toBeNull();
    expect(existsSync(storeDir())).toBe(false);
  });

  it('leaves other keys alone', async () => {
    const other = { ...REF, key: harnessSessionKeyJson(['acme/repo', '8']) };
    recordHarnessSessionId(db, REF, 'sess-1', 10);
    recordHarnessSessionId(db, other, 'sess-2', 10);
    expect(await main(['session', 'drop', 'orchestrator', 'wake', 'acme/repo', '7'], deps())).toBe(0);
    expect(readHarnessSession(db, other)!.sessionId).toBe('sess-2');
  });

  it('exits 1 for a key with no stored session, still removing stray files', async () => {
    ensureHarnessSessionDir(storeDir(), REF);
    expect(await main(['session', 'drop', 'orchestrator', 'wake', 'acme/repo', '7'], deps())).toBe(1);
    expect(io.errors.join('\n')).toContain('no stored session');
    expect(existsSync(storeDir())).toBe(false);
  });

  it('refuses while a live invocation holds the key, and keeps its files', async () => {
    recordHarnessSessionId(db, REF, 'sess-1', 10);
    ensureHarnessSessionDir(storeDir(), REF);
    // This test process is alive, and is not the CLI's caller in any sense that matters to the lease.
    acquireHarnessSessionLease(db, REF, process.pid, 1);
    expect(await main(['session', 'drop', 'orchestrator', 'wake', 'acme/repo', '7'], deps())).toBe(1);
    expect(io.errors.join('\n')).toContain('in use by process');
    expect(readHarnessSession(db, REF)!.sessionId).toBe('sess-1');
    expect(existsSync(storeDir())).toBe(true);
  });

  it('prints usage for a missing key or an unknown subcommand', async () => {
    expect(await main(['session', 'drop', 'orchestrator', 'wake'], deps())).toBe(1);
    expect(await main(['session', 'list'], deps())).toBe(1);
    expect(io.errors.join('\n')).toContain('usage: conduit session drop <flow> <station> <key part>...');
  });
});

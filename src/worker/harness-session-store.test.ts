/** harness-session-store (issue #180): where a keyed session's files live, and how they move. */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureHarnessSessionDir, harnessSessionDir, harnessSessionsRoot, isValidSessionId, persistSession,
  removeHarnessSessionDir, stageStoredSession, storedSessionPresent,
} from './harness-session-store';

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'conduit-session-store-'));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const ID = '0b6f2a4e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';

/** A config dir as the CLI leaves it: the session's files, another session's, and unrelated state. */
function configDirWith(id: string, text: string): string {
  const dir = mkdtempSync(join(scratch, 'config-'));
  const slug = join(dir, 'projects', '-work-project');
  mkdirSync(join(slug, id, 'subagents'), { recursive: true });
  writeFileSync(join(slug, `${id}.jsonl`), text);
  writeFileSync(join(slug, id, 'subagents', 'agent-1.jsonl'), 'sub');
  writeFileSync(join(slug, 'other-session.jsonl'), 'not this one');
  writeFileSync(join(dir, '.claude.json'), '{}');
  mkdirSync(join(dir, 'plugins'));
  return dir;
}

describe('harnessSessionsRoot', () => {
  it('is harness-sessions/ next to the state DB, and absent for an in-memory DB', () => {
    expect(harnessSessionsRoot('/data/conduit.sqlite')).toBe('/data/harness-sessions');
    expect(harnessSessionsRoot(':memory:')).toBeUndefined();
    expect(harnessSessionsRoot('')).toBeUndefined();
    expect(harnessSessionsRoot(undefined)).toBeUndefined();
  });
});

describe('harnessSessionDir', () => {
  it('is one directory per (flow, station, key), named by a hash', () => {
    const a = harnessSessionDir('/root', 'flow', 'station', '["a"]');
    expect(a.startsWith('/root/')).toBe(true);
    expect(a).toMatch(/^\/root\/[0-9a-f]{32}$/);
    expect(harnessSessionDir('/root', 'flow', 'station', '["a"]')).toBe(a);
    expect(harnessSessionDir('/root', 'flow', 'station', '["b"]')).not.toBe(a);
    expect(harnessSessionDir('/root', 'flow', 'other', '["a"]')).not.toBe(a);
    expect(harnessSessionDir('/root', 'other', 'station', '["a"]')).not.toBe(a);
    // A key part that looks like a path never becomes one.
    expect(harnessSessionDir('/root', 'flow', 'station', '["../../etc"]')).toMatch(/^\/root\/[0-9a-f]{32}$/);
  });

  it('is created owner-only, with a key.json naming what it holds', () => {
    const dir = harnessSessionDir(join(scratch, 'root'), 'f', 's', '["k"]');
    ensureHarnessSessionDir(dir, { flow: 'f', station: 's', key: '["k"]' });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(dir, 'key.json'), 'utf-8'))).toEqual({ flow: 'f', station: 's', key: '["k"]' });
    expect(statSync(join(dir, 'key.json')).mode & 0o777).toBe(0o600);
  });
});

describe('persistSession and stageStoredSession', () => {
  it('copies out only the session\'s own files, and stages them back at the same path', () => {
    const store = join(scratch, 'store');
    mkdirSync(store);
    expect(persistSession(configDirWith(ID, 'turn 1'), store, ID)).toBe(true);
    expect(storedSessionPresent(store, ID)).toBe(true);
    const stored = (readdirSync(join(store, 'session'), { recursive: true }) as string[]).sort();
    expect(stored).toEqual([
      'projects',
      'projects/-work-project',
      `projects/-work-project/${ID}`,
      `projects/-work-project/${ID}.jsonl`,
      `projects/-work-project/${ID}/subagents`,
      `projects/-work-project/${ID}/subagents/agent-1.jsonl`,
    ]);
    expect(statSync(join(store, 'session', 'projects', '-work-project', `${ID}.jsonl`)).mode & 0o777).toBe(0o600);

    const fresh = mkdtempSync(join(scratch, 'fresh-'));
    stageStoredSession(store, fresh);
    expect(readFileSync(join(fresh, 'projects', '-work-project', `${ID}.jsonl`), 'utf-8')).toBe('turn 1');
  });

  it('replaces the stored session with the newer one', () => {
    const store = join(scratch, 'store');
    mkdirSync(store);
    persistSession(configDirWith(ID, 'turn 1'), store, ID);
    const next = '1f1f1f1f-2e2e-4d4d-8c8c-3b3b3b3b3b3b';
    expect(persistSession(configDirWith(next, 'other'), store, next)).toBe(true);
    expect(storedSessionPresent(store, next)).toBe(true);
    expect(storedSessionPresent(store, ID)).toBe(false);
    expect(readdirSync(store).sort()).toEqual(['session']);
  });

  it('leaves the store as it was when the config dir holds no transcript for the id', () => {
    const store = join(scratch, 'store');
    mkdirSync(store);
    persistSession(configDirWith(ID, 'turn 1'), store, ID);
    expect(persistSession(mkdtempSync(join(scratch, 'empty-')), store, ID)).toBe(false);
    expect(storedSessionPresent(store, ID)).toBe(true);
  });

  it('refuses an id that is not a plain session id, so it never names a path', () => {
    expect(isValidSessionId(ID)).toBe(true);
    for (const bad of ['', '../x', 'a/b', '.hidden', 'x'.repeat(200)]) expect(isValidSessionId(bad)).toBe(false);
    const store = join(scratch, 'store');
    mkdirSync(store);
    expect(persistSession(configDirWith(ID, 't'), store, '../x')).toBe(false);
    expect(storedSessionPresent(store, '../x')).toBe(false);
  });

  it('removeHarnessSessionDir deletes the key\'s directory', () => {
    const dir = harnessSessionDir(join(scratch, 'root'), 'f', 's', '["k"]');
    ensureHarnessSessionDir(dir, { flow: 'f', station: 's', key: '["k"]' });
    removeHarnessSessionDir(dir);
    expect(existsSync(dir)).toBe(false);
  });
});

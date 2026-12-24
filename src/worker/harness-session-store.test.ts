/** harness-session-store (issue #180): where a keyed session's files live, and how they move. */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { closeSync, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkRunAsSessionStore, ensureHarnessSessionDir, harnessSessionDir, harnessSessionsRoot, isValidSessionId, persistSession,
  removeHarnessSessionDir, readStoredBaselineText, recoverInterruptedSwap, stageStoredSession, storedSessionPresent, swapInSession, withParentOpen,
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

  it('is absolute when the state DB path is relative', () => {
    expect(harnessSessionsRoot('data/state.db')).toBe(join(process.cwd(), 'data', 'harness-sessions'));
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

describe('the copy never follows a link the child planted (issue #180)', () => {
  /** Every path under `dir`, relative, with whether it is a link. */
  function tree(dir: string, prefix = ''): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const st = lstatSync(join(dir, name));
      out.push(st.isSymbolicLink() ? `${rel} -> link` : rel);
      if (st.isDirectory()) out.push(...tree(join(dir, name), rel));
    }
    return out;
  }

  /** A file and a directory outside the config dir, with modes the kernel must not change. */
  function targets(): { file: string; dir: string; inner: string } {
    const outside = mkdtempSync(join(scratch, 'outside-'));
    const file = join(outside, 'secret.txt');
    writeFileSync(file, 'SECRET-FILE');
    chmodSync(file, 0o644);
    const dir = join(outside, 'tree');
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const inner = join(dir, 'inner.txt');
    writeFileSync(inner, 'SECRET-DIR');
    chmodSync(inner, 0o644);
    return { file, dir, inner };
  }

  function storeText(store: string): string {
    const parts: string[] = [];
    const walk = (d: string): void => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const st = lstatSync(p);
        if (st.isDirectory()) walk(p);
        else if (st.isFile()) parts.push(readFileSync(p, 'utf-8'));
      }
    };
    walk(store);
    return parts.join('\n');
  }

  it('skips a link to a file and a link to a directory under <id>/, and leaves their targets\' modes alone', () => {
    const t = targets();
    const config = configDirWith(ID, 'turn 1');
    const sub = join(config, 'projects', '-work-project', ID);
    symlinkSync(t.file, join(sub, 'file-link.jsonl'));
    symlinkSync(t.dir, join(sub, 'dir-link'));
    const store = join(scratch, 'store');
    mkdirSync(store);

    expect(persistSession(config, store, ID)).toBe(true);

    expect(statSync(t.file).mode & 0o777).toBe(0o644);
    expect(statSync(t.dir).mode & 0o777).toBe(0o755);
    expect(statSync(t.inner).mode & 0o777).toBe(0o644);
    expect(tree(store).sort()).toEqual([
      'session',
      'session/projects',
      'session/projects/-work-project',
      `session/projects/-work-project/${ID}`,
      `session/projects/-work-project/${ID}.jsonl`,
      `session/projects/-work-project/${ID}/subagents`,
      `session/projects/-work-project/${ID}/subagents/agent-1.jsonl`,
    ]);
    expect(storeText(store)).not.toContain('SECRET');
  });

  it('treats a transcript replaced by a link as no transcript: nothing is kept and the old store stays', () => {
    const t = targets();
    const store = join(scratch, 'store');
    mkdirSync(store);
    expect(persistSession(configDirWith(ID, 'turn 1'), store, ID)).toBe(true);

    const config = configDirWith(ID, 'unused');
    const transcript = join(config, 'projects', '-work-project', `${ID}.jsonl`);
    rmSync(transcript);
    symlinkSync(t.file, transcript);

    expect(persistSession(config, store, ID)).toBe(false);
    expect(statSync(t.file).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(store, 'session', 'projects', '-work-project', `${ID}.jsonl`), 'utf-8')).toBe('turn 1');
    expect(storeText(store)).not.toContain('SECRET');
    expect(readdirSync(store)).toEqual(['session']);
  });

  it('skips a linked project slug, and a stored transcript that is a link is not present', () => {
    const t = targets();
    const config = mkdtempSync(join(scratch, 'config-'));
    mkdirSync(join(config, 'projects'));
    const realSlug = join(scratch, 'elsewhere');
    mkdirSync(realSlug);
    writeFileSync(join(realSlug, `${ID}.jsonl`), 'via a linked slug');
    symlinkSync(realSlug, join(config, 'projects', '-work-project'));
    const store = join(scratch, 'store');
    mkdirSync(store);
    expect(persistSession(config, store, ID)).toBe(false);

    const planted = join(store, 'session', 'projects', '-work-project');
    mkdirSync(planted, { recursive: true });
    symlinkSync(t.file, join(planted, `${ID}.jsonl`));
    expect(storedSessionPresent(store, ID)).toBe(false);
  });

  it('stages back only real files and directories', () => {
    const t = targets();
    const store = join(scratch, 'store');
    mkdirSync(store);
    expect(persistSession(configDirWith(ID, 'turn 1'), store, ID)).toBe(true);
    // A link that reached the store by any route is not copied into the next config dir.
    symlinkSync(t.dir, join(store, 'session', 'projects', '-work-project', ID, 'dir-link'));
    const next = mkdtempSync(join(scratch, 'next-'));
    stageStoredSession(store, next);
    expect(tree(next).some((p) => p.includes('dir-link'))).toBe(false);
    expect(readFileSync(join(next, 'projects', '-work-project', `${ID}.jsonl`), 'utf-8')).toBe('turn 1');
    expect(statSync(t.dir).mode & 0o777).toBe(0o755);
  });
});

describe('swapInSession (issue #180)', () => {
  const layout = (): { current: string; staging: string } => {
    const current = join(scratch, 'session');
    const staging = join(scratch, 'session.new-1');
    mkdirSync(current);
    writeFileSync(join(current, 'marker'), 'old');
    mkdirSync(staging);
    writeFileSync(join(staging, 'marker'), 'new');
    return { current, staging };
  };

  it('puts the new session in place and removes the old copy', () => {
    const { current, staging } = layout();
    swapInSession(current, staging);
    expect(readFileSync(join(current, 'marker'), 'utf-8')).toBe('new');
    expect(readdirSync(scratch).filter((n) => n.includes('.old-'))).toEqual([]);
  });

  it('puts the old session back when the second rename fails, and rethrows', () => {
    const { current, staging } = layout();
    let calls = 0;
    const failing = (from: string, to: string): void => {
      calls += 1;
      if (calls === 2) throw new Error('rename failed');
      renameSync(from, to);
    };
    expect(() => swapInSession(current, staging, failing)).toThrow('rename failed');
    expect(readFileSync(join(current, 'marker'), 'utf-8')).toBe('old');
    expect(readdirSync(scratch).filter((n) => n.includes('.old-'))).toEqual([]);
  });

  it('is not a failure when only removing the old copy fails: the new session is in place', () => {
    const { current, staging } = layout();
    // Make the moved-aside copy impossible to remove: the rename hook leaves a read-only directory behind.
    const hook = (from: string, to: string): void => {
      renameSync(from, to);
      if (from === current) {
        mkdirSync(join(to, 'locked'));
        writeFileSync(join(to, 'locked', 'f'), 'x');
        chmodSync(join(to, 'locked'), 0o500);
      }
    };
    try {
      swapInSession(current, staging, hook);
      expect(readFileSync(join(current, 'marker'), 'utf-8')).toBe('new');
    } finally {
      for (const n of readdirSync(scratch).filter((x) => x.includes('.old-'))) {
        chmodSync(join(scratch, n, 'locked'), 0o700);
      }
    }
  });
});

describe('recoverInterruptedSwap (issue #180)', () => {
  it('moves the previous session back when a swap died between its renames, and removes dead leftovers', () => {
    const store = join(scratch, 'store');
    mkdirSync(join(store, 'session.old-aa'), { recursive: true });
    writeFileSync(join(store, 'session.old-aa', 'marker'), 'previous');
    mkdirSync(join(store, 'session.new-bb'));
    recoverInterruptedSwap(store);
    expect(readFileSync(join(store, 'session', 'marker'), 'utf-8')).toBe('previous');
    expect(readdirSync(store)).toEqual(['session']);
  });

  it('leaves a present session alone and only removes the leftovers', () => {
    const store = join(scratch, 'store');
    mkdirSync(join(store, 'session'), { recursive: true });
    writeFileSync(join(store, 'session', 'marker'), 'current');
    mkdirSync(join(store, 'session.old-aa'));
    recoverInterruptedSwap(store);
    expect(readFileSync(join(store, 'session', 'marker'), 'utf-8')).toBe('current');
    expect(readdirSync(store)).toEqual(['session']);
  });

  it('does nothing for a directory that is missing or clean', () => {
    recoverInterruptedSwap(join(scratch, 'nowhere'));
    const store = join(scratch, 'clean');
    mkdirSync(store);
    recoverInterruptedSwap(store);
    expect(readdirSync(store)).toEqual([]);
  });
});

describe('persistSession with a baseline (issue #180)', () => {
  it('writes baseline.json beside the transcript with mode 0600, and readStoredBaselineText reads it back', () => {
    const config = configDirWith(ID, 'turn 1');
    const store = join(scratch, 'store');
    mkdirSync(store);
    expect(persistSession(config, store, ID, '{"sessionId":"x"}\n')).toBe(true);
    expect(readdirSync(join(store, 'session')).sort()).toEqual(['baseline.json', 'projects']);
    expect(statSync(join(store, 'session', 'baseline.json')).mode & 0o777).toBe(0o600);
    expect(readStoredBaselineText(store)).toBe('{"sessionId":"x"}\n');
  });

  it('replaces the previous baseline with the new one in the same swap', () => {
    const config = configDirWith(ID, 'turn 1');
    const store = join(scratch, 'store');
    mkdirSync(store);
    persistSession(config, store, ID, 'first\n');
    persistSession(config, store, ID, 'second\n');
    expect(readStoredBaselineText(store)).toBe('second\n');
    expect(readdirSync(store)).toEqual(['session']);
  });

  it('reads no baseline when there is none, when it is a link, or when it is far too large', () => {
    const config = configDirWith(ID, 'turn 1');
    const store = join(scratch, 'store');
    mkdirSync(store);
    persistSession(config, store, ID);
    expect(readStoredBaselineText(store)).toBeUndefined();
    const target = join(scratch, 'elsewhere.json');
    writeFileSync(target, 'secret');
    symlinkSync(target, join(store, 'session', 'baseline.json'));
    expect(readStoredBaselineText(store)).toBeUndefined();
    rmSync(join(store, 'session', 'baseline.json'));
    writeFileSync(join(store, 'session', 'baseline.json'), 'x'.repeat(70 * 1024));
    expect(readStoredBaselineText(store)).toBeUndefined();
  });
});

// fchmodKeepingSetgid calls libc, which only a Linux host provides: the engine-image job runs these.
const describeLinux = process.platform === 'linux' ? describe : describe.skip;
describeLinux('withParentOpen (issue #182)', () => {
  it('reports the failure of the work when restoring the mode fails too', () => {
    const dir = join(scratch, 'parent');
    mkdirSync(dir, { mode: 0o700 });
    const fd = openSync(dir, 'r');
    expect(() =>
      withParentOpen(fd, () => {
        closeSync(fd); // the restoring fchmod now fails with EBADF
        throw new Error('the work failed');
      }),
    ).toThrow('the work failed');
  });

  it('returns what the work returns and restores the mode', () => {
    const dir = join(scratch, 'parent2');
    mkdirSync(dir, { mode: 0o700 });
    const fd = openSync(dir, 'r');
    try {
      expect(withParentOpen(fd, () => 7)).toBe(7);
      expect(fstatSync(fd).mode & 0o7777).toBe(0o710);
    } finally {
      closeSync(fd);
    }
  });
});

describe('checkRunAsSessionStore (issue #182)', () => {
  it('says when its scratch directory could not be removed, with the check\'s own result', () => {
    const spec = { user: { name: 'nobody-here', uid: 4242, gid: 4242 } } as never;
    const reason = checkRunAsSessionStore(join(scratch, 'sessions'), spec, () => {
      throw new Error('EBUSY');
    });
    expect(reason).toContain('could not be removed: EBUSY');
  });
});

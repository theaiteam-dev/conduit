/** Issue #232: conduit backup and backup verify, on real database files. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdBackup } from '../cli/backup';
import { openConduitDB, SCHEMA_VERSION, type ConduitDB } from '../persistence/db';
import { acquireHarnessSessionLease, readHarnessSession, recordHarnessSessionId } from '../run/harness-sessions';
import { acquireResumeLease } from '../run/interruption';
import { pruneRunFolders } from '../run/retention';
import { getRunCleanup } from '../run/run-cleanup';
import { cleanRunFolder } from '../run/run-folder';
import type { FlowConfig } from '../types/kernel';
import {
  copySessionForBackup, ensureHarnessSessionDir, ensureRunAsSessionSlot, harnessSessionDir, runAsSessionSlot, storedSessionPresent,
} from '../worker/harness-session-store';
import { setRunAsHelperForTesting, type RunAsSpec } from '../worker/run-as';
import { createBackup, type BackupDeps } from './backup';
import { BUSY_TIMEOUT_MS } from './databases';
import { openDestination } from './destination';
import { formatManifest, listTree, MANIFEST_FILE, type BackupManifest } from './manifest';
import { verifyBackup } from './verify';

const isRoot = process.getuid?.() === 0;
const itNotRoot = isRoot ? it.skip : it;
const itLinux = process.platform === 'linux' ? it : it.skip;

let root: string;
let live: { stateDbPath: string; journalDbPath: string };
let db: ConduitDB;
let journalDb: Database;
let vault: string;
let dest: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'conduit-backup-'));
  mkdirSync(join(root, 'data'));
  live = { stateDbPath: join(root, 'data', 'state.db'), journalDbPath: join(root, 'data', 'journal.db') };
  db = openConduitDB(live);
  journalDb = new Database(live.journalDbPath);
  vault = join(root, 'vault');
  mkdirSync(vault);
  dest = join(vault, 'conduit');
});
afterEach(() => {
  setRunAsHelperForTesting();
  db.close();
  journalDb.close();
  rmSync(root, { recursive: true, force: true });
});

const backup = (deps?: BackupDeps) => createBackup(live, dest, deps);
const problems = (folder = dest) => verifyBackup(folder).problems.map((p) => [p.code, p.path]);

function addRun(id: string): void {
  db.getStateDb().query("INSERT INTO runs (run_id, flow, input_fingerprint, status, created_at) VALUES (?, 'f', 'x', 'running', 1)").run(id);
  journalDb.query("INSERT INTO card_log (run_id, card_id, station, attempt, kind) VALUES (?, ?, 's', 1, 'entered_lane')").run(id, `entry-${id}`);
}
const runsIn = (folder: string): string[] => {
  const copy = new Database(join(folder, 'conduit.sqlite'), { readonly: true });
  try {
    return (copy.query('SELECT run_id FROM runs ORDER BY 1').all() as Array<{ run_id: string }>).map((r) => r.run_id);
  } finally {
    copy.close();
  }
};

describe('conduit backup', () => {
  it('writes both databases as single files, a manifest and private modes, and the live files keep theirs', () => {
    addRun('one');
    const before = statSync(live.stateDbPath);
    const { path, manifest } = backup();
    expect(path).toBe(dest);
    expect(readdirSync(dest).sort()).toEqual(['conduit.journal.sqlite', 'conduit.sqlite', 'manifest.json']);
    expect(statSync(dest).mode & 0o777).toBe(0o700);
    for (const file of readdirSync(dest)) expect(statSync(join(dest, file)).mode & 0o777).toBe(0o600);
    expect(manifest).toMatchObject({
      schema: 'conduit.backup/v1', complete: true, sessions: { included: 0, skipped: [] },
      databases: { state: { schema_version: SCHEMA_VERSION }, journal: { schema_version: null } },
    });
    expect(manifest.files.map((f) => f.path)).toEqual(['conduit.journal.sqlite', 'conduit.sqlite']);
    expect(manifest.engine_version).toBe(JSON.parse(readFileSync(join(import.meta.dir, '../../package.json'), 'utf8')).version);
    expect(problems()).toEqual([]);
    expect(runsIn(dest)).toEqual(['one']);
    const after = statSync(live.stateDbPath);
    expect([after.uid, after.gid, after.mode, after.ino]).toEqual([before.uid, before.gid, before.mode, before.ino]);
    // Nothing is left beside it.
    expect(readdirSync(vault)).toEqual(['conduit']);
  });

  it('takes the state copy before the journal copy, so the journal has every row behind the state', () => {
    addRun('one');
    // Between the copies the kernel journals a step, then moves the card.
    backup({ onStep: (step) => { if (step === 'journal') addRun('late'); } });
    expect(runsIn(dest)).toEqual(['one']);
    const journal = new Database(join(dest, 'conduit.journal.sqlite'), { readonly: true });
    expect(journal.query('SELECT DISTINCT run_id FROM card_log ORDER BY 1').values()).toEqual([['late'], ['one']]);
    journal.close();
  });

  it('copies again when a run was deleted between the two copies, and gives up when that goes on', () => {
    for (const id of ['a', 'b', 'c', 'd']) addRun(id);
    const doomed = ['a'];
    backup({ onStep: (step) => { if (step === 'journal' && doomed.length > 0) db.deleteRun(doomed.pop()!); } });
    expect(runsIn(dest)).toEqual(['b', 'c', 'd']);

    // The journal rows are gone and the state rows are not yet: `run delete` is between its two steps.
    addRun('e');
    let copies = 0;
    backup({ onStep: (step) => {
      if (step === 'state') copies += 1;
      if (step === 'journal' && copies === 1) journalDb.query("DELETE FROM card_log WHERE run_id = 'e'").run();
    } });
    expect(copies).toBe(2);

    const more = ['b', 'c', 'd'];
    expect(() => backup({ onStep: (step) => { if (step === 'journal') db.deleteRun(more.pop()!); } })).toThrow('runs were being deleted');
    expect(problems()).toEqual([]);
  });

  it('works while another connection holds the write lock, and does not wait for it', () => {
    addRun('one');
    db.getStateDb().exec('BEGIN IMMEDIATE');
    const started = Date.now();
    backup();
    // A copy that waited for the lock would take at least this long, and then fail.
    expect(Date.now() - started).toBeLessThan(BUSY_TIMEOUT_MS);
    db.getStateDb().exec('ROLLBACK');
    expect(problems()).toEqual([]);
  });

  it.each([SCHEMA_VERSION + 7, 12])('copies a database at schema version %d as it is', (found) => {
    db.getStateDb().exec(`PRAGMA user_version = ${found}`);
    if (found < 13) db.getStateDb().exec('DROP TABLE harness_sessions');
    expect(backup().manifest.databases.state.schema_version).toBe(found);
    expect((db.getStateDb().query('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(found);
    const { manifest, problems: bad } = verifyBackup(dest);
    expect(bad).toEqual([]);
    expect(manifest!.databases.state.schema_version).toBe(found);
  });

  it('refuses a missing database, and one that is not a Conduit state database', () => {
    expect(() => createBackup({ ...live, journalDbPath: join(root, 'none.db') }, dest)).toThrow('journal database not found');
    expect(() => createBackup({ ...live, stateDbPath: join(root, 'none.db') }, dest)).toThrow('state database not found');
    expect(existsSync(join(root, 'none.db'))).toBe(false);
    const other = join(root, 'other.db');
    new Database(other).exec('CREATE TABLE t (a)');
    expect(() => createBackup({ ...live, stateDbPath: other }, dest)).toThrow('is not a Conduit state database');
    expect(readdirSync(vault)).toEqual([]);
  });
});

describe('a backup that fails', () => {
  const steps = ['state', 'journal', 'sessions', 'manifest', 'commit'];

  it.each(steps)('at the %s step keeps the one before it and leaves nothing behind', (at) => {
    addRun('one');
    backup();
    const before = readFileSync(join(dest, MANIFEST_FILE), 'utf8');
    addRun('two');
    expect(() => backup({ onStep: (step) => { if (step === at) throw new Error('injected'); } })).toThrow('injected');
    expect(readFileSync(join(dest, MANIFEST_FILE), 'utf8')).toBe(before);
    expect(problems()).toEqual([]);
    expect(readdirSync(vault)).toEqual(['conduit']);
  });

  it.each(steps)('killed at the %s step leaves no finished folder, and the next one cleans up', (at) => {
    addRun('one');
    backup();
    addRun('two');
    const script = `
      import { createBackup } from ${JSON.stringify(join(import.meta.dir, 'backup.ts'))};
      createBackup(${JSON.stringify(live)}, ${JSON.stringify(dest)}, { onStep: (s) => { if (s === ${JSON.stringify(at)}) process.kill(process.pid, 'SIGKILL'); } });`;
    const killed = spawnSync(process.execPath, ['-e', script]);
    expect(killed.signal).toBe('SIGKILL');
    expect(problems()).toEqual([]);
    expect(runsIn(dest)).toEqual(['one']);
    const partial = readdirSync(vault).filter((name) => name !== 'conduit');
    expect(partial).toHaveLength(1);
    expect(partial[0]).toStartWith('.conduit.partial-');
    if (at !== 'commit') expect(problems(join(vault, partial[0]!))).toEqual([['not_a_backup', MANIFEST_FILE]]);
    backup();
    expect(readdirSync(vault)).toEqual(['conduit']);
    expect(runsIn(dest)).toEqual(['one', 'two']);
  });

  it('killed between the two renames: verify names the previous backup, and the next backup puts it back first', () => {
    addRun('one');
    backup();
    renameSync(dest, join(vault, '.conduit.previous'));
    expect(verifyBackup(dest).problems[0]!.message).toContain(join(vault, '.conduit.previous'));
    expect(() => backup({ onStep: () => { throw new Error('injected'); } })).toThrow('injected');
    expect(problems()).toEqual([]);
    expect(readdirSync(vault)).toEqual(['conduit']);
  });

  it.each(['before', 'after'])('puts the previous backup back on an error just %s the last rename', (when) => {
    addRun('one');
    backup();
    addRun('two');
    let renames = 0;
    const rename = (from: Parameters<typeof renameSync>[0], to: Parameters<typeof renameSync>[1]) => {
      const last = ++renames === 2;
      if (last && when === 'before') throw new Error('rename failed');
      renameSync(from, to);
      if (last) throw new Error('rename failed');
    };
    expect(() => backup({ openDestination: (folder, files) => openDestination(folder, files, rename) })).toThrow('rename failed');
    expect(runsIn(dest)).toEqual(['one']);
    expect(problems()).toEqual([]);
    expect(readdirSync(vault)).toEqual(['conduit']);
  });

  itNotRoot('on a read-only destination says so', () => {
    chmodSync(vault, 0o500);
    try {
      expect(() => backup()).toThrow('EACCES');
    } finally {
      chmodSync(vault, 0o700);
    }
    expect(readdirSync(vault)).toEqual([]);
  });
});

describe('the destination', () => {
  it('replaces an empty folder, and nothing that is not a backup', () => {
    mkdirSync(dest);
    backup();
    expect(problems()).toEqual([]);

    writeFileSync(join(dest, 'notes.txt'), 'mine');
    expect(() => backup()).toThrow("is not a Conduit backup (it has 'notes.txt')");
    expect(readFileSync(join(dest, 'notes.txt'), 'utf8')).toBe('mine');
    rmSync(join(dest, 'notes.txt'));
    rmSync(join(dest, MANIFEST_FILE));
    expect(() => backup()).toThrow('it has no manifest.json');

    rmSync(dest, { recursive: true });
    writeFileSync(dest, 'a file');
    expect(() => backup()).toThrow('is not a folder');
    rmSync(dest);
    symlinkSync(join(root, 'data'), dest);
    expect(() => backup()).toThrow('is not a folder');
  });

  it('is never the folder of the live files, also when a backup was restored there with its manifest', () => {
    dest = join(root, 'data');
    writeFileSync(join(dest, MANIFEST_FILE), '{}');
    expect(() => backup()).toThrow('the live file');
    expect(existsSync(live.stateDbPath)).toBe(true);
    dest = join(root, 'data', 'harness-sessions');
    expect(() => backup()).toThrow('the live file');
    // The store does not exist yet, and the live files are named through a link.
    symlinkSync(join(root, 'data'), join(root, 'link'));
    live = { stateDbPath: join(root, 'link', 'state.db'), journalDbPath: join(root, 'link', 'journal.db') };
    expect(() => backup()).toThrow('the live file');
  });

  it('needs its parent folder, and does not make it', () => {
    dest = join(root, 'not-mounted', 'conduit');
    expect(() => backup()).toThrow('does not exist');
    expect(existsSync(join(root, 'not-mounted'))).toBe(false);
  });

  itLinux('that is a mount point is refused with a path that works', () => {
    dest = '/proc';
    expect(() => backup()).toThrow("'/proc' is a mount point, which cannot be replaced; name a folder inside it, such as '/proc/conduit'");
  });

  itLinux('takes one backup at a time', () => {
    let second: unknown;
    backup({ onStep: (step) => {
      if (step !== 'journal') return;
      try { backup(); } catch (err) { second = err; }
    } });
    expect(String(second)).toContain('another backup is being written');
    expect(problems()).toEqual([]);
  });
});

describe('keyed sessions', () => {
  const ref = { flow: 'f', station: 'wake', key: '["acme/repo","7"]' };
  const ID = '0f6c2d1e-1111-4222-8333-944455556666';
  const store = (key = ref) => harnessSessionDir(join(root, 'data', 'harness-sessions'), key.flow, key.station, key.key);
  const copyOf = (key = ref) => harnessSessionDir(join(dest, 'harness-sessions'), key.flow, key.station, key.key);
  const rowIn = (key = ref) => {
    const copy = new Database(join(dest, 'conduit.sqlite'), { readonly: true });
    try {
      return copy.query('SELECT session_id FROM harness_sessions WHERE session_key = ?').get(key.key);
    } finally {
      copy.close();
    }
  };
  function keep(id = ID, key = ref, text = 'remember zebra\n'): void {
    ensureHarnessSessionDir(store(key), key);
    const slug = join(store(key), 'session', 'projects', '-work');
    rmSync(join(store(key), 'session'), { recursive: true, force: true });
    mkdirSync(join(slug, id, 'subagents'), { recursive: true });
    writeFileSync(join(slug, `${id}.jsonl`), text);
    writeFileSync(join(slug, id, 'subagents', 'a.jsonl'), 'sub\n');
    writeFileSync(join(store(key), 'session', 'baseline.json'), '{}');
    recordHarnessSessionId(db, key, id, 5);
  }
  const free = () => expect(readHarnessSession(db, ref)?.holderPid ?? null).toBeNull();

  it('are copied with their lease held, and the lease is given back', () => {
    keep();
    let holder: number | null = null;
    const { manifest } = backup({ copySession: (...args) => {
      holder = readHarnessSession(db, ref)!.holderPid;
      return copySessionForBackup(...args);
    } });
    expect(holder!).toBe(process.pid);
    free();
    expect(manifest.sessions).toEqual({ included: 1, skipped: [] });
    expect(listTree(copyOf())).toEqual(listTree(store()));
    expect(storedSessionPresent(copyOf(), ID)).toBe(true);
    expect(problems()).toEqual([]);
  });

  it('in use are waited for, then named, and the backup says it is not complete', () => {
    keep();
    const free7 = { ...ref, key: '["free"]' };
    keep('0f6c2d1e-2222-4222-8333-944455556666', free7);
    const holder = Bun.spawn(['sleep', '60']);
    try {
      expect(acquireHarnessSessionLease(db, ref, holder.pid, 1).acquired).toBe(true);
      const { manifest } = backup({ sessionWaitMs: 0 });
      expect(manifest.complete).toBe(false);
      expect(manifest.sessions).toEqual({ included: 1, skipped: [{ ...ref, reason: `it is in use by process ${holder.pid}` }] });
      expect(existsSync(copyOf())).toBe(false);
      expect(existsSync(copyOf(free7))).toBe(true);
      expect(problems()).toEqual([]);
      expect(readHarnessSession(db, ref)?.holderPid).toBe(holder.pid);

      // Let go within the wait: complete.
      const done = Bun.spawn([process.execPath, '-e', `
        await Bun.sleep(700);
        new (require('bun:sqlite').Database)(${JSON.stringify(live.stateDbPath)}).exec('UPDATE harness_sessions SET holder_pid = NULL');`]);
      expect(backup({ sessionWaitMs: 20_000 }).manifest.sessions).toEqual({ included: 2, skipped: [] });
      done.kill();
    } finally {
      holder.kill('SIGKILL');
    }
  });

  it('that moved on after the state copy are kept with the id of the files, and dropped ones are left out', () => {
    keep();
    const dropped = { ...ref, key: '["dropped"]' };
    keep(ID, dropped);
    const NEW = '0f6c2d1e-3333-4222-8333-944455556666';
    const { manifest } = backup({ onStep: (step) => {
      if (step !== 'sessions') return;
      keep(NEW);
      db.getStateDb().query('DELETE FROM harness_sessions WHERE session_key = ?').run(dropped.key);
    } });
    expect(manifest.sessions.included).toBe(1);
    expect(rowIn()).toEqual({ session_id: NEW });
    expect(storedSessionPresent(copyOf(), NEW)).toBe(true);
    expect(rowIn(dropped)).toBeNull();
    expect(existsSync(copyOf(dropped))).toBe(false);
    expect(readHarnessSession(db, dropped)).toBeNull();
  });

  itNotRoot('with a file that cannot be read are named, not left out silently', () => {
    keep();
    const hidden = join(store(), 'session', 'projects', '-work', ID, 'subagents', 'a.jsonl');
    chmodSync(hidden, 0);
    const { manifest } = backup();
    expect(manifest.complete).toBe(false);
    expect(manifest.sessions.skipped[0]!.reason).toBe(`could not copy '${hidden}'`);
    expect(existsSync(copyOf())).toBe(false);
    free();
  });

  it('fail the whole backup when the disk is full', () => {
    keep();
    expect(() => backup({ copySession: () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); } })).toThrow('no space left');
    expect(readdirSync(vault)).toEqual([]);
    free();
  });

  it('in a schema this binary does not know are named, and no lease is taken', () => {
    keep();
    db.getStateDb().exec('ALTER TABLE harness_sessions RENAME COLUMN holder_pid TO owner_pid');
    expect(backup({ copySession: () => { throw new Error('must not be called'); } }).manifest)
      .toMatchObject({ complete: false, sessions: { included: 0, skipped: [{ ...ref, reason: expect.stringContaining('schema version') }] } });
    expect(db.getStateDb().query('SELECT owner_pid, holder_start_time, lease_acquired_at FROM harness_sessions').all())
      .toEqual([{ owner_pid: null, holder_start_time: null, lease_acquired_at: null }]);
  });

  it('whose files are already gone are not in the backup, and their row stays, as in the live store', () => {
    keep();
    rmSync(join(store(), 'session'), { recursive: true });
    expect(backup().manifest).toMatchObject({ complete: true, sessions: { included: 0, skipped: [] } });
    expect(rowIn()).toEqual({ session_id: ID });
    expect(existsSync(copyOf())).toBe(false);
    free();
  });

  describe('of a run_as login (issue #182), with the switch replaced by the test\'s own user', () => {
    const uid = process.getuid?.() ?? 0;
    const spec: RunAsSpec = { user: { name: 'agent', uid, gid: process.getgid?.() ?? 0, home: '/tmp' }, setpriv: '/usr/bin/setpriv' };
    const resolved = () => ({ ok: true as const, spec });
    const withLogin: BackupDeps = { copySession: (dir, id, dst) => copySessionForBackup(dir, id, dst, resolved) };

    function keepAsLogin(): string {
      setRunAsHelperForTesting((_spec, argv, input, options) => {
        const r = spawnSync(argv[0]!, argv.slice(1), {
          cwd: options?.cwd ?? '/', env: { ...options?.env, PATH: '/usr/bin:/bin', HOME: tmpdir() },
          ...(input !== undefined ? { input } : {}),
          stdio: [input !== undefined ? 'pipe' : 'ignore', options?.stdoutFd ?? 'pipe', 'pipe'],
        });
        return { status: r.status, stdout: r.stdout?.toString() ?? '', stderr: r.stderr?.toString().trim() ?? '' };
      });
      ensureHarnessSessionDir(store(), ref);
      ensureRunAsSessionSlot(store(), spec);
      const slug = join(runAsSessionSlot(store(), uid), 'session', 'projects', '-work');
      mkdirSync(join(slug, ID), { recursive: true });
      writeFileSync(join(slug, `${ID}.jsonl`), 'x'.repeat(3 << 20));
      writeFileSync(join(slug, ID, 'empty'), '');
      writeFileSync(join(store(), 'run-as-baseline.json'), '{"billed":1}');
      recordHarnessSessionId(db, ref, ID, 5);
      return slug;
    }

    itLinux('are read out by the login\'s helper, in the store\'s layout', () => {
      keepAsLogin();
      expect(backup(withLogin).manifest.sessions).toEqual({ included: 1, skipped: [] });
      expect(listTree(copyOf())).toEqual(listTree(store()));
      expect(spawnSync('diff', ['-r', store(), copyOf()]).status).toBe(0);
      expect(problems()).toEqual([]);
      free();
    });

    itLinux('whose folder has no transcript for the id leave nothing in the backup', () => {
      const slug = keepAsLogin();
      rmSync(join(slug, `${ID}.jsonl`));
      expect(backup(withLogin).manifest).toMatchObject({ complete: true, sessions: { included: 0, skipped: [] } });
      expect(existsSync(copyOf())).toBe(false);
      expect(problems()).toEqual([]);
      free();
    });

    itLinux('are named when the kernel cannot switch to the login, or finds a link among the files', () => {
      const slug = keepAsLogin();
      const { manifest } = backup();
      expect(manifest.complete).toBe(false);
      expect(manifest.sessions.skipped[0]!.reason).toContain(`as its owner, uid ${uid}`);

      symlinkSync('/etc/passwd', join(slug, 'planted'));
      const linked = backup(withLogin).manifest;
      expect(linked.complete).toBe(false);
      expect(linked.sessions.skipped[0]!.reason).toContain("planted' is not a regular file or directory");
      expect(existsSync(copyOf())).toBe(false);
      free();
    });
  });
});

describe('conduit backup verify', () => {
  beforeEach(() => {
    addRun('one');
    backup();
  });
  const flip = (file: string) => {
    const bytes = readFileSync(join(dest, file));
    bytes[bytes.length >> 1]! ^= 1;
    writeFileSync(join(dest, file), bytes);
  };

  it.each(['conduit.sqlite', 'conduit.journal.sqlite'])('detects one changed byte in %s', (file) => {
    flip(file);
    expect(problems()).toEqual([['file_changed', file]]);
  });

  it('detects a missing, a shortened and an added file', () => {
    rmSync(join(dest, 'conduit.journal.sqlite'));
    writeFileSync(join(dest, 'conduit.sqlite'), readFileSync(join(dest, 'conduit.sqlite')).subarray(0, 4096));
    writeFileSync(join(dest, 'conduit.sqlite-wal'), 'x');
    expect(problems().sort()).toEqual([
      ['file_changed', 'conduit.sqlite'], ['file_missing', 'conduit.journal.sqlite'], ['file_unexpected', 'conduit.sqlite-wal'],
    ]);
  });

  it('detects a database at another schema version than the manifest says, and opens no file that a manifest names elsewhere', () => {
    const file = join(dest, MANIFEST_FILE);
    const { manifest_sha256: _, ...manifest } = JSON.parse(readFileSync(file, 'utf8')) as BackupManifest & { manifest_sha256: string };
    const { state, journal } = manifest.databases;
    writeFileSync(file, formatManifest({ ...manifest, databases: { state: { ...state, schema_version: 3 }, journal: { ...journal, schema_version: 4 } } }));
    expect(problems()).toEqual([['database_damaged', 'conduit.sqlite'], ['database_damaged', 'conduit.journal.sqlite']]);
    expect(verifyBackup(dest).problems[0]!.message).toBe(`is at schema version ${SCHEMA_VERSION}, and the manifest says 3`);
    writeFileSync(file, formatManifest({ ...manifest, databases: { state: { ...state, file: '../../nothing' as typeof state.file }, journal } }));
    expect(problems()).toEqual([]);
    for (const field of ['databases', 'sessions', 'files'] as const) {
      writeFileSync(file, formatManifest({ ...manifest, [field]: undefined }));
      expect(verifyBackup(dest).problems[0]).toMatchObject({ code: 'manifest_invalid', message: expect.stringContaining('lacks fields') });
    }
  });

  it('detects a changed manifest, one of another format, and a folder without one', () => {
    const file = join(dest, MANIFEST_FILE);
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as BackupManifest;
    writeFileSync(file, JSON.stringify({ ...manifest, engine_version: '0.0.1' }));
    expect(verifyBackup(dest).problems[0]).toMatchObject({ code: 'manifest_invalid', message: expect.stringContaining('was changed') });
    writeFileSync(file, JSON.stringify({ ...manifest, schema: 'conduit.backup/v9' }));
    expect(verifyBackup(dest).problems[0]!.message).toContain('has the format conduit.backup/v9');
    for (const text of ['null', '{"a":1}', '{']) {
      writeFileSync(file, text);
      expect(problems()).toEqual([['manifest_invalid', MANIFEST_FILE]]);
    }
    rmSync(file);
    expect(problems()).toEqual([['not_a_backup', MANIFEST_FILE]]);
    expect(problems(join(root, 'nothing'))).toEqual([['not_a_backup', MANIFEST_FILE]]);
  });

  itNotRoot('reads a read-only copy, and writes nothing', () => {
    const copy = join(root, 'copy');
    cpSync(dest, copy, { recursive: true });
    chmodSync(copy, 0o500);
    try {
      expect(problems(copy)).toEqual([]);
      expect(readdirSync(copy).sort()).toEqual(readdirSync(dest).sort());
    } finally {
      chmodSync(copy, 0o700);
    }
  });
});

describe('the command', () => {
  const saved = { state: process.env.CONDUIT_STATE_DB, journal: process.env.CONDUIT_JOURNAL_DB };
  beforeEach(() => {
    process.env.CONDUIT_STATE_DB = live.stateDbPath;
    process.env.CONDUIT_JOURNAL_DB = live.journalDbPath;
  });
  afterEach(() => {
    for (const [name, value] of [['CONDUIT_STATE_DB', saved.state], ['CONDUIT_JOURNAL_DB', saved.journal]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  function run(...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = cmdBackup(['backup', ...args], { io: { out: (l) => out.push(l), err: (l) => err.push(l) } });
    return { code, out: out.join('\n'), err: err.join('\n'), json: () => JSON.parse(out.join('\n')) };
  }

  it('prints one JSON object for a backup, a check and an error', () => {
    expect(run(dest, '--json').json()).toMatchObject({
      schema: 'conduit.backup_result/v1', path: dest, complete: true, state_schema_version: SCHEMA_VERSION,
      journal_schema_version: null, files: 2, sessions: { included: 0, skipped: [] },
    });
    const good = run('verify', dest, '--json');
    expect(good.code).toBe(0);
    expect(good.json()).toMatchObject({ schema: 'conduit.backup_verify/v1', path: dest, ok: true, complete: true, problems: [] });
    rmSync(join(dest, 'conduit.sqlite'));
    const bad = run('verify', '--json', dest);
    expect(bad.code).toBe(1);
    expect(bad.json()).toMatchObject({ ok: false, problems: [{ code: 'file_missing', path: 'conduit.sqlite' }] });
    expect(run(live.stateDbPath, '--json').json()).toMatchObject({ schema: 'conduit.error/v1', code: 'engine_error' });
    for (const args of [[], ['verify'], ['a', 'b'], ['--jsn']]) expect(run(...args, '--json').json()).toMatchObject({ code: 'usage' });
  });

  it('exits 3 and says what is missing when a session is not included, for the backup and for verify', () => {
    db.getStateDb().exec("INSERT INTO harness_sessions (flow, station, session_key, session_id) VALUES ('f', 's', '[\"k\"]', 'id')");
    db.getStateDb().exec('ALTER TABLE harness_sessions RENAME COLUMN updated_at TO changed_at');
    for (const result of [run(dest), run('verify', dest)]) {
      expect(result.code).toBe(3);
      expect(result.err).toContain('INCOMPLETE');
      expect(result.err).toContain('f/s ["k"]');
    }
  });

  it('says that a backup of a newer schema needs a newer binary', () => {
    db.getStateDb().exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    run(dest);
    const checked = run('verify', dest);
    expect(checked.code).toBe(0);
    expect(checked.out).toContain(`schema version ${SCHEMA_VERSION + 1}; this conduit binary supports up to version ${SCHEMA_VERSION}`);
  });
});

/** Issue #222 with #232: docs/backup.md, "What you see after a restore". */
describe('a backup during a retention cleanup', () => {
  itLinux('is intact and agrees with itself, and a pass over the restored database deletes only what the cleanup would have', async () => {
    const flowPath = join(root, 'flow.yaml');
    const project = join(root, 'project');
    const folder = (id: string) => join(project, '.conduit', 'runs', id);
    const runs = ['first', 'second', 'third'];
    const old = 1_000_000;
    for (const id of runs) {
      db.insertRun({ run_id: id, flow: flowPath, project_root: folder(id), input_fingerprint: 'x', status: 'done', outcome: 'complete' });
      db.insertCard({ run_id: id, id: `entry-${id}`, parent_id: null, lane: 'done', status: 'complete', attempt: 1, wave: 0, owned_paths: [], rework_count: 0 });
      db.getStateDb().query('UPDATE runs SET created_at = ?1, last_active_at = ?1 WHERE run_id = ?2').run(old, id);
      journalDb.query("INSERT INTO card_log (run_id, card_id, station, attempt, kind) VALUES (?, ?, 's', 1, 'entered_lane')").run(id, `entry-${id}`);
      mkdirSync(folder(id), { recursive: true });
      for (const path of ['a', 'b', '']) {
        if (path !== '') writeFileSync(join(folder(id), path), path);
        utimesSync(join(folder(id), path), old, old);
      }
    }
    const flow = { project_root: project, retention: { completedDays: 1, keep: [] } } as unknown as FlowConfig;
    const prune = (on: ConduitDB, clean = cleanRunFolder) =>
      pruneRunFolders({ db: on, now: () => Math.floor(Date.now() / 1000), redriveCap: 3, cgroup: null, clean }, flow, flowPath, false);
    const conduit = (...args: string[]) => {
      const { status, stderr } = spawnSync(process.execPath, [join(import.meta.dir, '../cli/main.ts'), ...args], {
        encoding: 'utf8', env: { ...process.env, CONDUIT_STATE_DB: live.stateDbPath, CONDUIT_JOURNAL_DB: live.journalDbPath },
      });
      return { status, stderr };
    };

    // The backup is another process, started when one file of the second run is gone and the other is not.
    let cleanups = 0;
    await prune(db, (opened, keep, dryRun, deps) => {
      if (!dryRun && ++cleanups === 2) {
        rmSync(join(opened.path, 'a'));
        expect(conduit('backup', dest)).toMatchObject({ status: 0 });
        expect(conduit('backup', 'verify', dest)).toMatchObject({ status: 0 });
      }
      return cleanRunFolder(opened, keep, dryRun, deps);
    });
    expect(cleanups).toBe(3);
    expect(runs.map((id) => existsSync(folder(id)))).toEqual([false, false, false]);

    const restored = openConduitDB({ stateDbPath: join(dest, 'conduit.sqlite'), journalDbPath: join(dest, 'conduit.journal.sqlite') });
    try {
      const [first, second, third] = runs.map((id) => getRunCleanup(restored, id));
      expect(first!.finishedAt).not.toBeNull();
      expect(second).toMatchObject({ finishedAt: null, keep: [] });
      expect(third).toBeNull();
      const journaled = new Database(join(dest, 'conduit.journal.sqlite'), { readonly: true });
      expect(journaled.query('SELECT run_id FROM card_log ORDER BY run_id').all()).toEqual(runs.map((run_id) => ({ run_id })));
      journaled.close();

      // After the backup a pass of each run filled its folder again. The restored database knows nothing of it.
      for (const id of runs) {
        mkdirSync(folder(id));
        writeFileSync(join(folder(id), 'later'), id);
        utimesSync(folder(id), old, old);
      }
      const later = Math.floor(Date.now() / 1000) + 5;
      utimesSync(join(folder('second'), 'later'), later, later);
      const { removed, kept } = await prune(restored);
      expect(removed).toEqual([]);
      expect(Object.fromEntries(kept.map((k) => [k.runId, k.reason]))).toEqual({ second: 'folder_newer', third: 'folder_newer' });
      for (const id of runs) expect(readFileSync(join(folder(id), 'later'), 'utf8')).toBe(id);
      expect(acquireResumeLease(restored, 'second', later, 1)).toEqual({ acquired: false, cleaned: true });

      // Without those folders, the pass closes the unfinished record and has nothing else to do.
      for (const id of runs) rmSync(folder(id), { recursive: true });
      expect(await prune(restored)).toMatchObject({ removed: [], kept: [] });
      expect(getRunCleanup(restored, 'second')!.finishedAt).not.toBeNull();
      expect(getRunCleanup(restored, 'third')).toBeNull();
    } finally {
      restored.close();
    }
  });
});

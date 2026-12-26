/**
 * Issue #182: the copies the run_as session helper makes as the login, run here
 * in-process as the test's own user. What is under test is that no path a
 * racing process of the login could swap is followed: a symlink planted in the
 * session directory or the config dir, and a directory swapped for a symlink
 * between the walk's look and its open (the `beforeOpen` hook makes that swap
 * at exactly that moment, as the owned-path grant tests in run-as.container.test.ts do).
 *
 * The helper needs /proc/self/fd, so these run on Linux (CI's unit job and the
 * engine image) and are skipped elsewhere with the reason. The argument checks
 * run everywhere.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeAt, type AnchoredDeps } from './anchored-fs';
import {
  exportSession, HELPER_EXIT_ABSENT, HELPER_EXIT_USAGE, openConfigDir, openSlot, persistSessionToSlot, recoverSlot, runSessionHelper,
  stageSession,
} from './run-as-session-helper';

const ID = '0f6c2d1e-1111-4222-8333-944455556666';
const SLUG = '-work-project';

const unavailable = process.platform !== 'linux' ? `the session helper needs /proc/self/fd (Linux), and this is ${process.platform}` : undefined;
if (unavailable !== undefined) process.stderr.write(`run-as-session-helper.test.ts: skipping the copy tests: ${unavailable}\n`);
const isRoot = process.getuid?.() === 0;
const itNotRoot = isRoot ? it.skip : it;
const describeLinux = unavailable === undefined ? describe : describe.skip;

let root: string;
let slot: string;
let config: string;
let outside: string;
const open: number[] = [];

function dirFd(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  open.push(fd);
  return fd;
}

/** Every entry under `dir`, relative, with a trailing `@` on a symlink. */
function listing(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[])
    .map(String)
    .map((rel) => (lstatSync(join(dir, rel)).isSymbolicLink() ? `${rel}@` : rel))
    .sort();
}

/** What the CLI leaves in a config dir after a call in session ID. */
function writeConfigSession(): void {
  mkdirSync(join(config, 'projects', SLUG, ID, 'subagents'), { recursive: true });
  writeFileSync(join(config, 'projects', SLUG, `${ID}.jsonl`), '{"role":"user","text":"remember zebra"}\n');
  writeFileSync(join(config, 'projects', SLUG, ID, 'subagents', 'a.jsonl'), 'sub\n');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'conduit-session-helper-'));
  slot = join(root, 'run-as', '1000');
  config = join(root, 'config');
  outside = join(root, 'outside');
  mkdirSync(slot, { recursive: true, mode: 0o700 });
  chmodSync(slot, 0o700);
  mkdirSync(config, { mode: 0o700 });
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'not the session\n');
});

afterEach(() => {
  for (const fd of open.splice(0)) closeSync(fd);
  rmSync(root, { recursive: true, force: true });
});

describeLinux(`the run_as session helper's copies${unavailable !== undefined ? ` (${unavailable})` : ''}`, () => {
  it('keeps a session and stages it again: the transcript and its subagent files, modes 0600 and 0700', () => {
    writeConfigSession();
    expect(persistSessionToSlot(dirFd(config), dirFd(slot), ID)).toBe(true);
    const kept = join(slot, 'session', 'projects', SLUG);
    expect(readFileSync(join(kept, `${ID}.jsonl`), 'utf8')).toContain('remember zebra');
    expect(statSync(join(kept, `${ID}.jsonl`)).mode & 0o777).toBe(0o600);
    expect(statSync(join(kept, ID, 'subagents')).mode & 0o777).toBe(0o700);

    const fresh = join(root, 'config2');
    mkdirSync(fresh, { mode: 0o700 });
    expect(stageSession(dirFd(slot), dirFd(fresh), ID)).toBe('staged');
    expect(listing(join(fresh, 'projects'))).toEqual([SLUG, `${SLUG}/${ID}`, `${SLUG}/${ID}.jsonl`, `${SLUG}/${ID}/subagents`, `${SLUG}/${ID}/subagents/a.jsonl`]);
  });

  it('replaces the stored session as a whole, leaving no staging or old copy behind', () => {
    writeConfigSession();
    persistSessionToSlot(dirFd(config), dirFd(slot), ID);
    writeFileSync(join(config, 'projects', SLUG, `${ID}.jsonl`), 'second turn\n');
    rmSync(join(config, 'projects', SLUG, ID), { recursive: true });
    expect(persistSessionToSlot(dirFd(config), dirFd(slot), ID)).toBe(true);
    expect(readdirSync(slot)).toEqual(['session']);
    expect(listing(join(slot, 'session'))).toEqual(['projects', `projects/${SLUG}`, `projects/${SLUG}/${ID}.jsonl`]);
  });

  it('reports absent, and changes nothing, when there is no transcript for the id', () => {
    expect(persistSessionToSlot(dirFd(config), dirFd(slot), ID)).toBe(false);
    expect(stageSession(dirFd(slot), dirFd(config), ID)).toBe('absent');
    expect(readdirSync(slot)).toEqual([]);
    expect(readdirSync(config)).toEqual([]);
  });

  describe('the export for a backup', () => {
    const exported = () => {
      const file = join(root, 'stream');
      const out = openSync(file, 'w+');
      try {
        return { result: exportSession(dirFd(slot), ID, out), bytes: () => readFileSync(file, 'utf8') };
      } finally {
        closeSync(out);
      }
    };
    const kept = () => join(slot, 'session', 'projects', SLUG);

    it('writes nothing when the slot has no regular transcript for the id', () => {
      expect(exported()).toMatchObject({ result: 'absent' });
      writeConfigSession();
      persistSessionToSlot(dirFd(config), dirFd(slot), ID);
      rmSync(join(kept(), `${ID}.jsonl`));
      symlinkSync(join(outside, 'secret.txt'), join(kept(), `${ID}.jsonl`));
      const linked = exported();
      expect(linked.result).toBe('absent');
      expect(linked.bytes()).toBe('');
    });

    it('fails for a link to a file, a link to a directory and a FIFO, and follows none', () => {
      writeConfigSession();
      persistSessionToSlot(dirFd(config), dirFd(slot), ID);
      const planted = join(kept(), 'planted');
      for (const plant of [
        () => symlinkSync(join(outside, 'secret.txt'), planted),
        () => symlinkSync(outside, planted),
        () => expect(spawnSync('mkfifo', [planted]).status).toBe(0),
      ]) {
        plant();
        expect(exported).toThrow("planted' is not a regular file or directory");
        expect(readFileSync(join(root, 'stream'), 'utf8')).not.toContain('not the session');
        rmSync(planted);
      }
      expect(exported().result).toBe('exported');
    });

    it('fails when a directory becomes a link between the look and the open', () => {
      writeConfigSession();
      persistSessionToSlot(dirFd(config), dirFd(slot), ID);
      const dir = join(kept(), ID);
      const out = openSync(join(root, 'stream'), 'w+');
      let swapped = false;
      try {
        expect(() => exportSession(dirFd(slot), ID, out, { beforeOpen: (_parent, name) => {
          if (swapped || name !== ID) return;
          swapped = true;
          renameSync(dir, `${dir}.away`);
          symlinkSync(outside, dir);
        } })).toThrow('is not a regular file or directory');
      } finally {
        closeSync(out);
      }
      expect(swapped).toBe(true);
      expect(readFileSync(join(root, 'stream'), 'utf8')).not.toContain('not the session');
    });
  });

  describe('a symlink planted by the child', () => {
    it('in the config dir: a linked transcript is no transcript, and a link beside one is not copied', () => {
      writeConfigSession();
      symlinkSync(join(outside, 'secret.txt'), join(config, 'projects', SLUG, ID, 'linked.txt'));
      symlinkSync(outside, join(config, 'projects', SLUG, ID, 'linked-dir'));
      expect(persistSessionToSlot(dirFd(config), dirFd(slot), ID)).toBe(true);
      const kept = listing(join(slot, 'session'));
      expect(kept.some((e) => e.includes('linked'))).toBe(false);

      // Only the transcript is a link: nothing is kept.
      const other = join(root, 'config3');
      mkdirSync(join(other, 'projects', SLUG), { recursive: true });
      symlinkSync(join(outside, 'secret.txt'), join(other, 'projects', SLUG, `${ID}.jsonl`));
      const before = listing(join(slot, 'session'));
      expect(persistSessionToSlot(dirFd(other), dirFd(slot), ID)).toBe(false);
      expect(listing(join(slot, 'session'))).toEqual(before);
    });

    it('in the session directory: the next stage copies no link and nothing it points at', () => {
      writeConfigSession();
      persistSessionToSlot(dirFd(config), dirFd(slot), ID);
      const kept = join(slot, 'session', 'projects', SLUG);
      symlinkSync(join(outside, 'secret.txt'), join(kept, ID, 'planted.txt'));
      symlinkSync(outside, join(kept, 'planted-dir'));

      const fresh = join(root, 'config2');
      mkdirSync(fresh, { mode: 0o700 });
      expect(stageSession(dirFd(slot), dirFd(fresh), ID)).toBe('staged');
      const staged = listing(join(fresh, 'projects'));
      expect(staged.some((e) => e.includes('planted') || e.includes('secret'))).toBe(false);
    });

    it('as the stored transcript itself: nothing is staged', () => {
      writeConfigSession();
      persistSessionToSlot(dirFd(config), dirFd(slot), ID);
      const transcript = join(slot, 'session', 'projects', SLUG, `${ID}.jsonl`);
      rmSync(transcript);
      symlinkSync(join(outside, 'secret.txt'), transcript);
      const fresh = join(root, 'config2');
      mkdirSync(fresh, { mode: 0o700 });
      expect(stageSession(dirFd(slot), dirFd(fresh), ID)).toBe('absent');
      expect(readdirSync(fresh)).toEqual([]);
    });

    it('as a FIFO in place of a file: skipped without blocking', () => {
      writeConfigSession();
      const made = spawnSync('mkfifo', [join(config, 'projects', SLUG, ID, 'pipe')]);
      expect(made.status).toBe(0);
      expect(persistSessionToSlot(dirFd(config), dirFd(slot), ID)).toBe(true);
      expect(listing(join(slot, 'session')).some((e) => e.endsWith('pipe'))).toBe(false);
    });
  });

  describe('a directory swapped for a symlink between the look and the open', () => {
    /** A hook that, when the walk is about to open `name`, moves it aside and puts a link to `target` in its place. */
    function swapAt(name: string, target: string): { deps: AnchoredDeps; swapped: () => boolean } {
      let swapped = false;
      return {
        swapped: () => swapped,
        deps: {
          beforeOpen: (parentFd, entry) => {
            if (entry !== name || swapped) return;
            const path = `/proc/self/fd/${parentFd}/${entry}`;
            renameSync(path, `${path}.moved`);
            symlinkSync(target, path);
            swapped = true;
          },
        },
      };
    }

    it('on keep: a subdirectory of the session swapped for a link to another directory is not followed', () => {
      writeConfigSession();
      const race = swapAt('subagents', outside);
      expect(persistSessionToSlot(dirFd(config), dirFd(slot), ID, race.deps)).toBe(true);
      expect(race.swapped()).toBe(true);
      const kept = listing(join(slot, 'session'));
      expect(kept.some((e) => e.includes('secret'))).toBe(false);
      expect(kept.some((e) => e.endsWith('@'))).toBe(false);
    });

    it('on keep: the project directory (the transcript\'s parent) swapped for a link is not followed', () => {
      writeConfigSession();
      // A look-alike outside the config dir, holding a transcript of the same id.
      const decoy = join(outside, 'decoy');
      mkdirSync(decoy);
      writeFileSync(join(decoy, `${ID}.jsonl`), 'decoy transcript\n');
      const race = swapAt(SLUG, decoy);
      expect(persistSessionToSlot(dirFd(config), dirFd(slot), ID, race.deps)).toBe(false);
      expect(race.swapped()).toBe(true);
      expect(readdirSync(slot)).toEqual([]);
    });

    it('on stage: a stored directory swapped for a link to another directory is not followed', () => {
      writeConfigSession();
      persistSessionToSlot(dirFd(config), dirFd(slot), ID);
      const fresh = join(root, 'config2');
      mkdirSync(fresh, { mode: 0o700 });
      const race = swapAt(ID, outside);
      expect(stageSession(dirFd(slot), dirFd(fresh), ID, race.deps)).toBe('staged');
      expect(race.swapped()).toBe(true);
      const staged = listing(join(fresh, 'projects'));
      expect(staged.some((e) => e.includes('secret'))).toBe(false);
      expect(staged.some((e) => e.endsWith('@'))).toBe(false);
    });

    it('on stage: the session directory itself swapped for a link is not followed', () => {
      writeConfigSession();
      persistSessionToSlot(dirFd(config), dirFd(slot), ID);
      const decoy = join(outside, 'decoy-session');
      mkdirSync(join(decoy, 'projects', SLUG), { recursive: true });
      writeFileSync(join(decoy, 'projects', SLUG, `${ID}.jsonl`), 'decoy transcript\n');
      const fresh = join(root, 'config2');
      mkdirSync(fresh, { mode: 0o700 });
      const race = swapAt('session', decoy);
      expect(stageSession(dirFd(slot), dirFd(fresh), ID, race.deps)).toBe('absent');
      expect(race.swapped()).toBe(true);
      expect(readdirSync(fresh)).toEqual([]);
    });
  });

  it('removes what it staged when the copy fails partway, so the call never starts on half a session', () => {
    writeConfigSession();
    persistSessionToSlot(dirFd(config), dirFd(slot), ID);
    const fresh = join(root, 'config2');
    mkdirSync(fresh, { mode: 0o700 });
    const failing: AnchoredDeps = {
      beforeOpen: (_fd, name) => {
        if (name === 'a.jsonl') throw new Error('injected read failure');
      },
    };
    expect(() => stageSession(dirFd(slot), dirFd(fresh), ID, failing)).toThrow('injected read failure');
    expect(readdirSync(fresh)).toEqual([]);
  });

  it('leaves the stored session as it was, and no staging copy, when a keep fails partway', () => {
    writeConfigSession();
    persistSessionToSlot(dirFd(config), dirFd(slot), ID);
    const before = listing(join(slot, 'session'));
    writeFileSync(join(config, 'projects', SLUG, `${ID}.jsonl`), 'a newer turn\n');
    const failing: AnchoredDeps = {
      beforeOpen: (_fd, name) => {
        if (name === 'a.jsonl') throw new Error('injected read failure');
      },
    };
    expect(() => persistSessionToSlot(dirFd(config), dirFd(slot), ID, failing)).toThrow('injected read failure');
    expect(readdirSync(slot)).toEqual(['session']);
    expect(listing(join(slot, 'session'))).toEqual(before);
    expect(readFileSync(join(slot, 'session', 'projects', SLUG, `${ID}.jsonl`), 'utf8')).toContain('remember zebra');
  });

  it('finishes a swap a dead helper left half done', () => {
    mkdirSync(join(slot, 'session.old-aaaa', 'projects'), { recursive: true });
    mkdirSync(join(slot, 'session.new-bbbb'));
    recoverSlot(dirFd(slot));
    expect(readdirSync(slot)).toEqual(['session']);
    expect(existsSync(join(slot, 'session', 'projects'))).toBe(true);
  });

  it('opens only a slot of its own uid with mode 0700, and refuses a link in its place', () => {
    const cwd = process.cwd();
    try {
      process.chdir(join(root, 'run-as'));
      closeSync(openSlot('1000'));
      chmodSync(slot, 0o750);
      expect(() => openSlot('1000')).toThrow('mode 0700');
      chmodSync(slot, 0o700);
      symlinkSync(slot, join(root, 'run-as', '1001'));
      expect(() => openSlot('1001')).toThrow();
    } finally {
      process.chdir(cwd);
    }
    symlinkSync(config, join(root, 'config-link'));
    expect(() => openConfigDir(join(root, 'config-link'))).toThrow();
    closeSync(openConfigDir(config));
  });

  itNotRoot('refuses a config dir owned by another uid', () => {
    expect(() => openConfigDir('/')).toThrow('owned by uid');
  });

  it('stage: a failed cleanup does not replace the copy failure that caused it', () => {
    writeConfigSession();
    persistSessionToSlot(dirFd(config), dirFd(slot), ID);
    const fresh = join(root, 'config3');
    mkdirSync(fresh, { mode: 0o700 });
    let projectsOpens = 0;
    const deps: AnchoredDeps = {
      beforeOpen: (_parent, name) => {
        if (name === 'subagents') throw new Error('copy failed');
        if (name === 'projects' && ++projectsOpens === 2) throw new Error('cleanup failed');
      },
    };
    expect(() => stageSession(dirFd(slot), dirFd(fresh), ID, deps)).toThrow('copy failed');
    expect(projectsOpens).toBe(2);
  });

  itNotRoot('keep: a project directory that cannot be searched closes its descriptor and throws', () => {
    writeConfigSession();
    const slugDir = join(config, 'projects', SLUG);
    const count = () => readdirSync('/proc/self/fd').length;
    chmodSync(slugDir, 0o400);
    try {
      const before = count();
      expect(() => persistSessionToSlot(dirFd(config), dirFd(slot), ID)).toThrow();
      // dirFd() above opened two descriptors that stay open until afterEach; a leaked slug descriptor makes it 3.
      expect(count() - before).toBeLessThanOrEqual(2);
    } finally {
      chmodSync(slugDir, 0o700);
    }
  });

  it('swap: when the second rename fails, the old session is back in place and no staging copy is left', () => {
    writeConfigSession();
    persistSessionToSlot(dirFd(config), dirFd(slot), ID);
    writeFileSync(join(config, 'projects', SLUG, `${ID}.jsonl`), 'second turn\n');
    let renames = 0;
    const deps: AnchoredDeps = {
      rename: (from, to) => {
        renames += 1;
        if (renames === 2) throw new Error('second rename failed');
        renameSync(from, to);
      },
    };
    expect(() => persistSessionToSlot(dirFd(config), dirFd(slot), ID, deps)).toThrow('second rename failed');
    expect(readdirSync(slot)).toEqual(['session']);
    expect(readFileSync(join(slot, 'session', 'projects', SLUG, `${ID}.jsonl`), 'utf8')).toContain('remember zebra');
  });

  it('removeAt: an entry another process removed after the look is done, not an error', () => {
    mkdirSync(join(slot, 'victim'));
    const gone: AnchoredDeps = { beforeOpen: (parent, name) => name === 'victim' && rmdirSync(`/proc/self/fd/${parent}/${name}`) };
    expect(() => removeAt(dirFd(slot), 'victim', gone)).not.toThrow();
    expect(readdirSync(slot)).toEqual([]);
  });

  itNotRoot('recoverSlot: an obsolete tree it cannot remove does not stop the session in place from being used', () => {
    writeConfigSession();
    persistSessionToSlot(dirFd(config), dirFd(slot), ID);
    const stuck = join(slot, 'session.old-aaaa', 'locked');
    mkdirSync(stuck, { recursive: true });
    writeFileSync(join(stuck, 'f'), 'x');
    chmodSync(stuck, 0o000);
    try {
      expect(() => recoverSlot(dirFd(slot))).not.toThrow();
      expect(() => persistSessionToSlot(dirFd(config), dirFd(slot), ID)).not.toThrow();
      expect(existsSync(join(slot, 'session', 'projects', SLUG, `${ID}.jsonl`))).toBe(true);
    } finally {
      chmodSync(stuck, 0o700);
    }
  });

  it('stage: a transcript that goes between the look and the copy is absent, and nothing stays staged', () => {
    writeConfigSession();
    persistSessionToSlot(dirFd(config), dirFd(slot), ID);
    const fresh = join(root, 'config4');
    mkdirSync(fresh, { mode: 0o700 });
    const deps: AnchoredDeps = {
      beforeOpen: (parentFd, name) => {
        if (name === `${ID}.jsonl`) rmSync(`/proc/self/fd/${parentFd}/${name}`);
      },
    };
    expect(stageSession(dirFd(slot), dirFd(fresh), ID, deps)).toBe('absent');
    expect(readdirSync(fresh)).toEqual([]);
  });

  it('exits 3 for absent and 0 for done, through its command line', () => {
    const cwd = process.cwd();
    const errors: string[] = [];
    try {
      process.chdir(join(root, 'run-as'));
      expect(runSessionHelper(['stage', '1000', ID, config], (l) => errors.push(l))).toBe(HELPER_EXIT_ABSENT);
      writeConfigSession();
      expect(runSessionHelper(['persist', '1000', ID, config], (l) => errors.push(l))).toBe(0);
      expect(runSessionHelper(['probe', '1000'], (l) => errors.push(l))).toBe(0);
      expect(runSessionHelper(['persist', '1001', ID, config], (l) => errors.push(l))).toBe(1);
    } finally {
      process.chdir(cwd);
    }
    expect(errors.join('\n')).toContain('persist failed');
  });
});

// Root holds CAP_SYS_PTRACE, which opens a non-dumpable process's /proc entries anyway.
const describeProc = unavailable === undefined && !isRoot ? describe : describe.skip;
if (unavailable === undefined && isRoot) process.stderr.write('run-as-session-helper.test.ts: skipping the /proc tests: running as root\n');

describeProc('the helper\'s /proc entries are closed to processes of its own login', () => {
  const helperModule = join(import.meta.dir, 'run-as-session-helper.ts');
  /** A process started in `cwd`, as the helper is, that closes its /proc entries the way the helper does when `close`. */
  async function startLike(cwd: string, close: boolean): Promise<{ pid: number; kill: () => void }> {
    const script =
      `import { closeProcEntries } from ${JSON.stringify(helperModule)};\n` +
      `${close ? 'const r = closeProcEntries(); if (r !== undefined) { console.log(r); process.exit(1); }\n' : ''}` +
      `console.log('ready');\nsetTimeout(() => {}, 30_000);\n`;
    const child = Bun.spawn([process.execPath, '-e', script], { cwd, stdout: 'pipe', stderr: 'inherit' });
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe('ready\n');
    return { pid: child.pid, kill: () => child.kill('SIGKILL') };
  }

  it('control: without it, a process of the same user follows /proc/<pid>/cwd into the directory', async () => {
    const p = await startLike(join(root, 'run-as'), false);
    try {
      expect(readdirSync(`/proc/${p.pid}/cwd`)).toContain('1000');
    } finally {
      p.kill();
    }
  });

  it('after closeProcEntries, /proc/<pid>/cwd and /proc/<pid>/fd cannot be opened by the same user', async () => {
    const p = await startLike(join(root, 'run-as'), true);
    try {
      expect(() => readdirSync(`/proc/${p.pid}/cwd`)).toThrow(/EACCES|EPERM/);
      expect(() => openSync(`/proc/${p.pid}/cwd`, constants.O_RDONLY | constants.O_DIRECTORY)).toThrow(/EACCES|EPERM/);
      expect(() => readdirSync(`/proc/${p.pid}/fd`)).toThrow(/EACCES|EPERM/);
    } finally {
      p.kill();
    }
  });

  it('the helper\'s command line closes them and then runs: a probe through the script itself succeeds', () => {
    const r = spawnSync(process.execPath, [helperModule, 'probe', '1000'], { cwd: join(root, 'run-as'), encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('the run_as session helper refuses bad arguments before touching anything', () => {
  const run = (args: string[]): { code: number; errors: string[] } => {
    const errors: string[] = [];
    return { code: runSessionHelper(args, (l) => errors.push(l)), errors };
  };

  it.each([
    [['stage', '../1000', ID, '/tmp/c'], 'the slot must be a uid'],
    [['stage', '1000', '../../etc', '/tmp/c'], 'the session id'],
    [['stage', '1000', ID, 'relative/config'], 'absolute path'],
    [['persist', '1000', ID], 'takes a slot, a session id and a config dir'],
    [['probe', '1000', 'extra'], 'probe takes a slot'],
    [['export', '1000'], 'export takes a slot and a session id'],
    [['export', '1000', '../x'], 'the session id'],
    [['remove', '1000'], "unknown operation 'remove'"],
  ])('%p', (args, message) => {
    const { code, errors } = run(args);
    expect(code).toBe(HELPER_EXIT_USAGE);
    expect(errors.join('\n')).toContain(message);
  });
});

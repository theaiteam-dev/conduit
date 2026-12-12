/**
 * Issue #181: argument and config handling for run_as. Nothing here switches
 * users; the OS-level claims are in run-as.container.test.ts, which runs in
 * the engine image.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CAP_SETGID,
  CAP_SETUID,
  RUN_AS_FAILED_CODE,
  SWITCH_CAPS_MISSING,
  applyRunAsEnv,
  buildRunAsArgv,
  createRunAsTempDir,
  ensureRunAsOwnedDirs,
  grantOwnedPathsToRunAsUser,
  holdsSwitchCapabilities,
  lowerSwitchCapabilities,
  parsePasswdEntry,
  passSwitchCapabilities,
  prepareRunAsCall,
  readCapabilitySets,
  readRunAsOutput,
  removeRunAsOwnedTree,
  resolveRunAs,
  resolveRunAsByUid,
  withSwitchCapabilities,
  writeRunAsOwnedFile,
  type AmbientCapabilityOps,
  type RunAsHelper,
  type RunAsSpec,
} from './run-as';
import { prepareContainedCommand } from './cgroup-containment';

const AGENT_LINE = 'agent:x:998:997:agent user:/home/agent:/bin/false';
const linuxDeps = {
  platform: 'linux',
  lookup: (name: string) => (name === 'agent' ? AGENT_LINE : undefined),
  kernelUid: 999,
  findSetpriv: () => '/usr/bin/setpriv',
};
const spec: RunAsSpec = { user: { name: 'agent', uid: 998, gid: 997, home: '/home/agent' }, setpriv: '/usr/bin/setpriv' };

describe('parsePasswdEntry', () => {
  it('reads name, uid, gid and home', () => {
    expect(parsePasswdEntry(AGENT_LINE)).toEqual({ name: 'agent', uid: 998, gid: 997, home: '/home/agent' });
  });
  it('refuses a line that is not a passwd entry', () => {
    expect(parsePasswdEntry('agent:x:abc:1:g:/h:/s')).toBeUndefined();
    expect(parsePasswdEntry('too:few')).toBeUndefined();
  });
});

describe('resolveRunAs', () => {
  it('resolves an existing unprivileged login', () => {
    expect(resolveRunAs('agent', linuxDeps)).toEqual({ ok: true, spec });
  });
  it.each([
    ['off Linux', 'agent', { platform: 'darwin' }, 'run_as needs Linux, and this kernel runs on darwin'],
    ['a bad name', 'Agent;rm', {}, "'Agent;rm' is not a valid login name for run_as"],
    ['a missing login', 'nobody2', {}, "no login named 'nobody2' exists on this host"],
    ['root', 'agent', { lookup: () => 'agent:x:0:0::/root:/bin/sh' }, 'must name a user that is not root and is not in group 0'],
    ['group 0', 'agent', { lookup: () => 'agent:x:5:0::/home/a:/bin/sh' }, 'must name a user that is not root and is not in group 0'],
    ['the kernel user', 'agent', { kernelUid: 998 }, "login 'agent' is the kernel's own user (uid 998)"],
    ['a relative home', 'agent', { lookup: () => 'agent:x:5:5::home:/bin/sh' }, 'no absolute home directory'],
    ['no setpriv', 'agent', { findSetpriv: () => null }, 'setpriv (util-linux) was not found'],
  ])('refuses %s with a sentence naming it', (_label, name, over, text) => {
    const result = resolveRunAs(name, { ...linuxDeps, ...over });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(text);
  });
});

describe('buildRunAsArgv', () => {
  it('switches all three ids by number, sets the login groups, clears inheritable and ambient caps, sets no_new_privs', () => {
    expect(buildRunAsArgv(spec, ['/usr/bin/claude', '-p', 'x'])).toEqual([
      '/usr/bin/setpriv', '--reuid=998', '--regid=997', '--init-groups',
      '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', '--',
      '/usr/bin/claude', '-p', 'x',
    ]);
  });
});

describe('applyRunAsEnv', () => {
  it("replaces HOME with the user's home and keeps the rest", () => {
    expect(applyRunAsEnv({ HOME: '/home/conduit', PATH: '/bin' }, spec)).toEqual({ HOME: '/home/agent', PATH: '/bin' });
  });
  it('returns the env untouched without run_as', () => {
    const env = { HOME: '/home/conduit' };
    expect(applyRunAsEnv(env, undefined)).toBe(env);
  });
});

/** Ambient-set ops that record what happened, with the caps a test says can be raised. */
function fakeOps(raisable: number[], set: number[] = []) {
  const log: string[] = [];
  const ambient = new Set(set);
  const ops: AmbientCapabilityOps = {
    isSet: (cap) => ambient.has(cap),
    raise: (cap) => {
      log.push(`raise ${cap}`);
      if (!raisable.includes(cap)) return false;
      ambient.add(cap);
      return true;
    },
    lower: (cap) => {
      log.push(`lower ${cap}`);
      ambient.delete(cap);
    },
  };
  return { ops, log, ambient };
}

describe('switch capabilities', () => {
  it('raises both caps for the call only, and lowers them after', () => {
    const { ops, ambient } = fakeOps([CAP_SETUID, CAP_SETGID]);
    const seen = withSwitchCapabilities(() => [...ambient].sort(), ops);
    expect(seen).toEqual([CAP_SETGID, CAP_SETUID].sort());
    expect(ambient.size).toBe(0);
  });
  it('lowers them when the spawn throws', () => {
    const { ops, ambient } = fakeOps([CAP_SETUID, CAP_SETGID]);
    expect(() => withSwitchCapabilities(() => { throw new Error('spawn failed'); }, ops)).toThrow('spawn failed');
    expect(ambient.size).toBe(0);
  });
  it('throws, without spawning, when a cap cannot be raised', () => {
    const { ops, ambient } = fakeOps([CAP_SETUID]);
    let called = false;
    try {
      withSwitchCapabilities(() => { called = true; }, ops);
      throw new Error('expected a throw');
    } catch (err) {
      expect((err as Error).message).toContain(SWITCH_CAPS_MISSING);
      expect((err as { code?: string }).code).toBe(RUN_AS_FAILED_CODE);
    }
    expect(called).toBe(false);
    expect(ambient.size).toBe(0);
  });
  it('passSwitchCapabilities spawns anyway when the kernel does not hold them', () => {
    const { ops, ambient } = fakeOps([]);
    expect(passSwitchCapabilities(() => 'spawned', ops)).toBe('spawned');
    expect(ambient.size).toBe(0);
  });
  it('passSwitchCapabilities passes them on when the kernel holds them', () => {
    const { ops, ambient } = fakeOps([CAP_SETUID, CAP_SETGID]);
    expect(passSwitchCapabilities(() => ambient.size, ops)).toBe(2);
    expect(ambient.size).toBe(0);
  });
  it('lowerSwitchCapabilities takes only the two switch caps out of the ambient set', () => {
    const { ops, ambient } = fakeOps([], [CAP_SETUID, CAP_SETGID, 10]);
    lowerSwitchCapabilities(ops);
    expect([...ambient]).toEqual([10]);
  });
  it('lowerSwitchCapabilities does nothing when they are not there', () => {
    const { ops, log } = fakeOps([], []);
    lowerSwitchCapabilities(ops);
    expect(log).toEqual([]);
  });
  it('reads the capability sets from /proc/self/status and checks both caps in permitted and inheritable', () => {
    const sets = readCapabilitySets(() => 'CapInh:\t00000000000000c0\nCapPrm:\t00000000000000c0\nCapEff:\t00000000000000c0\n');
    expect(sets).toEqual({ permitted: 0xc0n, inheritable: 0xc0n, effective: 0xc0n });
    expect(holdsSwitchCapabilities(sets!)).toBe(true);
    expect(holdsSwitchCapabilities({ permitted: 0xc0n, inheritable: 0x40n })).toBe(false);
    expect(holdsSwitchCapabilities({ permitted: 0x80n, inheritable: 0xc0n })).toBe(false);
  });
});

describe('files the target user owns', () => {
  let scratch: string;
  const me = process.getuid!();
  const meSpec: RunAsSpec = { user: { name: 'me', uid: me, gid: process.getgid!(), home: '/tmp' }, setpriv: '/usr/bin/setpriv' };
  /** Runs the helper's argv as this user, recording it: the switch itself is not under test here. */
  function recordingHelper(): { helper: RunAsHelper; calls: Array<{ argv: string[]; input?: string }> } {
    const calls: Array<{ argv: string[]; input?: string }> = [];
    const helper: RunAsHelper = (_spec, argv, input) => {
      calls.push({ argv: [...argv], ...(input !== undefined ? { input: input.toString('utf8') } : {}) });
      const result = Bun.spawnSync([...argv], { ...(input !== undefined ? { stdin: input } : {}), stderr: 'pipe' });
      return { status: result.exitCode, stderr: result.stderr.toString() };
    };
    return { helper, calls };
  }

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'run-as-test-'));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('creates dirs with mkdir -m 0700 as the user, exclusively when asked, and verifies them', () => {
    const { helper, calls } = recordingHelper();
    const a = join(scratch, 'a');
    ensureRunAsOwnedDirs(meSpec, [a], { exclusive: true }, helper);
    expect(calls).toEqual([{ argv: ['/bin/mkdir', '-m', '0700', '--', a] }]);
    expect(() => ensureRunAsOwnedDirs(meSpec, [a], { exclusive: true }, helper)).toThrow("could not create");
  });

  it('accepts an existing dir without exclusive, and sets it to 0700', () => {
    const { helper, calls } = recordingHelper();
    const a = join(scratch, 'a');
    mkdirSync(a, { mode: 0o755 });
    ensureRunAsOwnedDirs(meSpec, [a], {}, helper);
    expect(calls.map((c) => c.argv)).toEqual([
      ['/bin/mkdir', '-p', '-m', '0700', '--', a],
      ['/bin/chmod', '0700', a],
    ]);
  });

  it('refuses a dir owned by someone other than the user', () => {
    const { helper } = recordingHelper();
    const other: RunAsSpec = { ...meSpec, user: { ...meSpec.user, uid: me + 1 } };
    expect(() => ensureRunAsOwnedDirs(other, [join(scratch, 'b')], { exclusive: true }, helper)).toThrow(
      'is not a directory owned by',
    );
  });

  it('refuses a symlink in place of the dir', () => {
    const { helper } = recordingHelper();
    const target = join(scratch, 'target');
    mkdirSync(target, { mode: 0o700 });
    const link = join(scratch, 'link');
    symlinkSync(target, link);
    expect(() => ensureRunAsOwnedDirs(meSpec, [link], {}, helper)).toThrow('is not a directory owned by');
  });

  it('writes a file through the helper with umask 077 and noclobber, data on stdin', () => {
    const { helper, calls } = recordingHelper();
    const file = join(scratch, 'creds.json');
    writeRunAsOwnedFile(meSpec, file, Buffer.from('{"token":1}'), helper);
    expect(calls).toEqual([{ argv: ['/bin/sh', '-c', 'umask 077 && set -C && exec cat > "$0"', file], input: '{"token":1}' }]);
    expect(Bun.file(file).size).toBe(11);
    expect(() => writeRunAsOwnedFile(meSpec, file, Buffer.from('x'), helper)).toThrow('could not write');
  });

  it('removes a temp dir it created when verification then refuses it', () => {
    const calls: string[][] = [];
    const created: string[] = [];
    const other: RunAsSpec = { ...meSpec, user: { ...meSpec.user, uid: me + 1 } };
    const { helper } = recordingHelper();
    const recording: RunAsHelper = (s, argv, input) => {
      calls.push([...argv]);
      if (argv[0] === '/bin/mkdir') created.push(argv[argv.length - 1]!);
      return helper(s, argv, input);
    };
    // The directory is made (by this user) and then refused, because the spec claims another owner.
    expect(() => createRunAsTempDir(other, 'run-as-leak-', recording)).toThrow('is not a directory owned by');
    expect(created).toHaveLength(1);
    expect(calls.some((argv) => argv[0] === '/bin/rm' && argv.includes(created[0]!))).toBe(true);
    expect(existsSync(created[0]!)).toBe(false);
  });

  it('removes a tree inside a directory the kernel cannot search, and does not call it a survivor', () => {
    if (me === 0) return; // root searches everything; the case cannot arise
    const { helper } = recordingHelper();
    const parent = join(scratch, 'closed');
    const inner = join(parent, 'tree');
    mkdirSync(inner, { recursive: true });
    chmodSync(parent, 0o000);
    try {
      expect(() => lstatSync(inner)).toThrow(); // the kernel gets EACCES, as for a login's 0700 dir
      // The helper (this user, standing in for the login) can search it once the mode is restored.
      removeRunAsOwnedTree(meSpec, inner, (s, argv, input) => {
        chmodSync(parent, 0o700);
        const result = helper(s, argv, input);
        chmodSync(parent, 0o000);
        return result;
      });
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  it('removes a tree with rm -rf as the user, and throws if it survives', () => {
    const { helper, calls } = recordingHelper();
    const dir = join(scratch, 'tree');
    mkdirSync(dir);
    writeFileSync(join(dir, 'f'), 'x');
    removeRunAsOwnedTree(meSpec, dir, helper);
    expect(calls).toEqual([{ argv: ['/bin/rm', '-rf', '--', dir] }]);
    const stubborn = join(scratch, 'stubborn');
    mkdirSync(stubborn);
    expect(() => removeRunAsOwnedTree(meSpec, stubborn, () => ({ status: 0, stderr: '' }))).toThrow('could not remove');
  });

  // Issue #182: a keyed session's directory lies under directories of the kernel's that the login cannot
  // search. The helper starts in the one it can (`within`) and names the path relative to it.
  describe('within a directory the helper starts in (issue #182)', () => {
    /** Like recordingHelper, honouring the working directory, and recording it. */
    function cwdHelper(): { helper: RunAsHelper; calls: Array<{ argv: string[]; cwd?: string }> } {
      const calls: Array<{ argv: string[]; cwd?: string }> = [];
      const helper: RunAsHelper = (_spec, argv, _input, options) => {
        calls.push({ argv: [...argv], ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}) });
        const result = Bun.spawnSync([...argv], { cwd: options?.cwd ?? '/', stdout: 'pipe', stderr: 'pipe' });
        return { status: result.exitCode, stderr: result.stderr.toString(), stdout: result.stdout.toString() };
      };
      return { helper, calls };
    }

    it('creates, sets and verifies a dir by its name relative to `within`, started there', () => {
      const { helper, calls } = cwdHelper();
      const parent = join(scratch, 'run-as');
      mkdirSync(parent);
      const slot = join(parent, '1000');
      ensureRunAsOwnedDirs(meSpec, [slot], { within: parent }, helper);
      expect(calls).toEqual([
        { argv: ['/bin/mkdir', '-p', '-m', '0700', '--', '1000'], cwd: parent },
        { argv: ['/bin/chmod', '0700', '1000'], cwd: parent },
      ]);
      expect(lstatSync(slot).mode & 0o777).toBe(0o700);
    });

    it('refuses a path that is not strictly inside `within`, before running anything', () => {
      const { helper, calls } = cwdHelper();
      const parent = join(scratch, 'run-as');
      mkdirSync(parent);
      for (const path of [parent, join(scratch, 'elsewhere'), join(parent, '..', 'up')]) {
        expect(() => ensureRunAsOwnedDirs(meSpec, [path], { within: parent }, helper)).toThrow('is not inside');
      }
      expect(() => removeRunAsOwnedTree(meSpec, scratch, helper, { within: parent })).toThrow('is not inside');
      expect(calls).toEqual([]);
    });

    it('refuses an existing link, file or other user\'s entry before mkdir or chmod runs, leaving a link\'s target alone', () => {
      const { helper, calls } = cwdHelper();
      const parent = join(scratch, 'run-as');
      const target = join(scratch, 'target');
      mkdirSync(parent);
      mkdirSync(target, { mode: 0o755 });
      chmodSync(target, 0o755);
      symlinkSync(target, join(parent, '1000'));
      writeFileSync(join(parent, '1001'), '');
      for (const name of ['1000', '1001']) {
        expect(() => ensureRunAsOwnedDirs(meSpec, [join(parent, name)], { within: parent }, helper)).toThrow('is not a directory owned by');
      }
      // Another user's directory: the spec names a uid the scratch dir's owner does not have.
      mkdirSync(join(parent, '1002'));
      const other = { ...meSpec, user: { ...meSpec.user, uid: meSpec.user.uid + 1 } };
      expect(() => ensureRunAsOwnedDirs(other, [join(parent, '1002')], { within: parent }, helper)).toThrow('is not a directory owned by');
      expect(calls).toEqual([]);
      expect(lstatSync(target).mode & 0o777).toBe(0o755);
    });

    it('removes a tree by its name relative to `within`, started there', () => {
      const { helper, calls } = cwdHelper();
      const parent = join(scratch, 'run-as');
      mkdirSync(join(parent, '1000', 'session'), { recursive: true });
      removeRunAsOwnedTree(meSpec, join(parent, '1000'), helper, { within: parent });
      expect(calls).toEqual([{ argv: ['/bin/rm', '-rf', '--', '1000'], cwd: parent }]);
      expect(existsSync(join(parent, '1000'))).toBe(false);
    });
  });
});

describe('resolveRunAsByUid (issue #182)', () => {
  const byUid = { ...linuxDeps, lookup: (key: string) => (key === '998' || key === 'agent' ? AGENT_LINE : undefined) };

  it('resolves the login that has the uid, with every resolveRunAs check', () => {
    expect(resolveRunAsByUid(998, byUid)).toEqual({ ok: true, spec });
  });

  it('names a uid no login has', () => {
    expect(resolveRunAsByUid(4242, byUid)).toEqual({ ok: false, reason: 'no login with uid 4242 exists on this host' });
  });

  it('refuses the kernel\'s own uid, as resolveRunAs does', () => {
    const kernel = { ...byUid, kernelUid: 998 };
    const result = resolveRunAsByUid(998, kernel);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain("the kernel's own user");
  });
});

const describeGrantOnLinux = process.platform === 'linux' ? describe : describe.skip;
if (process.platform !== 'linux') {
  process.stderr.write(`run-as.test.ts: skipping grantOwnedPathsToRunAsUser: it opens entries through /proc/self/fd (platform ${process.platform})\n`);
}

// The race cases (an entry swapped for a symlink between the check and the change) are in
// run-as.container.test.ts, which runs as the deployment does.
describeGrantOnLinux('grantOwnedPathsToRunAsUser', () => {
  let root: string;
  const me = process.getuid!();
  /** The user's group is this process's own, so the group change is a no-op the OS allows. */
  const mine: RunAsSpec = { user: { name: 'agent', uid: 998, gid: process.getgid!(), home: '/home/agent' }, setpriv: '/usr/bin/setpriv' };
  const mode = (path: string) => (lstatSync(path).mode & 0o7777).toString(8);
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'run-as-grant-')));
    chmodSync(root, 0o755);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("adds group write to the kernel's own entries, setgid on dirs, and leaves links, FIFOs, hard-linked files and the rest of the root alone", () => {
    const owned = join(root, 'cards', 'a');
    mkdirSync(join(owned, 'sub'), { recursive: true, mode: 0o755 });
    chmodSync(join(root, 'cards'), 0o755);
    chmodSync(owned, 0o755);
    chmodSync(join(owned, 'sub'), 0o755);
    writeFileSync(join(owned, 'sub', 'f.txt'), 'x', { mode: 0o644 });
    writeFileSync(join(root, 'secret'), 's', { mode: 0o600 });
    writeFileSync(join(root, 'shared.txt'), 's', { mode: 0o644 });
    symlinkSync(join(root, 'secret'), join(owned, 'link'));
    linkSync(join(root, 'shared.txt'), join(owned, 'hard.txt'));
    expect(Bun.spawnSync(['mkfifo', '-m', '0644', join(owned, 'fifo')]).exitCode).toBe(0);

    expect(grantOwnedPathsToRunAsUser(mine, root, [owned])).toEqual({ ok: true });
    expect([mode(owned), mode(join(owned, 'sub')), mode(join(owned, 'sub', 'f.txt'))]).toEqual(['2775', '2775', '664']);
    expect([mode(join(root, 'secret')), mode(join(root, 'shared.txt')), mode(join(owned, 'fifo'))]).toEqual(['600', '644', '644']);
    expect([mode(root), mode(join(root, 'cards'))]).toEqual(['755', '755']);
  });

  it('changes the group through the descriptor, and names the missing group membership when that is refused', () => {
    const owned = join(root, 'card');
    mkdirSync(owned);
    const changed: string[] = [];
    const result = grantOwnedPathsToRunAsUser(spec, root, [owned], {
      kernelUid: me,
      beforeChange: (path) => changed.push(path),
      fchown: () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
    });
    expect(changed).toEqual([owned]);
    expect(result).toEqual({
      ok: false,
      reason:
        `the kernel's user is not a member of group 997 (the primary group of run_as user 'agent'), so it ` +
        `cannot make owned path '${owned}' writable by that user`,
    });
  });

  it('skips a path that does not exist and entries another user owns', () => {
    mkdirSync(join(root, 'theirs'));
    const result = grantOwnedPathsToRunAsUser(spec, root, [join(root, 'missing', 'x'), join(root, 'theirs')], {
      kernelUid: me + 1,
      fchown: () => {
        throw new Error('must not be called');
      },
    });
    expect(result).toEqual({ ok: true });
  });

  it('refuses an owned path that is the project root, granting nothing', () => {
    writeFileSync(join(root, 'conduit.sqlite'), 'state', { mode: 0o600 });
    chmodSync(root, 0o755);
    const before = mode(join(root, 'conduit.sqlite'));
    const result = grantOwnedPathsToRunAsUser(mine, root, [root]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(`owned path '${root}' is the project root`);
    expect(mode(join(root, 'conduit.sqlite'))).toBe(before);
  });

  it('refuses an owned path outside the project root, or one reached through a symlink', () => {
    const outside = mkdtempSync(join(tmpdir(), 'run-as-grant-outside-'));
    try {
      expect(grantOwnedPathsToRunAsUser(mine, root, [outside])).toEqual({
        ok: false,
        reason: `owned path '${outside}' is outside the project root, so run_as does not grant it`,
      });
      symlinkSync(outside, join(root, 'via'));
      mkdirSync(join(outside, 'card'), { mode: 0o755 });
      chmodSync(join(outside, 'card'), 0o755);
      const through = join(root, 'via', 'card');
      expect(grantOwnedPathsToRunAsUser(mine, root, [through])).toEqual({
        ok: false,
        reason: `owned path '${through}' passes through a symlink or a file at 'via', so run_as does not grant it`,
      });
      expect(mode(join(outside, 'card'))).toBe('755');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("says so when the kernel cannot open one of its own entries", () => {
    if (me === 0) return; // root opens anything; the case cannot arise
    const owned = join(root, 'card');
    mkdirSync(owned);
    writeFileSync(join(owned, 'w.txt'), 'x', { mode: 0o200 });
    expect(grantOwnedPathsToRunAsUser(mine, root, [owned])).toEqual({
      ok: false,
      reason:
        `the kernel cannot open owned path '${join(owned, 'w.txt')}' (EACCES) to make it writable by run_as ` +
        `user 'agent'; give the kernel's user read access to it`,
    });
  });
});

describe('prepareRunAsCall', () => {
  const cgroup = { mechanism: 'cgroup' as const, parent: '/sys/fs/cgroup/x' };
  const caps = () => ({ permitted: 0xc0n, inheritable: 0xc0n });
  const base = { name: 'agent', projectRoot: '/p', ownedPaths: ['/p/cards/a'], declaredOutputs: ['/p/cards/a/out.json'], containment: cgroup };
  const grants: Array<[string, readonly string[]]> = [];
  const deps = {
    ...linuxDeps,
    capabilities: caps,
    kernelUid: 999,
    grant: (_spec: RunAsSpec, projectRoot: string, owned: readonly string[]) => {
      grants.push([projectRoot, owned]);
      return { ok: true as const };
    },
  };

  it('resolves the login and grants the owned paths', () => {
    grants.length = 0;
    expect(prepareRunAsCall(base, deps)).toEqual({ ok: true, spec });
    expect(grants).toEqual([['/p', ['/p/cards/a']]]);
  });
  it('names missing switch capabilities', () => {
    expect(prepareRunAsCall(base, { ...deps, capabilities: () => ({ permitted: 0n, inheritable: 0n }) })).toEqual({
      ok: false,
      reason: SWITCH_CAPS_MISSING,
    });
  });
  it('names a host where the kernel cannot end the child', () => {
    const result = prepareRunAsCall({ ...base, containment: { mechanism: 'process-group', reason: 'read-only /sys/fs/cgroup' } }, deps);
    expect(result).toEqual({
      ok: false,
      reason:
        "the kernel cannot end a process it starts as 'agent' on this host: run_as needs cgroup containment, " +
        'and only the process-group kill is available (read-only /sys/fs/cgroup)',
    });
  });
  it('refuses a declared output outside the owned paths, since the child cannot write it', () => {
    const result = prepareRunAsCall({ ...base, declaredOutputs: ['/p/result.json'] }, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("declared output '/p/result.json' is outside the card's owned paths");
  });
  it('refuses an output beside an owned dir that only shares its name prefix', () => {
    const result = prepareRunAsCall({ ...base, declaredOutputs: ['/p/cards/ab/out.json'] }, deps);
    expect(result.ok).toBe(false);
  });
  it('refuses an owned path that contains the kernel\'s own database', () => {
    const result = prepareRunAsCall({ ...base, ownedPaths: ['/p/data'], declaredOutputs: ['/p/data/out.json'], kernelPaths: ['/p/data/conduit.sqlite'] }, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("owned path '/p/data' contains the kernel's own file '/p/data/conduit.sqlite'");
    expect(prepareRunAsCall({ ...base, kernelPaths: ['/p/data/conduit.sqlite'] }, deps).ok).toBe(true);
  });
  it('accepts an output whose name starts with two dots, and refuses one that climbs out', () => {
    expect(prepareRunAsCall({ ...base, declaredOutputs: ['/p/cards/a/..cache/out.json'] }, deps).ok).toBe(true);
    expect(prepareRunAsCall({ ...base, declaredOutputs: ['/p/cards/a/../b/out.json'] }, deps).ok).toBe(false);
  });
});

describeGrantOnLinux('readRunAsOutput', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'run-as-out-')));
    mkdirSync(join(root, 'owned', 'sub'), { recursive: true });
    writeFileSync(join(root, 'secret'), 'kernel-only');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads a regular file inside the owned path', () => {
    writeFileSync(join(root, 'owned', 'sub', 'out.json'), '{"ok":1}');
    expect(readRunAsOutput([join(root, 'owned')], join(root, 'owned', 'sub', 'out.json')).toString()).toBe('{"ok":1}');
  });
  it('refuses an output that is a symlink to a file outside the owned path', () => {
    symlinkSync(join(root, 'secret'), join(root, 'owned', 'out.json'));
    expect(() => readRunAsOutput([join(root, 'owned')], join(root, 'owned', 'out.json'))).toThrow();
  });
  it('refuses an output reached through a symlinked directory', () => {
    symlinkSync(root, join(root, 'owned', 'via'));
    writeFileSync(join(root, 'out.json'), '{}');
    expect(() => readRunAsOutput([join(root, 'owned')], join(root, 'owned', 'via', 'out.json'))).toThrow();
  });
  it('refuses a directory, and a path outside the owned paths', () => {
    expect(() => readRunAsOutput([join(root, 'owned')], join(root, 'owned', 'sub'))).toThrow('not a regular file');
    expect(() => readRunAsOutput([join(root, 'owned')], join(root, 'secret'))).toThrow('outside');
  });
});

describe('prepareContainedCommand with run_as: refused without cgroups', () => {
  it('refuses process-group containment before creating anything, naming why', () => {
    try {
      prepareContainedCommand({ mechanism: 'process-group', reason: 'no cgroup v2' }, ['/bin/true'], {}, undefined, spec);
      throw new Error('expected a throw');
    } catch (err) {
      expect((err as Error).message).toBe(
        "run_as 'agent' needs cgroup containment, because the kernel cannot end another user's processes " +
          'without it, and this host has only the process-group kill (no cgroup v2)',
      );
      expect((err as { code?: string }).code).toBe(RUN_AS_FAILED_CODE);
    }
  });
});

// The cgroup's name carries the kernel's start time from /proc, so these build a cgroup argv only on Linux.
const describeOnLinux = process.platform === 'linux' ? describe : describe.skip;
if (process.platform !== 'linux') {
  process.stderr.write('run-as.test.ts: skipping the cgroup argv tests: they need /proc (Linux only)\n');
}

describeOnLinux('prepareContainedCommand with run_as under cgroup containment', () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'run-as-cg-'));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('puts setpriv after the cgroup wrapper and before llexec', () => {
    const prepared = prepareContainedCommand(
      { mechanism: 'cgroup', parent: scratch },
      ['/bin/sh', 'arg'],
      { env: { PATH: '/usr/bin:/bin' } },
      { helper: '/usr/local/bin/llexec', writable: ['/p/cards/a'] },
      spec,
    );
    const procs = prepared.argv.indexOf(join(prepared.cgroup!, 'cgroup.procs'));
    const switchArgs = buildRunAsArgv(spec, []);
    expect(prepared.argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    // umask 002 before the cgroup join, so what the child creates stays the kernel's to change (fix B).
    expect(prepared.argv[2]).toStartWith('umask 002; ');
    expect(prepared.argv.slice(procs + 1, procs + 1 + switchArgs.length)).toEqual(switchArgs);
    expect(prepared.argv[procs + 1 + switchArgs.length]).toBe('/usr/local/bin/llexec');
    expect(prepared.argv.slice(-2)).toEqual([expect.stringMatching(/\/sh$/), 'arg']);
  });

  it('makes the spawn with the switch capabilities, refusing to spawn when they cannot be raised', () => {
    // The case needs a test process without the switch capabilities (root, or the deployment's user, has them).
    const held = readCapabilitySets();
    if (held !== undefined && holdsSwitchCapabilities(held)) {
      process.stderr.write('run-as.test.ts: skipping the refused-spawn case: this process can raise CAP_SETUID and CAP_SETGID\n');
      return;
    }
    const prepared = prepareContainedCommand({ mechanism: 'cgroup', parent: scratch }, ['/bin/sh'], { env: { PATH: '/usr/bin:/bin' } }, undefined, spec);
    let spawned = false;
    expect(() => prepared.spawn(() => { spawned = true; })).toThrow(SWITCH_CAPS_MISSING);
    expect(spawned).toBe(false);
  });

  it('leaves argv and spawn exactly as before without run_as', () => {
    const prepared = prepareContainedCommand({ mechanism: 'cgroup', parent: scratch }, ['/bin/sh'], { env: { PATH: '/usr/bin:/bin' } });
    expect(prepared.argv.some((arg) => arg.includes('setpriv'))).toBe(false);
    expect(prepared.argv[2]).not.toContain('umask');
    expect(prepared.spawn(() => 'spawned')).toBe('spawned');
  });
});

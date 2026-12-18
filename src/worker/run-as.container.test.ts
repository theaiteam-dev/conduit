/**
 * Issue #181: run_as claims that need a real switch, run in the engine image
 * by scripts/run-as-container-test.sh. The per-adapter cases (the child's ids
 * and capabilities, the kernel's environ and 0600 files, writes outside the
 * owned paths, the setsid descendant at the timeout) are in the containment
 * conformance suite, which every adapter's test file registers. This file
 * holds what is not per adapter: the control run without run_as, the
 * credentials copy, the capabilities a child without run_as gets, and the
 * doctor check.
 *
 * Elsewhere every test here is skipped with the reason, and
 * CONDUIT_REQUIRE_RUN_AS=1 makes them fail instead.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUN_AS_TEST_USER_ENV, runAsRequired } from './containment-fixture-files';
import { resolveContainment } from './cgroup-containment';
import { createRunScopedClaudeConfigDir, removeRunScopedClaudeConfigDir } from './claude-config-isolation';
import { createRunScopedCodexHome, removeRunScopedCodexHome } from './codex-home-isolation';
import { runHarnessProcess } from './harness-runner';
import { grantOwnedPathsToRunAsUser, lowerSwitchCapabilities, prepareRunAsCall, readRunAsOutput, type RunAsSpec } from './run-as';
import { publishStructuredOutput } from './structured-output-file';
import { checkRunAs } from './run-as-probe';

const user = process.env[RUN_AS_TEST_USER_ENV];
const unavailable =
  process.platform !== 'linux'
    ? `run_as needs Linux (platform ${process.platform})`
    : user === undefined || user === ''
      ? `${RUN_AS_TEST_USER_ENV} is not set; scripts/run-as-container-test.sh runs this file in the engine image`
      : undefined;
const run = unavailable === undefined || runAsRequired();
if (!run) process.stderr.write(`run-as.container.test.ts: skipping: ${unavailable}\n`);
const describeRunAs = run ? describe : describe.skip;

async function specFor(projectRoot: string, ownedPaths: string[] = []): Promise<RunAsSpec> {
  if (unavailable !== undefined) throw new Error(`run_as is required here (CONDUIT_REQUIRE_RUN_AS=1) but unavailable: ${unavailable}`);
  const prepared = prepareRunAsCall({ name: user!, projectRoot, ownedPaths, declaredOutputs: [], containment: await resolveContainment() });
  if (!prepared.ok) throw new Error(`run_as prerequisites missing: ${prepared.reason}`);
  return prepared.spec;
}

/** Run `script` through the harness runner, as `runAs` when given, and return its exit code and stdout. */
async function sh(projectRoot: string, script: string, runAs?: RunAsSpec): Promise<{ exitCode: number | null; stdout: string }> {
  const result = await runHarnessProcess(
    { command: '/bin/sh', args: ['-c', script] },
    { projectRoot, timeoutMs: 10_000, sourceEnv: { PATH: '/usr/bin:/bin' }, envAllowlist: ['PATH'], ...(runAs !== undefined ? { runAs } : {}) },
  );
  return { exitCode: result.exitCode, stdout: result.stdout };
}

describeRunAs(`run_as in the engine image${unavailable !== undefined ? ` (${unavailable})` : ''}`, () => {
  let projectRoot: string;
  beforeEach(() => {
    projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-run-as-container-')));
    chmodSync(projectRoot, 0o755);
  });
  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  for (const loginOwned of [false, true]) {
    it(`hands a structured result from a ${loginOwned ? 'login' : 'kernel'}-owned directory to a disjoint consumer`, async () => {
      const producer = join(projectRoot, 'producer');
      const consumer = join(projectRoot, 'consumer');
      mkdirSync(producer);
      mkdirSync(consumer);
      const spec = await specFor(projectRoot, [producer]);
      const parent = loginOwned ? join(producer, 'sub') : producer;
      if (loginOwned) {
        expect((await sh(projectRoot, 'mkdir producer/sub && chmod 0755 producer/sub', spec)).exitCode).toBe(0);
        expect(statSync(parent).uid).toBe(spec.user.uid);
        expect(statSync(parent).mode & 0o777).toBe(0o755);
      }
      const path = join(parent, 'result.json');
      const root = statSync(projectRoot, { bigint: true });
      try {
        publishStructuredOutput(projectRoot, root, path, { answer: 'clean' }, () => {}, spec);
        expect(readRunAsOutput([producer], path).toString()).toBe('{"answer":"clean"}\n');
        const next = await specFor(projectRoot, [consumer]);
        const read = await sh(projectRoot, loginOwned ? 'cat producer/sub/result.json' : 'cat producer/result.json', next);
        expect(read.exitCode).toBe(0);
        expect(read.stdout.trim()).toBe('{"answer":"clean"}');
        expect(statSync(path).mode & 0o777).toBe(0o640);
        expect(statSync(path).uid).toBe(spec.user.uid);
        if (loginOwned) expect(statSync(parent).mode & 0o777).toBe(0o755);
      } finally {
        if (loginOwned) await sh(projectRoot, 'rm -rf producer/sub', spec);
      }
    });
  }

  it("control: without run_as a child reads the kernel user's environ and 0600 file; with it, neither", async () => {
    const spec = await specFor(projectRoot);
    writeFileSync(join(projectRoot, 'secret.txt'), 'kernel-secret\n', { mode: 0o600 });
    // The kernel itself holds CAP_SETUID and CAP_SETGID, which already keeps a capability-less child of
    // its own user out of its /proc entries. The control target is therefore a process of the kernel's
    // user without capabilities, so the run_as case is shown to fail on the uid, not the capabilities.
    lowerSwitchCapabilities();
    const target = Bun.spawn(['/bin/sleep', '30'], { env: { PATH: '/usr/bin:/bin', CONDUIT_CONTROL_MARK: 'present' } });
    try {
      const script = `tr '\\0' '\\n' < /proc/${target.pid}/environ | grep CONDUIT_CONTROL_MARK; cat secret.txt`;
      const same = await sh(projectRoot, script);
      expect(same.stdout).toBe('CONDUIT_CONTROL_MARK=present\nkernel-secret\n');
      const other = await sh(projectRoot, script, spec);
      expect(other.stdout).toBe('');
      expect(other.exitCode).not.toBe(0);
      // The kernel's own entry is out of reach too (also asserted per adapter in the conformance suite).
      expect((await sh(projectRoot, `cat /proc/${process.pid}/environ`, spec)).exitCode).not.toBe(0);
    } finally {
      target.kill('SIGKILL');
    }
  });

  it('a child without run_as gets no switch capability, even though the kernel holds them', async () => {
    lowerSwitchCapabilities();
    const child = await sh(projectRoot, 'grep -E "^Cap(Prm|Eff|Amb):" /proc/self/status');
    // Exactly the three Cap lines must come back: an empty stdout (a failed child) must not pass.
    expect(child.exitCode).toBe(0);
    expect(child.stdout.trim().split('\n')).toHaveLength(3);
    for (const line of child.stdout.trim().split('\n')) {
      expect(BigInt(`0x${line.split(/\s+/)[1]}`), line).toBe(0n);
    }
    const kernel = readFileSync('/proc/self/status', 'utf8');
    expect(BigInt(`0x${/^CapPrm:\s+(\S+)/m.exec(kernel)![1]}`) & 0xc0n).toBe(0xc0n);
  });

  it("copies the operator's Claude credentials into a dir the user owns, leaving the operator's file as it was", async () => {
    const spec = await specFor(projectRoot);
    const home = join(projectRoot, 'operator-home');
    mkdirSync(join(home, '.claude'), { recursive: true, mode: 0o700 });
    const credentials = join(home, '.claude', '.credentials.json');
    writeFileSync(credentials, '{"claudeAiOauth":"token"}', { mode: 0o600 });
    const before = statSync(credentials);

    const dir = createRunScopedClaudeConfigDir({ HOME: home }, [], spec);
    try {
      const st = statSync(dir);
      expect(st.uid).toBe(spec.user.uid);
      expect(st.mode & 0o777).toBe(0o700);
      const read = await sh(projectRoot, `cat ${join(dir, '.credentials.json')}; stat -c '%u %a' ${join(dir, '.credentials.json')}`, spec);
      expect(read.stdout).toBe(`{"claudeAiOauth":"token"}${spec.user.uid} 600\n`);
      // The user cannot read the operator's own file, before or after.
      expect((await sh(projectRoot, `cat ${credentials}`, spec)).exitCode).not.toBe(0);
      const after = statSync(credentials);
      expect([after.uid, after.mode]).toEqual([before.uid, before.mode]);
    } finally {
      removeRunScopedClaudeConfigDir(dir, spec);
    }
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(credentials, 'utf8')).toBe('{"claudeAiOauth":"token"}');
  });

  it("copies the operator's Codex auth.json the same way", async () => {
    const spec = await specFor(projectRoot);
    const codexHome = join(projectRoot, 'operator-codex');
    mkdirSync(codexHome, { mode: 0o700 });
    writeFileSync(join(codexHome, 'auth.json'), '{"tokens":1}', { mode: 0o600 });
    const dir = createRunScopedCodexHome({ CODEX_HOME: codexHome }, [], spec);
    try {
      const read = await sh(projectRoot, `cat ${join(dir, 'auth.json')} ${join(dir, 'config.toml')}`, spec);
      expect(read.stdout).toBe('{"tokens":1}');
      expect(statSync(dir).uid).toBe(spec.user.uid);
    } finally {
      removeRunScopedCodexHome(dir);
    }
    expect(existsSync(dir)).toBe(false);
  });

  it('conduit doctor: the run_as check passes, having started and ended a process as the user', async () => {
    if (unavailable !== undefined) throw new Error(`run_as is required here but unavailable: ${unavailable}`);
    const result = await checkRunAs(user!);
    expect(result).toEqual({ ok: true, detail: expect.stringContaining('switch and cgroup kill verified') });
  });

  // The child can create entries in a granted owned path after the grant. A declared output it leaves as a
  // link to a file only the kernel can read must not be read, parsed or hashed by the kernel.
  it("does not read a declared output the child left as a link to the kernel's own file", async () => {
    const owned = join(projectRoot, 'cards', 'a');
    mkdirSync(owned, { recursive: true });
    const secret = join(projectRoot, 'state.db');
    writeFileSync(secret, '{"summary":"kernel-secret"}', { mode: 0o600 });
    const spec = await specFor(projectRoot, [owned]);
    const made = await sh(projectRoot, `ln -s ${secret} ${join(owned, 'linked.json')} && printf '{"summary":"ok"}' > ${join(owned, 'real.json')} && mkdir ${join(owned, 'd')} && ln -s ${projectRoot} ${join(owned, 'd', 'up')}`, spec);
    expect(made.exitCode).toBe(0);
    // A plain read follows the link; that is what the executor must not do.
    expect(readFileSync(join(owned, 'linked.json'), 'utf8')).toContain('kernel-secret');
    expect(() => readRunAsOutput([owned], join(owned, 'linked.json'))).toThrow();
    expect(() => readRunAsOutput([owned], join(owned, 'd', 'up', 'state.db'))).toThrow();
    expect(readRunAsOutput([owned], join(owned, 'real.json')).toString()).toBe('{"summary":"ok"}');
  });

  // Fix for a racing child of the same login: grants are never revoked, so such a child can write a
  // directory granted earlier and swap an entry for a symlink between the kernel's check and its change.
  // The hook below does that swap at exactly that moment, as the kernel's user.
  describe('the owned-path grant against an entry swapped between check and change', () => {
    const groupAndMode = (path: string) => {
      const st = statSync(path);
      return { gid: st.gid, mode: (st.mode & 0o7777).toString(8) };
    };

    it('leaves a kernel-owned 0600 file outside the owned path alone when a file is swapped for a link to it', async () => {
      const spec = await specFor(projectRoot);
      const owned = join(projectRoot, 'cards', 'a');
      mkdirSync(owned, { recursive: true });
      writeFileSync(join(owned, 'f.txt'), 'mine', { mode: 0o644 });
      const secret = join(projectRoot, 'state.db');
      writeFileSync(secret, 'secret', { mode: 0o600 });
      const before = groupAndMode(secret);

      let swapped = false;
      const result = grantOwnedPathsToRunAsUser(spec, projectRoot, [owned], {
        beforeChange: (path) => {
          if (path !== join(owned, 'f.txt')) return;
          renameSync(path, join(owned, 'f.moved'));
          symlinkSync(secret, path);
          swapped = true;
        },
      });
      expect(swapped).toBe(true);
      expect(result).toEqual({ ok: true });
      expect(groupAndMode(secret)).toEqual(before);
      // The change went to the file the kernel had opened, wherever it now is.
      expect(groupAndMode(join(owned, 'f.moved'))).toEqual({ gid: spec.user.gid, mode: '664' });
    });

    it('leaves a directory outside the owned path alone when a subdirectory is swapped for a link to it', async () => {
      const spec = await specFor(projectRoot);
      const owned = join(projectRoot, 'cards', 'a');
      mkdirSync(join(owned, 'sub'), { recursive: true });
      writeFileSync(join(owned, 'sub', 'in.txt'), 'x', { mode: 0o644 });
      const outside = join(projectRoot, 'private');
      mkdirSync(outside, { mode: 0o700 });
      chmodSync(outside, 0o700);
      writeFileSync(join(outside, 'key'), 'k', { mode: 0o600 });
      const beforeDir = groupAndMode(outside);
      const beforeKey = groupAndMode(join(outside, 'key'));

      let swapped = false;
      const result = grantOwnedPathsToRunAsUser(spec, projectRoot, [owned], {
        beforeChange: (path) => {
          if (path !== join(owned, 'sub')) return;
          renameSync(path, join(owned, 'sub.moved'));
          symlinkSync(outside, path);
          swapped = true;
        },
      });
      expect(swapped).toBe(true);
      expect(result).toEqual({ ok: true });
      expect(groupAndMode(outside)).toEqual(beforeDir);
      expect(groupAndMode(join(outside, 'key'))).toEqual(beforeKey);
      // The walk continued through the directory it had opened.
      expect(groupAndMode(join(owned, 'sub.moved', 'in.txt'))).toEqual({ gid: spec.user.gid, mode: '664' });
      // Directories keep setgid, so what the child creates in them stays in the login's group.
      expect(groupAndMode(owned)).toEqual({ gid: spec.user.gid, mode: '2775' });
      expect(groupAndMode(join(owned, 'sub.moved'))).toEqual({ gid: spec.user.gid, mode: '2775' });
    });
  });
});

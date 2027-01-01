/**
 * Runs the real .githooks/pre-push through `git push` to a local bare
 * repository, with a fake `bun` on PATH that logs its calls. No network and no
 * model.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// A dozen git processes each: slow when the disk is busy.
setDefaultTimeout(30_000);

const HOOK = resolve(import.meta.dir, '../.githooks/pre-push');

const PASS = 'echo "PASS 0 open (run 1)"; exit 0';
const FAIL = 'echo "F1 src/foo.ts:12 warning"; echo "FAIL 1 open (run 1)"; exit 1';
const NO_SCOPE = 'echo "oktopush could not run: oktopush needs a scope note before the first run:"; exit 2';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Options {
  /** What `bun run oktopush` does, as shell. */
  oktopush?: string;
  /** The value of conduit.oktopush. null leaves it unset. */
  setting?: string | null;
  withBun?: boolean;
}

function fixture({ oktopush = PASS, setting = 'true', withBun = true }: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pre-push-hook-'));
  roots.push(root);
  const work = join(root, 'work');
  const remote = join(root, 'remote.git');
  const bin = join(root, 'bin');
  const calls = join(root, 'bun-calls.log');
  const gitConfig = join(root, 'gitconfig');

  // PATH holds only this folder, so a real bun can never be found.
  mkdirSync(bin);
  for (const tool of ['bash', 'cat', 'env', 'git', 'grep', 'mktemp', 'rm']) {
    const path = Bun.which(tool);
    if (path === null) throw new Error(`${tool} is not installed`);
    symlinkSync(path, join(bin, tool));
  }
  if (withBun) {
    writeFileSync(join(bin, 'bun'), `#!/usr/bin/env bash\necho "$*" >> '${calls}'\n${oktopush}\n`);
    chmodSync(join(bin, 'bun'), 0o755);
  }
  writeFileSync(gitConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\tfsync = none\n');

  // None of the caller's GIT_ variables: they could point at another repository.
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  const env = { ...Object.fromEntries(inherited), PATH: bin, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' };
  const tryGit = (args: string[], cwd = work) => {
    const r = Bun.spawnSync(['git', ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe', timeout: 15_000 });
    return { ok: r.exitCode === 0, output: `${r.stdout.toString()}${r.stderr.toString()}` };
  };
  const git = (...args: string[]) => {
    const r = tryGit(args);
    if (!r.ok) throw new Error(`git ${args.join(' ')}: ${r.output}`);
    return r.output;
  };

  mkdirSync(work);
  git('init', '-q', '-b', 'main');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('config', 'core.hooksPath', '.githooks');
  if (setting !== null) git('config', 'conduit.oktopush', setting);
  mkdirSync(join(work, '.githooks'));
  cpSync(HOOK, join(work, '.githooks/pre-push'));
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat/x');
  git('commit', '-q', '--allow-empty', '-m', 'change');

  return {
    work,
    git,
    push: (...args: string[]) => tryGit(['push', 'origin', ...args]),
    pushIn: (cwd: string, ...args: string[]) => tryGit(['push', 'origin', ...args], cwd),
    bunCalls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : ''),
    pushed: (ref: string) => tryGit(['show-ref', '--verify', '--quiet', ref], remote).ok,
  };
}

describe('.githooks/pre-push without the setting', () => {
  for (const setting of [null, 'false', 'not-a-boolean']) {
    it(`does nothing when conduit.oktopush is ${setting ?? 'unset'}`, () => {
      const f = fixture({ setting, oktopush: FAIL });
      const r = f.push('feat/x');
      expect(r.ok).toBe(true);
      expect(r.output).not.toContain('pre-push:');
      expect(f.bunCalls()).toBe('');
      expect(f.pushed('refs/heads/feat/x')).toBe(true);
    });
  }
});

describe('.githooks/pre-push with conduit.oktopush true', () => {
  it('runs the exact version that package.json pins', () => {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, '../package.json'), 'utf8'));
    expect(pkg.scripts.oktopush).toMatch(/^bunx @theaiteam\/oktopush@\d+\.\d+\.\d+$/);
  });

  it('pushes on PASS', () => {
    const f = fixture();
    const r = f.push('feat/x');
    expect(r.ok).toBe(true);
    expect(r.output).toContain('PASS 0 open');
    expect(r.output).not.toContain('not in this push');
    expect(f.bunCalls()).toBe('run oktopush\n');
    expect(f.pushed('refs/heads/feat/x')).toBe(true);
  });

  for (const ref of ['feat/x', 'HEAD', 'HEAD~0:refs/heads/feat/x']) {
    it(`stops a push of ${ref} on FAIL and shows the findings`, () => {
      const f = fixture({ oktopush: FAIL });
      const r = f.push(ref);
      expect(r.ok).toBe(false);
      expect(r.output).toContain('F1 src/foo.ts:12 warning');
      expect(f.pushed('refs/heads/feat/x')).toBe(false);
    });
  }

  it('stops without a scope note and shows the command', () => {
    const f = fixture({ oktopush: NO_SCOPE });
    const r = f.push('feat/x');
    expect(r.ok).toBe(false);
    expect(r.output).toContain('bun run oktopush scope "');
    expect(f.pushed('refs/heads/feat/x')).toBe(false);
  });

  it('stops when oktopush is interrupted', () => {
    const f = fixture({ oktopush: 'exit 130' });
    expect(f.push('feat/x').ok).toBe(false);
    expect(f.pushed('refs/heads/feat/x')).toBe(false);
  });

  const couldNotRun: Array<[string, Options]> = [
    ['oktopush exits 2', { oktopush: 'echo "oktopush could not run: not logged in"; exit 2' }],
    ['the download fails with exit 1', { oktopush: 'echo "error: ConnectionRefused downloading package"; exit 1' }],
    ['bunx is missing (exit 127)', { oktopush: 'exit 127' }],
    ['bun is missing', { withBun: false }],
  ];
  for (const [when, options] of couldNotRun) {
    it(`pushes and says that nothing was checked when ${when}`, () => {
      const f = fixture(options);
      const r = f.push('feat/x');
      expect(r.ok).toBe(true);
      expect(r.output).toContain('Nothing was checked, this is not a pass.');
      expect(f.pushed('refs/heads/feat/x')).toBe(true);
    });
  }

  it('says on PASS that uncommitted files are not in the push', () => {
    const f = fixture();
    writeFileSync(join(f.work, 'untracked.txt'), 'x\n');
    const r = f.push('feat/x');
    expect(r.ok).toBe(true);
    expect(r.output).toContain('not in this push');
  });

  it('skips tags, other branches, deletions and a detached HEAD', () => {
    const f = fixture({ oktopush: FAIL });
    f.git('tag', 'v1');
    expect(f.push('v1').ok).toBe(true);
    expect(f.push('HEAD:refs/tags/v2').ok).toBe(true);
    expect(f.push('main').ok).toBe(true);
    expect(f.push('--no-verify', 'feat/x').ok).toBe(true);
    expect(f.push('--delete', 'feat/x').ok).toBe(true);
    expect(f.pushed('refs/heads/feat/x')).toBe(false);
    f.git('checkout', '-q', '--detach');
    expect(f.push('HEAD:refs/heads/detached').ok).toBe(true);
    expect(f.bunCalls()).toBe('');
  });

  it('checks a push that has the branch among other refs', () => {
    const f = fixture({ oktopush: FAIL });
    f.git('tag', 'v1');
    expect(f.push('feat/x', 'main', 'v1').ok).toBe(false);
  });

  it('runs in a linked worktree', () => {
    const f = fixture({ oktopush: FAIL });
    const linked = join(f.work, '../linked');
    f.git('worktree', 'add', '-q', '-b', 'feat/linked', linked);
    expect(f.pushIn(linked, 'feat/linked').ok).toBe(false);
    expect(f.pushed('refs/heads/feat/linked')).toBe(false);
  });
});

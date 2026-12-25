/**
 * Tests for the parallel test runner (scripts/test-parallel.ts).
 *
 * NOT part of the required `tests` gate: `bun run test` is scoped to `src/`.
 * The Docs workflow runs `bun test scripts/`.
 *
 * What matters is that a run cannot go green without having run every file, so
 * most cases drive the real script over a small suite in a temp directory.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { discover, plan, ranTotals, writableCgroup } from './test-parallel';

const SCRIPT = join(import.meta.dir, 'test-parallel.ts');
const PASSING = "import { it } from 'bun:test';\nit('passes', () => {});\n";
const FAILING = "import { it } from 'bun:test';\nit('fails', () => { throw new Error('boom'); });\n";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-test-parallel-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function runScript(...args: string[]): { exitCode: number; stderr: string } {
  const run = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    cwd: root,
    env: { ...process.env, CONDUIT_TEST_JOBS: '2' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { exitCode: run.exitCode, stderr: run.stderr.toString() };
}

describe('discover', () => {
  it('finds the file names bun test finds, and no others', () => {
    const tests = ['suite/a.test.ts', 'suite/b_test.ts', 'suite/deep/c.spec.tsx', 'suite/d_spec.js', 'suite/e.container.test.ts'];
    write(Object.fromEntries([...tests, 'suite/helper.ts', 'suite/f.conformance.ts', 'other/g.test.ts'].map((f) => [f, PASSING])));
    write({ 'suite/node_modules/pkg/h.test.ts': PASSING });
    expect(discover(root, ['suite/'])).toEqual([...tests].sort());

    // The same directory through bun's own discovery, so the two cannot drift apart.
    const bun = Bun.spawnSync([process.execPath, 'test', 'suite/'], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    expect(ranTotals(bun.stderr.toString())?.files).toBe(tests.length);
  });
});

describe('plan', () => {
  it('puts every file in exactly one batch, the slow ones first', () => {
    const slow = 'src/worker/harness-runner.test.ts';
    const files = [...Array.from({ length: 95 }, (_, i) => `src/f${i}.test.ts`), slow];
    const { pool, alone } = plan(files, 4);
    expect(pool[0]).toEqual([slow]);
    expect(alone).toEqual([]);
    expect(pool.flat().sort()).toEqual([...files].sort());
  });

  it('keeps a file that observes the whole host out of the pool', () => {
    const file = 'blackbox/listen-http-bind.test.ts';
    expect(plan(['blackbox/a.test.ts', file], 4)).toEqual({ pool: [['blackbox/a.test.ts']], alone: [[file]] });
  });
});

describe('the script', () => {
  it('exits 0 and reports the totals when every file passes', () => {
    write({ 'suite/a.test.ts': PASSING, 'suite/b.test.ts': PASSING, 'suite/c.test.ts': PASSING });
    const run = runScript('suite/');
    expect(run.exitCode).toBe(0);
    expect(run.stderr).toContain('3 tests across 3 files');
  });

  it('exits 1 and names the batch when one test fails', () => {
    write({ 'suite/a.test.ts': PASSING, 'suite/b.test.ts': FAILING });
    const run = runScript('suite/');
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('boom');
    expect(run.stderr).toMatch(/FAILED\n.*suite\/b\.test\.ts/);
  });

  it('exits 1 when a process ends early with status 0, before it ran its files', () => {
    write({ 'suite/a.test.ts': "process.exit(0);\n", 'suite/b.test.ts': PASSING });
    const run = runScript('suite/');
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('of 1 files: suite/a.test.ts');
  });

  it('exits 1 when there is nothing to run or the path does not exist', () => {
    write({ 'suite/helper.ts': '' });
    expect(runScript('suite/').exitCode).toBe(1);
    expect(runScript('missing/').exitCode).toBe(1);
  });

  it('reports every batch it could not start, and exits 1', () => {
    write({ 'suite/a.test.ts': PASSING, 'suite/b.test.ts': PASSING });
    const run = Bun.spawnSync([process.execPath, SCRIPT, 'suite/'], {
      cwd: root,
      env: { ...process.env, CONDUIT_TEST_JOBS: '2', TMPDIR: join(root, 'missing') },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toMatch(/could not run .*suite\/a\.test\.ts/);
    expect(run.stderr.toString()).toMatch(/could not run .*suite\/b\.test\.ts/);
  });

  it('on SIGTERM names the files it was running, ends its processes, removes their temp directories and cgroups, and exits 143', async () => {
    const hang = (name: string): string =>
      `import { it } from 'bun:test';\nimport { readFileSync, renameSync, writeFileSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\n` +
      `let cgroup = '';\ntry { cgroup = readFileSync('/proc/self/cgroup', 'utf-8'); } catch {}\n` +
      `it('hangs', async () => {\n  writeFileSync('${join(root, name)}.tmp', JSON.stringify({ pid: process.pid, temp: tmpdir(), cgroup }));\n` +
      `  renameSync('${join(root, name)}.tmp', '${join(root, name)}');\n  await Bun.sleep(60_000);\n}, 120_000);\n`;
    write({ 'suite/a.test.ts': hang('a.json'), 'suite/b.test.ts': hang('b.json') });
    const run = Bun.spawn([process.execPath, SCRIPT, 'suite/'], {
      cwd: root,
      env: { ...process.env, CONDUIT_TEST_JOBS: '2' },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    const records = ['a.json', 'b.json'].map((f) => join(root, f));
    await waitFor(() => records.every((f) => existsSync(f)), 'both tests to start');
    run.kill('SIGTERM');
    expect(await run.exited).toBe(143);
    expect(await new Response(run.stderr).text()).toMatch(/SIGTERM while running:\n {2}suite\/[ab]\.test\.ts\n {2}suite\/[ab]\.test\.ts/);
    for (const file of records) {
      const { pid, temp, cgroup } = JSON.parse(readFileSync(file, 'utf-8')) as { pid: number; temp: string; cgroup: string };
      expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(temp)).toBe(false);
      const path = /^0::(.*\/ct-.*)$/m.exec(cgroup)?.[1];
      expect(path !== undefined).toBe(writableCgroup() !== undefined);
      if (path !== undefined) expect(existsSync(join('/sys/fs/cgroup', path))).toBe(false);
    }
  }, 30_000);

  it('gives each process its own TMPDIR and removes it afterwards', () => {
    const record = (name: string): string =>
      `import { it } from 'bun:test';\nimport { writeFileSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\n` +
      `it('records', () => writeFileSync('${join(root, name)}', tmpdir()));\n`;
    write({ 'suite/a.test.ts': record('a.txt'), 'suite/b.test.ts': record('b.txt') });
    expect(runScript('suite/').exitCode).toBe(0);
    const dirs = ['a.txt', 'b.txt'].map((f) => readFileSync(join(root, f), 'utf-8'));
    expect(dirs[0]).not.toBe(dirs[1]);
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(writableCgroup() === undefined)('gives each process its own cgroup and removes it afterwards', () => {
    const record = (name: string): string =>
      `import { it } from 'bun:test';\nimport { readFileSync, writeFileSync } from 'node:fs';\n` +
      `it('records', () => writeFileSync('${join(root, name)}', readFileSync('/proc/self/cgroup', 'utf-8')));\n`;
    write({ 'suite/a.test.ts': record('a.txt'), 'suite/b.test.ts': record('b.txt') });
    expect(runScript('suite/').exitCode).toBe(0);
    const paths = ['a.txt', 'b.txt'].map((f) => /^0::(.*)$/m.exec(readFileSync(join(root, f), 'utf-8'))![1]!);
    expect(paths[0]).not.toBe(paths[1]);
    for (const path of paths) {
      expect(path).toContain('/ct-');
      expect(existsSync(join('/sys/fs/cgroup', path))).toBe(false);
    }
  });
});

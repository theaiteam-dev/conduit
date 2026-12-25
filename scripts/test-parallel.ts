#!/usr/bin/env bun
/**
 * Run a test suite in several `bun test` processes at once.
 *
 * `bun test` runs its files one after another in one process. Most of this
 * suite's time is not CPU: the containment, timeout and idle-timeout tests
 * wait for a real child process to run out its deadline. Running files in
 * separate processes lets those waits overlap.
 *
 * What it guarantees:
 *   - Every test file `bun test <dir>` would find is run exactly once. Each
 *     process reports how many files it ran, and a count that differs from the
 *     number of files it was given fails the run.
 *   - Any process that exits nonzero, or that could not be started, fails the
 *     run. The other processes still finish and are reported.
 *   - Each process gets its own TMPDIR, because some tests list the temp
 *     directory to prove an adapter left nothing behind. It is removed when
 *     the process ends.
 *   - On Linux, where this process may create cgroups, each process also gets
 *     its own. A kernel kills the cgroups dead kernels left beside its own when
 *     it starts, so in a shared one, a test process could clean up what another
 *     file's test is there to see cleaned up, or not.
 *
 * Usage:
 *   bun scripts/test-parallel.ts <dir-or-file>...
 *
 * CONDUIT_TEST_JOBS sets the number of processes. The default is the number of
 * CPUs, at least 4 and at most 8. More than one per CPU is faster still, but the
 * tests use real clocks and child processes, and on a crowded machine those that
 * depend on two things happening close together begin to fail.
 * To run one file, or to use a `bun test` flag, call `bun test <file>`.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, constants, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

/**
 * Files that take more than about two seconds, slowest first. They start first,
 * each in its own process, so none of them is left to run alone at the end.
 * The list affects only the order: a file missing from it still runs, and an
 * entry that matches no file is ignored.
 */
const SLOW_FILES = [
  'src/worker/harness-adapter-codex-app-server.test.ts',
  'src/worker/harness-adapter-opencode.test.ts',
  'src/worker/harness-runner-boundary.test.ts',
  'src/packaging/engine-dockerfile.test.ts',
  'src/worker/harness-runner.test.ts',
  'src/worker/harness-adapter-agent-sdk.test.ts',
  'src/worker/deterministic.test.ts',
  'src/worker/harness-adapter-claude.test.ts',
  'src/worker/harness-adapter-codex.test.ts',
  'src/worker/harness-contained-spawn.test.ts',
  'src/controller/executor-harness-failures.test.ts',
  'src/worker/harness-service.test.ts',
  'src/worker/process-group.test.ts',
  'src/run/run-lock.test.ts',
  'src/watch/reader.test.ts',
  'src/worker/cgroup-containment.test.ts',
  'blackbox/fault-concurrent-same-run-id.test.ts',
  'blackbox/harness-idle-timeout.test.ts',
  'blackbox/harness-rate-limit-park.test.ts',
  'blackbox/landlock-overlap-adapters.test.ts',
  'blackbox/harness/harness-flow.smoke.test.ts',
];

/**
 * Files that observe the whole host, so nothing else may run beside them. They
 * run one at a time after every other file has finished. Unlike SLOW_FILES this
 * list is needed for correctness: add a file here when it reads state that
 * another test file can change from outside its temp directory and cgroup.
 */
const ALONE_FILES = [
  // Takes every TCP socket that starts listening on the host during its test for the listener's own.
  'blackbox/listen-http-bind.test.ts',
];

/** The names `bun test` discovers: `*.test.*`, `*_test.*`, `*.spec.*`, `*_spec.*`. */
const TEST_FILES = new Bun.Glob('**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}');

/** Most files one process gets from the files not listed above. */
const MAX_BATCH = 20;

function fatal(message: string): never {
  console.error(`test-parallel: ${message}`);
  process.exit(1);
}

export function discover(root: string, paths: readonly string[]): string[] {
  const files = new Set<string>();
  for (const path of paths) {
    const absolute = resolve(root, path);
    if (!existsSync(absolute)) fatal(`no such file or directory: ${path}`);
    if (statSync(absolute).isFile()) {
      files.add(relative(root, absolute));
      continue;
    }
    for (const file of TEST_FILES.scanSync(absolute)) {
      if (!file.split('/').includes('node_modules')) files.add(relative(root, join(absolute, file)));
    }
  }
  return [...files].sort();
}

/** Batches of files: `pool` runs `jobs` at a time, and then `alone` runs one at a time. */
export function plan(files: readonly string[], jobs: number): { pool: string[][]; alone: string[][] } {
  const alone = ALONE_FILES.filter((file) => files.includes(file));
  const slow = SLOW_FILES.filter((file) => files.includes(file) && !alone.includes(file));
  const rest = files.filter((file) => !slow.includes(file) && !alone.includes(file));
  const size = Math.min(MAX_BATCH, Math.max(1, Math.ceil(rest.length / (jobs * 2))));
  const pool = slow.map((file) => [file]);
  for (let i = 0; i < rest.length; i += size) pool.push(rest.slice(i, i + size));
  return { pool, alone: alone.map((file) => [file]) };
}

/** The totals in bun's last line, `Ran 12 tests across 3 files. [1.2s]`. */
export function ranTotals(output: string): { tests: number; files: number } | undefined {
  const lines = [...output.matchAll(/^Ran (\d+) tests? across (\d+) files?\./gm)];
  const last = lines[lines.length - 1];
  return last === undefined ? undefined : { tests: Number(last[1]), files: Number(last[2]) };
}

/** This process's cgroup v2 directory, or undefined when it has none it can create children in. */
export function writableCgroup(): string | undefined {
  try {
    const path = /^0::(\/.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf-8'))?.[1];
    if (path === undefined) return undefined;
    const own = join('/sys/fs/cgroup', path);
    const probe = join(own, `ct-probe-${process.pid}`);
    mkdirSync(probe);
    rmdirSync(probe);
    return own;
  } catch {
    return undefined;
  }
}

/** Remove a cgroup and the ones below it. One that still holds a process stays, as it would after `bun test`. */
function removeCgroup(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) removeCgroup(join(dir, entry.name));
    }
    rmdirSync(dir);
  } catch {
    /* busy, or already gone */
  }
}

/** What one running batch holds on the host. */
interface Batch {
  files: readonly string[];
  temp?: string;
  cgroup?: string;
  child?: Bun.Subprocess;
}

function release(batch: Batch): void {
  if (batch.cgroup !== undefined) removeCgroup(batch.cgroup);
  if (batch.temp !== undefined) rmSync(batch.temp, { recursive: true, force: true });
}

/** End the running batches after a signal: ask, then kill, then remove what they held. Bounded to about 4 s. */
async function stopBatches(batches: readonly Batch[], signal: NodeJS.Signals): Promise<void> {
  const exited = Promise.all(batches.map((batch) => batch.child?.exited));
  for (const batch of batches) batch.child?.kill(signal);
  await Promise.race([exited, Bun.sleep(2000)]);
  for (const batch of batches) {
    batch.child?.kill('SIGKILL');
    if (batch.cgroup === undefined) continue;
    try {
      // Also ends what the tests started, in any session or process group.
      writeFileSync(join(batch.cgroup, 'cgroup.kill'), '1');
    } catch {
      /* already gone */
    }
  }
  await Promise.race([exited, Bun.sleep(1000)]);
  // A cgroup can be removed only once the kernel has finished with its killed processes.
  for (let i = 0; i < 20; i += 1) {
    for (const batch of batches) release(batch);
    if (batches.every((batch) => batch.cgroup === undefined || !existsSync(batch.cgroup))) return;
    await Bun.sleep(50);
  }
}

function jobCount(): number {
  const raw = process.env.CONDUIT_TEST_JOBS;
  if (raw === undefined || raw === '') return Math.min(8, Math.max(4, availableParallelism()));
  const jobs = Number(raw);
  if (!Number.isInteger(jobs) || jobs < 1) fatal(`CONDUIT_TEST_JOBS must be a positive integer, got '${raw}'`);
  return jobs;
}

async function main(): Promise<void> {
  const paths = process.argv.slice(2);
  if (paths.length === 0) fatal('usage: bun scripts/test-parallel.ts <dir-or-file>...');
  const flag = paths.find((path) => path.startsWith('-'));
  if (flag !== undefined) fatal(`'${flag}' is not a path. For bun's own flags, call bun test directly.`);

  const root = process.cwd();
  const files = discover(root, paths);
  if (files.length === 0) fatal(`no test files under ${paths.join(', ')}`);
  const jobs = jobCount();
  const { pool: queue, alone } = plan(files, jobs);
  const parentCgroup = writableCgroup();
  if (parentCgroup === undefined && process.platform === 'linux') {
    console.error('test-parallel: cannot create cgroups here, so all processes share one');
  }
  let started = 0;
  const startedAt = performance.now();
  const running = new Set<Batch>();
  let interrupted = false;
  const failures: string[] = [];
  let tests = 0;

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      const exitCode = 128 + constants.signals[signal];
      // A second signal ends this process without waiting any longer.
      if (interrupted) process.exit(exitCode);
      interrupted = true;
      queue.length = 0;
      alone.length = 0;
      // Output is printed when a batch ends, so without this a hang would not say where it is.
      console.error(`test-parallel: ${signal} while running:\n${[...running].map((held) => `  ${held.files.join(' ')}`).join('\n')}`);
      void stopBatches([...running], signal).finally(() => process.exit(exitCode));
    });
  }

  async function runBatch(batch: string[]): Promise<void> {
    const held: Batch = { files: batch };
    running.add(held);
    const command = [process.execPath, 'test', ...batch.map((file) => `./${file}`)];
    try {
      held.temp = realpathSync(mkdtempSync(join(tmpdir(), 'ct-')));
      // The mode of /tmp: the run_as tests start children as another login, which must get through.
      chmodSync(held.temp, 0o1777);
      if (parentCgroup !== undefined) {
        const cgroup = join(parentCgroup, `ct-${process.pid}-${(started += 1)}`);
        mkdirSync(cgroup);
        held.cgroup = cgroup;
        // The shell joins the cgroup, then becomes bun, so bun and all its children are in it.
        command.unshift('/bin/sh', '-c', 'echo $$ > "$0" && exec "$@"', join(cgroup, 'cgroup.procs'));
      }
      const child = Bun.spawn(command, {
        cwd: root,
        env: { ...process.env, TMPDIR: held.temp },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      held.child = child;
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      // bun reports results on stderr; stdout holds what the tests printed.
      if (stdout !== '') process.stdout.write(stdout);
      process.stderr.write(stderr);

      const totals = ranTotals(stderr);
      tests += totals?.tests ?? 0;
      if (child.exitCode !== 0) {
        failures.push(`exit ${child.exitCode ?? child.signalCode}: ${batch.join(' ')}`);
      } else if (totals?.files !== batch.length) {
        failures.push(`ran ${totals?.files ?? 'an unknown number of'} of ${batch.length} files: ${batch.join(' ')}`);
      }
    } catch (error) {
      failures.push(`could not run (${error instanceof Error ? error.message : String(error)}): ${batch.join(' ')}`);
    } finally {
      running.delete(held);
      release(held);
    }
  }

  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let batch = queue.shift(); batch !== undefined; batch = queue.shift()) await runBatch(batch);
    }),
  );
  for (let batch = alone.shift(); batch !== undefined; batch = alone.shift()) await runBatch(batch);

  // The signal handler is still cleaning up and ends the process with the signal's exit code.
  if (interrupted) await new Promise<never>(() => {});

  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  console.error(`\ntest-parallel: ${tests} tests across ${files.length} files in ${seconds}s (${jobs} processes)`);
  if (failures.length > 0) {
    console.error(`test-parallel: FAILED\n${failures.map((failure) => `  ${failure}`).join('\n')}`);
    process.exit(1);
  }
}

if (import.meta.main) await main();

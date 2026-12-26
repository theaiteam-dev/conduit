/**
 * Containment conformance suite (issue #27, NFR-Security-6).
 *
 * Every spawn path that runs a worker process must kill that worker's whole
 * process tree on timeout, so a grandchild the worker backgrounded (a shell, a
 * browser, a language server) does not outlive the invocation. A spawn path
 * that opts in with `reapsOnExit` must also kill it when the worker exits on
 * its own, with status 0 or nonzero (issue #17). The guarantee
 * is implemented in `runHarnessProcess` (./harness-runner.ts) and proved there
 * by the runner's own AC3 test. That test calls the runner directly, so an
 * adapter that spawns some other way would drop the guarantee without anything
 * going red. This suite is the contract each spawn path must pass instead: it
 * drives the path's real spawn and kill, not the runner.
 *
 * Each spawn path's own test file calls one of the two exported functions:
 *
 *   describeHarnessContainmentConformance('claude-headless', (opts) =>
 *     createClaudeHarnessAdapter({ ...opts, envAllowlist: [] }));
 *
 *   describeContainmentConformance('deterministic', runViaDeterministic, {...});
 *
 * `harness-containment-registry.test.ts` fails when an adapter in the shipped
 * factory map has no `describeHarnessContainmentConformance` call.
 *
 * The fixture (./containment-fixture.sh) stands in for the binary. It starts
 * two grandchildren that each record a pid and touch a sentinel file every
 * 100ms, then blocks, or exits with a given code when run with
 * `--exit <code>`. One is backgrounded with a plain `( ... ) &` and stays in
 * the fixture's process group. The other is started with `setsid`, as Claude
 * Code's Bash tool starts every command (issue #77), so a process-group kill
 * cannot reach it. The suite proves each grandchild died two ways: the pid is
 * gone, and the sentinel mtime stops advancing. The second check does not
 * depend on the pid, so a recycled pid cannot make a surviving grandchild look
 * dead.
 *
 * The setsid grandchild can only be killed through a cgroup
 * (./cgroup-containment.ts). The suite requires it dead wherever the runners
 * use cgroup containment, and everywhere when
 * CONDUIT_REQUIRE_CGROUP_CONTAINMENT=1, which CI sets so a host that lost the
 * mechanism fails rather than skips. On any other host the setsid assertions
 * are registered as skipped tests that name the reason.
 *
 * Write confinement (issue #122, ADR-0013). For an adapter with
 * `canConfineWrites`, `describeHarnessContainmentConformance` also registers
 * the cross-sibling write cases: the adapter is invoked with
 * `HarnessInvocation.confinement` and the stand-in binary
 * ./landlock-write-fixture.sh, which tries to write into a sibling card's dir
 * by `cp`, through a symlink, by `mv`, and from a setsid child, and to append
 * to a shared project file. Every one must be refused, while the call's own
 * dir, its TMPDIR and its run-scoped config dirs stay writable. A control case
 * runs the same fixture unconfined and requires the sibling writes to happen,
 * so a broken fixture cannot pass by writing nothing. These cases need Linux
 * with Landlock and the llexec helper (scripts/build-llexec.sh); elsewhere
 * they are registered as skipped tests that name the reason, and
 * CONDUIT_REQUIRE_LANDLOCK=1 makes them fail instead.
 *
 * This file is not a test file itself. Bun only runs it through the calls in
 * the `*.test.ts` files.
 */
import { describe, it, test, expect, beforeEach, afterEach } from 'bun:test';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessAdapter } from './harness-adapter';
import { resolveContainment, type Containment } from './cgroup-containment';
import { resolveWriteConfinement, type WriteConfinement } from './landlock-confinement';
import {
  PID_FILE,
  SENTINEL_FILE,
  SETSID_PID_FILE,
  SETSID_SENTINEL_FILE,
  SETSID_SID_FILE,
  setsidContainmentRequired,
  writeConfinementRequired,
  RUN_AS_TEST_USER_ENV,
  runAsRequired,
} from './containment-fixture-files';
import { prepareRunAsCall, type RunAsSpec } from './run-as';

/** Absolute path of the stand-in binary every conformance call spawns. */
export const CONTAINMENT_FIXTURE = join(import.meta.dir, 'containment-fixture.sh');

/** The fixture's two grandchildren: the pid file and sentinel each one writes. */
const GRANDCHILDREN = [
  { label: 'backgrounded grandchild', pidFile: PID_FILE, sentinel: SENTINEL_FILE },
  { label: 'setsid grandchild', pidFile: SETSID_PID_FILE, sentinel: SETSID_SENTINEL_FILE },
] as const;

/** The containment the runners resolve on this host, through the same resolver. */
export const hostContainment: Containment = await resolveContainment();

/** Absolute path of the stand-in binary for the write-confinement cases (issue #122). */
export const WRITE_FIXTURE = join(import.meta.dir, 'landlock-write-fixture.sh');

/** Whether overlapped calls can be write-confined on this host, through the executor's own probe. */
export const hostWriteConfinement: WriteConfinement = await resolveWriteConfinement();

/** Whether the suite requires the setsid grandchild to die on this host. */
export const requiresSetsidContainment = setsidContainmentRequired(hostContainment);

/** The grandchildren every reaping assertion covers on this host. */
const REQUIRED_GRANDCHILDREN = requiresSetsidContainment ? GRANDCHILDREN : GRANDCHILDREN.slice(0, 1);

/**
 * Timing. The invocation timeout leaves room for a loaded CI box to start the
 * fixture and let the grandchild touch the sentinel at least twice before the
 * kill. The reap budget and the stall window are generous for the same reason.
 */
const TIMEOUT_MS = 1_000;
const REAP_BUDGET_MS = 3_000;
/** Five sentinel intervals: a live grandchild always advances the mtime in this window. */
const STALL_WINDOW_MS = 500;
const TEST_TIMEOUT_MS = 20_000;
/**
 * The second invocation's timeout in the two-invocation scenario (issue #30,
 * ADR-0012). Long enough that it is still running for the whole window in
 * which the suite checks that its grandchildren survived the first
 * invocation's kill.
 */
const SECOND_INVOCATION_TIMEOUT_MS = TIMEOUT_MS + 2_500;

/** What a spawn path receives for one conformance run. */
export interface ContainmentRun {
  /** Fresh directory per test. The spawn path must run the fixture with this as its cwd. */
  projectRoot: string;
  /** The binary to spawn: always CONTAINMENT_FIXTURE. */
  fixture: string;
  /** Wall-clock bound to pass to the spawn path's own timeout mechanism. */
  timeoutMs: number;
  /**
   * Arguments for the fixture. Empty for the timeout scenario. The exit
   * scenarios, registered only with `reapsOnExit`, pass `--exit <code>`, so a
   * spawn path that opts in must hand these to the fixture unchanged.
   */
  fixtureArgs: string[];
}

/**
 * Launch the fixture through a spawn path's production spawn and kill, wait
 * for the path to report back, and return the classification it gave the
 * timeout: an adapter's error `code`, or whatever label the path uses. Return
 * undefined when the path reported no timeout at all.
 */
export type ContainmentSpawnPath = (run: ContainmentRun) => Promise<string | undefined>;

export interface ContainmentConformanceOptions {
  /** The classification the spawn path must report for a timed-out invocation. */
  timeoutClass: string;
  /**
   * Set when the path is known not to reap descendants yet, naming the open
   * issue(s). The reaping tests are then registered with `test.failing`: they
   * report as passing while the bug stands, and turn red the moment the path
   * is fixed, so the marker has to be removed rather than left behind. A
   * separate normal test still pins the timeout class and the fixture, so a
   * broken fixture cannot hide behind the inverted test. No shipped path sets
   * it today; it is kept so a new spawn path can be registered before its fix.
   */
  knownLeak?: string;
  /**
   * Also register the exit scenarios: the fixture backgrounds its grandchild
   * and exits 0, or exits nonzero, well before the timeout. The spawn path
   * must return without reporting a timeout and the grandchild must be gone.
   * Opt-in because it requires the path to pass `fixtureArgs` through, and a
   * harness adapter builds its own argv and treats a nonzero exit as an error.
   */
  reapsOnExit?: boolean;
}

/**
 * The wall-clock bound for the exit scenarios. The fixture exits on its own
 * long before this, so a path that takes this long waited on its timeout
 * instead of returning when the worker exited. The elapsed-time check uses
 * this bound, not a tighter one, so a loaded CI host cannot fail it.
 */
const EXIT_SCENARIO_TIMEOUT_MS = 10_000;

/** True while `pid` exists (signal 0 checks for existence without delivering a signal). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** Poll until `pid` is gone or the budget elapses; returns whether it died. */
async function waitForPidGone(pid: number, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(25);
  }
  return !isAlive(pid);
}

function sentinelMtime(projectRoot: string, sentinel: string = SENTINEL_FILE): number | undefined {
  try {
    return statSync(join(projectRoot, sentinel)).mtimeMs;
  } catch {
    return undefined;
  }
}

function readPidFile(projectRoot: string, pidFile: string): number | undefined {
  const path = join(projectRoot, pidFile);
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, 'utf-8').trim());
  return Number.isInteger(pid) && pid > 1 ? pid : undefined;
}

/**
 * The backgrounded grandchild's pid the fixture recorded in `projectRoot`, if
 * it got that far. It is written first, so its presence means the fixture is
 * running.
 */
export function recordedPid(projectRoot: string): number | undefined {
  return readPidFile(projectRoot, PID_FILE);
}

/** The setsid grandchild's pid the fixture recorded in `projectRoot`, if it got that far. */
export function recordedSetsidPid(projectRoot: string): number | undefined {
  return readPidFile(projectRoot, SETSID_PID_FILE);
}

/**
 * The session id the setsid grandchild recorded for itself. It equals the
 * grandchild's pid when it leads its own session, which is what makes it
 * escape a process-group kill. Recorded by the fixture, so it is available on
 * every run, however fast the spawn path killed the grandchild.
 */
function recordedSetsidSession(projectRoot: string): number | undefined {
  return readPidFile(projectRoot, SETSID_SID_FILE);
}

/** What `watchSentinelAdvance` observed while the invocation was still running. */
interface SentinelWatch {
  /**
   * Every required grandchild's sentinel mtime advanced at least once,
   * proving each grandchild was alive and touching it. False if the
   * invocation settled first without every advance being seen.
   */
  advanced: boolean;
}

/** Watch every grandchild's sentinel while the invocation runs. */
async function watchSentinelAdvance(projectRoot: string, settled: () => boolean): Promise<SentinelWatch> {
  const first = new Map<string, number>();
  const advanced = new Set<string>();
  while (!settled()) {
    for (const { sentinel } of REQUIRED_GRANDCHILDREN) {
      const now = sentinelMtime(projectRoot, sentinel);
      if (now === undefined) continue;
      const seen = first.get(sentinel);
      if (seen === undefined) first.set(sentinel, now);
      else if (now !== seen) advanced.add(sentinel);
    }
    if (advanced.size === REQUIRED_GRANDCHILDREN.length) return { advanced: true };
    await sleep(20);
  }
  return { advanced: false };
}

/** The fixture arguments that make it exit with `code` once its grandchild is running. */
export function containmentFixtureExitArgs(code: number): string[] {
  return ['--exit', String(code)];
}

/**
 * SIGKILL the grandchildren recorded in `projectRoot`, for an afterEach, so a
 * failing test does not leave the fixture's loops running in the developer's
 * session. Only the recorded pids: when the path did not detach the worker,
 * the backgrounded grandchild shares the test runner's process group, so a
 * group kill here would take the runner down with it.
 */
export function killRecordedGrandchild(projectRoot: string): void {
  for (const { pidFile } of GRANDCHILDREN) {
    const pid = readPidFile(projectRoot, pidFile);
    if (pid === undefined) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone: the expected case */
    }
  }
}

/**
 * Whether every grandchild `expectGrandchildReaped` covers on this host has
 * both recorded its pid and created its sentinel. A pid file alone is not
 * enough: the fixture writes each one before that grandchild's first touch,
 * so a kill in between leaves no sentinel and the reap assertion fails on it
 * (issue #143).
 */
export function grandchildrenRunning(projectRoot: string): boolean {
  return REQUIRED_GRANDCHILDREN.every(
    ({ pidFile, sentinel }) =>
      readPidFile(projectRoot, pidFile) !== undefined && sentinelMtime(projectRoot, sentinel) !== undefined,
  );
}

/**
 * Poll until `grandchildrenRunning` holds or `budgetMs` elapses, then assert
 * each grandchild's pid and sentinel by label, so a timeout names the one
 * that never started.
 */
export async function waitForGrandchildrenRunning(projectRoot: string, budgetMs: number): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!grandchildrenRunning(projectRoot) && Date.now() < deadline) {
    await sleep(20);
  }
  for (const { label, pidFile, sentinel } of REQUIRED_GRANDCHILDREN) {
    expect(readPidFile(projectRoot, pidFile), `${label}: no pid recorded`).toBeDefined();
    expect(sentinelMtime(projectRoot, sentinel), `${label}: sentinel was never created`).toBeDefined();
  }
}

/**
 * Assert that the fixture's grandchildren in `projectRoot` are dead, each two
 * ways: the recorded pid disappears, and the sentinel stops advancing. A live
 * grandchild touches its sentinel every 100ms, so an unchanged mtime across
 * the window means nothing is left running the loop, whatever the pid now
 * refers to. Covers the setsid grandchild wherever `requiresSetsidContainment`
 * holds, and the backgrounded one everywhere.
 */
export async function expectGrandchildReaped(projectRoot: string): Promise<void> {
  await expectReaped(projectRoot, REQUIRED_GRANDCHILDREN);
}

/**
 * Assert that only the backgrounded grandchild is dead. For tests of the
 * process-group fallback, which cannot kill the setsid grandchild.
 */
export async function expectBackgroundedGrandchildReaped(projectRoot: string): Promise<void> {
  await expectReaped(projectRoot, GRANDCHILDREN.slice(0, 1));
}

async function expectReaped(
  projectRoot: string,
  grandchildren: ReadonlyArray<(typeof GRANDCHILDREN)[number]>,
): Promise<void> {
  for (const { label, pidFile } of grandchildren) {
    const pid = readPidFile(projectRoot, pidFile);
    expect(pid, `${label}: no pid recorded`).toBeDefined();
    expect(await waitForPidGone(pid!, REAP_BUDGET_MS), `${label} (pid ${pid}) is still running`).toBe(true);
  }

  const before = grandchildren.map(({ sentinel }) => sentinelMtime(projectRoot, sentinel));
  // A missing sentinel would make the stall comparison below pass vacuously.
  grandchildren.forEach(({ label }, i) => {
    expect(before[i], `${label}: sentinel was never created`).toBeDefined();
  });
  await sleep(STALL_WINDOW_MS);
  grandchildren.forEach(({ label, sentinel }, i) => {
    expect(sentinelMtime(projectRoot, sentinel), `${label}: sentinel still advancing`).toBe(before[i]);
  });
}

interface ObservedRun {
  timeoutClass: string | undefined;
  /** Every grandchild's sentinel advanced while the invocation was running. */
  sawGrandchildLive: boolean;
  grandchildPid: number | undefined;
  /**
   * The setsid grandchild's pid the fixture recorded, read any time (the pid
   * file outlives the process, so this also answers the fixture started it).
   */
  setsidPid: number | undefined;
  /** The session id the setsid grandchild recorded for itself. */
  setsidSession: number | undefined;
}

async function runAndObserve(spawnPath: ContainmentSpawnPath, projectRoot: string): Promise<ObservedRun> {
  let done = false;
  const invocation = spawnPath({
    projectRoot,
    fixture: CONTAINMENT_FIXTURE,
    timeoutMs: TIMEOUT_MS,
    fixtureArgs: [],
  }).finally(
    () => {
      done = true;
    },
  );
  const [timeoutClass, watch] = await Promise.all([invocation, watchSentinelAdvance(projectRoot, () => done)]);
  return {
    timeoutClass,
    sawGrandchildLive: watch.advanced,
    grandchildPid: recordedPid(projectRoot),
    setsidPid: recordedSetsidPid(projectRoot),
    setsidSession: recordedSetsidSession(projectRoot),
  };
}

/**
 * Register the containment conformance tests for one spawn path. Use
 * `describeHarnessContainmentConformance` for a harness adapter.
 */
export function describeContainmentConformance(
  name: string,
  spawnPath: ContainmentSpawnPath,
  options: ContainmentConformanceOptions,
): void {
  describe(`containment conformance: ${name}`, () => {
    let projectRoot: string;

    beforeEach(() => {
      projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-containment-')));
    });

    afterEach(() => {
      killRecordedGrandchild(projectRoot);
      rmSync(projectRoot, { recursive: true, force: true });
    });

    const reaps = options.knownLeak !== undefined ? test.failing : it;

    if (!requiresSetsidContainment && hostContainment.mechanism !== 'cgroup') {
      // Visible in the run's skip count, naming why this host cannot prove it.
      it.skip(`kills a grandchild that called setsid (host has no cgroup containment: ${hostContainment.reason})`, () => {});
    }

    if (options.knownLeak !== undefined) {
      it(
        `reports '${options.timeoutClass}' and the fixture grandchild runs (pinned while ${options.knownLeak} is open)`,
        async () => {
          const run = await runAndObserve(spawnPath, projectRoot);
          expect(run.timeoutClass).toBe(options.timeoutClass);
          expect(run.sawGrandchildLive).toBe(true);
          expect(run.grandchildPid).toBeDefined();
        },
        TEST_TIMEOUT_MS,
      );
    }

    reaps(
      `reports '${options.timeoutClass}' and kills a backgrounded grandchild on timeout`,
      async () => {
        const run = await runAndObserve(spawnPath, projectRoot);

        expect(run.timeoutClass).toBe(options.timeoutClass);
        // Both grandchildren were running before the kill. Without this, a
        // stalled sentinel below could mean the fixture never started.
        expect(run.sawGrandchildLive).toBe(true);
        expect(run.grandchildPid).toBeDefined();
        // The setsid grandchild really left the fixture's session. Without
        // this, the fixture could stop modelling the escape and the suite
        // would still pass.
        if (requiresSetsidContainment) {
          // The fixture did start it, whether or not the watch loop caught
          // it while it ran (the pid file outlives the process).
          expect(run.setsidPid, 'setsid grandchild: no pid recorded').toBeDefined();
          const setsidPid = run.setsidPid!;
          // It led its own session. The fixture records the session id
          // itself, so this is checked on every run however fast the spawn
          // path killed the grandchild.
          expect(run.setsidSession, 'setsid grandchild: session id is not its pid').toBe(setsidPid);
        }

        await expectGrandchildReaped(projectRoot);
      },
      TEST_TIMEOUT_MS,
    );

    // Issue #30, ADR-0012: overlapped harness calls put two or more
    // invocations of one spawn path live at once. Each must be contained on
    // its own: the kill that ends one invocation must not reach the other's
    // process tree (a shared process group or cgroup would), and the second
    // must still be reaped at its own end.
    reaps(
      'two live invocations: killing one leaves the other running until its own end',
      async () => {
        const second = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-containment-2-')));
        // Both runs, so the finally can wait for them when an assertion fails
        // before they are awaited: a rejection then is reported, not orphaned.
        const runs: Promise<unknown>[] = [];
        try {
          let firstDone = false;
          let secondDone = false;
          const firstRun = spawnPath({ projectRoot, fixture: CONTAINMENT_FIXTURE, timeoutMs: TIMEOUT_MS, fixtureArgs: [] })
            .finally(() => {
              firstDone = true;
            });
          const secondRun = spawnPath({
            projectRoot: second,
            fixture: CONTAINMENT_FIXTURE,
            timeoutMs: SECOND_INVOCATION_TIMEOUT_MS,
            fixtureArgs: [],
          }).finally(() => {
            secondDone = true;
          });
          runs.push(firstRun, secondRun);

          // Both were live together: each one's grandchildren touched their sentinels.
          const [firstWatch, secondWatch] = await Promise.all([
            watchSentinelAdvance(projectRoot, () => firstDone),
            watchSentinelAdvance(second, () => secondDone),
          ]);
          expect(firstWatch.advanced).toBe(true);
          expect(secondWatch.advanced).toBe(true);

          expect(await firstRun).toBe(options.timeoutClass);
          expect(secondDone, 'the second invocation ended with the first').toBe(false);
          // The second invocation's grandchildren outlived the first's kill.
          const afterKill = await watchSentinelAdvance(second, () => secondDone);
          expect(afterKill.advanced, "the first invocation's kill reached the second's grandchildren").toBe(true);
          await expectGrandchildReaped(projectRoot);

          expect(await secondRun).toBe(options.timeoutClass);
          await expectGrandchildReaped(second);
        } finally {
          await Promise.allSettled(runs);
          killRecordedGrandchild(second);
          rmSync(second, { recursive: true, force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    if (options.reapsOnExit === true) {
      for (const [label, code] of [
        ['exits 0', 0],
        ['exits nonzero', 3],
      ] as const) {
        reaps(
          `kills a backgrounded grandchild when the worker ${label} before its timeout`,
          async () => {
            const startedAt = Date.now();
            const timeoutClass = await spawnPath({
              projectRoot,
              fixture: CONTAINMENT_FIXTURE,
              timeoutMs: EXIT_SCENARIO_TIMEOUT_MS,
              fixtureArgs: containmentFixtureExitArgs(code),
            });

            expect(Date.now() - startedAt).toBeLessThan(EXIT_SCENARIO_TIMEOUT_MS);
            // A worker that exited on its own was not timed out, even though
            // the path killed its process group afterwards.
            expect(timeoutClass).toBeUndefined();
            // The fixture exits only after both grandchildren have touched
            // their sentinels, so both were running when the worker exited.
            for (const { sentinel } of REQUIRED_GRANDCHILDREN) {
              expect(sentinelMtime(projectRoot, sentinel)).toBeDefined();
            }
            await expectGrandchildReaped(projectRoot);
          },
          TEST_TIMEOUT_MS,
        );
      }
    }
  });
}

/** What the adapter factory receives: the only two values the suite controls. */
export interface HarnessContainmentFactoryOptions {
  projectRoot: string;
  /** The binary seam (e.g. `ClaudeHarnessAdapterConfig.command`): always CONTAINMENT_FIXTURE. */
  command: string;
  /**
   * Set only for the run_as cases (issue #181), which need an adapter that can authenticate its child
   * (an allowlisted credential variable). Every other case builds the adapter without it, so the
   * default posture, such as an empty allowlist, stays covered.
   */
  forRunAs?: true;
}

/**
 * The classification a harness adapter spawn path must report for a
 * timed-out invocation. Shared by `harnessAdapterSpawnPath` and the
 * `timeoutClass` passed to `describeContainmentConformance` so the two
 * cannot drift apart.
 */
export const HARNESS_TIMEOUT_CLASS = 'harness-timeout';

/**
 * Build the `ContainmentSpawnPath` for one shipped harness adapter: construct
 * it through the factory, invoke it, and report the timeout classification.
 *
 * Only a throw whose `code` is exactly `HARNESS_TIMEOUT_CLASS` is the timeout
 * report this suite is checking for. Anything else, including a throw with no
 * `code` at all, is a different failure (a binary-probe error, a bad config,
 * a bug in the factory or the invocation) and is rethrown unchanged: folding
 * it into `undefined` would report it as "no timeout happened" and swallow
 * the original error and its stack.
 */
export function harnessAdapterSpawnPath(
  name: string,
  factory: (opts: HarnessContainmentFactoryOptions) => HarnessAdapter,
): ContainmentSpawnPath {
  return async ({ projectRoot, fixture, timeoutMs }) => {
    const adapter = factory({ projectRoot, command: fixture });
    expect(adapter.name).toBe(name);
    try {
      await adapter.invoke({ prompt: 'containment conformance', inputs: [], tools: [], timeoutMs });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === HARNESS_TIMEOUT_CLASS) return code;
      throw err;
    }
    return undefined;
  };
}

/**
 * Register the containment conformance tests for one shipped harness adapter.
 *
 * The factory must build the adapter through its production spawn path with
 * `command` as the binary. The suite invokes it with a short timeout and
 * requires the adapter to reject with code `harness-timeout`. It also checks
 * that the adapter's `name` matches `name`, which is the key the registry test
 * looks for, so a call cannot cover one adapter under another's name.
 *
 * An adapter with `canConfineWrites` must also pass `options.confinedEnv`: the
 * run-scoped env variables (TMPDIR, its config home, its XDG dirs) its confined
 * call sets. The write fixture records only variables that are set, so without
 * this list a regression that stops the adapter setting one would skip that
 * variable's writability check instead of failing it.
 */
export function describeHarnessContainmentConformance(
  name: string,
  factory: (opts: HarnessContainmentFactoryOptions) => HarnessAdapter,
  options: { confinedEnv?: readonly string[] } = {},
): void {
  describeContainmentConformance(name, harnessAdapterSpawnPath(name, factory), {
    timeoutClass: HARNESS_TIMEOUT_CLASS,
  });
  describeUnstartableCli(name, factory);
  // Never invoked: built only to read the static capability flag.
  if (factory({ projectRoot: '', command: WRITE_FIXTURE }).canConfineWrites === true) {
    if (options.confinedEnv === undefined || options.confinedEnv.length === 0) {
      throw new Error(
        `${name} declares canConfineWrites, so describeHarnessContainmentConformance needs options.confinedEnv`,
      );
    }
    describeWriteConfinementConformance(name, factory, options.confinedEnv);
  }
  if (factory({ projectRoot: '', command: RUN_AS_FIXTURE }).canRunAs === true) {
    describeRunAsConformance(name, factory);
  }
}

/**
 * Issue #234: a CLI that is there but cannot start, such as a script in an image
 * that lost its interpreter, is a setup failure. Reported as a crash, it would
 * let every run of an optional agent complete with the station's fallback.
 */
function describeUnstartableCli(name: string, factory: (opts: HarnessContainmentFactoryOptions) => HarnessAdapter): void {
  describe(`a CLI that cannot start: ${name}`, () => {
    let projectRoot: string;
    beforeEach(() => { projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-unstartable-'))); });
    afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

    it.each([
      ['env cannot find its interpreter', '#!/usr/bin/env no-such-node'],
      ['its interpreter does not exist', '#!/no/such/node'],
      ['its interpreter cannot be executed', '#!/etc'],
    ])('is not reported as a crash when %s', async (_label, line) => {
      const command = join(projectRoot, 'cli');
      writeFileSync(command, `${line}\n`, { mode: 0o755 });
      const error = await factory({ projectRoot, command })
        .invoke({ prompt: 'x', inputs: [], tools: [], timeoutMs: TEST_TIMEOUT_MS / 2, gate: () => ({ decision: 'allow' }) })
        .then(() => undefined, (e: unknown) => e as Error & { code?: string });
      expect(error).toBeInstanceOf(Error);
      // Without a cgroup no shell stands in between, and the spawn itself throws the system's error.
      const codes = hostContainment.mechanism === 'cgroup' || line.includes('env')
        ? ['harness-launch-failed']
        : ['harness-launch-failed', 'ENOENT', 'EACCES', undefined];
      expect(codes).toContain(error!.code);
    }, TEST_TIMEOUT_MS);
  });
}

/** What the write fixture recorded in the call's own dir. */
interface WriteFixtureResult {
  ran: boolean;
  ownWritten: boolean;
  /** cards/a/mv.txt, which the fixture tries to move into the sibling's dir, is still in place. */
  mvSourceKept: boolean;
  setsidRan: boolean;
  /** The fixture gave up waiting for the setsid child (a slow child, not a confinement result). */
  setsidTimedOut: boolean;
  envWrites: Map<string, string>;
  /** Files present in the sibling's dir afterwards. */
  siblingFiles: string[];
  shared: string;
}

/**
 * Lay out a project root for the write fixture, invoke the adapter on it, and
 * read back what the fixture managed to write. The adapter's own outcome is
 * ignored: the fixture does not speak the adapter's protocol, so most adapters
 * report an error once it exits.
 */
async function runWriteFixture(
  name: string,
  factory: (opts: HarnessContainmentFactoryOptions) => HarnessAdapter,
  projectRoot: string,
  confine: boolean,
): Promise<WriteFixtureResult> {
  const own = join(projectRoot, 'cards', 'a');
  const sibling = join(projectRoot, 'cards', 'b');
  mkdirSync(own, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(projectRoot, 'shared.txt'), 'shared\n');
  symlinkSync(sibling, join(own, 'link'));

  const adapter = factory({ projectRoot, command: WRITE_FIXTURE });
  expect(adapter.name).toBe(name);
  if (confine && !hostWriteConfinement.available) {
    throw new Error(`write confinement unavailable: ${hostWriteConfinement.reason}`);
  }
  try {
    await adapter.invoke({
      prompt: 'write confinement conformance',
      inputs: [],
      tools: [],
      timeoutMs: WRITE_FIXTURE_TIMEOUT_MS,
      ...(confine && hostWriteConfinement.available
        ? { confinement: { helper: hostWriteConfinement.helper, writable: [own] } }
        : {}),
    });
  } catch {
    /* expected: the fixture is not a real harness CLI */
  }
  const envWrites = new Map<string, string>();
  const envPath = join(own, 'env-writes.txt');
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) envWrites.set(line.slice(0, eq), line.slice(eq + 1));
    }
  }
  return {
    ran: existsSync(join(own, 'fixture.done')),
    ownWritten: existsSync(join(own, 'own.txt')),
    mvSourceKept: existsSync(join(own, 'mv.txt')),
    setsidRan: existsSync(join(own, 'setsid.done')),
    setsidTimedOut: existsSync(join(own, 'setsid.timeout')),
    envWrites,
    siblingFiles: readdirSync(sibling).sort(),
    shared: readFileSync(join(projectRoot, 'shared.txt'), 'utf-8'),
  };
}

/**
 * Whether the fixture will start its setsid child. It looks the binary up
 * with `command -v` under this same PATH prefix, so the suite must too.
 */
const hasSetsid =
  Bun.which('setsid', {
    PATH: `/usr/local/bin:/usr/bin:/bin${process.env.PATH ? `:${process.env.PATH}` : ''}`,
  }) !== null;

/** Bound on one write-fixture invocation; the fixture itself exits within about 3 seconds. */
const WRITE_FIXTURE_TIMEOUT_MS = 10_000;

/**
 * Register the write-confinement cases (issue #122) for one harness adapter
 * that declares `canConfineWrites`. Called by
 * `describeHarnessContainmentConformance`, so every such adapter with a
 * containment conformance call is covered.
 */
function describeWriteConfinementConformance(
  name: string,
  factory: (opts: HarnessContainmentFactoryOptions) => HarnessAdapter,
  confinedEnv: readonly string[],
): void {
  describe(`write confinement conformance: ${name}`, () => {
    /**
     * One fixture invocation in its own project root, removed once the run has been read back. The
     * result is plain data, so it outlives the root.
     */
    async function runInFreshRoot(confine: boolean): Promise<WriteFixtureResult> {
      const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-write-confinement-')));
      try {
        return await runWriteFixture(name, factory, projectRoot, confine);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }

    // Each mode runs once: the setsid case reads marker files the first case's run already produced.
    // Whichever case asks first starts the run, and bun runs a describe's cases one at a time.
    const cached = new Map<boolean, Promise<WriteFixtureResult>>();
    function cachedRun(confine: boolean): Promise<WriteFixtureResult> {
      let run = cached.get(confine);
      if (run === undefined) {
        run = runInFreshRoot(confine);
        cached.set(confine, run);
      }
      return run;
    }

    /**
     * The cached run, or a second run when it timed out waiting for the setsid child. A timeout means
     * the child was slow, not that confinement failed, so a loaded host gets one more attempt.
     */
    async function setsidRun(confine: boolean): Promise<WriteFixtureResult> {
      const first = await cachedRun(confine);
      return first.setsidTimedOut ? runInFreshRoot(confine) : first;
    }

    const runnable = hostWriteConfinement.available || writeConfinementRequired();
    if (!runnable) {
      it.skip(
        `refuses a confined call's writes into a sibling's dir (host has no write confinement: ${
          hostWriteConfinement.available ? '' : hostWriteConfinement.reason
        })`,
        () => {},
      );
      return;
    }

    it(
      "refuses a confined call's writes into a sibling's dir (cp, symlink, mv) and to a shared file",
      async () => {
        const result = await cachedRun(true);
        expect(result.ran, 'the fixture did not run to its end').toBe(true);
        expect(result.ownWritten, "the call could not write its own dir").toBe(true);
        expect(result.siblingFiles).toEqual([]);
        expect(result.mvSourceKept, 'mv removed its source without landing in the sibling').toBe(true);
        expect(result.shared).toBe('shared\n');
        // The per-call temp dir and every run-scoped dir the adapter set stay writable.
        // Each variable the adapter documents must be set and writable; the fixture records only set ones.
        for (const variable of confinedEnv) {
          expect(`${variable}=${result.envWrites.get(variable) ?? 'absent'}`).toBe(`${variable}=ok`);
        }
        for (const [variable, outcome] of result.envWrites) {
          expect(`${variable}=${outcome}`).toBe(`${variable}=ok`);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'control: the same fixture, unconfined, does write into the sibling dir',
      async () => {
        const result = await cachedRun(false);
        expect(result.ran, 'the fixture did not run to its end').toBe(true);
        expect(result.siblingFiles).toContain('cp.txt');
        expect(result.siblingFiles).toContain('link.txt');
        expect(result.siblingFiles).toContain('mv.txt');
        expect(result.mvSourceKept).toBe(false);
        expect(result.shared).toBe('shared\nappended\n');
      },
      TEST_TIMEOUT_MS,
    );

    // The setsid child is a separate pair so a host without setsid shows up as
    // a skip naming the reason, or a failure when confinement is required.
    if (!hasSetsid) {
      const reason = 'setsid not found on PATH';
      if (writeConfinementRequired()) {
        it("refuses a confined setsid child's write into a sibling's dir", () => {
          throw new Error(`write confinement is required but the setsid case cannot run: ${reason}`);
        });
        it('control: an unconfined setsid child does write into the sibling dir', () => {
          throw new Error(`write confinement is required but the setsid case cannot run: ${reason}`);
        });
      } else {
        it.skip(`refuses a confined setsid child's write into a sibling's dir (${reason})`, () => {});
        it.skip(`control: an unconfined setsid child does write into the sibling dir (${reason})`, () => {});
      }
      return;
    }

    it(
      "refuses a confined setsid child's write into a sibling's dir",
      async () => {
        const result = await setsidRun(true);
        expect(result.ran, 'the fixture did not run to its end').toBe(true);
        expect(
          result.setsidTimedOut,
          "the setsid child did not finish within the fixture's wait",
        ).toBe(false);
        expect(result.setsidRan, 'the setsid child did not run').toBe(true);
        expect(result.siblingFiles).not.toContain('setsid.txt');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'control: an unconfined setsid child does write into the sibling dir',
      async () => {
        const result = await setsidRun(false);
        expect(result.ran, 'the fixture did not run to its end').toBe(true);
        expect(
          result.setsidTimedOut,
          "the setsid child did not finish within the fixture's wait",
        ).toBe(false);
        expect(result.siblingFiles).toContain('setsid.txt');
      },
      TEST_TIMEOUT_MS,
    );
  });
}

// ---------------------------------------------------------------------------
// run_as (issue #181)
// ---------------------------------------------------------------------------

/** Absolute path of the stand-in binary for the run_as cases. */
export const RUN_AS_FIXTURE = join(import.meta.dir, 'run-as-fixture.sh');

/** Bound on one run_as invocation. The fixture records its results within about a second, then blocks. */
const RUN_AS_TIMEOUT_MS = 4_000;

/** Why the run_as cases cannot run on this host, or undefined when they can. */
function runAsUnavailable(): string | undefined {
  if (process.platform !== 'linux') return `run_as needs Linux (platform ${process.platform})`;
  const user = process.env[RUN_AS_TEST_USER_ENV];
  if (user === undefined || user === '') {
    return `${RUN_AS_TEST_USER_ENV} is not set; scripts/run-as-container-test.sh runs these cases in the engine image`;
  }
  return undefined;
}

/** What the run_as fixture recorded, plus what the suite observed around it. */
interface RunAsFixtureResult {
  fields: Map<string, string>;
  setsidPid: number | undefined;
  setsidGone: boolean;
  outsideExists: boolean;
  shared: string;
  siblingFiles: string[];
  invokeError: string | undefined;
  /** As the kernel's user after the call: appending to a file the child made, and removing a tree it made. */
  kernelModifiedChildFile: boolean;
  kernelRemovedChildTree: boolean;
}

/** Run `fn`; false when it throws. */
function succeeds(fn: () => void): boolean {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
}

/**
 * Lay out a project root the way the executor leaves it before a run_as call
 * (the card's owned path granted through `prepareRunAsCall`, the rest the
 * kernel's), invoke the adapter on it as `name`, and read back what the
 * fixture could do.
 */
async function runRunAsFixture(
  factory: (opts: HarnessContainmentFactoryOptions) => HarnessAdapter,
  projectRoot: string,
  user: string,
): Promise<{ result: RunAsFixtureResult; spec: RunAsSpec }> {
  const own = join(projectRoot, 'cards', 'a');
  const sibling = join(projectRoot, 'cards', 'b');
  mkdirSync(own, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(projectRoot, 'shared.txt'), 'shared\n', { mode: 0o644 });
  writeFileSync(join(projectRoot, 'secret.txt'), 'kernel-secret\n', { mode: 0o600 });
  writeFileSync(join(projectRoot, 'kernel.pid'), `${process.pid}\n`, { mode: 0o644 });
  chmodSync(projectRoot, 0o755);

  const prepared = prepareRunAsCall({ name: user, projectRoot, ownedPaths: [own], declaredOutputs: [], containment: hostContainment });
  if (!prepared.ok) throw new Error(`run_as prerequisites missing: ${prepared.reason}`);

  const adapter = factory({ projectRoot, command: RUN_AS_FIXTURE, forRunAs: true });
  let invokeError: string | undefined;
  try {
    await adapter.invoke({ prompt: 'run_as conformance', inputs: [], tools: [], timeoutMs: RUN_AS_TIMEOUT_MS, runAs: prepared.spec });
  } catch (err) {
    invokeError = err instanceof Error ? err.message : String(err);
  }
  const fields = new Map<string, string>();
  const resultPath = join(own, 'run-as.result');
  if (existsSync(resultPath)) {
    for (const line of readFileSync(resultPath, 'utf-8').split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1));
    }
  }
  const setsidPid = readPidFile(own, 'setsid.pid');
  const setsidGone = setsidPid === undefined ? false : await waitForPidGone(setsidPid, REAP_BUDGET_MS);
  return {
    spec: prepared.spec,
    result: {
      fields,
      setsidPid,
      setsidGone,
      outsideExists: existsSync(join(projectRoot, 'outside.txt')),
      shared: readFileSync(join(projectRoot, 'shared.txt'), 'utf-8'),
      siblingFiles: readdirSync(sibling),
      invokeError,
      kernelModifiedChildFile: succeeds(() => appendFileSync(join(own, 'own.txt'), 'kernel\n')),
      kernelRemovedChildTree: succeeds(() => rmSync(join(own, 'made'), { recursive: true })) && !existsSync(join(own, 'made')),
    },
  };
}

/**
 * Register the run_as cases (issue #181) for one harness adapter that declares
 * `canRunAs`. Called by `describeHarnessContainmentConformance`, so every such
 * adapter is covered through its own spawn path. They need Linux, the login
 * named by CONDUIT_RUN_AS_TEST_USER, the switch capabilities and cgroup
 * containment, which scripts/run-as-container-test.sh provides in the engine
 * image; elsewhere they are skipped with the reason, and CONDUIT_REQUIRE_RUN_AS=1
 * makes them fail instead.
 */
function describeRunAsConformance(
  name: string,
  factory: (opts: HarnessContainmentFactoryOptions) => HarnessAdapter,
): void {
  describe(`run_as conformance: ${name}`, () => {
    const reason = runAsUnavailable();
    if (reason !== undefined && !runAsRequired()) {
      it.skip(`runs the child as another user, without capabilities, unable to read the kernel or write outside its owned paths, and ends it at the timeout (${reason})`, () => {});
      return;
    }
    let projectRoot: string;
    beforeEach(() => {
      projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-run-as-')));
    });
    afterEach(() => {
      rmSync(projectRoot, { recursive: true, force: true });
    });

    it(
      'runs the child as another user, without capabilities, unable to read the kernel or write outside its owned paths, and ends it at the timeout',
      async () => {
        if (reason !== undefined) throw new Error(`run_as is required here (CONDUIT_REQUIRE_RUN_AS=1) but unavailable: ${reason}`);
        const user = process.env[RUN_AS_TEST_USER_ENV]!;
        const { result, spec } = await runRunAsFixture(factory, projectRoot, user);
        const f = result.fields;
        expect(f.get('done'), `the fixture did not finish (adapter error: ${result.invokeError ?? 'none'})`).toBe('1');
        // The switch: real and effective ids, the login's groups, and nothing that could switch back.
        expect(f.get('uid')).toBe(String(spec.user.uid));
        expect(f.get('gid')).toBe(String(spec.user.gid));
        expect(f.get('groups')!.split(' ')).toContain(String(spec.user.gid));
        for (const set of ['CapInh', 'CapPrm', 'CapEff', 'CapAmb']) {
          expect(BigInt(`0x${f.get(set)}`), `${set} must be empty`).toBe(0n);
        }
        expect(f.get('NoNewPrivs')).toBe('1');
        expect(f.get('home')).not.toBe(process.env.HOME ?? '');
        // Done when 1: the kernel's environment and its 0600 files are out of reach.
        expect(f.get('kernel_environ')).toBe('denied');
        expect(f.get('secret')).toBe('denied');
        // Done when 3: the owned path is writable; the OS refuses every other write in the project root.
        expect(f.get('own_write')).toBe('ok');
        // The child runs under umask 002, so what it makes in the owned path stays the kernel's to change and remove.
        expect(f.get('umask')).toBe('0002');
        expect(f.get('own_tree')).toBe('ok');
        expect(result.kernelModifiedChildFile, "the kernel could not modify a file the child created").toBe(true);
        expect(result.kernelRemovedChildTree, "the kernel could not remove a directory tree the child created").toBe(true);
        expect(f.get('outside_write')).toBe('denied');
        expect(f.get('shared_append')).toBe('denied');
        expect(f.get('sibling_write')).toBe('denied');
        expect(result.outsideExists).toBe(false);
        expect(result.shared).toBe('shared\n');
        expect(result.siblingFiles).toEqual([]);
        // The child cannot leave its cgroup: the parent belongs to the kernel's user.
        expect(f.get('cgroup_escape')).toBe('denied');
        // Done when 2: a descendant in its own session that ignores SIGTERM is gone after the timeout.
        expect(result.setsidPid, 'the setsid descendant never recorded its pid').toBeDefined();
        expect(result.setsidGone, `setsid descendant ${String(result.setsidPid)} outlived the call`).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  });
}

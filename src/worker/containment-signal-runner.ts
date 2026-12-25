/**
 * Stand-in kernel for the signal containment tests (./process-group.test.ts).
 *
 *   bun containment-signal-runner.ts <deterministic|harness> <projectRoot> [exit]
 *
 * Runs the containment fixture (./containment-fixture.sh) through the named
 * runner with a timeout far longer than any test, so only the kernel's own
 * signal or exit handling can end the station. Prints `ready` once the
 * fixture has recorded every grandchild it will ever record, and each has
 * created its sentinel: the plain one always, and the setsid one too wherever this host requires cgroup
 * containment (the same `setsidContainmentRequired` the conformance suite
 * uses), since that is exactly what `expectGrandchildReaped` will demand
 * back in the test. Printing `ready` (and, with `exit`, calling
 * process.exit(0)) any earlier risks the setsid grandchild never having been
 * spawned at all — the fixture kills the whole cgroup on exit, so a runner
 * that exits before the fixture reaches its `setsid -f` line leaves that pid
 * file empty forever, not merely reaped late (issue #77 flake). The pid files
 * alone are not enough either: the fixture writes each one before that
 * grandchild's first touch, so exiting in that gap kills it with no sentinel,
 * as signalling it there does (issue #143 flake).
 *
 * This file is not a test file. Bun only runs it when a test spawns it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDeterministic } from './deterministic';
import { runHarnessProcess } from './harness-runner';
import { resolveContainment } from './cgroup-containment';
import { PID_FILE, SENTINEL_FILE, SETSID_PID_FILE, SETSID_SENTINEL_FILE, setsidContainmentRequired } from './containment-fixture-files';

const [runner, projectRoot, mode] = process.argv.slice(2);
if ((runner !== 'deterministic' && runner !== 'harness') || projectRoot === undefined) {
  console.error('usage: containment-signal-runner.ts <deterministic|harness> <projectRoot> [exit]');
  process.exit(2);
}

const fixture = join(import.meta.dir, 'containment-fixture.sh');
const timeoutMs = 600_000;
// The runners resolve containment through the same memoized resolver, so this
// adds no second probe.
const requiresSetsidContainment = setsidContainmentRequired(await resolveContainment());

/**
 * Whether `file` holds a pid yet. The fixture's `echo "$pid" > file` creates
 * the file before it writes the pid, so existence alone is not enough.
 */
function pidRecorded(file: string): boolean {
  try {
    return readFileSync(join(projectRoot, file), 'utf-8').trim() !== '';
  } catch {
    return false;
  }
}

function grandchildRunning(pidFile: string, sentinel: string): boolean {
  return pidRecorded(pidFile) && existsSync(join(projectRoot, sentinel));
}

function grandchildrenRunning(): boolean {
  if (!grandchildRunning(PID_FILE, SENTINEL_FILE)) return false;
  return !requiresSetsidContainment || grandchildRunning(SETSID_PID_FILE, SETSID_SENTINEL_FILE);
}

const poll = setInterval(() => {
  if (!grandchildrenRunning()) return;
  clearInterval(poll);
  console.log('ready');
  if (mode === 'exit') process.exit(0);
}, 20);

if (runner === 'deterministic') {
  await runDeterministic({ command: fixture, args: [] }, { allowlist: [fixture], cwd: projectRoot, timeoutMs });
} else {
  await runHarnessProcess({ command: fixture, args: [] }, { projectRoot, timeoutMs });
}
// A fixture that never recorded its pid leaves the poll running, which would
// keep this process alive after the station returned.
clearInterval(poll);
console.log('station returned');

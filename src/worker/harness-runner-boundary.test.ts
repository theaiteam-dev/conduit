/**
 * Harness process runner: the timeout/natural-exit boundary race.
 *
 * In its own file, apart from harness-runner.test.ts, because it takes about
 * 14 seconds of waiting: scripts/test-parallel.ts runs files in parallel, so
 * a long test is cheapest alone.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHarnessProcess } from './harness-runner';

let projectRoot: string;

beforeEach(() => {
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-harness-root-')));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// AC2 regression — the timeout/natural-exit BOUNDARY race (Amy repro).
//
// A child that finishes just under the deadline can cause the timeout timer to
// still fire (its SIGKILL to the group being a harmless no-op on the already
// exited process). A `timedOut` derived from a mutable flag set INSIDE that
// timer callback then races the exit and wrongly reports timedOut:true ALONGSIDE
// a real exit code 0 (~5% of runs — Amy measured 16/300 at the boundary). The
// correct derivation reads proc.signalCode AFTER proc.exited resolves: a
// naturally exited process never carries a SIGKILL signalCode, no matter how the
// timer and exit interleave. This stress test hammers that boundary so the flag
// race cannot slip back in as a regression.
//
// The deadline follows the host (issue #162). The test used to give a 45ms
// sleep a fixed 50ms deadline and require every run to exit 0. That assumed the
// host spawns `sh` and wakes `sleep` within 5ms, which is a property of the
// host, not of the runner: on the ubuntu-26.04 runner image, whose `sleep` is
// uutils coreutils, 3 of 300 runs took longer and were killed, and the runner
// correctly reported each of them as timed out. Now the deadline moves 1ms
// down after every natural exit and 1ms up after every kill, so it settles
// where about half the runs are killed, on any host, and the timer keeps
// firing right around a natural exit. Each run is checked against its own
// outcome: an exit 0 is never a timeout, and a kill always is.
// ---------------------------------------------------------------------------

describe('harness runner: timeout/natural-exit boundary race (AC2 regression)', () => {
  it('never reports a naturally-completed run as timed out across 300 boundary iterations', async () => {
    const ITERATIONS = 300;
    const child = { command: 'sh', args: ['-c', 'sleep 0.045; exit 0'] };
    // Process-group containment: joining a cgroup costs the child 5-20ms
    // before it runs (the kernel waits for an RCU grace period on migration),
    // which would widen the spread of run times and turn this into a test of
    // that overhead. The labelling logic under test does not depend on the
    // mechanism.
    const containment = { mechanism: 'process-group', reason: 'boundary-race timing test' } as const;
    let timeoutMs = 50;

    // Collect every violation so a failure names how often and how it broke,
    // rather than aborting on the first (a 1/300 flake vs a systemic regression
    // read very differently).
    const falseTimeouts: Array<{ iter: number; timeoutMs: number; durationMs: number }> = [];
    const mislabeledKills: Array<{ iter: number; timeoutMs: number; exitCode: number; timedOut: boolean; durationMs: number }> = [];
    let naturalExits = 0;
    let kills = 0;

    for (let iter = 0; iter < ITERATIONS; iter++) {
      const result = await runHarnessProcess(child, { projectRoot, timeoutMs, containment });
      if (result.exitCode === 0) {
        naturalExits += 1;
        // The bug signature: a run that exited 0 but was flagged timedOut.
        if (result.timedOut) falseTimeouts.push({ iter, timeoutMs, durationMs: result.durationMs });
        timeoutMs = Math.max(1, timeoutMs - 1);
      } else {
        kills += 1;
        // The child only ever sleeps then exits 0, so any other outcome is the
        // timer's SIGKILL, and the runner must report it as a timeout.
        if (result.exitCode !== 137 || !result.timedOut) {
          mislabeledKills.push({ iter, timeoutMs, exitCode: result.exitCode, timedOut: result.timedOut, durationMs: result.durationMs });
        }
        timeoutMs += 1;
      }
    }

    // Not one natural completion was mislabeled as a timeout.
    expect(falseTimeouts).toEqual([]);
    // Every run the timer killed was reported as timed out.
    expect(mislabeledKills).toEqual([]);
    // The deadline sat at the boundary: both outcomes happened, so the checks
    // above covered the interleaving they exist for.
    expect({ naturalExits, kills, bothOutcomes: naturalExits > 0 && kills > 0 }).toMatchObject({ bothOutcomes: true });
  }, 180_000);
});

/**
 * Issue #191: a deterministic station with `worker.switch_caps: keep` is
 * started with CAP_SETUID and CAP_SETGID in its ambient set. The kernel raises
 * them around the one synchronous spawn and lowers them before runDeterministic
 * yields, so they are already gone while the command runs. These tests drive
 * the ambient-set operations through a fake; the container suite
 * (../controller/executor-deterministic-switch-caps.container.test.ts) checks
 * the real sets in the engine image.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDeterministic } from './deterministic';
import { CAP_SETGID, CAP_SETUID, RUN_AS_FAILED_CODE, SWITCH_CAPS_MISSING, type AmbientCapabilityOps } from './run-as';
import type { Containment } from './cgroup-containment';

const processGroup: Containment = { mechanism: 'process-group', reason: 'test' };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-det-switch-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fakeOps(raisable: number[]) {
  const log: string[] = [];
  const ambient = new Set<number>();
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

/** A command that marks it started, then waits for a release file. */
function waitingScript(): string {
  const path = join(dir, 'wait.sh');
  writeFileSync(
    path,
    `#!/bin/sh\n: > "${dir}/started"\ni=0\nwhile [ ! -e "${dir}/release" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\necho done\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('runDeterministic with keepSwitchCaps (issue #191)', () => {
  it('raises both caps for the spawn only: they are lowered while the command still runs', async () => {
    const { ops, log, ambient } = fakeOps([CAP_SETUID, CAP_SETGID]);
    const script = waitingScript();
    const running = runDeterministic(
      { command: script, args: [] },
      { allowlist: [script], cwd: dir, containment: processGroup, keepSwitchCaps: true, ambientOps: ops },
    );
    await until(() => existsSync(join(dir, 'started')));
    expect(log).toEqual([`raise ${CAP_SETUID}`, `raise ${CAP_SETGID}`, `lower ${CAP_SETUID}`, `lower ${CAP_SETGID}`]);
    expect(ambient.size).toBe(0);
    writeFileSync(join(dir, 'release'), '');
    const result = await running;
    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe('done');
  });

  it('does not touch the ambient set without the key', async () => {
    const { ops, log } = fakeOps([CAP_SETUID, CAP_SETGID]);
    const result = await runDeterministic(
      { command: 'bun', args: ['--version'] },
      { allowlist: ['bun'], containment: processGroup, ambientOps: ops },
    );
    expect(result.ok).toBe(true);
    expect(log).toEqual([]);
  });

  it('throws without running the command when a cap cannot be raised, and lowers what it raised', async () => {
    const { ops, ambient } = fakeOps([CAP_SETUID]);
    const marker = join(dir, 'ran');
    const script = join(dir, 'mark.sh');
    writeFileSync(script, `#!/bin/sh\n: > "${marker}"\n`);
    chmodSync(script, 0o755);
    let caught: unknown;
    try {
      await runDeterministic(
        { command: script, args: [] },
        { allowlist: [script], cwd: dir, containment: processGroup, keepSwitchCaps: true, ambientOps: ops },
      );
    } catch (err) {
      caught = err;
    }
    expect((caught as { code?: string }).code).toBe(RUN_AS_FAILED_CODE);
    expect((caught as Error).message).toBe(`switch_caps: ${SWITCH_CAPS_MISSING}`);
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(marker)).toBe(false);
    expect(ambient.size).toBe(0);
  });

  it('lowers what it raised, and lets the error out, when the spawn itself fails', async () => {
    const { ops, log, ambient } = fakeOps([CAP_SETUID, CAP_SETGID]);
    const missing = join(dir, 'no-such-binary');
    let caught: unknown;
    let result: { ok: boolean } | undefined;
    try {
      result = await runDeterministic(
        { command: missing, args: [] },
        { allowlist: [missing], cwd: dir, containment: processGroup, keepSwitchCaps: true, ambientOps: ops },
      );
    } catch (err) {
      caught = err;
    }
    // Either the spawn throws or the run reports failure; in both cases nothing stays raised.
    expect(caught !== undefined || result?.ok === false).toBe(true);
    expect(log.filter((l) => l.startsWith('raise')).length).toBe(2);
    expect(log.filter((l) => l.startsWith('lower')).length).toBe(2);
    expect(ambient.size).toBe(0);
  });
});

import { describe, expect, it } from 'bun:test';
import { createOwnedRuns } from './owned-runs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const LISTENER = `
  import { createOwnedRuns } from ${JSON.stringify(join(import.meta.dir, 'owned-runs.ts'))};
  if (process.env.OWN_HANDLER) process.on('SIGTERM', () => console.log('own handler'));
  const run = Bun.spawn(['sleep', '60'], { detached: true });
  createOwnedRuns().add(run);
  console.log(run.pid);
  setInterval(() => {}, 1000);
`;

function alive(pid: number): boolean {
  try {
    return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false; // It has exited.
  }
}

/** A process that owns one detached run, signalled once it has started it. */
async function signalled(signal: NodeJS.Signals, { ignore = '', ownHandler = false, survives = false } = {}) {
  const setup = ignore && `trap '' ${ignore}; `;
  // SIGQUIT dumps core, which takes seconds for a Bun process. A limit of 1 byte skips it.
  const proc = Bun.spawn(['prlimit', '--core=1:1', '/bin/sh', '-c', `${setup}exec "$0" -e "$1"`, process.execPath, LISTENER], {
    env: { ...process.env, ...(ownHandler && { OWN_HANDLER: '1' }) }, stdout: 'pipe', stderr: 'inherit',
  });
  const reader = proc.stdout.getReader();
  const line = async () => new TextDecoder().decode((await reader.read()).value).trim();
  const run = Number(await line());
  try {
    proc.kill(signal);
    const said = ownHandler ? await line() : null;
    await Promise.race([proc.exited, Bun.sleep(survives ? 300 : 4_000)]);
    if (proc.signalCode !== null) for (let i = 0; i < 100 && alive(run); i++) await Bun.sleep(20);
    return { said, endedBy: proc.signalCode, runAlive: alive(run) };
  } finally {
    proc.kill('SIGKILL');
    if (alive(run)) process.kill(run, 'SIGKILL');
  }
}

describe.skipIf(process.platform !== 'linux')('ending', () => {
  it('names a run until the last process of its group is gone, not only the first', async () => {
    // The run dies of the signal. Its child ignores it and stays, as a subflow's kernel does while it cleans up.
    const run = Bun.spawn(['/bin/sh', '-c', `(trap '' TERM; echo ready; while :; do sleep 0.05; done) & wait`], {
      detached: true, stdout: 'pipe',
    });
    const reader = run.stdout.getReader();
    await reader.read();
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const runs = createOwnedRuns();
    runs.add(run);
    // The handlers `add` installs belong in a listener, not in the test process.
    signals.forEach((signal, i) => {
      for (const handler of process.listeners(signal)) if (!before[i]!.includes(handler)) process.off(signal, handler);
    });
    try {
      expect(runs.ending()).toEqual([]);
      runs.end();
      expect(runs.ending()).toEqual([{ pgid: run.pid, runExited: false }]);
      await run.exited;
      expect(runs.ending()).toEqual([{ pgid: run.pid, runExited: true }]);
    } finally {
      process.kill(-run.pid, 'SIGKILL');
    }
    for (let i = 0; i < 100 && runs.ending().length > 0; i++) await Bun.sleep(20);
    expect(runs.ending()).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('signals to a listener that owns runs', () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
    it(`${signal} ends the runs, then the listener by that signal`, async () => {
      expect(await signalled(signal)).toEqual({ said: null, endedBy: signal, runAlive: false });
    });
  }

  it('leaves the runs to the listener when it handles the signal itself', async () => {
    expect(await signalled('SIGTERM', { ownHandler: true, survives: true })).toEqual({ said: 'own handler', endedBy: null, runAlive: true });
  });

  it('keeps ignoring SIGHUP under nohup, and still acts on SIGTERM', async () => {
    expect(await signalled('SIGHUP', { ignore: 'HUP', survives: true })).toEqual({ said: null, endedBy: null, runAlive: true });
    expect(await signalled('SIGTERM', { ignore: 'HUP' })).toMatchObject({ endedBy: 'SIGTERM', runAlive: false });
  });
});

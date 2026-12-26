/**
 * Tests for the worker subprocess entry (src/worker/worker-entry.ts).
 *
 * Drives runWorkerProcess through injected IO seams (no real subprocess): a
 * START_WORK in → the deterministic station runs → exactly one MARK_DONE out,
 * then self-exit. Also pins the fail-closed paths (a refused command, a
 * malformed message) and the NFR-3 property that the worker module imports no state DB.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'node:path';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { runWorkerProcess, type WorkerProcessIO } from './worker-entry';
import { serializeWorkerMessage, parseWorkerMessage } from './ipc-protocol';
import type { StartWorkCommand, WorkerMessage } from './ipc-protocol';
import {
  CONTAINMENT_FIXTURE,
  containmentFixtureExitArgs,
  expectGrandchildReaped,
  killRecordedGrandchild,
} from './harness-containment.conformance';

// ---------------------------------------------------------------------------
// Harness: a controllable IO seam capturing sends/exits and feeding raw input.
// ---------------------------------------------------------------------------

function makeIO() {
  let handler: ((raw: unknown) => void) | null = null;
  const sent: WorkerMessage[] = [];
  const errs: string[] = [];
  let exitCode: number | null = null;
  const io: WorkerProcessIO = {
    onMessage: (h) => {
      handler = h;
    },
    send: (raw) => {
      const parsed = parseWorkerMessage(raw);
      if (parsed.ok) sent.push(parsed.message);
    },
    err: (line) => errs.push(line),
    timers: {
      // Heartbeats are not asserted here; a no-op interval keeps the body simple.
      setInterval: () => 0,
      clearInterval: () => {},
    },
    exit: (code) => {
      exitCode = code;
    },
  };
  return {
    io,
    sent,
    errs,
    deliver: (raw: string) => handler?.(raw),
    get exitCode() {
      return exitCode;
    },
  };
}

/** The run payload of each station these tests use. */
const RUN: Record<string, StartWorkCommand> = {
  ok: { command: 'true', args: [], allowlist: ['true', 'false'] },
  bad: { command: 'false', args: [], allowlist: ['true', 'false'] },
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-worker-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function start(cardId: string, station: string, attempt = 0, run = RUN[station]!): string {
  return serializeWorkerMessage({ type: 'START_WORK', cardId, station, attempt, inputRefs: [], run });
}

describe('runWorkerProcess — runs a deterministic station and reports MARK_DONE', () => {
  it('refuses to dispatch outside the driver cgroup', async () => {
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir, cgroupParent: '/unavailable' }, h.io);
    h.deliver(start('c1', 'ok', 1));
    for (let n = 0; n < 100 && !h.sent.length; n++) await Bun.sleep(10);
    expect(h.sent[0]).toMatchObject({
      type: 'MARK_DONE', outcome: 'hold', attempt: 1,
      hold: { what: 'containment', reason: expect.stringContaining("cannot use the engine's cgroup /unavailable: ") },
    });
    expect(h.errs.join(' ')).toContain("cannot use the engine's cgroup /unavailable: ");
  });

  it('reports success for a station whose command exits 0, echoing the attempt', async () => {
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir }, h.io);
    h.deliver(start('c1', 'ok', 3));
    // The command runs async (Bun.spawn); let it settle.
    await new Promise((r) => setTimeout(r, 50));

    expect(h.sent).toHaveLength(1);
    const done = h.sent[0]!;
    expect(done.type).toBe('MARK_DONE');
    if (done.type !== 'MARK_DONE') throw new Error('wrong variant');
    expect(done.outcome).toBe('success');
    expect(done.cardId).toBe('c1');
    expect(done.attempt).toBe(3); // echoed from START_WORK
    expect(done.usage).toEqual({ tokens: 0 }); // deterministic → no model spend
    expect(h.exitCode).toBe(0); // one-shot self-exit
  });

  it("reports 'failed' with diagnostic detail when the command exits non-zero (the original deterministic failure-reporting work: the KERNEL applies the attempt cap)", async () => {
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir }, h.io);
    h.deliver(start('c1', 'bad'));
    await new Promise((r) => setTimeout(r, 50));

    const done = h.sent[0]!;
    if (done.type !== 'MARK_DONE') throw new Error('wrong variant');
    // NOT a verdict on the card: the worker reports the failure and the
    // kernel decides retry-vs-scrap against per_card.max_execution_attempts,
    // matching the synchronous path's count-and-retry semantics.
    expect(done.outcome).toBe('failed');
    expect(done.failure?.exitCode).toBe(1);
  });

  it('refuses a command that is not on the allowlist it was sent, before spawning it', async () => {
    const h = makeIO();
    const marker = join(dir, 'ran');
    runWorkerProcess({ projectRoot: dir }, h.io);
    h.deliver(start('c1', 'ok', 0, { command: 'touch', args: [marker], allowlist: ['true'] }));
    for (let n = 0; n < 100 && !h.sent.length; n++) await Bun.sleep(10);
    expect(h.sent[0]).toMatchObject({ type: 'MARK_DONE', outcome: 'hold', hold: { what: 'worker', reason: expect.stringContaining('command refused') } });
    expect(existsSync(marker)).toBe(false);
  });

  it('applies the timeout it was sent', async () => {
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir }, h.io);
    h.deliver(start('c1', 'ok', 0, { command: 'sleep', args: ['30'], allowlist: ['sleep'], timeoutMs: 50 }));
    for (let n = 0; n < 500 && !h.sent.length; n++) await Bun.sleep(10);
    expect(h.sent[0]).toMatchObject({ outcome: 'failed', failure: { timedOut: true } });
  });

  it('ignores a malformed IPC payload without throwing', () => {
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir }, h.io);
    h.deliver('not json');
    expect(h.sent).toHaveLength(0);
    expect(h.errs.some((e) => e.includes('rejected IPC'))).toBe(true);
  });

  it('sends no verdict for a START_WORK whose command is malformed, and does not print it', () => {
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir }, h.io);
    h.deliver(
      JSON.stringify({ type: 'START_WORK', cardId: 'c1', station: 'ok', attempt: 0, inputRefs: [], run: { command: 'true', args: ['private-arg', 5], allowlist: ['true'] } }),
    );
    expect(h.sent).toHaveLength(0);
    expect(h.errs).toEqual(['worker: rejected IPC message: START_WORK: run.args must be an array of strings']);
  });
});

describe('worker-entry — PATCH 2: pooled deterministic station gets per-card env', () => {
  // The pool path must inject the SAME CONDUIT_REWORK_COUNT/CONDUIT_ATTEMPT the
  // synchronous executor path does, sourced from START_WORK. Without this a
  // plain-pure deterministic station (which is pool-eligible) would see these
  // vars only at concurrency=1 and get empty strings under `--concurrency K>1`,
  // silently breaking a verdict station's reviewer-flag-at-cap logic.
  function envRun(outFile: string): StartWorkCommand {
    const script = join(dir, 'echo-env.sh');
    // Emit the injected vars as JSON to a file the test reads back.
    writeFileSync(
      script,
      `#!/bin/sh\nprintf '{"rework":"%s","attempt":"%s"}' "$CONDUIT_REWORK_COUNT" "$CONDUIT_ATTEMPT" > "${outFile}"\n`,
    );
    // Executable bit so the script itself can be the allowlisted command.
    require('node:fs').chmodSync(script, 0o755);
    return { command: script, args: [], allowlist: [script] };
  }

  it('injects the START_WORK reworkCount/attempt into the spawned command env', async () => {
    const outFile = join(dir, 'seen.json');
    const run = envRun(outFile);
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir }, h.io);
    // Non-zero, non-default values a hard-coded constant could never fake.
    h.deliver(serializeWorkerMessage({ type: 'START_WORK', cardId: 'c1', station: 'gen', attempt: 2, reworkCount: 3, inputRefs: [], run }));
    await new Promise((r) => setTimeout(r, 50));

    const done = h.sent[0]!;
    if (done.type !== 'MARK_DONE') throw new Error('wrong variant');
    expect(done.outcome).toBe('success');
    const seen = JSON.parse(require('node:fs').readFileSync(outFile, 'utf-8'));
    expect(seen.rework).toBe('3');
    expect(seen.attempt).toBe('2');
  });

  it('coalesces a missing reworkCount to "0" (optional field on the message)', async () => {
    const outFile = join(dir, 'seen0.json');
    const run = envRun(outFile);
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir }, h.io);
    // No reworkCount on the message → consumer defaults to 0.
    h.deliver(serializeWorkerMessage({ type: 'START_WORK', cardId: 'c1', station: 'gen', attempt: 0, inputRefs: [], run }));
    await new Promise((r) => setTimeout(r, 50));

    const seen = JSON.parse(require('node:fs').readFileSync(outFile, 'utf-8'));
    expect(seen.rework).toBe('0');
    expect(seen.attempt).toBe('0');
  });
});

describe('worker-entry #17: a pooled deterministic station reaps its descendants on exit 0', () => {
  afterEach(() => {
    killRecordedGrandchild(dir);
  });

  it('reports success and leaves no backgrounded grandchild running', async () => {
    // The containment fixture backgrounds a grandchild that touches a sentinel,
    // waits for its first touch, then exits 0. It writes into its cwd, which
    // the worker sets to the project root.
    const run = { command: 'sh', args: [CONTAINMENT_FIXTURE, ...containmentFixtureExitArgs(0)], allowlist: ['sh'] };
    const h = makeIO();
    runWorkerProcess({ projectRoot: dir }, h.io);
    h.deliver(start('c1', 'spawner', 0, run));

    const deadline = Date.now() + 10_000;
    while (h.sent.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const done = h.sent[0];
    if (done?.type !== 'MARK_DONE') throw new Error('expected a MARK_DONE');
    expect(done.outcome).toBe('success');
    await expectGrandchildReaped(dir);
  }, 20_000);
});

describe('worker-entry — NFR-3: the worker module does no state-DB I/O', () => {
  it('does not import the persistence DB module', async () => {
    // Static guard: the worker entry must never pull in the state DB (the kernel
    // is the sole writer). Read the source and assert it imports nothing from
    // ../persistence — a real check, not just "the function exists".
    const src = await Bun.file(new URL('./worker-entry.ts', import.meta.url)).text();
    expect(src).not.toContain('persistence/db');
    expect(src).not.toMatch(/from '\.\.\/persistence/);
  });

  it('does not import the flow loader (issue #240)', async () => {
    const src = await Bun.file(new URL('./worker-entry.ts', import.meta.url)).text();
    expect(src).not.toMatch(/from '\.\.\/flow\//);
  });
});

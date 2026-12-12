/**
 * Issue #191: a deterministic station with `worker.switch_caps: keep` on a
 * kernel that does not hold CAP_SETUID and CAP_SETGID holds its card before
 * the command runs, with a sentence naming the station and what is missing,
 * and without spending an execution attempt. A keyed station is never sent to
 * the worker pool, whose processes start without the capabilities.
 *
 * The kernel's real capability sets are read, so this runs where the test
 * process does not hold both capabilities (every host but the run_as container
 * script, which runs the container suite for the other case instead).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'node:path';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import type { RunEngineArgs } from '../cli/main';
import type { FlowConfig, StationConfig } from '../types/kernel';
import { openConduitDB, type ConduitDB, DEFAULT_RUN_ID } from '../persistence/db';
import { ensureCheckpointSchema } from '../checkpoint/checkpoint';
import { runExecutor } from './executor';
import { holdsSwitchCapabilities, readCapabilitySets, SWITCH_CAPS_MISSING } from '../worker/run-as';

let dir: string;
let db: ConduitDB | null;
let cwd: string;

beforeEach(() => {
  cwd = process.cwd();
  dir = mkdtempSync(join(tmpdir(), 'conduit-switch-caps-exec-'));
  process.chdir(dir);
  db = null;
});

afterEach(() => {
  db?.close();
  db = null;
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

function buildFlow(opts: { effectful?: boolean } = {}): FlowConfig {
  const script = join(dir, 'switch.sh');
  writeFileSync(script, `#!/bin/sh\n: > "${dir}/ran"\n`);
  chmodSync(script, 0o755);
  const sw: StationConfig = {
    kind: 'deterministic',
    effectful: opts.effectful ?? false,
    wip: 1,
    inputs: [],
    outputs: [],
    command: script,
    args: [],
    switch_caps: 'keep',
    next: 'done',
  } as StationConfig;
  return {
    version: 1,
    stations: { sw },
    terminal_lanes: ['done', 'scrap', 'hold'],
    happyPathNext: { sw: 'done' },
    budgets: {
      run: { wall_clock_minutes: 5, max_tokens: 1000 },
      per_card: { max_execution_attempts: 3 },
      liveness: { no_progress_minutes: 5 },
    },
    defaults: { capPolicy: 'scrap', onDepScrap: 'scrap', enforceOwnedPaths: false },
    project_root: dir,
    security: { bash: { allow: [script], deny_shell_metachars: true } },
  } as unknown as FlowConfig;
}

function openDb(): ConduitDB {
  const opened = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  ensureCheckpointSchema(opened.getStateDb());
  opened.insertCard({
    run_id: DEFAULT_RUN_ID, id: 'entry', parent_id: null,
    lane: 'sw', status: 'ready', attempt: 0, wave: 0, owned_paths: [],
  });
  return opened;
}

async function drive(flow: FlowConfig, extra: Record<string, unknown> = {}): Promise<void> {
  let t = 1000;
  await Promise.race([
    runExecutor({ db: db!, flow, now: () => (t += 3), io: { out: () => {}, err: () => {} }, ...extra } as unknown as RunEngineArgs),
    new Promise((r) => setTimeout(r, 8000)),
  ]);
}

function terminalReasons(): string[] {
  return db!
    .getCardLog('entry')
    .filter((e): e is Extract<typeof e, { kind: 'terminal' }> => e.kind === 'terminal')
    .map((e) => e.reason);
}

const caps = readCapabilitySets();
const kernelHoldsCaps = caps !== undefined && holdsSwitchCapabilities(caps);
if (kernelHoldsCaps) {
  process.stderr.write(
    'executor-deterministic-switch-caps.test.ts: skipping: this process holds CAP_SETUID and CAP_SETGID; ' +
      'executor-deterministic-switch-caps.container.test.ts covers that case\n',
  );
}
const describeMissing = kernelHoldsCaps ? describe.skip : describe;

describeMissing('switch_caps: keep on a kernel without the capabilities (issue #191)', () => {
  const expectedReason =
    process.platform === 'linux'
      ? SWITCH_CAPS_MISSING
      : `worker.switch_caps needs Linux (platform ${process.platform})`;

  it('holds the card with a sentence, does not run the command, and spends no attempt', async () => {
    db = openDb();
    await drive(buildFlow());
    const card = db.getCard(DEFAULT_RUN_ID, 'entry')!;
    expect(card.status).toBe('held');
    expect(card.lane).toBe('sw');
    expect(card.attempt).toBe(0);
    expect(existsSync(join(dir, 'ran'))).toBe(false);
    expect(terminalReasons()).toEqual([
      `deterministic station 'sw' keeps the switch capabilities (worker.switch_caps: keep), and ${expectedReason}`,
    ]);
  });

  it('holds an effectful station before it writes an outbox intent', async () => {
    db = openDb();
    await drive(buildFlow({ effectful: true }));
    expect(db.getCard(DEFAULT_RUN_ID, 'entry')!.status).toBe('held');
    expect(existsSync(join(dir, 'ran'))).toBe(false);
    const { n } = db.getStateDb().prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number };
    expect(n).toBe(0);
  });

  it('keeps a keyed station off the worker pool under concurrency > 1', async () => {
    db = openDb();
    let spawned = 0;
    await drive(buildFlow(), {
      concurrency: 2,
      spawn: () => {
        spawned += 1;
        throw new Error('a keyed station must not reach the pool');
      },
    });
    expect(spawned).toBe(0);
    expect(db.getCard(DEFAULT_RUN_ID, 'entry')!.status).toBe('held');
    expect(terminalReasons()[0]).toContain("deterministic station 'sw' keeps the switch capabilities");
  });
});

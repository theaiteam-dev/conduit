/**
 * Issue #230: how `runExecutor` waits for a station's host lock. The clock is
 * virtual and moves only when the loop sleeps, so a wait of an hour takes no
 * time. Two real `conduit run` processes are in blackbox/host-lock.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { closeSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunEngineArgs, SpawnWorkerArgs } from '../cli/main';
import { loadFlow } from '../flow/load';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { hostLockWaits } from '../run/host-lock-waits';
import { getRunParkedRelease } from '../run/run-state';
import { tryHostLock } from '../worker/host-lock';
import { runExecutor } from './executor';

const RUN = 'r';
let dir: string;
let db: ConduitDB;
let other: number | null;
let at: number;
const savedDir = process.env.CONDUIT_HOST_LOCK_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-executor-host-lock-'));
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  process.env.CONDUIT_HOST_LOCK_DIR = dir;
  writeFileSync(join(dir, 'ran.sh'), 'touch ran\n');
  other = null;
  at = 1000;
});
afterEach(() => {
  releaseOther();
  db.close();
  if (savedDir === undefined) delete process.env.CONDUIT_HOST_LOCK_DIR;
  else process.env.CONDUIT_HOST_LOCK_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

const holdElsewhere = () => { other = tryHostLock('gpu'); };
const releaseOther = () => { if (other !== null) closeSync(other); other = null; };
const free = () => {
  const fd = tryHostLock('gpu');
  if (fd !== null) closeSync(fd);
  return fd !== null;
};
const card = (id: string) => db.getCard(RUN, id)!;
const seed = (id: string, lane: string) =>
  db.insertCard({ run_id: RUN, id, parent_id: null, lane, status: 'ready', attempt: 0, wave: 0, owned_paths: [], rework_count: 0 });
const locked = (args: string[]) =>
  `  - { id: render, wip: 5, worker: { kind: deterministic, command: sh, args: ${JSON.stringify(args)}, host_lock: { name: gpu } }, next: done }\n`;
const OTHER = '  - { id: other, worker: { kind: deterministic, command: touch, args: [other-ran] }, next: done }\n';

async function drive(stations: string, options: { wallClock?: number; onSleep?: () => void } & Partial<RunEngineArgs> = {}) {
  const { wallClock = 60, onSleep, ...over } = options;
  writeFileSync(join(dir, 'flow.yaml'), `
flow: f
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: ${wallClock}, max_tokens: 1000 }
  per_card: { max_execution_attempts: 1 }
  liveness: { no_progress_minutes: 1 }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [sh, "true", touch] } }
stations:
${stations}`);
  const loaded = loadFlow(join(dir, 'flow.yaml'));
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return runExecutor({
    db, flow: loaded.flow, projectRoot: dir, runId: RUN, io: { out: () => {}, err: () => {} },
    adapter: { call: async () => { throw new Error('no model call expected'); } },
    now: () => at, sleep: async (ms) => { at += ms / 1000; onSleep?.(); },
    ...over,
  });
}
const spans = (name: string) => db.getJournalSpansForRun(RUN).filter((s) => s.name === name).map((s) => s.attributes);

describe('waiting for a host lock', () => {
  it('is not a stall, keeps the card ready with no attempt spent, and lets other cards run', async () => {
    seed('a', 'render');
    seed('b', 'other');
    holdElsewhere();
    let seen: unknown;
    const stop = await drive(locked(['ran.sh']) + OTHER, {
      onSleep: () => {
        // Ten times no_progress_minutes.
        if (at < 1600) return;
        seen ??= {
          card: { status: card('a').status, lane: card('a').lane, attempt: card('a').attempt },
          waits: hostLockWaits(db, RUN),
          otherDone: card('b').lane,
          ran: existsSync(join(dir, 'ran')),
        };
        releaseOther();
      },
    });
    expect(stop).toBeNull();
    expect(seen).toEqual({
      card: { status: 'ready', lane: 'render', attempt: 0 },
      waits: [{ cardId: 'a', station: 'render', lock: 'gpu', since: 1000 }],
      otherDone: 'done', ran: false,
    });
    expect(card('a').lane).toBe('done');
    // One row for the whole wait, not one per try, and the length on the other.
    expect(spans('render.host-lock-wait')).toEqual([{ host_lock: 'gpu', since: 1000 }]);
    expect(spans('render.host-lock')).toEqual([{ host_lock: 'gpu', waited_seconds: 600 }]);
    expect(hostLockWaits(db, RUN)).toEqual([]);
    expect(free()).toBe(true);
  });

  it('counts toward the wall clock of the run', async () => {
    seed('a', 'render');
    holdElsewhere();
    const stop = await drive(locked(['ran.sh']), { wallClock: 2 });
    expect(stop?.code).toBe('budget_exceeded');
    expect(card('a')).toMatchObject({ lane: 'render', status: 'ready', attempt: 0 });
  });

  /** A card whose provider lets it go on only after the 2-minute wall clock of the run. */
  const seedCapped = (id: string) => {
    seed(id, 'other');
    db.getStateDb().prepare('UPDATE cards SET release_at = 5000 WHERE id = ?').run(id);
    db.appendCardLog({
      runId: RUN, cardId: id, station: 'other', attempt: 0, kind: 'entered_lane',
      sourceLane: 'other', destLane: 'other', reasonClass: 'rate_limited',
    });
  };

  it('keeps trying while another card waits for a provider past the deadline, and parks once it is done', async () => {
    seed('a', 'render');
    seedCapped('b');
    holdElsewhere();
    const stop = await drive(locked(['ran.sh']) + OTHER, { wallClock: 2, onSleep: () => { if (at >= 1060) releaseOther(); } });
    expect(card('a').lane).toBe('done');
    expect(stop).toMatchObject({ code: 'rate_limited', detail: { budget: 'wall_clock' } });
    expect(at).toBeLessThan(1070); // It parked with the rest of the wall clock unspent.
  });

  it('is out of budget, not parked, when the lock does not free while another card waits for a provider', async () => {
    seed('a', 'render');
    seedCapped('b');
    holdElsewhere();
    const stop = await drive(locked(['ran.sh']) + OTHER, { wallClock: 2 });
    expect(stop).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'wall_clock' } });
    expect(stop?.message).not.toContain('parked');
    expect(at).toBe(1120);
    // A second earlier the lock's own gate was still ahead, and the listener asks about that moment.
    for (const now of [1118, 1119, 1120]) expect(getRunParkedRelease(db, RUN, now)).toBeNull();
  });

  it('does not start the command when the lock frees at the deadline of the run', async () => {
    seed('a', 'render');
    holdElsewhere();
    const stop = await drive(locked(['ran.sh']), { wallClock: 2, onSleep: () => { if (at >= 1120) releaseOther(); } });
    expect(stop?.code).toBe('budget_exceeded');
    expect(existsSync(join(dir, 'ran'))).toBe(false);
    expect(card('a')).toMatchObject({ lane: 'render', status: 'ready', attempt: 0 });
  });

  it('takes a lock that is free when it tries, though another station delayed the try past wait_seconds', async () => {
    seed('a', 'render');
    holdElsewhere();
    const stop = await drive(locked(['ran.sh']).replace('name: gpu', 'name: gpu, wait_seconds: 5'), {
      onSleep: () => { at = 1600; releaseOther(); },
    });
    expect(stop).toBeNull();
    expect(card('a').lane).toBe('done');
  });

  it('runs cards that share a lock one at a time', async () => {
    writeFileSync(join(dir, 'ran.sh'), 'mkdir busy && sleep 0.05 && rmdir busy\n');
    for (const id of ['a', 'b', 'c']) seed(id, 'render');
    expect(await drive(locked(['ran.sh']))).toBeNull();
    for (const id of ['a', 'b', 'c']) expect(card(id).lane).toBe('done');
  });
});

describe('the lock ends with the command', () => {
  it('releases it when the command fails', async () => {
    seed('a', 'render');
    await drive(locked(['missing.sh']));
    expect(card('a').lane).toBe('scrap');
    expect(free()).toBe(true);
  });

  it('hands it to a pooled worker and closes its own copy, also when the spawn fails', async () => {
    seed('a', 'render');
    const spawned: SpawnWorkerArgs[] = [];
    let heldAtSpawn: boolean | undefined;
    const failing = async () => {
      await drive(locked(['ran.sh']), {
        concurrency: 2,
        spawn: (args) => { spawned.push(args); heldAtSpawn = !free(); throw new Error('no worker'); },
      });
    };
    await failing().catch(() => {});
    expect(spawned[0]).toMatchObject({ cardId: 'a', station: 'render', hostLockFd: expect.any(Number) });
    expect(heldAtSpawn).toBe(true);
    expect(free()).toBe(true);
  });
});

it('ends a worker that started but could not be given its command', async () => {
  seed('a', 'render');
  let killed = 0;
  await drive(locked(['ran.sh']), {
    concurrency: 2, onMessage: () => {},
    spawn: () => ({ pid: process.pid, send: () => { throw new Error('channel closed'); }, kill: () => { killed++; } }),
  });
  expect(killed).toBe(1);
  expect(card('a')).toMatchObject({ status: 'held', attempt: 0 });
});

it('releases the lock when the run throws between the claim and the spawn', async () => {
  seed('a', 'render');
  const getCard = db.getCard.bind(db);
  // The first read after the claim is the one that fills START_WORK.
  db.getCard = (runId, id) => {
    const found = getCard(runId, id);
    if (found?.status === 'working') throw new Error('disk I/O error');
    return found;
  };
  const run = drive(locked(['ran.sh']), { concurrency: 2, spawn: () => { throw new Error('not reached'); }, onMessage: () => {} });
  expect(await run.then(() => 'returned', (err: Error) => err.message)).toBe('disk I/O error');
  expect(free()).toBe(true);
});

it('holds the card, with no attempt spent, when the lock file cannot be used', async () => {
  seed('a', 'render');
  symlinkSync(join(dir, 'elsewhere'), join(dir, 'gpu.lock'));
  await drive(locked(['ran.sh']));
  expect(card('a')).toMatchObject({ status: 'held', attempt: 0 });
  const { cause } = db.getStateDb().query("SELECT stop_cause_json AS cause FROM cards WHERE id = 'a'").get() as { cause: string };
  expect(JSON.parse(cause)).toMatchObject({ code: 'setup_failed', detail: { what: 'host_lock' }, message: expect.stringContaining('is a symlink') });
  expect(existsSync(join(dir, 'elsewhere'))).toBe(false);
});

it('a command longer than no_progress_minutes does not stall the next station', async () => {
  seed('a', 'long');
  writeFileSync(join(dir, 'slow.sh'), 'touch slow\n');
  const stop = await drive(
    '  - { id: long, worker: { kind: deterministic, command: sh, args: [slow.sh] }, next: other }\n' + OTHER,
    // The clock jumps ten minutes once the command has written its file.
    { now: () => (existsSync(join(dir, 'slow')) ? 1600 : 1000) },
  );
  expect(stop).toBeNull();
  expect(card('a').lane).toBe('done');
});

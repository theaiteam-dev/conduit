import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { acquireResumeLease } from '../run/interruption';
import { getRunState } from '../run/run-state';
import { processStartTime } from '../worker/cgroup-containment';
import { runGatedHitlResume } from './gated-resume';
import { resumeInterruptedRuns } from './interrupted';
import type { ParkedResumeDeps } from './parked';
import { redriveOnBoot } from './recovery';
import { createRunSlots, keyedRunSlotId } from './run-slots';

let dir: string;
let db: ConduitDB;
let deps: ParkedResumeDeps;
let calls: string[];
let alerts: string[];
let finish: () => void;
const now = 1_700_000_000;
const paths = () => ({ stateDbPath: join(dir, 'state'), journalDbPath: join(dir, 'journal') });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-interrupt-'));
  db = openConduitDB(paths());
  calls = [];
  alerts = [];
  const exit = new Promise<void>(resolve => { finish = resolve; });
  deps = {
    db, slots: createRunSlots(), now: () => now * 1000,
    alerts: { channels: {}, globalAlertChannel: '#ops', alert: async a => { alerts.push(a.reason); } },
    resumeSpawn: async ({ runId }) => {
      calls.push(runId);
      await exit;
      return { ok: false, interrupted: true };
    },
  };
});

afterEach(async () => {
  finish();
  await Bun.sleep(0);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seed(id: string, received = now, status: 'working' | 'ready' | 'empty' = 'working') {
  const flow = '/my flows/a.yaml';
  db.insertRun({ run_id: id, flow, status: 'running', input_fingerprint: 'fp', holder_pid: 2147483647 });
  if (status !== 'empty') db.insertCard({
    run_id: id, id: 'c', status, lane: 'work', parent_id: null, wave: 0, attempt: 0, owned_paths: [], rework_count: 0,
  });
  db.acceptIngressEvent(id, received, { runId: id, flowId: 'a', flowPath: flow, substrateJson: '{}' });
  db.incrementSpawnAttempts(id);
  db.markIngressSpawned(id);
}

function attempts(id: string) {
  return (db.getStateDb().query('SELECT resume_attempts AS n FROM runs WHERE run_id = ?').get(id) as { n: number }).n;
}

test('v13 migration preserves a dead lease and starts the run with three resumes available', () => {
  seed('a');
  db.close();
  const raw = new Database(paths().stateDbPath);
  raw.exec(`ALTER TABLE runs DROP COLUMN resume_attempts;
    ALTER TABLE runs DROP COLUMN resume_claim;
    ALTER TABLE runs DROP COLUMN resume_stopped;
    ALTER TABLE runs DROP COLUMN flow_version;
    PRAGMA user_version = 13;`);
  raw.close();
  deps.db = db = openConduitDB(paths());
  expect(db.getRun('a')?.holder_pid).toBe(2147483647);
  expect(attempts('a')).toBe(0);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual(['a']);
  expect(attempts('a')).toBe(1);
});

test('skips CLI runs, subflow children, held, parked, finished and unowned runs', () => {
  for (const id of ['cli', 'child', 'held', 'parked', 'finished', 'no-holder', 'no-path']) seed(id);
  db.getStateDb().exec(`
    DELETE FROM ingress_events WHERE run_id IN ('cli','child');
    UPDATE cards SET status = 'held' WHERE run_id = 'held';
    UPDATE runs SET status = 'halted', outcome = 'parked' WHERE run_id = 'parked';
    UPDATE cards SET status = 'complete', lane = 'done' WHERE run_id = 'finished';
    UPDATE runs SET holder_pid = NULL WHERE run_id = 'no-holder';
    UPDATE ingress_events SET flow_path = NULL WHERE run_id = 'no-path';
  `);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual([]);
  expect(alerts).toEqual([]);
});

test('leaves a surviving holder alone, then finds its dead lease even on a halted row with a reused pid', () => {
  seed('r');
  const start = processStartTime(process.pid);
  db.getStateDb().query("UPDATE runs SET status = 'halted', holder_pid = ?, holder_start_time = ?").run(process.pid, start ?? null);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual([]);
  expect(attempts('r')).toBe(0);
  if (start === undefined) db.getStateDb().exec('UPDATE runs SET holder_pid = 2147483647');
  else db.getStateDb().exec('UPDATE runs SET holder_start_time = holder_start_time - 1');
  resumeInterruptedRuns(deps);
  expect(calls).toEqual(['r']);
});

test('an interrupted provider wait spends no attempt until the gate opens', () => {
  seed('r', now, 'ready');
  db.getStateDb().query('UPDATE cards SET release_at = ?').run(now + 1);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual([]);
  expect(attempts('r')).toBe(0);
  resumeInterruptedRuns({ ...deps, now: () => (now + 1) * 1000 });
  expect(calls).toEqual(['r']);
});

test('relaunches an unseeded run only under the original launch cap', async () => {
  seed('retry', now, 'empty');
  seed('exhausted', now, 'empty');
  db.getStateDb().exec("UPDATE ingress_events SET spawn_attempts = 3 WHERE event_id = 'exhausted'");
  const result = await redriveOnBoot({ ...deps, cap: 3, respawn: async () => 'spawned' });
  expect(result.spawned).toEqual(['retry']);
  expect(db.getIngressEvent('retry')?.spawn_attempts).toBe(2);
  expect(db.getIngressEvent('exhausted')?.spawn_attempts).toBe(3);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual([]);
});

test('a failed event with cards gets a resume even at the launch cap, never a status-only run', async () => {
  seed('r');
  db.markIngressFailed('r');
  for (const cap of [3, 1]) {
    const result = await redriveOnBoot({ ...deps, cap, respawn: async () => 'spawned' });
    expect(result.spawned).toEqual([]);
    expect(db.getIngressEvent('r')?.spawn_attempts).toBe(1);
  }
  resumeInterruptedRuns(deps);
  expect(calls).toEqual(['r']);
  expect(db.getIngressEvent('r')?.spawn_state).toBe('spawned');
});

test('resumes oldest first without spending attempts on busy or duplicate slots', async () => {
  seed('later', 20);
  seed('first', 10);
  deps.slots = createRunSlots({ capacity: 1 });
  deps.slots.tryAcquire('busy');
  resumeInterruptedRuns(deps);
  expect(calls).toEqual([]);
  deps.slots.release('busy');
  resumeInterruptedRuns(deps);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual(['first']);
  expect(attempts('first')).toBe(1);
  expect(attempts('later')).toBe(0);
  db.getStateDb().exec("UPDATE cards SET status = 'complete' WHERE run_id = 'first'");
  finish();
  await Bun.sleep(0);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual(['first', 'later']);
});

test('a second listener cannot reserve a run during preflight or declare a third attempt dead', async () => {
  seed('r');
  db.getStateDb().exec('UPDATE runs SET resume_attempts = 2');
  resumeInterruptedRuns(deps);
  const other = { ...deps, slots: createRunSlots() };
  resumeInterruptedRuns(other);
  await runGatedHitlResume(deps.slots, db, 'r', async () => { calls.push('hitl'); });
  expect(calls).toEqual(['r']);
  expect(alerts).toEqual([]);
  finish();
  await Bun.sleep(0);
  resumeInterruptedRuns(other);
  resumeInterruptedRuns(deps);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("conduit resume '/my flows/a.yaml' --run r");
  expect(getRunState(db, 'r')).toMatchObject({ recovery: 'stopped' });
});

test('a re-drive, keyed launch or saturated HITL bypass keeps its run out of the sweep', async () => {
  seed('r');
  deps.slots = createRunSlots({ capacity: 1 });
  for (const key of ['r', keyedRunSlotId('r')]) {
    deps.slots.tryAcquire(key);
    resumeInterruptedRuns(deps);
    deps.slots.release(key);
  }
  deps.slots.tryAcquire('other');
  await runGatedHitlResume(deps.slots, db, 'r', async () => {
    deps.slots.release('other');
    resumeInterruptedRuns(deps);
  });
  expect(calls).toEqual([]);
  expect(attempts('r')).toBe(0);
  expect(alerts).toEqual([]);
});

test('a clean budget halt has no dead holder, so a failed event neither resumes nor relaunches', async () => {
  seed('r');
  db.markIngressFailed('r');
  db.getStateDb().exec("UPDATE runs SET status = 'halted', outcome = 'halted', holder_pid = NULL");
  const report = await redriveOnBoot({ ...deps, cap: 3, respawn: async () => 'spawned' });
  expect(report.spawned).toEqual([]);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual([]);
  expect(attempts('r')).toBe(0);
  expect(db.getIngressEvent('r')?.spawn_attempts).toBe(1);
  expect(getRunState(db, 'r')).toEqual({ status: 'halted', unfinished: 1, flow: '/my flows/a.yaml' });
});

test('a manual resume invalidates an automatic child still loading its flow', () => {
  seed('r');
  let reservation: string | undefined;
  const spawn = deps.resumeSpawn;
  deps.resumeSpawn = req => {
    reservation = req.claim;
    return spawn(req);
  };
  resumeInterruptedRuns(deps);
  expect(reservation).toBeDefined();
  expect(acquireResumeLease(db, 'r', now, 1)?.acquired).toBe(true);
  expect(attempts('r')).toBe(0);
  db.getStateDb().exec('UPDATE runs SET holder_pid = NULL');
  expect(acquireResumeLease(db, 'r', now, 1, reservation)).toBeNull();
  expect(alerts).toEqual([]);
});

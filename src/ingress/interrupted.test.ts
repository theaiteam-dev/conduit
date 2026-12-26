import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { cgroupIdentity, leaseClock } from '../run/run-lock';
import { acquireResumeLease, claimIsLive } from '../run/interruption';
import { getRunState } from '../run/run-state';
import { processStartTime } from '../worker/cgroup-containment';
import { newResumeClaim, reserveResume, runGatedHitlResume, startGatedResume } from './gated-resume';
import { processSlackInteractive, resumeAfterHitlReply } from './adapters/slack-events';
import { resumeInterruptedRuns } from './interrupted';
import type { ParkedResumeDeps } from './parked';
import { redriveOnBoot } from './recovery';
import { createRunSlots, keyedRunSlotId } from './run-slots';
import { cardStop } from '../run/stop-cause';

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
  raw.exec(`ALTER TABLE active_workers DROP COLUMN pid_start_time;
    ALTER TABLE runs DROP COLUMN halt_cause;
    ALTER TABLE runs DROP COLUMN holder_cgroup;
    ALTER TABLE runs DROP COLUMN holder_clock;
    ALTER TABLE runs DROP COLUMN resume_attempts;
    ALTER TABLE runs DROP COLUMN resume_claim;
    ALTER TABLE runs DROP COLUMN resume_stopped;
    ALTER TABLE runs DROP COLUMN flow_version;
    DROP TABLE pending_hitl_resumes;
    DROP TABLE subflow_holds;
    DROP TABLE resume_notices;
    PRAGMA user_version = 13;`);
  raw.close();
  deps.db = db = openConduitDB(paths());
  expect(db.getRun('a')?.holder_pid).toBe(2147483647);
  expect(db.getStateDb().query('SELECT holder_clock FROM runs').get()).toEqual({ holder_clock: null });
  for (const table of ['subflow_holds', 'resume_notices', 'pending_hitl_resumes']) {
    expect(db.getStateDb().query('SELECT 1 FROM sqlite_master WHERE name = ?').get(table)).toBeTruthy();
  }
  expect(attempts('a')).toBe(0);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual(['a']);
  expect(attempts('a')).toBe(1);
});

test('a live driver appearing during containment detection retains its lease', () => {
  seed('r');
  const claim = JSON.stringify({ id: 'race', parked: false, holderPid: process.pid, holderStartTime: null });
  db.getStateDb().query('UPDATE runs SET holder_pid = ?, resume_claim = ?').run(process.pid, claim);
  expect(acquireResumeLease(db, 'r', now, 1, claim)).toBeNull();
  expect(db.getRun('r')?.holder_pid).toBe(process.pid);
});

test('a parent reserves its child independently and cannot skip the cleanup check', () => {
  seed('parent');
  seed('child');
  const parent = reserveResume(db, 'parent', 'subflow');
  const child = reserveResume(db, 'child', 'subflow');
  if (!('claim' in child) || !('claim' in parent)) throw new Error('missing reservation');
  expect(acquireResumeLease(db, 'child', now, 1, parent.claim)).toBeNull();
  expect(acquireResumeLease(db, 'child', now, 1, child.claim)).toEqual({ acquired: false, unsafe: true });
  expect(db.getRun('child')?.holder_pid).toBe(2147483647);
  expect(attempts('child')).toBe(0);
  expect(acquireResumeLease(db, 'child', now, 1, child.claim, false, 'new')).toMatchObject({ unsafe: true });
  db.getStateDb().exec("UPDATE runs SET holder_cgroup = 'old' WHERE run_id = 'child'");
  expect(acquireResumeLease(db, 'child', now, 1, child.claim, false, 'new')).toMatchObject({ unsafe: true });
  expect(acquireResumeLease(db, 'child', now, 1, child.claim, false, 'old')).toMatchObject({ unsafe: true });
});

test.skipIf(!leaseClock())('a reboot clears reused driver and reservation PIDs even with a changed cgroup', () => {
  const holderClock = JSON.stringify([crypto.randomUUID(), null, null]);
  const holderStartTime = processStartTime(process.pid) ?? null;
  const stale = JSON.stringify({ id: 'prior', parked: false, holderPid: process.pid, holderStartTime, holderClock });
  expect(claimIsLive(stale)).toBe(false);
  for (const cgroup of [null, 'new']) {
    const id = cgroup ?? 'process-group';
    seed(id);
    db.getStateDb().query(`UPDATE runs SET holder_pid = ?, holder_start_time = ?, holder_clock = ?,
      holder_cgroup = 'old', resume_claim = ? WHERE run_id = ?`).run(process.pid, holderStartTime, holderClock, stale, id);
    const child = reserveResume(db, id, 'subflow');
    if (!('claim' in child)) throw new Error('missing reservation');
    expect(acquireResumeLease(db, id, now, 1, child.claim, false, cgroup)).toEqual({ acquired: true });
  }
});

test('a child that released its lease before reservation stays stopped', () => {
  seed('child');
  db.getStateDb().exec("UPDATE runs SET status = 'halted', outcome = 'halted', holder_pid = NULL");
  expect(reserveResume(db, 'child', 'subflow')).toEqual({ reason: 'unavailable' });
});

const group = cgroupIdentity({ mechanism: 'cgroup', parent: '/sys/fs/cgroup' });
test.skipIf(!group)('the same cgroup parent checks worker identity before reclaiming a dead lease', () => {
  seed('r');
  const claim = JSON.stringify({ id: 'cgroup', parked: false, holderPid: process.pid, holderStartTime: null });
  const state = db.getStateDb();
  state.query('UPDATE runs SET resume_claim = ?, holder_cgroup = ?').run(claim, group);
  state.query(`INSERT INTO active_workers(run_id, card_id, station, worker_id, lease_until, pid)
    VALUES ('r','c','work','pool',0,?)`).run(process.pid);
  expect(acquireResumeLease(db, 'r', now, 1, claim, false, group)).toMatchObject({ unsafe: true });
  state.query('UPDATE active_workers SET pid_start_time = ?').run(processStartTime(process.pid)! + 1);
  expect(acquireResumeLease(db, 'r', now, 1, claim, false, group)).toEqual({ acquired: true });
  expect(db.getRun('r')?.holder_pid).toBe(process.pid);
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
  expect(getRunState(db, 'r')).toMatchObject({ recovery: 'pending' });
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
  expect(getRunState(db, 'r')).toEqual({ status: 'halted', unfinished: 1, flow: '/my flows/a.yaml', cause: null });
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

test('a reply after the recovery supervisor exits still resumes the waiting card', async () => {
  seed('r');
  const correlation = 'hitl::r::c::work::0';
  deps.resumeSpawn = async () => {
    db.appendCardLog({ runId: 'r', kind: 'terminal', cardId: 'c', station: 'work', attempt: 0, reason: correlation, cause: cardStop('awaiting_human', { correlation_id: correlation }, correlation) });
    db.getStateDb().exec(`
      UPDATE cards SET status = 'held';
      UPDATE runs SET holder_pid = NULL, status = 'halted', outcome = 'halted', halt_cause = 'hitl'
    `);
    return { ok: true };
  };
  resumeInterruptedRuns(deps);
  await Bun.sleep(0);
  expect(alerts).toEqual([]);
  expect(db.getStateDb().query('SELECT resume_claim, resume_stopped FROM runs').get())
    .toEqual({ resume_claim: null, resume_stopped: 0 });
  await processSlackInteractive(db, { actions: [{ action_id: correlation, value: 'blue' }] }, runId =>
    resumeAfterHitlReply(db, runId, async req => {
      calls.push(req.runId);
      return { ok: true };
    }, new Map([['a', '/my flows/a.yaml']]), deps.alerts));
  expect(calls).toEqual(['r']);
  expect(db.getCard('r', 'c')?.status).toBe('ready');
});

test('an earlier selection request cannot hide a later escalation hold', async () => {
  seed('r');
  db.appendCardLog({ runId: 'r', kind: 'terminal', cardId: 'c', station: 'work', attempt: 0, reason: 'hitl::r::c::work::0', cause: cardStop('awaiting_human', { correlation_id: 'hitl::r::c::work::0' }, 'hitl::r::c::work::0') });
  deps.resumeSpawn = async () => {
    db.getStateDb().exec(`
      UPDATE cards SET status = 'held', attempt = 1;
      UPDATE runs SET holder_pid = NULL, status = 'halted', outcome = 'halted', halt_cause = 'hitl'
    `);
    return { ok: true };
  };
  resumeInterruptedRuns(deps);
  await Bun.sleep(0);
  expect(alerts).toHaveLength(1);
  expect(db.getStateDb().query('SELECT resume_stopped FROM runs').get()).toEqual({ resume_stopped: 1 });
});

test('a selection recorded after the final resume poll survives the exit supervisor', async () => {
  seed('r', now, 'ready');
  deps.resumeSpawn = async () => {
    db.getStateDb().exec(`
      INSERT INTO pending_hitl_resumes VALUES ('r', 'c', 'work', 0);
      UPDATE runs SET holder_pid = NULL, status = 'halted', outcome = 'halted', halt_cause = 'hitl'
    `);
    return { ok: true };
  };
  resumeInterruptedRuns(deps);
  await Bun.sleep(0);
  expect(alerts).toEqual([]);
  expect(db.getStateDb().query('SELECT resume_stopped FROM runs').get()).toEqual({ resume_stopped: 0 });
  expect(db.getStateDb().query('SELECT * FROM pending_hitl_resumes').all()).toHaveLength(1);
});

test('a budget halt with a late pick stops recovery and alerts once', async () => {
  seed('r', now, 'ready');
  deps.resumeSpawn = async () => {
    db.getStateDb().exec(`
      INSERT INTO pending_hitl_resumes VALUES ('r', 'c', 'work', 0);
      UPDATE runs SET holder_pid = NULL, status = 'halted', outcome = 'halted', halt_cause = 'budget'
    `);
    return { ok: true };
  };
  resumeInterruptedRuns(deps);
  await Bun.sleep(0);
  resumeInterruptedRuns(deps);
  expect(alerts).toHaveLength(1);
  expect(db.getStateDb().query('SELECT resume_stopped FROM runs').get()).toEqual({ resume_stopped: 1 });
  expect(reserveResume(db, 'r', 'hitl')).toEqual({ reason: 'stopped' });
});

test('a pending pick survives a lost reservation until the replacement takes the lease', () => {
  seed('r', now, 'ready');
  const state = db.getStateDb();
  state.exec(`INSERT INTO pending_hitl_resumes VALUES ('r', 'c', 'work', 0);
    UPDATE runs SET holder_pid = NULL, status = 'halted', outcome = 'halted'`);
  const selection = { allowedFlows: new Map([['a', '/my flows/a.yaml']]), flowPath: '/my flows/a.yaml' };
  const first = reserveResume(db, 'r', 'hitl', selection);
  if (!('claim' in first)) throw new Error('missing first reservation');
  expect(state.query('SELECT * FROM pending_hitl_resumes').all()).toHaveLength(1);
  state.query('UPDATE runs SET resume_claim = ?').run(JSON.stringify({ ...JSON.parse(first.claim), holderPid: 2147483647 }));
  db.close();
  deps.db = db = openConduitDB(paths());
  const next = reserveResume(db, 'r', 'hitl', selection);
  if (!('claim' in next)) throw new Error('missing replacement reservation');
  expect(acquireResumeLease(db, 'r', now, 1, first.claim)).toBeNull();
  expect(attempts('r')).toBe(2);
  expect(acquireResumeLease(db, 'r', now, 1, next.claim)).toEqual({ acquired: true });
  expect(attempts('r')).toBe(1);
  expect(db.getStateDb().query('SELECT * FROM pending_hitl_resumes').all()).toEqual([]);
});

test('a literal listener marker cannot bypass another reservation', () => {
  seed('r');
  resumeInterruptedRuns(deps);
  expect(acquireResumeLease(db, 'r', now, 1, 'listener')).toBeNull();
  expect(db.getRun('r')?.holder_pid).toBe(2147483647);
});

test('a failed pin write rolls back the nested lease and the manual reset together', () => {
  seed('r');
  db.getStateDb().exec(`
    UPDATE runs SET resume_attempts = 2;
    CREATE TRIGGER fail_pin BEFORE UPDATE OF flow_version ON runs
      BEGIN SELECT RAISE(ABORT, 'pin write failed'); END;
  `);
  expect(() => acquireResumeLease(db, 'r', now, 1)).toThrow('pin write failed');
  expect(db.getRun('r')?.holder_pid).toBe(2147483647);
  expect(attempts('r')).toBe(2);
});

test('every resume source excludes the others only for its own run', async () => {
  const sources = ['parked-resume', 'hitl-resume', 'interrupted-resume'];
  for (const source of sources) {
    deps.slots.tryAcquire(source + ':r');
    for (const other of sources.filter(s => s !== source)) {
      const start = (runId: string) => startGatedResume(deps.slots, db, {
        slotId: other + ':' + runId, runId, source: other, bypassWhenSaturated: false,
      }, async () => { calls.push(runId); });
      expect(start('r').outcome).toBe('duplicate');
      const free = start('other');
      expect(free.outcome).toBe('ran');
      if (free.outcome === 'ran') await free.done;
    }
    deps.slots.release(source + ':r');
  }
  expect(calls).toEqual(Array(6).fill('other'));
});

test('a station commit between selection and stopping invalidates the stale limit decision', () => {
  seed('r');
  const state = db.getStateDb();
  const stale = JSON.stringify({ holderPid: 2147483647, holderStartTime: null });
  state.query('UPDATE runs SET resume_claim = ?, resume_attempts = 3').run(stale);
  const slots = { ...deps.slots, inFlight: () => {
    // The third child acquired its lease, committed and died after selection.
    state.exec('UPDATE runs SET resume_attempts = 0');
    return false;
  } };
  resumeInterruptedRuns({ ...deps, slots });
  expect(alerts).toEqual([]);
  resumeInterruptedRuns(deps);
  expect(attempts('r')).toBe(1);
});

test('a legacy lease with a live PID and no start time stays protected even with an old timestamp', () => {
  seed('r');
  db.getStateDb().query('UPDATE runs SET holder_pid = ?, holder_start_time = NULL, lease_acquired_at = 1').run(process.pid);
  resumeInterruptedRuns(deps);
  expect(calls).toEqual([]);
});

test('a crash before the stop notice reaches the journal leaves it pending for restart', () => {
  seed('r');
  db.getStateDb().exec('UPDATE runs SET resume_attempts = 3');
  const append = db.appendIngressLog;
  db.appendIngressLog = () => { throw new Error('journal unavailable'); };
  expect(() => resumeInterruptedRuns(deps)).toThrow('journal unavailable');
  expect(alerts).toEqual([]);
  db.appendIngressLog = append;
  db.close();
  deps.db = db = openConduitDB(paths());
  resumeInterruptedRuns(deps);
  resumeInterruptedRuns(deps);
  expect(db.getIngressLog({ outcome: 'spawn_failed' })).toHaveLength(1);
  expect(alerts).toHaveLength(1);
  expect(calls).toEqual([]);
});

test('malformed reservations cannot authorize a child or break status and later sweeps', () => {
  seed('bad');
  seed('next');
  for (const claim of ['{', 'null', '{"holderPid":-1}', '{}']) {
    db.getStateDb().query("UPDATE runs SET resume_claim = ?, resume_attempts = 3 WHERE run_id = 'bad'").run(claim);
    expect(acquireResumeLease(db, 'bad', now, 1, claim)).toBeNull();
    expect(getRunState(db, 'bad')).toMatchObject({ recovery: 'stopped' });
  }
  resumeInterruptedRuns(deps);
  expect(calls).toEqual(['next']);
  expect(alerts).toHaveLength(1);
});

test('a successful resume records completion separately from the attempt', async () => {
  seed('r');
  resumeInterruptedRuns({ ...deps, resumeSpawn: async () => {
    db.getStateDb().exec("UPDATE runs SET holder_pid = NULL, status = 'done', outcome = 'complete'");
    return { ok: true };
  } });
  await Bun.sleep(0);
  expect(db.getIngressLog({ eventId: 'r' }).map(e => e.source).sort()).toEqual([
    'interrupted-resume', 'interrupted-resume-complete',
  ]);
  expect(db.getIngressEvent('r')?.spawn_state).toBe('spawned');
  expect(alerts).toEqual([]);
});

for (const canResume of [true, false]) {
  test(`a re-driven launch dies after seeding with canResume=${canResume}`, async () => {
    seed('r', now, 'empty');
    db.markIngressFailed('r');
    const report = await redriveOnBoot({ ...deps, cap: 3, canResume, respawn: async () => {
      db.insertCard({
        run_id: 'r', id: 'c', status: 'working', lane: 'work', parent_id: null,
        wave: 0, attempt: 0, owned_paths: [], rework_count: 0,
      });
      return { result: 'spawned', exited: Promise.resolve({ code: 137 }) };
    } });
    await Bun.sleep(0);
    expect(report.spawned).toEqual(['r']);
    expect(deps.slots.inFlight('r')).toBe(false);
    expect(db.getIngressEvent('r')?.spawn_attempts).toBe(2);
    expect(attempts('r')).toBe(0);
    if (!canResume) {
      expect(db.getIngressEvent('r')?.spawn_state).toBe('failed');
      expect(db.getIngressLog({ outcome: 'spawn_failed' })).toHaveLength(1);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain('conduit resume');
      return;
    }
    expect(db.getIngressEvent('r')?.spawn_state).toBe('spawned');
    expect(db.getIngressLog({ outcome: 'spawn_failed' })).toEqual([]);
    expect(alerts).toEqual([]);
    resumeInterruptedRuns(deps);
    expect(calls).toEqual(['r']);
  });
}

test('deleting a run clears pending notices and dependencies before the ID can be reused', () => {
  seed('r');
  db.getStateDb().exec(`
    INSERT INTO pending_hitl_resumes VALUES ('r', 'c', 'ask', 0);
    INSERT INTO resume_notices VALUES ('r', 'interrupted-resume', 'r', 'a', 'old failure');
    INSERT INTO subflow_holds VALUES ('r', 'c', 'call', 'child', 0);
    INSERT INTO subflow_holds VALUES ('other', 'c', 'call', 'r', 0);
  `);
  db.deleteRun('r');
  resumeInterruptedRuns(deps);
  expect(alerts).toEqual([]);
  expect(db.getStateDb().query('SELECT * FROM subflow_holds').all()).toEqual([]);
  expect(db.getStateDb().query('SELECT * FROM pending_hitl_resumes').all()).toEqual([]);
});

test('a budget halt whose supervising listener died is stopped and reported once', () => {
  const dead = JSON.stringify({ id: 'gone', parked: false, holderPid: 2147483647, holderStartTime: 1 });
  const halt = (id: string, claim: string | null, cause: string) => {
    seed(id);
    db.getStateDb().query(`UPDATE runs SET status = 'halted', outcome = 'halted', holder_pid = NULL, halt_cause = ?, resume_claim = ?
      WHERE run_id = ?`).run(cause, claim, id);
  };
  halt('a', dead, 'budget');
  // Not a resume the listener started, one it still watches, and one that waits for a person.
  halt('manual', null, 'budget');
  halt('watched', newResumeClaim(), 'budget');
  halt('asked', dead, 'hitl');
  for (let sweep = 0; sweep < 2; sweep++) resumeInterruptedRuns(deps);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("Listener stopped trying to resume run 'a'. The run halted. A manual resume grants a new token, cost and wall-clock allowance.");
  expect(db.getStateDb().query('SELECT run_id FROM runs WHERE resume_stopped = 1').all()).toEqual([{ run_id: 'a' }]);
  expect(calls).toEqual([]);
});

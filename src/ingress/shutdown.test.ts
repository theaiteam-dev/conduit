/**
 * Graceful shutdown of the listener (issue #223): the launch gate, the wait
 * for live runs, and the listener's start paths after the gate closes. The
 * signals themselves are covered by blackbox/listener-shutdown.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { deriveSubflowRunId } from '../run/run-id';
import type { FlowConfig } from '../types/kernel';
import { drainRuns, isOnlyWaiting, listLiveRuns, type LiveRun } from './drain';
import { gateLaunches } from './launch-gate';
import { startListener, type Listener, type ListenerConfig, type ListenerDeps } from './listener';
import { createRunSlots } from './run-slots';

const NOW = 1_700_000_000_000;
const NOW_S = NOW / 1000;
const DEAD_PID = 2147483647;

let dir: string;
let db: ConduitDB;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-shutdown-'));
  db = openConduitDB({ stateDbPath: join(dir, 'state.sqlite'), journalDbPath: join(dir, 'journal.sqlite') });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const card = (runId: string, id: string, lane: string, status: string, releaseAt: number | null = null) => {
  db.insertCard({ run_id: runId, id, parent_id: null, lane, status: status as 'ready', attempt: 0, wave: 0, owned_paths: [], rework_count: 0 });
  if (releaseAt === null) return;
  db.getStateDb().query('UPDATE cards SET release_at = ? WHERE run_id = ? AND id = ?').run(releaseAt, runId, id);
  db.appendCardLog({
    runId, cardId: id, kind: 'entered_lane', station: lane, attempt: 0,
    sourceLane: lane, destLane: lane, reasonClass: 'rate_limited',
  });
};
const run = (runId: string, over: Record<string, unknown> = {}) =>
  db.insertRun({ run_id: runId, flow: '/flows/a.yaml', input_fingerprint: 'fp', status: 'running', ...over } as Parameters<ConduitDB['insertRun']>[0]);

describe('the launch gate', () => {
  const event = { event_id: 'e' } as Parameters<ListenerDeps['respawn']>[0];
  const setup = () => {
    const slots = createRunSlots();
    const launched: string[] = [];
    const gated = gateLaunches(slots, {
      spawn: async () => { launched.push('spawn'); return { ok: true }; },
      respawn: async () => { launched.push('respawn'); return 'spawned'; },
      resumeSpawn: async () => { launched.push('resume'); return { ok: true }; },
    });
    const all = () => Promise.allSettled([
      gated.spawn({ flowPath: 'f', inputInline: '{}', runId: 'r' }),
      gated.respawn(event),
      gated.resumeSpawn!({ flowPath: 'f', runId: 'r', claim: 'c' }),
    ]);
    return { slots, launched, all };
  };

  it('refuses every seam when the caller took no slot, shutdown or not', async () => {
    const { slots, launched, all } = setup();
    slots.tryAcquire('other', { runId: 'other' });
    for (const result of await all()) {
      expect(result.status).toBe('rejected');
      expect(String((result as PromiseRejectedResult).reason)).toContain('without a run slot');
    }
    expect(launched).toEqual([]);
  });

  it('launches with a slot, and refuses one whose caller waited past the close', async () => {
    const { slots, launched, all } = setup();
    slots.tryAcquire('e', { runId: 'r' });
    await all();
    expect(launched).toEqual(['spawn', 'respawn', 'resume']);
    slots.close();
    for (const result of await all()) expect(String((result as PromiseRejectedResult).reason)).toContain('shutting down');
    expect(launched).toHaveLength(3);
  });
});

describe('start paths after shutdown.begin()', () => {
  const ingress = (route: string, extra = {}) => ({
    type: 'webhook', route, auth: { type: 'hmac', secret_env: 'S' }, event_id: { from: 'json_path', path: '$.id' }, ...extra,
  });
  const flows: Record<string, unknown> = {
    '/flows/a.yaml': ingress('/a'),
    '/flows/k.yaml': ingress('/k', { run_key: [{ json_path: '$.subject' }] }),
    '/flows/s.yaml': { type: 'slack', channel: 'C1', auth: { type: 'signing', secret_env: 'S' }, event_id: { from: 'json_path', path: '$.event_id' } },
  };
  let launches: string[];
  let sweep: () => void;

  const boot = async (over: Partial<ListenerDeps> = {}, config: Partial<ListenerConfig> = {}): Promise<Listener> => {
    const started = await startListener({
      db, redriveCap: 3, now: () => NOW,
      alert: async () => {},
      verifyWebhookAuth: () => true,
      verifySlackAuth: () => true,
      loadFlow: (path) => ({ ok: true, flow: { version: 1, stations: {}, channels: { ingress: flows[path] } } as FlowConfig }),
      // `exited` never settles: every launched run stays live.
      spawn: async ({ runId, passEvents }) => { launches.push(`spawn ${passEvents?.join() ?? runId}`); return { ok: true, exited: new Promise(() => {}) }; },
      respawn: async ({ event_id }) => { launches.push(`respawn ${event_id}`); return { result: 'spawned', exited: new Promise(() => {}) }; },
      resumeSpawn: ({ runId }) => { launches.push(`resume ${runId}`); return new Promise(() => {}); },
      redriveSchedule: (tick) => { sweep = tick; return { cancel: () => {} }; },
      ...over,
    }, {
      allowlist: { a: '/flows/a.yaml', k: '/flows/k.yaml', s: '/flows/s.yaml' },
      globalAlertChannel: '#ops', slackSigningSecret: 's', secrets: { S: 's' }, ...config,
    });
    if (!started.ok) throw new Error(JSON.stringify(started.errors));
    started.listener.redrive.start();
    return started.listener;
  };
  const post = async (listener: Listener, route: string, body: object) => {
    const response = await listener.handleWebhook({ route, headers: {}, rawBody: JSON.stringify(body) });
    return { status: response.status, ...(JSON.parse(response.body!) as { outcome: string; run_id: string }) };
  };
  const slack = (listener: Listener, event: Record<string, unknown>, id: string) =>
    listener.handleSlack({ headers: {}, rawBody: JSON.stringify({ event_id: id, event: { type: 'message', channel: 'C1', user: 'U', ...event } }) }).processed;
  /**
   * One turn of the event loop. Every seam here is a promise with no timer or
   * I/O, so all the work a sweep or a launch started is done by then.
   */
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** A launched ingress run of flow `a`. */
  const ingressRun = (id: string, over: Record<string, unknown>, flow = 'a') => {
    db.acceptIngressEvent(`${id}-event`, NOW, { flowId: flow, flowPath: `/flows/${flow}.yaml`, runId: id, substrateJson: '{}' });
    db.markIngressSpawned(`${id}-event`);
    run(id, { flow: `/flows/${flow}.yaml`, ...over });
  };

  beforeEach(() => { launches = []; });

  it('starts nothing from any path, answers events as queued, and the next listener starts them all', async () => {
    const listener = await boot();
    listener.shutdown.begin();

    // Accepted events: unkeyed, keyed and Slack.
    expect(await post(listener, '/a', { id: 'hot' })).toMatchObject({ status: 202, outcome: 'queued' });
    expect(await post(listener, '/k', { id: 'keyed', subject: 'one' })).toMatchObject({ status: 202, outcome: 'queued' });
    await slack(listener, { text: 'go' }, 'slack');
    // Every kind of row a sweep starts from.
    db.acceptIngressEvent('failed', NOW, { flowId: 'a', flowPath: '/flows/a.yaml', runId: 'failed-run', substrateJson: '{}' });
    db.markIngressFailed('failed');
    ingressRun('parked', { status: 'halted', outcome: 'parked' });
    card('parked', 'c', 'work', 'ready', NOW_S - 1);
    ingressRun('interrupted', { holder_pid: DEAD_PID, flow_version: 1 });
    db.getStateDb().query("UPDATE runs SET flow_version = 1 WHERE run_id = 'interrupted'").run();
    card('interrupted', 'c', 'work', 'working');
    // A human reply, which skips a full pool.
    ingressRun('held', { status: 'halted', outcome: 'halted' }, 's');
    card('held', 'c', 'pick', 'held');
    db.appendJournalSpan({ runId: 'held', cardId: 'c', station: 'pick', attempt: 0, name: 'hitl.ask',
      attributes: { correlation_id: 'hitl::c::pick::0', channel: 'C1', ts: '1.2', short_list: ['red', 'blue'] } });
    await slack(listener, { thread_ts: '1.2', text: '1' }, 'reply');
    sweep();
    await settle();

    expect(launches).toEqual([]);
    expect(listener.shutdown.liveRuns()).toEqual([]);
    for (const id of ['hot', 'keyed', 'slack']) {
      // Waiting for the restart is not a launch attempt.
      expect(db.getIngressEvent(id)).toMatchObject({ spawn_state: 'accepted', spawn_attempts: 0 });
      expect(db.getIngressLog({ eventId: id })[0]).toMatchObject({ outcome: 'queued', reason: expect.stringContaining('shutting down') });
    }
    // The reply was recorded and is waiting.
    expect(db.getCard('held', 'c')).toMatchObject({ status: 'ready' });
    expect(db.getStateDb().query('SELECT run_id FROM pending_hitl_resumes').all()).toEqual([{ run_id: 'held' }]);

    await boot();
    await settle();
    expect(launches.toSorted()).toEqual([
      'respawn failed', 'respawn hot', 'respawn slack', 'resume held', 'resume interrupted', 'resume parked', 'spawn keyed',
    ]);
  });

  it('stops a sweep that is already running', async () => {
    const listener = await boot({
      respawn: async ({ event_id }) => {
        launches.push(event_id);
        listener.shutdown.begin(); // The signal arrives while the sweep launches its first row.
        return { result: 'spawned', exited: new Promise(() => {}) };
      },
    });
    for (const id of ['one', 'two', 'three']) {
      db.acceptIngressEvent(id, NOW, { flowId: 'a', flowPath: '/flows/a.yaml', runId: `run-${id}`, substrateJson: '{}' });
    }
    ingressRun('parked', { status: 'halted', outcome: 'parked' });
    card('parked', 'c', 'work', 'ready', NOW_S - 1);
    sweep();
    await settle();
    expect(launches).toHaveLength(1);
    expect(listener.shutdown.liveRuns()).toMatchObject([{ runId: `run-${launches[0]}`, flow: 'a' }]);
  });

  it('keeps the pass folded into a live keyed run for the next start', async () => {
    const first = Promise.withResolvers<{ code: number }>();
    const listener = await boot({ spawn: async ({ passEvents }) => { launches.push(passEvents!.join()); return { ok: true, exited: first.promise }; } });
    const { run_id } = await post(listener, '/k', { id: 'pass-1', subject: 'one' });
    listener.shutdown.begin();
    expect(await post(listener, '/k', { id: 'pass-2', subject: 'one' })).toMatchObject({ outcome: 'coalesced' });
    run(run_id, { flow: '/flows/k.yaml', status: 'done', outcome: 'complete' });
    card(run_id, 'c', 'done', 'complete');
    first.resolve({ code: 0 });
    await settle();
    expect(launches).toEqual(['pass-1']);
    expect(listener.shutdown.liveRuns()).toEqual([]);
    await boot();
    expect(launches).toEqual(['pass-1', expect.stringContaining('pass-2')]);
  });

  it('refuses a grace that is not a whole number of seconds', async () => {
    for (const shutdownGraceSeconds of [-1, 1.5, Number.NaN, Infinity]) {
      await expect(boot({}, { shutdownGraceSeconds })).rejects.toThrow('INVALID_SHUTDOWN_GRACE_SECONDS');
    }
  });
});

describe('which runs are worth waiting for', () => {
  it('a run is only waiting when every unfinished card is behind a rate limit or depends on one', () => {
    run('r');
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false); // Still starting: no cards.
    card('r', 'done', 'done', 'complete');
    card('r', 'limited', 'work', 'ready', NOW_S + 60);
    card('r', 'parent', 'split', 'awaiting_children');
    db.getStateDb().query("UPDATE cards SET parent_id = 'parent' WHERE id = 'limited'").run();
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(true);
    expect(isOnlyWaiting(db, 'r', NOW_S + 60)).toBe(false); // The limit has passed.
    card('r', 'busy', 'work', 'working');
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false);
  });

  it('a card about to run keeps the run worth waiting for, next to a rate limit', () => {
    run('advanced');
    card('advanced', 'limited', 'work', 'ready', NOW_S + 60);
    expect(isOnlyWaiting(db, 'advanced', NOW_S)).toBe(true);
    card('advanced', 'moved', 'next', 'waiting');
    expect(isOnlyWaiting(db, 'advanced', NOW_S)).toBe(false);

    run('joined');
    card('joined', 'limited', 'work', 'ready', NOW_S + 60);
    card('joined', 'parent', 'split', 'awaiting_children');
    card('joined', 'child', 'done', 'complete');
    db.getStateDb().query("UPDATE cards SET parent_id = 'parent' WHERE id = 'child'").run();
    expect(isOnlyWaiting(db, 'joined', NOW_S)).toBe(false);
  });

  it('a card waiting for a host lock counts as waiting, also while it retries, until it gets the lock', () => {
    const span = (runId: string, name: string, attributes: object) =>
      db.appendJournalSpan({ runId, cardId: 'c', station: 'work', attempt: 0, name: `work.${name}`, attributes: { host_lock: 'gpu', ...attributes } });
    run('r');
    card('r', 'c', 'work', 'ready');
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false);
    span('r', 'host-lock-wait', { since: NOW_S });
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(true);
    card('r', 'limited', 'work', 'ready', NOW_S + 60);
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(true);
    card('r', 'moved', 'next', 'waiting');
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false);
    db.getStateDb().query("DELETE FROM cards WHERE id = 'moved'").run();
    card('r', 'other', 'next', 'ready');
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false);
    db.getStateDb().query("DELETE FROM cards WHERE id = 'other'").run();
    span('r', 'host-lock', { waited_seconds: 5 });
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false);
  });

  it('a held card keeps the run worth waiting for, because an interrupted run with one is not resumed', () => {
    run('r');
    card('r', 'limited', 'work', 'ready', NOW_S + 60);
    card('r', 'held', 'work', 'held');
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false);
  });

  it('judges a subflow station by its latest child run', () => {
    run('r');
    card('r', 'c', 'nested', 'working');
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false);
    const [first, second] = [0, 1].map((attempt) => deriveSubflowRunId('r', 'nested', attempt)) as [string, string];
    run(first);
    card(first, 'c', 'work', 'ready', NOW_S + 60);
    card('r', 'later', 'work', 'waiting'); // The executor starts nothing until the child ends.
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(true);
    run(second);
    card(second, 'c', 'work', 'working');
    expect(isOnlyWaiting(db, 'r', NOW_S)).toBe(false);
  });

  it('lists each held slot with its flow and the stations at work', () => {
    db.acceptIngressEvent('e', NOW, { flowId: 'nightly', flowPath: '/flows/a.yaml', runId: 'r', substrateJson: '{}' });
    run('r');
    card('r', 'c1', 'write', 'working');
    card('r', 'c2', 'check', 'working');
    card('r', 'c3', 'later', 'waiting');
    const slots = createRunSlots();
    slots.tryAcquire('e', { runId: 'r' });
    slots.tryAcquire('old');
    expect(listLiveRuns(db, slots, NOW_S)).toEqual([
      { runId: 'r', flow: 'nightly', stations: ['check', 'write'], waiting: false },
      { runId: '(event old)', flow: 'unknown', stations: [], waiting: false },
    ]);
  });
});

it('counts a run whose state cannot be read as working', () => {
  const slots = createRunSlots();
  slots.tryAcquire('e', { runId: 'r' });
  const broken = { getStateDb: () => { throw new Error('disk I/O error'); } } as unknown as ConduitDB;
  expect(listLiveRuns(broken, slots, NOW_S)).toEqual([{ runId: 'r', flow: 'unknown', stations: [], waiting: false }]);
});

describe('drainRuns', () => {
  const live = (over: Partial<LiveRun> = {}): LiveRun => ({ runId: 'r', flow: 'f', stations: ['work'], waiting: false, ...over });
  /** A clock that moves only when the wait sleeps. */
  const drain = async (graceSeconds: number, liveRuns: (seconds: number) => LiveRun[], interruptAt = Infinity) => {
    let ms = 0;
    const lines: string[] = [];
    const second = Promise.withResolvers<void>();
    const outcome = await drainRuns({
      graceSeconds, interrupted: second.promise,
      liveRuns: () => liveRuns(ms / 1000),
      log: (line) => { lines.push(line); },
      now: () => ms,
      sleep: async (wait) => {
        ms += wait;
        if (ms / 1000 >= interruptAt) { second.resolve(); await Bun.sleep(0); }
      },
    });
    return { outcome, seconds: ms / 1000, lines };
  };

  it('returns at once with no live run', async () => {
    expect(await drain(60, () => [])).toEqual({ outcome: 'drained', seconds: 0, lines: [] });
  });

  it('waits for a run to exit, and logs it at the start and once a minute', async () => {
    const { outcome, seconds, lines } = await drain(3600, (at) => (at < 130 ? [live()] : []));
    expect({ outcome, seconds }).toEqual({ outcome: 'drained', seconds: 130 });
    expect(lines.filter((line) => line.includes('waiting up to'))).toEqual([
      'conduit listen: waiting up to 3600s for 1 live run(s):',
      'conduit listen: waiting up to 3540s for 1 live run(s):',
      'conduit listen: waiting up to 3480s for 1 live run(s):',
    ]);
    expect(lines[1]).toBe('conduit listen:   run r (flow f, station work)');
  });

  it('stops at the limit and lists the runs still going', async () => {
    const { outcome, seconds, lines } = await drain(10, () => [live(), live({ runId: 'limited', waiting: true })]);
    expect({ outcome, seconds }).toEqual({ outcome: 'timeout', seconds: 10 });
    // The rate-limited run was not waited for, but it is ended too.
    expect(lines.at(-3)).toContain('stopping 2 live run(s)');
    expect(lines.at(-2)).toContain('run r (flow f, station work)');
    expect(lines.at(-1)).toContain('run limited (flow f, station work)');
  });

  it('does not wait for a run that only waits on a rate limit, from the start or later', async () => {
    const atOnce = await drain(60, () => [live({ waiting: true })]);
    expect(atOnce).toMatchObject({ outcome: 'drained', seconds: 0 });
    expect(atOnce.lines[0]).toContain('not waiting for run r');
    expect(await drain(60, (at) => [live({ waiting: at >= 5 })])).toMatchObject({ outcome: 'drained', seconds: 5 });
  });

  it('ends the wait on the second signal', async () => {
    expect(await drain(60, () => [live()], 3)).toMatchObject({ outcome: 'interrupted', seconds: 3 });
  });
});

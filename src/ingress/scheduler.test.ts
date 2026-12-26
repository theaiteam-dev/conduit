/**
 * Schedule bindings served by the listener (issue #219): the real listener,
 * state DB and poll scripts, with a fake clock and a fake `conduit run`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, SCHEMA_VERSION, type ConduitDB } from '../persistence/db';
import type { FlowConfig } from '../types/kernel';
import { startListener, type Listener, type ListenerConfig, type ListenerDeps } from './listener';
import { createScheduler, type SchedulerDeps } from './scheduler';
import type { SpawnExit, SpawnFailedAlert, SpawnInvocation } from './spawn';

const at = (iso: string) => Date.parse(iso);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let dir: string;
let db: ConduitDB;
let clock: number;
let launches: Array<SpawnInvocation & { exit: (code: number) => void }>;
let alerts: SpawnFailedAlert[];
let timer: { wake: () => void; ms: number } | null;
let listeners: Listener[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-scheduler-'));
  db = openConduitDB({ stateDbPath: join(dir, 'state.sqlite'), journalDbPath: join(dir, 'journal.sqlite') });
  clock = at('2026-01-15T00:00Z');
  [launches, alerts, listeners, timer] = [[], [], [], null];
});
afterEach(() => {
  for (const listener of listeners) listener.shutdown.begin();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const daily = { type: 'schedule', cron: '30 7 * * *', timezone: 'America/New_York' }; // 12:30 UTC in winter
const polling = (args: string[] = ['items.json'], command = 'cat', extra: object = {}) => ({
  type: 'schedule', cron: '0 * * * *', timezone: 'UTC', poll: { command, args }, event_id: { from: 'json_path', path: '$.id' }, ...extra,
});
const webhook = {
  type: 'webhook', route: '/hook', auth: { type: 'hmac', secret_env: 'S' }, event_id: { from: 'json_path', path: '$.id' },
};

const boot = async (
  flows: Record<string, object>, config: Partial<ListenerConfig> = {}, deps: Partial<ListenerDeps> = {}, flow: Partial<FlowConfig> = {},
): Promise<Listener> => {
  const started = await startListener({
    db, redriveCap: 3, now: () => clock,
    alert: async (notice) => { alerts.push(notice); },
    verifyWebhookAuth: () => true, verifySlackAuth: () => true,
    loadFlow: (path) => ({
      ok: true,
      flow: { version: 1, stations: {}, project_root: dir, channels: { ingress: flows[path] }, ...flow } as unknown as FlowConfig,
    }),
    spawn: async (invocation) => {
      const exited = Promise.withResolvers<SpawnExit>();
      launches.push({ ...invocation, exit: (code) => exited.resolve({ code }) });
      return { ok: true, exited: exited.promise };
    },
    respawn: async ({ run_id }) => {
      const exited = Promise.withResolvers<SpawnExit>();
      launches.push({ flowPath: '', inputInline: '', runId: run_id!, exit: (code) => exited.resolve({ code }) });
      return { result: 'spawned', exited: exited.promise };
    },
    resumeSpawn: () => new Promise(() => {}),
    redriveSchedule: () => ({ cancel: () => {} }),
    scheduleTimer: (wake, ms) => {
      timer = { wake, ms };
      return { cancel: () => { timer = null; } };
    },
    ...deps,
  }, {
    allowlist: Object.fromEntries(Object.keys(flows).map((name) => [name, name])),
    globalAlertChannel: '#ops', secrets: { S: 's' }, ...config,
  });
  if (!started.ok) throw new Error(started.errors.map(({ code }) => code).join());
  listeners.push(started.listener);
  started.listener.redrive.start();
  return started.listener;
};

const waitFor = async (what: string, done: () => boolean): Promise<void> => {
  for (let i = 0; i < 1000; i++) {
    if (done()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
};
const advanceTo = (iso: string): void => {
  clock = at(iso);
  timer!.wake();
};
const schedule = (flow: string) => db.getStateDb().query('SELECT * FROM ingress_schedules WHERE flow_id = ?').get(flow) as Record<string, unknown>;
const events = () => (db.getStateDb().query('SELECT event_id FROM ingress_events ORDER BY rowid').all() as Array<{ event_id: string }>).map((e) => e.event_id);
const log = () => db.getIngressLog({}).map((row) => row.outcome).toSorted();
const setItems = (...items: unknown[]) => writeFileSync(join(dir, 'items.json'), JSON.stringify(items));
const ids = (...names: string[]) => names.map((id) => ({ id }));
const inputs = () => launches.map(({ inputInline }) => (JSON.parse(inputInline) as { body: { id?: string } }).body.id);

/** Ask for the next poll and wait until its result is saved. */
const nextPoll = async (flow: string): Promise<void> => {
  const before = schedule(flow)?.last_poll_at;
  clock += HOUR;
  timer!.wake();
  await waitFor(`the poll of ${flow}`, () => schedule(flow)?.last_poll_at !== before);
  await Bun.sleep(5);
};

/** What the engine leaves behind for a run, in place of the fake `conduit run`. */
const engineRun = (runId: string, row: Record<string, unknown>, cards: Array<[lane: string, status: string, id?: string]>) => {
  db.insertRun({ run_id: runId, flow: 'f', input_fingerprint: 'fp', status: 'halted', ...row } as Parameters<ConduitDB['insertRun']>[0]);
  for (const [lane, status, id = lane] of cards) {
    db.insertCard({ run_id: runId, id, parent_id: null, lane, status: status as 'ready', attempt: 0, wave: 0, owned_paths: [], rework_count: 0 });
  }
};

it('a v18 database gains the table', () => {
  db.getStateDb().exec('DROP TABLE ingress_schedules; PRAGMA user_version = 18');
  const upgraded = openConduitDB({ stateDbPath: join(dir, 'state.sqlite'), journalDbPath: join(dir, 'journal.sqlite') });
  expect(upgraded.getStateDb().query('SELECT * FROM ingress_schedules').all()).toEqual([]);
  expect(upgraded.getStateDb().query('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
  upgraded.close();
});

it('goes on waking when the schedule of one flow throws', () => {
  const flow = (flowId: string, next: () => number) => ({
    flowId, flowPath: '', flow: {} as FlowConfig, projectRoot: dir,
    binding: { type: 'schedule' as const, schedule: { cron: '', timezone: '', next, latest: () => null } },
  });
  const wakes: number[] = [];
  const scheduler = createScheduler({
    db, now: () => clock, timer: (_wake: () => void, ms: number) => { wakes.push(ms); return { cancel: () => {} }; },
  } as unknown as SchedulerDeps, [
    flow('bad', () => { throw new Error('no time'); }), flow('odd', () => NaN), flow('good', () => clock + 5000),
  ]);
  scheduler.start();
  expect(wakes).toEqual([5000]);
});

describe('set times', () => {
  it('starts one run at its due time, with the time in its input', async () => {
    await boot({ digest: daily });
    expect(launches).toEqual([]);
    advanceTo('2026-01-15T12:29:59.999Z');
    expect(launches).toEqual([]);
    expect(timer!.ms).toBe(1);
    advanceTo('2026-01-15T12:30Z');
    expect(events()).toEqual(['schedule:digest:2026-01-15T12:30:00Z']);
    expect(JSON.parse(launches[0]!.inputInline)).toMatchObject({
      event_id: 'schedule:digest:2026-01-15T12:30:00Z', body: { scheduled_for: '2026-01-15T12:30:00Z' },
    });
    timer!.wake();
    expect(launches).toHaveLength(1);
  });

  it('projects the substrate, and sleeps no longer than a minute', async () => {
    await boot({ digest: { ...daily, substrate: { day: '$.body.scheduled_for' } } });
    expect(timer!.ms).toBe(60_000);
    advanceTo('2026-01-15T12:30:20Z');
    expect(JSON.parse(launches[0]!.inputInline)).toEqual({ day: '2026-01-15T12:30:00Z' });
  });

  it('runs once for the latest of several missed times, and not at all for a time before the flow was known', async () => {
    const first = await boot({ digest: daily });
    first.shutdown.begin();
    clock += 3 * DAY + 13 * HOUR;
    await boot({ digest: daily });
    expect(events()).toEqual(['schedule:digest:2026-01-18T12:30:00Z']);
    await boot({ digest: daily, other: daily });
    expect(events()).toEqual(['schedule:digest:2026-01-18T12:30:00Z']);
    expect(schedule('other').last_due_at).toBe(clock);
  });

  it.each([{ cron: '0 6 * * *' }, { timezone: 'Europe/Berlin' }])('forgets missed times when the schedule changes: %j', async (change) => {
    (await boot({ digest: daily })).shutdown.begin();
    clock += 2 * DAY;
    await boot({ digest: { ...daily, ...change } });
    expect(events()).toEqual([]);
    expect(schedule('digest')).toMatchObject({ last_due_at: clock, ...change });
  });

  it('does not run a due time twice when the listener died before saving it', async () => {
    (await boot({ digest: daily })).shutdown.begin();
    db.acceptIngressEvent('schedule:digest:2026-01-15T12:30:00Z', clock, { flowId: 'digest', flowPath: 'digest', runId: 'r', substrateJson: '{}' });
    db.markIngressSpawned('schedule:digest:2026-01-15T12:30:00Z');
    clock += 13 * HOUR;
    await boot({ digest: daily });
    expect(launches).toEqual([]);
    expect(schedule('digest').last_due_at).toBe(at('2026-01-15T12:30Z'));
  });

  it('waits as an accepted event when every slot is busy, and starts when one frees', async () => {
    const listener = await boot({ digest: daily, hook: webhook }, { maxConcurrentRuns: 1 });
    await listener.handleWebhook({ route: '/hook', headers: {}, rawBody: '{"id":"w"}' });
    advanceTo('2026-01-15T12:30Z');
    const id = 'schedule:digest:2026-01-15T12:30:00Z';
    expect(db.getIngressEvent(id)?.spawn_state).toBe('accepted');
    expect(launches).toHaveLength(1);
    // The next time comes while the first is still queued.
    advanceTo('2026-01-16T12:30Z');
    expect(log()).toEqual(['accepted', 'queued', 'skipped_overlap']);
    launches[0]!.exit(0);
    await waitFor('the queued run', () => launches.length === 2);
    expect(db.getIngressEvent(id)?.spawn_state).toBe('spawned');
  });

  it('skips and logs a due time while the previous run is live, then runs the next one', async () => {
    await boot({ digest: daily });
    advanceTo('2026-01-15T12:30Z');
    advanceTo('2026-01-16T12:30Z');
    expect(launches).toHaveLength(1);
    expect(db.getIngressLog({ outcome: 'skipped_overlap' })).toMatchObject([
      { source: 'digest', eventId: 'schedule:digest:2026-01-16T12:30:00Z', reason: expect.stringContaining('is still running') },
    ]);
    launches[0]!.exit(0);
    await Bun.sleep(5);
    advanceTo('2026-01-17T12:30Z');
    expect(events()).toEqual(['schedule:digest:2026-01-15T12:30:00Z', 'schedule:digest:2026-01-17T12:30:00Z']);
  });

  const DEAD = { holder_pid: 2147483647, lease_acquired_at: 1 };
  it.each<[string, boolean, Record<string, unknown>, Array<[string, string]>, number]>([
    ['parked', true, { outcome: 'parked' }, [['a', 'ready']], 1],
    ['interrupted, and due to be resumed', true, { status: 'running', ...DEAD }, [['a', 'working']], 1],
    ['interrupted, and no longer resumed', false, { status: 'running', resume_stopped: 1, ...DEAD }, [['a', 'working']], 1],
    ['halted on a budget', false, { outcome: 'halted' }, [['a', 'ready']], 1],
    ['held', false, { outcome: 'held' }, [['a', 'held']], 1],
    ['complete', false, { status: 'done', outcome: 'complete' }, [['done', 'complete']], 1],
    ['a failed launch with attempts left', true, {}, [], 1],
    ['a failed launch without attempts left', false, {}, [], 3],
  ])('judges a previous run that is %s', async (_, blocks, row, cards, attempts) => {
    // The listener that ran it is gone, so only the state DB can say.
    await boot({ digest: daily }, {}, { resumeSpawn: undefined, respawn: async () => 'transient_failure' });
    advanceTo('2026-01-15T12:30Z');
    launches[0]!.exit(1);
    await Bun.sleep(5);
    const { runId } = launches[0]!;
    const { resume_stopped: stopped = 0, holder_pid: pid = null, ...run } = row;
    engineRun(runId, run, cards);
    db.getStateDb().query('UPDATE runs SET resume_stopped = ?, holder_pid = ? WHERE run_id = ?').run(stopped as number, pid as number, runId);
    db.getStateDb().query("UPDATE ingress_events SET spawn_state = 'spawned', spawn_attempts = ?").run(attempts);
    advanceTo('2026-01-16T12:30Z');
    expect(launches).toHaveLength(blocks ? 1 : 2);
    expect(log().includes('skipped_overlap')).toBe(blocks);
  });

  it('starts nothing after shutdown.begin(), and the next listener catches up', async () => {
    const listener = await boot({ digest: daily });
    const { wake } = timer!;
    listener.shutdown.begin();
    expect(timer).toBeNull();
    clock = at('2026-01-15T12:30Z');
    await boot({ digest: daily });
    expect(launches).toHaveLength(1);
    expect(wake).toBeFunction();
  });

  it('goes on after redrive.stop() and start(), but not after shutdown.begin()', async () => {
    const listener = await boot({ digest: daily });
    listener.redrive.stop();
    expect(timer).toBeNull();
    listener.redrive.start();
    advanceTo('2026-01-15T12:30Z');
    await waitFor('the launch', () => launches.length === 1);

    listener.shutdown.begin();
    listener.redrive.start();
    expect(timer).toBeNull();
  });

  it('sees the previous run of a flow whatever its name', async () => {
    await boot({ '\u{1F600}': daily });
    advanceTo('2026-01-15T12:30Z');
    await waitFor('the launch', () => launches.length === 1);
    advanceTo('2026-01-16T12:30Z');
    expect(log()).toContain('skipped_overlap');
    expect(events()).toHaveLength(1);
  });

  it('starts nothing from --validate', async () => {
    (await boot({ digest: daily })).shutdown.begin();
    clock += 2 * DAY;
    const listener = await startListener({
      db, redriveCap: 3, now: () => clock, alert: async () => {}, verifyWebhookAuth: () => true, verifySlackAuth: () => true,
      loadFlow: () => ({ ok: true, flow: { channels: { ingress: polling(['x'], 'touch') }, project_root: dir } as unknown as FlowConfig }),
      spawn: async () => { throw new Error('launched'); }, respawn: async () => { throw new Error('launched'); },
    }, { allowlist: { digest: 'digest' }, globalAlertChannel: '#ops', validateOnly: true, maxConcurrentRuns: 1 });
    expect(listener).toMatchObject({ ok: true, listener: { needsHttp: false, schedules: [{ flow: 'digest', poll: true }] } });
    expect(events()).toEqual([]);
    expect(existsSync(join(dir, 'x'))).toBe(false);
  });
});

describe('polls', () => {
  const one = { maxConcurrentRuns: 1 };

  it('polls when the listener starts, and an empty poll leaves no event, run or log row', async () => {
    setItems();
    await boot({ work: polling() }, one);
    await waitFor('the first poll', () => schedule('work') !== null);
    expect(schedule('work')).toMatchObject({ last_poll_outcome: 'ok', last_poll_items: 0, poll_failing: 0, last_due_at: null });
    expect([events(), log(), launches, alerts]).toEqual([[], [], [], []]);
  });

  it('with one slot, runs the first item, saves none of the rest, and polls again when the slot frees', async () => {
    setItems(...ids('A', 'B', 'C'));
    await boot({ work: polling() }, one);
    await waitFor('A', () => launches.length === 1);
    expect(events()).toEqual(['schedule:work:A']);
    await Bun.sleep(20);
    expect(launches).toHaveLength(1);
    setItems(...ids('D', 'B', 'C'));
    launches[0]!.exit(0);
    await waitFor('D', () => launches.length === 2);
    expect(inputs()).toEqual(['A', 'D']);
    expect(events()).toEqual(['schedule:work:A', 'schedule:work:D']);
    launches[1]!.exit(0);
    await waitFor('B', () => launches.length === 3);
    expect(inputs()).toEqual(['A', 'D', 'B']);
  });

  it('does not start the script while every slot is busy, and polls as soon as one frees', async () => {
    setItems();
    // Each poll leaves a line, and prints the items.
    writeFileSync(join(dir, 'poll.sh'), 'echo x >>polls; cat items.json\n');
    const polls = () => (existsSync(join(dir, 'polls')) ? readFileSync(join(dir, 'polls'), 'utf8').length / 2 : 0);
    const listener = await boot({ work: polling(['poll.sh'], 'sh'), hook: webhook }, one);
    await waitFor('the first poll', () => schedule('work') !== null);
    await listener.handleWebhook({ route: '/hook', headers: {}, rawBody: '{"id":"w"}' });
    setItems(...ids('A'));
    clock += HOUR;
    timer!.wake();
    await Bun.sleep(30);
    expect(polls()).toBe(1);
    launches[0]!.exit(0);
    await waitFor('A', () => launches.length === 2);
    expect(polls()).toBe(2);
    expect(inputs()).toEqual(['w', 'A']);
  });

  it('leaves an item unsaved when a webhook takes the last slot during the poll', async () => {
    setItems(...ids('A'));
    writeFileSync(join(dir, 'slow.sh'), 'touch started; while [ ! -e go ]; do sleep 0.01; done; cat items.json\n');
    const listener = await boot({ work: polling(['slow.sh'], 'sh'), hook: webhook }, one);
    await waitFor('the script', () => existsSync(join(dir, 'started')));
    await listener.handleWebhook({ route: '/hook', headers: {}, rawBody: '{"id":"w"}' });
    writeFileSync(join(dir, 'go'), '');
    await waitFor('the poll', () => schedule('work') !== null);
    expect(events()).toEqual(['w']);
    launches[0]!.exit(0);
    await waitFor('A', () => launches.length === 2);
    expect(events()).toEqual(['w', 'schedule:work:A']);
  });

  it('gives a freed slot to saved work before a poll, and to the longest-waiting flow first', async () => {
    writeFileSync(join(dir, 'first.json'), JSON.stringify(ids('1', '2')));
    writeFileSync(join(dir, 'second.json'), JSON.stringify(ids('1')));
    const listener = await boot({ first: polling(['first.json']), second: polling(['second.json']), hook: webhook }, one);
    await waitFor('the first item', () => launches.length === 1);
    clock += 1000;
    await listener.handleWebhook({ route: '/hook', headers: {}, rawBody: '{"id":"w"}' });
    for (let i = 0; i < 3; i++) {
      launches[i]!.exit(0);
      await waitFor(`launch ${i + 2}`, () => launches.length === i + 2);
      clock += 1000;
    }
    // `second` has waited since the start. `first` joined the queue again after its first item.
    expect(events()).toEqual(['schedule:first:1', 'w', 'schedule:second:1', 'schedule:first:2']);
  });

  it('runs an item once, across polls and a restart', async () => {
    setItems(...ids('A'));
    const first = await boot({ work: polling() }, { maxConcurrentRuns: 5 });
    await waitFor('A', () => launches.length === 1);
    await nextPoll('work');
    first.shutdown.begin();
    await boot({ work: polling() }, { maxConcurrentRuns: 5 });
    await nextPoll('work');
    expect(launches).toHaveLength(1);
    expect(log()).toEqual(['accepted']);
  });

  it('keeps ids of two flows apart, and takes numbers and content hashes', async () => {
    setItems({ id: 7, title: 'x' });
    await boot({ a: polling(), b: polling(), c: polling(undefined, undefined, { event_id: { from: 'content_hash' } }) }, { maxConcurrentRuns: 9 });
    await waitFor('three runs', () => launches.length === 3);
    expect(events().toSorted()).toEqual(['schedule:a:7', 'schedule:b:7', expect.stringMatching(/^schedule:c:[0-9a-f]{64}$/)]);
  });

  it('polls again after redrive.stop() and start()', async () => {
    setItems();
    const listener = await boot({ work: polling() }, one);
    await waitFor('the first poll', () => schedule('work') !== null);
    listener.redrive.stop();
    setItems(...ids('A'));
    listener.redrive.start();
    await waitFor('the run', () => launches.length === 1);
  });

  it('keeps ids apart when a flow name contains a colon', async () => {
    writeFileSync(join(dir, 'other.json'), JSON.stringify(ids('c')));
    setItems(...ids('b:c'));
    await boot({ a: polling(), 'a:b': polling(['other.json']) }, { maxConcurrentRuns: 5 });
    await waitFor('both runs', () => launches.length === 2);
    expect(events().toSorted()).toEqual(['schedule:a%3Ab:c', 'schedule:a:b:c']);
  });

  it('skips items without a usable id or key, and logs each kind once per poll', async () => {
    setItems({}, { id: '' }, { id: { a: 1 } }, { id: 'x'.repeat(513) }, { id: 'K' }, { id: 'A', repo: 'r' });
    await boot({ work: polling(undefined, undefined, { run_key: [{ json_path: '$.repo' }] }) }, { maxConcurrentRuns: 5 });
    await waitFor('A', () => launches.length === 1);
    await Bun.sleep(5);
    expect(events()).toEqual(['schedule:work:A']);
    expect(db.getIngressLog({ outcome: 'rejected_malformed' })).toMatchObject([{ source: 'work', reason: expect.stringContaining('skipped 4 poll item(s)') }]);
    expect(db.getIngressLog({ outcome: 'rejected_run_key' })).toMatchObject([{ reason: expect.stringContaining('item 4') }]);
  });

  it('leaves a keyed item alone while its run is in flight, and starts the next pass on a later poll', async () => {
    setItems({ id: '1', repo: 'r' }, { id: '2', repo: 'r' }, { id: '3', repo: 's' });
    await boot({ work: polling(undefined, undefined, { run_key: [{ json_path: '$.repo' }], max_passes: 2 }) }, { maxConcurrentRuns: 5 });
    await waitFor('both subjects', () => launches.length === 2);
    await nextPoll('work');
    expect(events()).toEqual(['schedule:work:1', 'schedule:work:3']);

    // The first pass ends. Its run is complete, so it takes another.
    const { runId } = launches[0]!;
    engineRun(runId, { status: 'done', outcome: 'complete' }, [['done', 'complete', `entry-${runId}`]]);
    launches[0]!.exit(0);
    await Bun.sleep(5);
    await nextPoll('work');
    expect(events()).toEqual(['schedule:work:1', 'schedule:work:3', 'schedule:work:2']);
    expect(launches[2]).toMatchObject({ runId, appendPass: true, passEvents: ['schedule:work:2'] });
    expect(db.getKeyedRun(runId)).toMatchObject({ max_passes: 2 });
  });

  it.each([
    ['parked', { outcome: 'parked' }, 'ready'],
    ['held', { outcome: 'held' }, 'held'],
  ])('leaves a keyed item unsaved while its run is %s', async (_, row, status) => {
    setItems({ id: '1', repo: 'r' });
    await boot({ work: polling(undefined, undefined, { run_key: [{ json_path: '$.repo' }] }) }, { maxConcurrentRuns: 5 });
    await waitFor('the first pass', () => launches.length === 1);
    engineRun(launches[0]!.runId, row, [['a', status]]);
    launches[0]!.exit(0);
    await Bun.sleep(5);
    setItems({ id: '2', repo: 'r' });
    await nextPoll('work');
    expect(events()).toEqual(['schedule:work:1']);
    expect(launches).toHaveLength(1);
  });

  it('stops after a failed launch, which the sweep retries up to the cap', async () => {
    setItems(...ids('A', 'B'));
    let respawns = 0;
    await boot({ work: polling() }, { maxConcurrentRuns: 5 }, {
      spawn: async () => ({ ok: false, error: 'no binary' }),
      respawn: async () => { respawns++; return 'transient_failure'; },
    });
    await waitFor('the retries', () => respawns === 2);
    await Bun.sleep(20);
    expect(events()).toEqual(['schedule:work:A']);
    expect(respawns).toBe(2);
  });

  it('gives the script the settings and the flow project root', async () => {
    writeFileSync(join(dir, 'env.sh'), 'printf \'[{"id":"%s"}]\' "$CONDUIT_SETTING_DEPTH"\n');
    await boot({ work: polling(['env.sh'], 'sh') }, one, {}, {
      settings: [{ name: 'depth', value: 'deep', source: 'manifest' }],
    } as unknown as Partial<FlowConfig>);
    await waitFor('the item', () => launches.length === 1);
    expect(inputs()).toEqual(['deep']);
  });

  it('kills a running script on shutdown and ignores what it printed', async () => {
    writeFileSync(join(dir, 'hang.sh'), 'echo $$ >pid; echo \'[{"id":"A"}]\'; exec sleep 60\n');
    const listener = await boot({ work: polling(['hang.sh'], 'sh') }, one);
    await waitFor('the script', () => existsSync(join(dir, 'pid')) && readFileSync(join(dir, 'pid'), 'utf8') !== '');
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    listener.shutdown.begin();
    await waitFor('the script to die', () => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    });
    await Bun.sleep(10);
    expect([events(), log(), alerts, schedule('work')]).toEqual([[], [], [], null as never]);
  });

  it('drops a due time that comes during a poll', async () => {
    writeFileSync(join(dir, 'slow.sh'), 'echo x >>polls; while [ ! -e go ]; do sleep 0.01; done; echo "[]"\n');
    await boot({ work: polling(['slow.sh'], 'sh') }, { maxConcurrentRuns: 5 });
    await waitFor('the script', () => existsSync(join(dir, 'polls')));
    clock += HOUR;
    timer!.wake();
    writeFileSync(join(dir, 'go'), '');
    await waitFor('the poll', () => schedule('work') !== null);
    await Bun.sleep(30);
    expect(readFileSync(join(dir, 'polls'), 'utf8')).toBe('x\n');
  });

  it.each<[string, string, string]>([
    ['exits non-zero', 'echo "[{\\"id\\":\\"A\\"}]"; echo bad token >&2; exit 3', 'exited with code 3: bad token'],
    ['prints no JSON', 'echo hello', 'did not print a JSON array to stdout'],
    ['prints an object', 'echo "{}"', 'did not print a JSON array of objects'],
    ['prints a list of strings', 'echo "[\\"A\\"]"', 'did not print a JSON array of objects'],
    ['prints over 1 MiB', 'yes', 'more than 1 MiB'],
    ['takes too long', 'exec sleep 60', 'took longer than 1 seconds'],
  ])('starts nothing and alerts once when the script %s, and once more when it works again', async (_, script, reason) => {
    writeFileSync(join(dir, 'poll.sh'), `${script}\n`);
    const flows = { work: polling([], 'sh', { poll: { command: 'sh', args: ['poll.sh'], timeout_seconds: 1 } }) };
    const first = await boot(flows, one);
    await waitFor('the first poll', () => schedule('work') !== null);
    await nextPoll('work');
    // The failing state is in the state DB, so a restart does not alert again.
    first.shutdown.begin();
    await boot(flows, one);
    await nextPoll('work');
    expect(events()).toEqual([]);
    expect(schedule('work')).toMatchObject({ last_poll_outcome: 'failed', last_poll_items: null, poll_failing: 1 });
    expect(new Set(log())).toEqual(new Set(['poll_failed']));
    expect(log().length).toBeGreaterThanOrEqual(3);
    expect(alerts).toEqual([{ flowId: 'work', channel: '#ops', eventId: 'schedule:work:poll', reason: expect.stringContaining(reason) }]);

    writeFileSync(join(dir, 'poll.sh'), 'echo "[]"\n');
    await nextPoll('work');
    await nextPoll('work');
    expect(alerts.slice(1)).toEqual([expect.objectContaining({ reason: 'the poll works again' })]);
  }, 20_000);

  it('fails the poll, not the listener, when the script cannot start', async () => {
    await boot({ work: polling([], 'no-such-command-219') }, one);
    await waitFor('the poll', () => schedule('work') !== null);
    expect(alerts).toMatchObject([{ reason: expect.stringContaining('the script could not run') }]);
  });

  it('needs a run limit, and quarantines only the poll flow without one', async () => {
    await expect(boot({ work: polling() })).rejects.toThrow('POLL_NEEDS_RUN_LIMIT');
    const listener = await boot({ work: polling(), digest: daily }, { quarantine: true });
    expect(listener.quarantined).toMatchObject({ work: [{ code: 'POLL_NEEDS_RUN_LIMIT' }] });
    expect(listener.schedules.map(({ flow }) => flow)).toEqual(['digest']);
    advanceTo('2026-01-15T12:30Z');
    expect(launches).toHaveLength(1);
  });
});

/**
 * Issue #9: two runs in one state database with the same card id, station and
 * attempt each have their own effect. Real loader and executor, for every kind
 * of effectful station.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitIntent, ensureCheckpointSchema, getIntentStatus, readCheckpoint, writeCheckpoint, writePendingIntent } from '../checkpoint/checkpoint';
import { loadFlow } from '../flow/load';
import { DEFAULT_RUN_ID, openConduitDB, type ConduitDB } from '../persistence/db';
import type { FlowConfig, StationOutput } from '../types/kernel';
import type { ModelAdapter } from '../worker/adapter';
import { createHarnessRegistry, type HarnessAdapter } from '../worker/harness-adapter';
import { runExecutor } from './executor';

const KINDS = ['deterministic', 'transform', 'harness'] as const;
type Kind = (typeof KINDS)[number];
const CARD = 'part-1';
const KEY = `1:${CARD}:act:0`;

let dir: string;
let db: ConduitDB;
let errors: string[];
let effects: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-outbox-runs-'));
  effects = join(dir, 'effects.log');
  errors = [];
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  ensureCheckpointSchema(db.getStateDb());
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const act = () => writeFileSync(effects, 'x\n', { flag: 'a' });
const count = () => (existsSync(effects) ? readFileSync(effects, 'utf8').split('\n').length - 1 : 0);

const model: ModelAdapter = {
  async call() {
    act();
    return { text: '{"summary":"done"}', inputTokens: 1, outputTokens: 1, costUsd: 0 };
  },
};
const harness: HarnessAdapter = {
  name: 'fake', reportsUsage: true, canRestrictTools: true,
  probeBinary: async () => ({ present: true }),
  async invoke() {
    act();
    writeFileSync(join(dir, 'result.json'), '{"summary":"done"}');
    return { outputs: [], usage: { tokens: 1, cost: 0 } };
  },
};
const harnessRegistry = createHarnessRegistry([harness]);

function load(stations: string, ...programs: string[]): FlowConfig {
  writeFileSync(join(dir, 'prompt.md'), 'Do it');
  writeFileSync(join(dir, 'input.json'), '{}');
  writeFileSync(join(dir, 'act.sh'), `#!/bin/sh\necho x >> '${effects}'\n`);
  chmodSync(join(dir, 'act.sh'), 0o755);
  writeFileSync(join(dir, 'flow.yaml'), `flow: two-runs
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: ${JSON.stringify([`${dir}/act.sh`, ...programs])} } }
stations:
${stations}`);
  const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return loaded.flow;
}

const WORKER: Record<Kind, string> = {
  deterministic: '    worker: { kind: deterministic, command: "DIR/act.sh" }\n    inputs: []\n    outputs: []',
  transform: `    worker: { kind: transform, model: m, prompt_file: prompt.md, prompt_version: "1", output_schema: { fields: [{ name: summary, type: string, required: true }] } }
    inputs: [input.json]
    outputs: [result.json]`,
  harness: `    worker: { kind: harness, harness: fake, model: m, tools: [Write], prompt_file: prompt.md, prompt_version: "1", output_schema: { fields: [{ name: summary, type: string, required: true }] } }
    inputs: [input.json]
    outputs: [result.json]`,
};
const effectful = (kind: Kind): FlowConfig =>
  load(`  - id: act\n    effectful: true\n    next: done\n${WORKER[kind].replace('DIR', dir)}\n`);

const seed = (runId: string, lane = 'act') => db.insertCard({
  run_id: runId, id: CARD, parent_id: null, lane, status: 'ready', attempt: 0, wave: 0, owned_paths: ['result.json', 'effects.log'], rework_count: 0,
});
/** As a resume finds a card whose driver died before the card moved on. */
const putBack = (runId: string) =>
  db.getStateDb().query("UPDATE cards SET lane = 'act', status = 'ready' WHERE run_id = ?").run(runId);
const drive = (flow: FlowConfig, runId: string) => runExecutor({
  db, flow, runId, projectRoot: dir, now: () => 1000, adapter: model, harnessRegistry,
  io: { out: () => {}, err: (line) => errors.push(line) },
});
const status = (runId: string) => db.getCard(runId, CARD)?.status;
const intents = () => db.getStateDb().query('SELECT run_id, idempotency_key FROM outbox ORDER BY run_id').all();

describe.each([...KINDS])('two runs with the same card at an effectful %s station', (kind) => {
  it.each([['one', 'two'], [DEFAULT_RUN_ID, 'two'], ['one', DEFAULT_RUN_ID]])('%s and %s each act once, and a resume repeats neither', async (first, second) => {
    const flow = effectful(kind);
    seed(first);
    seed(second);
    await drive(flow, first);
    expect(count()).toBe(1);
    await drive(flow, second);
    expect(count()).toBe(2);
    expect([status(first), status(second)]).toEqual(['complete', 'complete']);
    expect(intents()).toEqual([first, second].sort().map((run_id) => ({ run_id, idempotency_key: KEY })));

    for (const run of [first, second]) {
      putBack(run);
      await drive(flow, run);
      expect(status(run)).toBe('complete');
    }
    expect(count()).toBe(2);
    expect(errors).toEqual([]);
  });

  it('a pending intent holds only its own run', async () => {
    const flow = effectful(kind);
    seed('one');
    seed('two');
    writePendingIntent(db.getStateDb(), { run: 'one', flow: '1', card: CARD, station: 'act', attempt: 0, idempotencyKey: KEY, intent: {} });
    await drive(flow, 'two');
    expect(status('two')).toBe('complete');
    expect(getIntentStatus(db.getStateDb(), KEY, 'one')).toBe('pending');
    await drive(flow, 'one');
    expect(status('one')).toBe('held');
    expect(count()).toBe(1);
  });

  it('an effect of another run is not taken for this one, and does not end it', async () => {
    const flow = effectful(kind);
    seed('two');
    writePendingIntent(db.getStateDb(), { run: 'one', flow: '1', card: CARD, station: 'act', attempt: 0, idempotencyKey: KEY, intent: {} });
    commitIntent(db.getStateDb(), KEY, 'one');
    await drive(flow, 'two');
    expect([status('two'), count()]).toEqual(['complete', 1]);
  });
});

describe.each([...KINDS])('a note of the v21 upgrade at an effectful %s station', (kind) => {
  it('holds the card of its run, names the key, and sends nothing', async () => {
    const flow = effectful(kind);
    seed('one');
    seed('two');
    db.getStateDb().query('INSERT INTO outbox_unresolved (run_id, idempotency_key) VALUES (?, ?)').run('two', KEY);
    await drive(flow, 'two');
    expect([status('two'), count(), intents()]).toEqual(['held', 0, []]);
    const { cause } = db.getStateDb().query("SELECT stop_cause_json AS cause FROM cards WHERE run_id = 'two'").get() as { cause: string };
    expect(JSON.parse(cause)).toMatchObject({
      code: 'effect_unresolved', detail: { idempotency_key: KEY },
      message: expect.stringContaining('without saying which'),
    });
    await drive(flow, 'one');
    expect([status('one'), count()]).toEqual(['complete', 1]);
  });
});

it('a failed command in one run leaves the intent of the other as it was', async () => {
  const flow = effectful('transform');
  seed('two');
  writePendingIntent(db.getStateDb(), { run: 'one', flow: '1', card: CARD, station: 'act', attempt: 0, idempotencyKey: KEY, intent: {} });
  const refusing: ModelAdapter = { call: () => Promise.reject(Object.assign(new Error('no such model'), { retryable: false })) };
  await runExecutor({ db, flow, runId: 'two', projectRoot: dir, now: () => 1000, adapter: refusing, io: { out: () => {}, err: () => {} } }).catch(() => {});
  expect(getIntentStatus(db.getStateDb(), KEY, 'one')).toBe('pending');
});

it.each([['one', 'two'], ['two', DEFAULT_RUN_ID], [DEFAULT_RUN_ID, 'one']])('a changed stamp in %s drops its own later checkpoint, and not that of %s', async (changed, other) => {
  const transform = (id: string, input: string, output: string, next: string) =>
    `  - id: ${id}\n    next: ${next}\n${WORKER.transform.replace('[input.json]', `[${input}]`).replace('[result.json]', `[${output}]`)}\n`;
  const flow = load(transform('act', 'input.json', 'mid.json', 'hold') + transform('later', 'mid.json', 'end.json', 'done'));
  const state = db.getStateDb();
  const output: StationOutput<unknown> = { payload: { summary: 'old' }, findings_hash: 'h', return_to: null, usage: { tokens: 0, cost: 0 } };
  const key = (run: string, station: string) => ({ run, flow: '1', card: CARD, station, attempt: 0 });
  for (const run of [changed, other]) {
    writeCheckpoint(state, key(run, 'act'), { stamp: 'old', output });
    writeCheckpoint(state, key(run, 'later'), { stamp: 'old', output });
  }
  seed(changed);
  await drive(flow, changed);
  expect(readCheckpoint(state, key(changed, 'later'))).toBeNull();
  expect(readCheckpoint(state, key(other, 'later'))?.stamp).toBe('old');
  expect(readCheckpoint(state, key(other, 'act'))?.stamp).toBe('old');
});

// The upgrade reads a card's lane on this basis (src/persistence/outbox-owners.ts).
it('a card comes to a station once per attempt, through rework, skip_when, fan-out and fan-in', async () => {
  writeFileSync(join(dir, 'review.md'), 'Review');
  writeFileSync(join(dir, 'plan.sh'), `#!/bin/sh\nmkdir -p kid && echo '{"children":[{"id":"kid","depends_on":[],"owned_paths":["${dir}/kid"]}]}' > plan.json\n`);
  chmodSync(join(dir, 'plan.sh'), 0o755);
  const step = (id: string, next: string, more = '') => `  - id: ${id}\n    next: ${next}\n    worker: { kind: deterministic, command: "${dir}/act.sh" }\n    inputs: []\n    outputs: []\n${more}`;
  const flow = load([
    step('first', 'gated'),
    `  - id: gated\n    next: skipped\n${WORKER.transform}\n    check: { critic: { model: critic, prompt_file: review.md }, on_reject: first, rework_cap: 3 }\n`,
    step('skipped', 'plan', '    skip_when: { source: output, station: gated, field: summary, equals: done }\n'),
    step('plan', 'merge', '    fan_out: 2\n    child_entry: child\n    child_terminal: done\n    resume_at: merge\n').replace('act.sh', 'plan.sh').replace('outputs: []', 'outputs: [plan.json]'),
    step('child', 'done'),
    step('merge', 'done', '    fan_in: { policy: all }\n'),
  ].join('')
  , `${dir}/plan.sh`);
  const state = db.getStateDb();
  state.exec(`CREATE TABLE visits (card TEXT, lane TEXT, attempt INTEGER);
    CREATE TRIGGER moved AFTER UPDATE OF lane ON cards WHEN OLD.lane <> NEW.lane
    BEGIN INSERT INTO visits VALUES (NEW.id, NEW.lane, NEW.attempt); END`);
  seed('one', 'first');
  let reviews = 0;
  const critic: ModelAdapter = {
    async call(request) {
      if (request.model !== 'critic') return model.call(request);
      reviews++;
      const verdict = reviews < 3 ? { verdict: 'reject', findings: [{ note: `problem ${reviews}` }] } : { verdict: 'pass', findings: [] };
      return { text: JSON.stringify(verdict), inputTokens: 1, outputTokens: 1, costUsd: 0 };
    },
  };
  await runExecutor({ db, flow, runId: 'one', projectRoot: dir, now: () => 1000, adapter: critic, io: { out: () => {}, err: (line) => errors.push(line) } });
  const visits = state.query('SELECT card, lane, attempt FROM visits ORDER BY rowid').values().map((v) => v.join(' '));
  expect(visits).toEqual([
    'part-1 gated 0', 'part-1 first 1', 'part-1 gated 1', 'part-1 first 2', 'part-1 gated 2',
    'part-1 skipped 2', 'part-1 plan 2', 'kid child 0', 'kid done 0', 'part-1 merge 2', 'part-1 done 2',
  ]);
  expect(new Set(visits).size).toBe(visits.length);
  expect(errors).toEqual([]);
});

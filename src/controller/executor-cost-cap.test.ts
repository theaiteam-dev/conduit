/**
 * Issue #236: `budgets.run.max_cost_usd`, through the real loader and runExecutor.
 *
 * Each case bills a call past the cap and leaves another card ready. The
 * assertions read the stop cause and which calls ran, so they see the
 * accumulator. A test that read the journal would pass with the cost never
 * counted.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureCheckpointSchema } from '../checkpoint/checkpoint';
import type { RunEngineArgs } from '../cli/main';
import { loadFlow } from '../flow/load';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import type { ModelAdapter } from '../worker/adapter';
import { createHarnessRegistry, type HarnessAdapter, type KnownUsage } from '../worker/harness-adapter';
import { runExecutor, type SubflowInvocation, type SubflowOutcome } from './executor';

const RUN = 'r';
const WARNING = 'warning: a model call reported no cost';
const savedCwd = process.cwd();

let dir: string;
let db: ConduitDB;
let lines: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-cost-cap-'));
  process.chdir(dir);
  mkdirSync(join(dir, 'prompts'));
  writeFileSync(join(dir, 'prompts', 'p.md'), 'Work from {{in.json}}');
  writeFileSync(join(dir, 'in.json'), '{"a":1}');
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  ensureCheckpointSchema(db.getStateDb());
  lines = [];
});

afterEach(() => {
  db.close();
  process.chdir(savedCwd);
  rmSync(dir, { recursive: true, force: true });
});

const COMMON = `
      prompt_file: prompts/p.md
      prompt_version: "1"
      output_schema: { fields: [{ name: idea, type: string, required: true }] }`;
const station = (id: string, worker: string, next: string, rest = '') => `
  - id: ${id}
    worker:
      ${worker}
    inputs: [in.json]
    outputs: [${id}.json]
    next: ${next}${rest}`;
const transform = (id: string, next: string, rest = '') => station(id, `kind: transform\n      model: m${COMMON}`, next, rest);
const harness = (id: string, next: string, rest = '') =>
  station(id, `kind: harness\n      harness: maker\n      tools: [Read, Write]${COMMON}`, next, rest);
const gate = (critic: string, back: string) => `
    check:
      kind: gate
      critic: { role: critic, prompt_file: prompts/p.md, prompt_version: "1", ${critic} }
      on_reject: ${back}
      rework_cap: 1`;

interface Drive {
  stations: string;
  /** `max_cost_usd`. Null sets none. */
  cap: number | null;
  cards?: number;
  attempts?: number;
  adapters?: HarnessAdapter[];
  over?: Partial<RunEngineArgs>;
}

async function drive({ stations, cap, cards = 2, attempts = 1, adapters = [], over = {} }: Drive) {
  writeFileSync(join(dir, 'flow.yaml'), `
flow: cost-cap
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 10, max_tokens: 1000000${cap === null ? '' : `, max_cost_usd: ${cap}`} }
  per_card: { max_execution_attempts: ${attempts} }
  liveness: { no_progress_minutes: 3 }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: ["true"] } }
stations:${stations}
`);
  const registry = createHarnessRegistry(adapters);
  const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry: registry });
  if (!loaded.ok) throw new Error(`fixture flow invalid: ${JSON.stringify(loaded.errors)}`);
  for (let n = 1; n <= cards; n++) {
    db.insertCard({
      run_id: RUN, id: `c${n}`, parent_id: null, lane: 's1', status: 'ready', attempt: 0, wave: 0,
      owned_paths: ['in.json', 's1.json', 's2.json'], rework_count: 0,
    });
  }
  let clock = 1000;
  return runExecutor({
    db, flow: loaded.flow, projectRoot: dir, runId: RUN, harnessRegistry: registry,
    io: { out: (l) => lines.push(l), err: (l) => lines.push(l) },
    now: () => clock, sleep: async (ms: number) => void (clock += Math.max(1, Math.ceil(ms / 1000))),
    adapter: model([]).adapter,
    ...over,
  });
}

/** A model whose nth call reports the nth cost, the last one again once they run out. */
function model(costs: (number | null)[], text = '{"idea":"x"}') {
  let calls = 0;
  const adapter: ModelAdapter = {
    call: async () => {
      if (costs.length === 0) throw new Error('no model call expected');
      return { text, inputTokens: 1, outputTokens: 1, costUsd: costs[Math.min(calls++, costs.length - 1)]! };
    },
  };
  return { adapter, calls: () => calls };
}

/** A harness that writes `file` and reports `usage`, or throws `code` carrying it. */
function agent(name: string, usage: KnownUsage | 'unknown', { file = 's1.json', body = '{"idea":"x"}', code = '' } = {}) {
  let calls = 0;
  const adapter: HarnessAdapter = {
    name, reportsUsage: true, canRestrictTools: true,
    probeBinary: async () => ({ present: true }),
    invoke: async () => {
      calls++;
      if (code !== '') throw Object.assign(new Error('failed'), { code, ...(usage !== 'unknown' && { usage }) });
      writeFileSync(join(dir, file), body);
      return { outputs: [], usage: usage === 'unknown' ? { unknown: true } : usage };
    },
  };
  return { adapter, calls: () => calls };
}

const spent = (limit: number, used: number) => ({ code: 'budget_exceeded', detail: { budget: 'cost', limit, used: expect.closeTo(used, 9) } });
const VERDICT = '{"verdict":"pass","findings":[]}';

describe('every billed call the token budget counts reaches the cap', () => {
  it('a transform call, with the limit and the spend in the message', async () => {
    const m = model([0.6]);
    const stop = await drive({ stations: transform('s1', 'done'), cap: 1, cards: 3, over: { adapter: m.adapter } });
    // The second call is over the cap and finishes. The third never starts.
    expect(stop).toMatchObject(spent(1, 1.2));
    expect(m.calls()).toBe(2);
    expect(lines.filter((l) => l.startsWith('andon:'))).toEqual(['andon: run halted — cost budget exceeded ($1.20 spent, limit $1.00)']);
  });

  it('a transform gate critic', async () => {
    const m = model([0.1, 0.6], VERDICT.replace('{', '{"idea":"x",'));
    const stop = await drive({ stations: transform('s1', 'done', gate('model: c', 's1')), cap: 0.5, over: { adapter: m.adapter } });
    expect(stop).toMatchObject(spent(0.5, 0.7));
    expect(m.calls()).toBe(2);
  });

  it('a harness maker', async () => {
    const maker = agent('maker', { tokens: 10, cost: 0.6 });
    const stop = await drive({ stations: harness('s1', 'done'), cap: 0.5, adapters: [maker.adapter] });
    expect(stop).toMatchObject(spent(0.5, 0.6));
    expect(maker.calls()).toBe(1);
  });

  it('a harness gate critic', async () => {
    const maker = agent('maker', { tokens: 10, cost: 0.1 });
    const critic = agent('critic', { tokens: 10, cost: 0.6 }, { file: 'verdict.json', body: VERDICT });
    const stop = await drive({
      stations: harness('s1', 'done', gate('harness: critic, tools: [Read, Write]', 's1')), cap: 0.5, adapters: [maker.adapter, critic.adapter],
    });
    expect(stop).toMatchObject(spent(0.5, 0.7));
    expect([maker.calls(), critic.calls()]).toEqual([1, 1]);
  });

  it('a failed attempt that reported its usage', async () => {
    const maker = agent('maker', { tokens: 10, cost: 0.6 }, { code: 'harness-nonzero-exit' });
    const stop = await drive({ stations: harness('s1', 'done'), cap: 0.5, adapters: [maker.adapter] });
    expect(stop).toMatchObject(spent(0.5, 0.6));
    expect(maker.calls()).toBe(1);
  });

  it('a call the provider rate-limited after billing it', async () => {
    const maker = agent('maker', { tokens: 10, cost: 0.6 }, { code: 'harness-rate-limited' });
    const stop = await drive({ stations: harness('s1', 'done'), cap: 0.5, adapters: [maker.adapter] });
    expect(stop).toMatchObject(spent(0.5, 0.6));
    expect(maker.calls()).toBe(1);
  });
});

describe('a subflow child', () => {
  const CHILD = `
flow: child
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: ["true"] } }
stations:
  - { id: work, worker: { kind: deterministic, command: "true" }, inputs: [in.json], outputs: [s1.json], next: done }
`;
  const call = (id: string, next: string) => station(id, 'kind: subflow\n      flow: ./child.yaml', next);

  async function drives(cap: number, outcomes: SubflowOutcome[], over: Partial<RunEngineArgs> = {}) {
    writeFileSync(join(dir, 'child.yaml'), CHILD);
    for (const id of ['s1', 's2']) writeFileSync(join(dir, `${id}.json`), '{}');
    const given: SubflowInvocation[] = [];
    const stop = await drive({
      stations: call('s1', 's2') + call('s2', 'done'), cap, cards: 1,
      over: { runSubflow: async (invocation) => outcomes[given.push(invocation) - 1]!, ...over },
    });
    return { stop, given };
  }

  it('halts its parent when what it reports passes the cap', async () => {
    const { stop, given } = await drives(0.5, [{ outcome: 'done', tokens: 10, costUsd: 0.6 }]);
    expect(stop).toMatchObject(spent(0.5, 0.6));
    expect(given).toHaveLength(1);
  });

  it('gets what is left of the cap', async () => {
    const { stop, given } = await drives(1, [{ outcome: 'done', tokens: 10, costUsd: 0.25 }, { outcome: 'done', tokens: 10, costUsd: 0.25 }]);
    expect(stop).toBeNull();
    expect(given.map((i) => i.budgetMaxCostUsd)).toEqual([1, 0.75]);
  });

  it('the caller’s own ceiling applies when it is lower than the flow’s', async () => {
    const { stop, given } = await drives(5, [{ outcome: 'done', tokens: 10, costUsd: 0.6 }], { budgetMaxCostUsd: 0.5 });
    expect(given[0]!.budgetMaxCostUsd).toBe(0.5);
    expect(stop).toMatchObject(spent(0.5, 0.6));
  });

  it('counts only what a resume had not already deducted', async () => {
    const report = { outcome: 'done', tokens: 10, costUsd: 0.9 } as const;
    expect((await drives(0.5, [{ ...report, deductedCostUsd: 0.7 }, { outcome: 'done', tokens: 1, costUsd: 0 }])).stop).toBeNull();
  });

  it('warns when one of its calls reported no cost', async () => {
    const ok = { outcome: 'done', tokens: 10, costUsd: 0.1 } as const;
    await drives(1, [{ ...ok, callsWithoutCost: 2 }, ok]);
    expect(lines.filter((l) => l.startsWith(WARNING))).toHaveLength(1);
  });
});

describe('a call with no reported cost', () => {
  it('does not stop the run, and is warned about once', async () => {
    const m = model([null, null, 0.1]);
    expect(await drive({ stations: transform('s1', 'done'), cap: 1, cards: 3, over: { adapter: m.adapter } })).toBeNull();
    expect(m.calls()).toBe(3);
    expect(lines.filter((l) => l.startsWith(WARNING))).toEqual([
      'warning: a model call reported no cost, so budgets.run.max_cost_usd may be missing some spend. ' +
        '`conduit run status` shows how many calls had no figure',
    ]);
  });

  it('says nothing when the run has no cost cap', async () => {
    await drive({ stations: transform('s1', 'done'), cap: null, over: { adapter: model([null]).adapter } });
    expect(lines.filter((l) => l.startsWith(WARNING))).toEqual([]);
  });

  const maker = agent.bind(null, 'maker');
  const cases: [string, () => HarnessAdapter[], string?][] = [
    ['a harness call with no usage', () => [maker('unknown').adapter]],
    ['a harness call with tokens and no cost', () => [maker({ tokens: 5, cost: null }).adapter]],
    ['a failed harness call with no usage', () => [maker('unknown', { code: 'harness-nonzero-exit' }).adapter]],
    ['a rate-limited harness call with no usage', () => [maker('unknown', { code: 'harness-rate-limited' }).adapter]],
    ['a harness critic with no usage', () => [
      maker({ tokens: 5, cost: 0 }).adapter, agent('critic', 'unknown', { file: 'verdict.json', body: VERDICT }).adapter,
    ], gate('harness: critic, tools: [Read, Write]', 's1')],
  ];
  it.each(cases)('is noticed for %s', async (_, adapters, rest = '') => {
    await drive({ stations: harness('s1', 'done', rest), cap: 1, cards: 1, adapters: adapters() });
    expect(lines.filter((l) => l.startsWith(WARNING))).toHaveLength(1);
  });

  it('the token budget still stops a run whose calls report none', async () => {
    const m = model([null]);
    const stop = await drive({ stations: transform('s1', 'done'), cap: 1, cards: 3, over: { adapter: m.adapter, budgetMaxTokens: 3 } });
    expect(stop).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'tokens' } });
    expect(m.calls()).toBe(2);
  });
});

it('ten calls at $0.10 reach a $1 cap', async () => {
  const m = model([0.1]);
  expect(await drive({ stations: transform('s1', 'done'), cap: 1, cards: 11, over: { adapter: m.adapter } })).toMatchObject(spent(1, 1));
  expect(m.calls()).toBe(10);
});

it('at concurrency 2, one overlapped call past the cap stops all new dispatch', async () => {
  const m = model([0.6, 0]);
  const stop = await drive({
    stations: transform('s1', 's2', '\n    wip: 4') + transform('s2', 'done'), cap: 0.5, cards: 4, over: { adapter: m.adapter, concurrency: 2 },
  });
  expect(stop).toMatchObject(spent(0.5, 0.6));
  expect(m.calls()).toBe(2);
});

it('with a worker pool, a transform past the cap leaves a ready pooled station unclaimed', async () => {
  const m = model([0.6]);
  const spawned: string[] = [];
  const stop = await drive({
    stations: transform('s1', 's2') + `
  - { id: s2, worker: { kind: deterministic, command: "true" }, next: done }`,
    cap: 0.5, cards: 1,
    over: { adapter: m.adapter, concurrency: 2, spawn: ({ cardId }) => { spawned.push(cardId); return { pid: 9000, send: () => {} }; } },
  });
  expect(stop).toMatchObject(spent(0.5, 0.6));
  expect(spawned).toEqual([]);
});

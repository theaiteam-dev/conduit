/**
 * Issue #234: `worker.fallback` on a harness station, through the real
 * executor and loader with a scripted adapter. The budget tests read the
 * executor's own accumulators through the cause it stops with, never only the
 * journal.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunEngineArgs } from '../cli/main';
import { ensureCheckpointSchema } from '../checkpoint/checkpoint';
import { loadFlow } from '../flow/load';
import { DEFAULT_RUN_ID, openConduitDB, type ConduitDB } from '../persistence/db';
import { buildRunStatus } from '../run/run-json';
import { cardStop, type CardStopCode, type CardStopCause } from '../run/stop-cause';
import type { ModelAdapter } from '../worker/adapter';
import { createHarnessRegistry, type HarnessAdapter, type HarnessInvocation } from '../worker/harness-adapter';
import { HARNESS_GATE_HOLD_CODE } from '../worker/harness-gate';
import { runExecutor } from './executor';
import { fallbackCovers } from './harness-fallback';

const FALLBACK = '{\n  "summary": "none"\n}\n';
const USAGE = { tokens: 10, cost: 0.01 };

type Attempt = (call: HarnessInvocation) => void;

let dir: string;
let db: ConduitDB;
let errors: string[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-fallback-')));
  mkdirSync(join(dir, 'own'));
  mkdirSync(join(dir, 'fallbacks'));
  writeFileSync(join(dir, 'fallbacks', 'result.json'), FALLBACK);
  writeFileSync(join(dir, 'coder.md'), 'TASK: {{task.json}}');
  writeFileSync(join(dir, 'task.json'), '{"task":"build"}');
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  ensureCheckpointSchema(db.getStateDb());
  errors = [];
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const out = () => join(dir, 'own', 'result.json');
const fails = (code: string | undefined, extra: Record<string, unknown> = {}): Attempt => () => {
  throw Object.assign(new Error(`fake: ${code ?? 'untagged'}`), code !== undefined ? { code } : {}, { usage: USAGE }, extra);
};
const crash = fails('harness-nonzero-exit', { exitCode: 1 });
const writes = (text: string): Attempt => () => writeFileSync(out(), text);
const nothing: Attempt = () => {};

/** Each call runs the next attempt; the last one repeats. */
function scripted(attempts: Attempt[], over: Partial<HarnessAdapter> = {}): { adapter: HarnessAdapter; calls: () => number } {
  let made = 0;
  const adapter: HarnessAdapter = {
    name: 'fake-harness', reportsUsage: true, canRestrictTools: true,
    async probeBinary() { return { present: true }; },
    async invoke(call) {
      const attempt = attempts[Math.min(made++, attempts.length - 1)]!;
      attempt(call);
      return { outputs: [], usage: USAGE };
    },
    ...over,
  };
  return { adapter, calls: () => made };
}

interface FlowOptions {
  after?: number;
  max?: number;
  maxTokens?: number;
  maxCost?: number;
  wallClockMinutes?: number;
  perWave?: string;
  worker?: string;
  stations?: string;
}

function writeFlow(options: FlowOptions = {}): void {
  writeFileSync(join(dir, 'flow.yaml'), `
flow: fallback
flow_version: 1
budgets:
  run: { wall_clock_minutes: ${options.wallClockMinutes ?? 10}, max_tokens: ${options.maxTokens ?? 100000}${options.maxCost === undefined ? '' : `, max_cost_usd: ${options.maxCost}`} }
  per_card: { max_execution_attempts: ${options.max ?? 3} }
${options.perWave ?? ''}
security: { bash: { allow: [cp] } }
terminal_lanes: [done, scrap, hold]
stations:
  - id: coder
    worker:
      kind: harness
      harness: fake-harness
      model: m
      prompt_file: coder.md
      prompt_version: "1"
      tools: [Read, Write]
${options.worker ?? ''}
      fallback: { file: fallbacks/result.json, after_attempts: ${options.after ?? 2} }
      output_schema:
        fields: [{ name: summary, type: string, required: true }]
    inputs: [task.json]
    outputs: [own/result.json]
    next: reader
  - id: reader
    worker: { kind: deterministic, command: cp, args: [own/result.json, seen.json] }
    inputs: [own/result.json]
    outputs: [seen.json]
    next: ${options.stations === undefined ? 'done' : 'check'}
${options.stations ?? ''}
`);
}

function seed(over: { id?: string; parent_id?: string | null } = {}): void {
  db.insertCard({
    run_id: DEFAULT_RUN_ID, id: 'entry', parent_id: null, lane: 'coder', status: 'ready', attempt: 0, wave: 0,
    owned_paths: ['own'], rework_count: 0, ...over,
  });
}

const noModel: ModelAdapter = { async call() { throw new Error('no model call expected'); } };

async function run(adapter: HarnessAdapter, over: Partial<RunEngineArgs> = {}) {
  const harnessRegistry = createHarnessRegistry([adapter]);
  const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return await runExecutor({
    db, flow: loaded.flow, now: () => 1000, adapter: noModel, harnessRegistry, projectRoot: dir, sleep: async () => {},
    io: { out: () => {}, err: (line: string) => { errors.push(line); } }, ...over,
  } as RunEngineArgs);
}

const card = (id = 'entry') => db.getCard(DEFAULT_RUN_ID, id)!;
const fallbacks = () => buildRunStatus(db, DEFAULT_RUN_ID, 1000).fallbacks;
const cardCause = () => JSON.parse(
  (db.getStateDb().prepare("SELECT stop_cause_json AS j FROM cards WHERE id = 'entry'").get() as { j: string | null }).j ?? 'null',
) as CardStopCause | null;
const spans = (name: string) => db.getJournalSpansForRun(DEFAULT_RUN_ID).filter((s) => s.name === name);

/** The card went on with the fallback, and the next station read exactly the file's bytes. */
function expectFallback(attempts: number, code: CardStopCode): void {
  expect(card()).toMatchObject({ lane: 'done', status: 'complete' });
  expect(readFileSync(join(dir, 'seen.json'), 'utf8')).toBe(FALLBACK);
  expect(fallbacks()).toMatchObject([{ card_id: 'entry', station: 'coder', cause: { code, detail: { attempts } } }]);
  expect(spans('coder.fallback')).toHaveLength(1);
}

function expectNoFallback(): void {
  expect(fallbacks()).toEqual([]);
  expect(spans('coder.fallback')).toEqual([]);
  expect(existsSync(join(dir, 'seen.json'))).toBe(false);
}

describe('which failures a fallback covers', () => {
  it.each<[string, Attempt, CardStopCode]>([
    ['nonzero exit', crash, 'nonzero_exit'],
    ['timeout', fails('harness-timeout'), 'timeout'],
    ['idle timeout', fails('harness-idle-timeout'), 'timeout'],
    ['no usable result', fails('harness-bad-result'), 'invoke_failed'],
    ['a refused structured result', fails('harness-invalid-structured-output'), 'invoke_failed'],
    ['output missing', nothing, 'output_missing'],
    ['output not JSON', writes('half a fi'), 'output_invalid'],
    ['output against the schema', writes('{"other":1}'), 'output_invalid'],
  ])('%s: used after after_attempts, with the attempts left over not spent', async (_label, attempt, code) => {
    writeFlow({ after: 2, max: 4 });
    seed();
    const { adapter, calls } = scripted([attempt]);
    expect(await run(adapter)).toBeNull();
    expect(calls()).toBe(2);
    expectFallback(2, code);
  });

  it('is not used when an attempt succeeds first', async () => {
    writeFlow({ after: 3 });
    seed();
    const { adapter, calls } = scripted([crash, nothing, writes('{"summary":"real"}')]);
    await run(adapter);
    expect(calls()).toBe(3);
    expect(card().lane).toBe('done');
    expect(readFileSync(join(dir, 'seen.json'), 'utf8')).toBe('{"summary":"real"}');
    expect(fallbacks()).toEqual([]);
  });

  it('gives a cause that is not on the list no fallback', () => {
    // Every code there is. A new one makes this fail to compile until someone decides.
    const covered: Record<CardStopCode, boolean> = {
      timeout: true, nonzero_exit: true, output_missing: true, output_invalid: true,
      invoke_failed: false, model_unsupported: false, integrity_violation: false, service_binding_exposed: false, flow_routed: false,
      rework_cap: false, no_progress: false, critic_failed: false, no_selection: false, awaiting_human: false, hold_timed_out: false,
      tool_gate_hold: false, rate_limit_not_clearing: false, effect_unresolved: false, delivery_failed: false, setup_failed: false,
      fan_out_rejected: false, fan_in_failed: false, subflow_failed: false, wave_budget: false, worker_spawn_failed: false,
      host_lock_timeout: false, kernel_error: false,
    };
    for (const [code, expected] of Object.entries(covered)) {
      expect([code, fallbackCovers(cardStop(code as CardStopCode, { adapter_code: null } as never, 'm'))]).toEqual([code, expected]);
    }
  });
});

describe('what a fallback does not cover', () => {
  // The adapter could not start the agent, or saw something it must not pass on.
  it.each([undefined, 'ENOENT', 'harness-launch-failed', 'harness-run-as-failed', 'harness-tools-unexpressible',
    'harness-service-binding-exposed', 'harness-service-cleanup-failed', 'harness-structured-output-denied', 'a-code-added-later'])(
    'adapter error %p: the card is scrapped after every attempt, as without a fallback', async (code) => {
      writeFlow({ after: 1, max: 3 });
      seed();
      const { adapter, calls } = scripted([fails(code)]);
      await run(adapter);
      expect(calls()).toBe(3);
      expect(card().lane).toBe('scrap');
      expect(cardCause()).toMatchObject({ code: 'invoke_failed', detail: { attempts: 3 } });
      expectNoFallback();
    });

  it('one uncovered failure in the visit is enough, whatever the others were', async () => {
    writeFlow({ after: 1, max: 3 });
    seed();
    const { adapter, calls } = scripted([fails('harness-service-binding-exposed'), crash]);
    await run(adapter);
    expect(calls()).toBe(3);
    expect(cardCause()).toMatchObject({ code: 'nonzero_exit' });
    expectNoFallback();
  });

  it('a tool gate hold holds the card, also after failures', async () => {
    writeFlow({ after: 2 });
    seed();
    const { adapter, calls } = scripted([crash, fails(HARNESS_GATE_HOLD_CODE)]);
    await run(adapter);
    expect(calls()).toBe(2);
    expect(cardCause()).toMatchObject({ code: 'tool_gate_hold' });
    expectNoFallback();
  });

  const escape = (then: Attempt): Attempt => (call) => {
    writeFileSync(join(dir, 'stray.txt'), 'outside');
    then(call);
  };
  it.each<[string, Attempt]>([
    ['returns', nothing],
    ['crashes', crash],
    ['times out', fails('harness-timeout')],
    ['is rate limited', fails('harness-rate-limited', { resetAtMs: 2_000_000 })],
  ])('a write outside the owned paths by a call that %s holds the card', async (_label, end) => {
    writeFlow({ after: 1 });
    seed();
    const { adapter, calls } = scripted([escape(end)]);
    await run(adapter);
    expect(calls()).toBe(1);
    expect(cardCause()).toMatchObject({ code: 'integrity_violation' });
    const span = db.getJournalSpansForRun(DEFAULT_RUN_ID, 'entry').find((s) => s.name === 'coder.harness');
    expect(span?.attributes['outcome']).toStartWith('integrity_violation');
    expect(card().status).toBe('held');
    expectNoFallback();
  });

  it('a station that cannot start as configured is held before any call', async () => {
    writeFlow({ after: 1, worker: '      run_as: no-such-login-here' });
    seed();
    const { adapter, calls } = scripted([crash], { canRunAs: true });
    await run(adapter);
    expect(calls()).toBe(0);
    expect(cardCause()).toMatchObject({ code: 'setup_failed', detail: { what: 'login' } });
    expectNoFallback();
  });

  it('a missing named agent holds the card before any call', async () => {
    writeFlow({ after: 1, worker: '      agent: team:gone' });
    seed();
    let present = true;
    const { adapter, calls } = scripted([crash], {
      resolveAgentDefinition: () => present
        ? { ok: true, path: '/x', sha256: 'a' }
        : { ok: false, error: 'gone' },
    } as Partial<HarnessAdapter>);
    const harnessRegistry = createHarnessRegistry([adapter]);
    const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry });
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    present = false;
    await runExecutor({
      db, flow: loaded.flow, now: () => 1000, adapter: noModel, harnessRegistry, projectRoot: dir, sleep: async () => {},
      io: { out: () => {}, err: () => {} },
    } as RunEngineArgs);
    expect(calls()).toBe(0);
    expect(cardCause()).toMatchObject({ code: 'setup_failed', detail: { what: 'agent' } });
    expectNoFallback();
  });

  it('a rate limit waits and spends no attempt, and the failures before it still count', async () => {
    writeFlow({ after: 2 });
    seed();
    let clock = 1000;
    const limited = fails('harness-rate-limited', { resetAtMs: Date.now() + 1000 });
    const { adapter, calls } = scripted([crash, limited, limited, crash]);
    const stop = await run(adapter, { now: () => clock, sleep: async (ms: number) => { clock += Math.max(1, Math.ceil(ms / 1000)); } });
    expect(stop).toBeNull();
    // One failure, two waits, and one more failure: not two fresh ones after a wait.
    expect(calls()).toBe(4);
    expectFallback(2, 'nonzero_exit');
  });
});

describe('budgets', () => {
  it.each<[string, FlowOptions, Record<string, unknown>]>([
    ['tokens', { maxTokens: 15 }, { budget: 'tokens', limit: 15, used: 20 }],
    ['cost', { maxCost: 0.015 }, { budget: 'cost', limit: 0.015, used: 0.02 }],
  ])('failed attempts that reach the %s budget stop the run, not the fallback', async (_label, options, detail) => {
    writeFlow({ after: 2, ...options });
    seed();
    const { adapter, calls } = scripted([crash]);
    expect(await run(adapter)).toMatchObject({ code: 'budget_exceeded', detail });
    expect(calls()).toBe(2);
    expect(card()).toMatchObject({ lane: 'coder', status: 'ready' });
    expectNoFallback();

    // With a larger budget the run goes on from the journaled count, without another call.
    writeFlow({ after: 2 });
    expect(await run(adapter)).toBeNull();
    expect(calls()).toBe(2);
    expectFallback(2, 'nonzero_exit');
  });

  it('counts the failed attempts of a run that goes on', async () => {
    // 20 for the two failures is under the limit. A third call would be over it.
    writeFlow({ after: 2, maxTokens: 25 });
    seed();
    seed({ id: 'second' });
    const { adapter } = scripted([crash]);
    expect(await run(adapter)).toMatchObject({ code: 'budget_exceeded', detail: { used: 40 } });
    expect(card()).toMatchObject({ lane: 'done' });
    expect(card('second')).toMatchObject({ lane: 'coder' });
    expect(fallbacks().map((f) => f.card_id)).toEqual(['entry']);
  });

  it('wall clock spent by the attempts stops the run', async () => {
    writeFlow({ after: 2, wallClockMinutes: 1 });
    seed();
    let clock = 1000;
    const slow: Attempt = (call) => { clock += 40; crash(call); };
    const { adapter, calls } = scripted([slow]);
    expect(await run(adapter, { now: () => clock })).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'wall_clock' } });
    expect(calls()).toBe(2);
    expectNoFallback();
  });

  it('a wave budget scraps the subtree', async () => {
    writeFlow({ after: 2, perWave: '  per_wave: { max_tokens: 15 }' });
    seed({ parent_id: 'parent' });
    const { adapter, calls } = scripted([crash]);
    await run(adapter);
    expect(calls()).toBe(2);
    expect(cardCause()).toMatchObject({ code: 'wave_budget', detail: { budget: 'tokens', used: 20 } });
    expectNoFallback();
  });
});

describe('visits', () => {
  it('a station reached again after a rework gets its full number of attempts', async () => {
    writeFileSync(join(dir, 'check.md'), 'CHECK {{seen.json}}');
    writeFileSync(join(dir, 'judge.md'), 'JUDGE {{seen.json}}');
    writeFlow({
      after: 2, max: 4,
      stations: `
  - id: check
    worker:
      kind: transform
      model: m
      prompt_file: check.md
      prompt_version: "1"
      output_schema: { fields: [{ name: ok, type: boolean, required: true }] }
    inputs: [seen.json]
    outputs: [checked.json]
    check:
      kind: gate
      class: quality
      on_reject: coder
      rework_cap: 2
      critic: { role: judge, model: m, prompt_file: judge.md, prompt_version: "1" }
    next: done
`,
    });
    seed();
    let verdicts = 0;
    const model: ModelAdapter = {
      async call(request) {
        const text = JSON.stringify(request).includes('JUDGE')
          ? JSON.stringify(verdicts++ === 0 ? { verdict: 'reject', findings: ['again'] } : { verdict: 'pass', findings: [] })
          : '{"ok":true}';
        return { text, model: 'm', inputTokens: 1, outputTokens: 1, cost: 0 } as never;
      },
    };
    const { adapter, calls } = scripted([crash]);
    await run(adapter, { adapter: model });
    // Two on the first visit, then two more, not zero, on the second.
    expect([calls(), card().lane, card().attempt]).toEqual([4, 'done', 1]);
    expect(fallbacks().map((f) => [f.attempt, f.cause.detail.attempts])).toEqual([[0, 2], [1, 2]]);
  });
});

describe('the write', () => {
  it('replaces what a failed attempt left, a link included, and leaves no temp file', async () => {
    writeFlow({ after: 1 });
    seed();
    writeFileSync(join(dir, 'own', 'target.json'), '{"summary":"target"}');
    const { adapter } = scripted([(call) => { symlinkSync(join(dir, 'own', 'target.json'), out()); crash(call); }]);
    await run(adapter);
    expectFallback(1, 'nonzero_exit');
    expect(lstatSync(out()).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, 'own', 'target.json'), 'utf8')).toBe('{"summary":"target"}');
    expect(readdirSync(join(dir, 'own')).sort()).toEqual(['result.json', 'target.json']);
    expect(lstatSync(out()).mode & 0o777).toBe(0o666 & ~process.umask());
  });

  it('does not write outside the owned paths', async () => {
    writeFlow({ after: 1 });
    db.insertCard({
      run_id: DEFAULT_RUN_ID, id: 'entry', parent_id: null, lane: 'coder', status: 'ready', attempt: 0, wave: 0,
      owned_paths: ['elsewhere'], rework_count: 0,
    });
    const { adapter } = scripted([crash]);
    await run(adapter);
    expect(cardCause()).toMatchObject({ code: 'setup_failed', detail: { what: 'fallback' } });
    expect(existsSync(out())).toBe(false);
    expectNoFallback();
  });

  it('writes a card-scoped output into the card\'s own folder', async () => {
    writeFlow({ after: 1 });
    const text = readFileSync(join(dir, 'flow.yaml'), 'utf8')
      .replace('outputs: [own/result.json]\n', 'outputs: [result.json]\n    output_scope: owned_dir\n')
      .replace('inputs: [own/result.json]', 'inputs: []');
    writeFileSync(join(dir, 'flow.yaml'), text);
    seed();
    await run(scripted([crash]).adapter);
    expectFallback(1, 'nonzero_exit');
  });
});

describe('fan-out children', () => {
  it('each child counts its own attempts, and the parent goes on with every child done', async () => {
    writeFileSync(join(dir, 'plan.md'), 'Plan.');
    writeFileSync(join(dir, 'coder.md'), 'child {{seed.json}}');
    for (const c of ['a', 'b']) mkdirSync(join(dir, 'kids', c), { recursive: true });
    writeFileSync(join(dir, 'flow.yaml'), `
flow: fallback-fan-out
flow_version: 1
budgets: { per_card: { max_execution_attempts: 3 } }
security: { bash: { allow: [cp] } }
terminal_lanes: [done, scrap, hold]
stations:
  - id: plan
    worker:
      kind: transform
      model: m
      prompt_file: plan.md
      prompt_version: "1"
      output_schema: { fields: [{ name: children, type: array, items: object, required: true }] }
    outputs: [children.json]
    fan_out: 2
    child_entry: coder
    child_terminal: done
    resume_at: join
    next: join
  - id: coder
    worker:
      kind: harness
      harness: fake-harness
      model: m
      prompt_file: coder.md
      prompt_version: "1"
      tools: [Read, Write]
      fallback: { file: fallbacks/result.json, after_attempts: 2 }
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    inputs: [seed.json]
    outputs: [result.json]
    output_scope: owned_dir
    next: done
  - id: join
    worker: { kind: deterministic, command: cp, args: [kids/a/result.json, seen.json] }
    fan_in: { policy: all }
    next: done
`);
    db.insertCard({
      run_id: DEFAULT_RUN_ID, id: 'entry', parent_id: null, lane: 'plan', status: 'ready', attempt: 0, wave: 0,
      owned_paths: ['children.json'], rework_count: 0,
    });
    const children = ['a', 'b'].map((c) => ({ id: c, owned_paths: [`kids/${c}`], depends_on: [], seed: { who: `child-${c}` } }));
    const adapter: ModelAdapter = { async call() { return { text: JSON.stringify({ children }), inputTokens: 1, outputTokens: 1, costUsd: 0 }; } };
    const calls: string[] = [];
    const harness = scripted([(call) => {
      const who = /child-[ab]/.exec(call.prompt)![0];
      calls.push(who);
      // b crashes once and then works; a never works.
      if (who === 'child-b' && calls.filter((c) => c === who).length === 2) writeFileSync(join(dir, 'kids', 'b', 'result.json'), '{"summary":"b"}');
      else crash(call);
    }]);
    expect(await run(harness.adapter, { adapter })).toBeNull();
    expect([...calls].sort()).toEqual(['child-a', 'child-a', 'child-b', 'child-b']);
    expect(card().lane).toBe('done');
    expect(fallbacks().map((f) => f.card_id)).toEqual([expect.stringMatching(/a$/)]);
    expect(readFileSync(join(dir, 'seen.json'), 'utf8')).toBe(FALLBACK);
    expect(readFileSync(join(dir, 'kids', 'b', 'result.json'), 'utf8')).toBe('{"summary":"b"}');
  });
});

describe('the file', () => {
  it('that changed since the load and no longer passes holds the card before any call', async () => {
    writeFlow({ after: 1 });
    seed();
    const { adapter, calls } = scripted([crash]);
    const harnessRegistry = createHarnessRegistry([adapter]);
    const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry });
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    writeFileSync(join(dir, 'fallbacks', 'result.json'), '{"summary":1}');
    await runExecutor({
      db, flow: loaded.flow, now: () => 1000, adapter: noModel, harnessRegistry, projectRoot: dir, sleep: async () => {},
      io: { out: () => {}, err: () => {} },
    } as RunEngineArgs);
    expect(calls()).toBe(0);
    expect(cardCause()).toMatchObject({ code: 'setup_failed', detail: { what: 'fallback' } });
  });

  it('is part of the binding stamp, and a station without one keeps its stamp', async () => {
    const stampOf = async (edit: () => void): Promise<string> => {
      db.close();
      db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
      ensureCheckpointSchema(db.getStateDb());
      writeFlow({ after: 1 });
      edit();
      seed();
      await run(scripted([writes('{"summary":"real"}')]).adapter);
      return spans('coder.harness')[0]!.bindingStamp!;
    };
    const first = await stampOf(() => {});
    expect(await stampOf(() => {})).toBe(first);
    expect(await stampOf(() => writeFileSync(join(dir, 'fallbacks', 'result.json'), '{"summary":"edited"}'))).not.toBe(first);
  });
});

describe('an engine killed while it applies the fallback', () => {
  /** Throws once, in place of the write the engine dies before. */
  type Kill = (real: ConduitDB) => ConduitDB;
  const before = (method: 'appendJournalSpan' | 'appendCardLog', match: (entry: { name?: string; kind?: string }) => boolean): Kill =>
    (real) => new Proxy(real, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key === method) {
          return (entry: never) => {
            if (match(entry)) throw new Error('killed');
            return (value as (e: never) => void).call(target, entry);
          };
        }
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  const beforeCheckpoint: Kill = (real) => {
    real.getStateDb().run("CREATE TRIGGER no_checkpoint BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT, 'killed'); END");
    return real;
  };

  it.each<[string, Kill]>([
    ['the journal span', before('appendJournalSpan', (e) => e.name === 'coder.fallback')],
    ['the card log entry', before('appendCardLog', (e) => e.kind === 'fallback')],
    ['the checkpoint', beforeCheckpoint],
    ['the move to the next station', before('appendCardLog', (e) => e.kind === 'entered_lane')],
  ])('before %s ends with one fallback and no extra call', async (_label, kill) => {
    writeFlow({ after: 2 });
    seed();
    const { adapter, calls } = scripted([crash]);
    await expect(run(adapter, { db: kill(db) })).rejects.toThrow('killed');
    expect(readFileSync(out(), 'utf8')).toBe(FALLBACK);
    db.getStateDb().run('DROP TRIGGER IF EXISTS no_checkpoint');
    // What a resume does with the dead engine's claim.
    db.getStateDb().run("UPDATE cards SET status = 'ready'");
    db.getStateDb().run('DELETE FROM active_workers');

    expect(await run(adapter)).toBeNull();
    expect(calls()).toBe(2);
    expectFallback(2, 'nonzero_exit');
  });
});

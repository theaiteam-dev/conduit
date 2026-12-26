/**
 * What a resume may still spend (issue #226), through the CLI and the real
 * engine. `listener` resumes carry a reservation, as `conduit listen` sends
 * one. The kill of a real driver is in blackbox/fault-resume-budget.test.ts.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExecutor } from '../controller/executor';
import { newResumeClaim } from '../ingress/gated-resume';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { drivenSeconds, manualResumeGrant } from '../run/run-allowance';
import { getRunState, getRunStopCause } from '../run/run-state';
import { formatRunState, main, type CliDeps, type RunEngineArgs } from './main';

const RUN = 'job-1';
const TOKENS_PER_CALL = 40;
const REFUSED = 6;

let dir: string;
let db: ConduitDB;
let paths: { stateDbPath: string; journalDbPath: string };
let clock: number;
let modelCalls: number;
let costPerCall: number | null;
let engineArgs: RunEngineArgs[];
let errors: string[];
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-allowance-'));
  paths = { stateDbPath: join(dir, 'state.db'), journalDbPath: join(dir, 'journal.db') };
  process.env.CONDUIT_STATE_DB = paths.stateDbPath;
  process.env.CONDUIT_JOURNAL_DB = paths.journalDbPath;
  db = openConduitDB(paths);
  writeFileSync(join(dir, 'p.md'), 'Idea from {{in.json}}');
  clock = 1_700_000_000;
  modelCalls = 0;
  costPerCall = 0;
  engineArgs = [];
  errors = [];
});

afterEach(() => {
  db.close();
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

/** A line of `count` stations, each one model call of TOKENS_PER_CALL tokens. */
function writeFlow(count: number, budget: string): string {
  const station = (n: number) => `
  - id: s${n}
    worker:
      kind: transform
      model: m
      prompt_file: p.md
      prompt_version: "1"
      output_schema: { fields: [{ name: idea, type: string, required: true }] }
    inputs: [in.json]
    outputs: [idea${n}.json]
    next: ${n === count ? 'done' : `s${n + 1}`}`;
  const path = join(dir, 'flow.yaml');
  writeFileSync(path, `
flow: allowance
project_root: .
flow_version: 1
budgets: { run: { ${budget} }, liveness: { no_progress_minutes: 100000 } }
terminal_lanes: [done, scrap, hold]
stations:${Array.from({ length: count }, (_, i) => station(i + 1)).join('')}
`);
  return path;
}

/**
 * The real engine, whose model call takes `seconds`. With `stopAfterOne` the
 * second call never returns and the engine is abandoned, as a crash would.
 */
function engine({ seconds = 0, stopAfterOne = false } = {}) {
  return async (args: RunEngineArgs) => {
    engineArgs.push(args);
    const gone = Promise.withResolvers<never>();
    let calls = 0;
    const adapter: CliDeps['adapter'] = {
      call: async () => {
        if (stopAfterOne && calls++ === 1) {
          gone.reject(new Error('driver gone'));
          return new Promise(() => {});
        }
        modelCalls++;
        clock += seconds;
        return { text: '{"idea":"x"}', inputTokens: TOKENS_PER_CALL, outputTokens: 0, costUsd: costPerCall };
      },
    };
    return Promise.race([runExecutor({ ...args, adapter }), gone.promise]);
  };
}

const conduit = async (argv: string[], runEngine: CliDeps['runEngine']) => {
  try {
    return await main(argv, {
      io: { out: () => {}, err: (l) => errors.push(l) },
      now: () => clock,
      db,
      adapter: { call: async () => { throw new Error('unused'); } },
      runEngine,
      prereqs: [],
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'driver gone') return 'gone';
    throw err;
  }
};
const flowPath = () => join(dir, 'flow.yaml');
const start = (opts = {}) => conduit(['run', flowPath(), '--run-id', RUN, '--input-inline', '{"a":1}'], engine(opts));
const manual = (opts = {}, extra: string[] = []) => conduit(['resume', flowPath(), '--run', RUN, ...extra], engine(opts));
const listener = (opts = {}, extra: string[] = [], claim = newResumeClaim()) => {
  db.getStateDb().query('UPDATE runs SET resume_claim = ? WHERE run_id = ?').run(claim, RUN);
  process.env.CONDUIT_RESUME_CLAIM = claim;
  return conduit(['resume', flowPath(), '--run', RUN, ...extra], engine(opts));
};
const lane = () => db.getCard(RUN, `entry-${RUN}`)!.lane;
const last = () => engineArgs.at(-1)!;
/** This test process stands in for the driver, which is dead by the time anyone reads the run. */
const exited = () => db.getStateDb().query('UPDATE runs SET holder_pid = 2147483647, holder_start_time = 1').run();

describe('tokens', () => {
  it('the listener resumes a single-pass run with the remainder, which the engine enforces', async () => {
    writeFlow(9, 'max_tokens: 100');
    expect(await start({ stopAfterOne: true })).toBe('gone');
    expect(lane()).toBe('s2');

    expect(await listener()).toBe(0);
    expect(last().budgetMaxTokens).toBe(60);
    // Two calls reach the 60 tokens left. A new allowance of 100 would have paid for a third.
    expect(getRunStopCause(db, RUN)).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'tokens', limit: 60, used: 80 } });
    expect(modelCalls).toBe(3);
    expect(lane()).not.toBe('done');
  });

  it('a run that completes a station between interruptions still stops at its total', async () => {
    writeFlow(9, 'max_tokens: 100');
    await start({ stopAfterOne: true });
    expect(await listener({ stopAfterOne: true })).toBe('gone');
    expect(db.getStateDb().query('SELECT resume_attempts AS n FROM runs').get()).toEqual({ n: 0 });
    expect(await listener({ stopAfterOne: true })).toBe(0);
    expect(modelCalls).toBe(3);

    expect(await listener()).toBe(REFUSED);
    expect(modelCalls).toBe(3);
    // Until the listener records its stop, the dead holder keeps the run findable.
    expect(db.getRun(RUN)).toMatchObject({ status: 'halted', outcome: 'halted', holder_pid: process.pid });
    exited();
    expect(getRunStopCause(db, RUN)).toEqual({
      code: 'budget_exceeded', detail: { budget: 'tokens', limit: 100, used: 120 },
      message: 'earlier work has spent the run token budget (100)',
    });
  });

  it('a manual resume keeps the full budget, and the listener deducts only what was spent since', async () => {
    writeFlow(9, 'max_tokens: 100');
    await start({ stopAfterOne: true });
    await listener();
    expect(modelCalls).toBe(3);

    expect(await manual({ stopAfterOne: true })).toBe('gone');
    expect(last().budgetMaxTokens).toBeUndefined();
    expect(last().budgetWallClockSeconds).toBeUndefined();
    await listener({ stopAfterOne: true });
    expect(last().budgetMaxTokens).toBe(60);

    // The refusal counts from the manual resume too: 120 of 100, not the run's 240.
    await listener();
    expect(modelCalls).toBe(6);
    expect(await listener()).toBe(REFUSED);
    exited();
    expect(getRunStopCause(db, RUN)).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'tokens', limit: 100, used: 120 } });
  });
});

describe('cost (issue #236)', () => {
  beforeEach(() => {
    costPerCall = 0.4;
    writeFlow(9, 'max_cost_usd: 1');
  });

  it('the listener resumes with the remainder, and is refused once it is spent', async () => {
    expect(await start({ stopAfterOne: true })).toBe('gone');
    expect(await listener({ stopAfterOne: true })).toBe('gone');
    expect(last().budgetMaxCostUsd).toBeCloseTo(0.6, 9);
    // $0.20 is left. One more call finishes over the cap and stops the run.
    expect(await listener()).toBe(0);
    expect(modelCalls).toBe(3);
    expect(getRunStopCause(db, RUN)).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'cost', used: 0.4 } });
    expect(errors.join('\n')).toContain('cost budget exceeded ($0.4000 spent, limit $0.2000)');

    expect(await listener()).toBe(REFUSED);
    expect(modelCalls).toBe(3);
    exited();
    const stop = getRunStopCause(db, RUN)!;
    expect(stop).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'cost', limit: 1 } });
    expect(stop.message).toBe('earlier work has spent the run cost budget ($1.20 spent, limit $1.00)');
  });

  it('a manual resume grants the full cap, and the listener deducts only what was spent since', async () => {
    await start({ stopAfterOne: true });
    await manual({ stopAfterOne: true });
    expect(last().budgetMaxCostUsd).toBeUndefined();
    await listener({ stopAfterOne: true });
    expect(last().budgetMaxCostUsd).toBeCloseTo(0.6, 9);
  });

  it('a manual resume of a run with no reported cost starts its allowance at 0', async () => {
    costPerCall = null;
    await start({ stopAfterOne: true });
    await manual({ stopAfterOne: true });
    costPerCall = 0.4;
    await listener({ stopAfterOne: true });
    expect(last().budgetMaxCostUsd).toBe(1);
    await listener({ stopAfterOne: true });
    expect(last().budgetMaxCostUsd).toBeCloseTo(0.6, 9);
  });

  it('is shared by all passes, so a manual resume of a second pass gets the remainder', async () => {
    writeFlow(1, 'max_cost_usd: 1');
    expect(await start()).toBe(0);
    writeFlow(2, 'max_cost_usd: 1');
    const append = ['run', flowPath(), '--run-id', RUN, '--append-pass', '--input-inline', '{"a":2}'];
    expect(await conduit(append, engine({ stopAfterOne: true }))).toBe('gone');
    expect(last().budgetMaxCostUsd).toBeCloseTo(0.6, 9);
    await manual();
    expect(last().budgetMaxCostUsd).toBeCloseTo(0.2, 9);
  });

  it("a child gets the lower of its own remainder and its parent's", async () => {
    await start({ stopAfterOne: true });
    await listener({ stopAfterOne: true }, ['--budget-cost-usd', '0.5']);
    expect(last().budgetMaxCostUsd).toBe(0.5);
    await listener({ stopAfterOne: true }, ['--budget-cost-usd', '0.5']);
    expect(last().budgetMaxCostUsd).toBeCloseTo(0.2, 9);
  });

  it('a version 17 database opens, and spend from before the upgrade counts', async () => {
    await start({ stopAfterOne: true });
    db.close();
    const raw = new Database(paths.stateDbPath);
    raw.exec('ALTER TABLE runs DROP COLUMN cost_before_allowance; PRAGMA user_version = 17;');
    raw.close();
    db = openConduitDB(paths);
    await listener();
    expect(last().budgetMaxCostUsd).toBeCloseTo(0.6, 9);
  });
});

describe('wall clock', () => {
  it('the listener deducts time driven and not the time in between, and the engine enforces it', async () => {
    writeFlow(9, 'wall_clock_minutes: 10');
    await start({ seconds: 200, stopAfterOne: true });
    expect(drivenSeconds(db, RUN)).toBe(200);
    clock += 86_400;

    await listener({ seconds: 250 });
    expect(last().budgetWallClockSeconds).toBe(400);
    expect(getRunStopCause(db, RUN)).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'wall_clock', limit: 400 } });
    expect(drivenSeconds(db, RUN)).toBeGreaterThanOrEqual(600);
    const calls = modelCalls;

    expect(await listener()).toBe(REFUSED);
    expect(modelCalls).toBe(calls);
    exited();
    expect(getRunStopCause(db, RUN)).toMatchObject({
      code: 'budget_exceeded', detail: { budget: 'wall_clock', limit: 600 },
      message: 'earlier work has spent the run wall-clock budget (600 seconds)',
    });
  });

  it('a run that completes a station between interruptions still stops at its total', async () => {
    writeFlow(9, 'wall_clock_minutes: 10');
    await start({ seconds: 250, stopAfterOne: true });
    await listener({ seconds: 250, stopAfterOne: true });
    expect(last().budgetWallClockSeconds).toBe(350);
    await listener({ seconds: 250, stopAfterOne: true });
    expect(last().budgetWallClockSeconds).toBe(100);
    expect(await listener()).toBe(REFUSED);
    expect(modelCalls).toBeLessThanOrEqual(4);
  });

  it('a manual resume gets the full clock, and later automatic ones what is left of it', async () => {
    writeFlow(9, 'wall_clock_minutes: 10');
    await start({ seconds: 500, stopAfterOne: true });
    await manual({ seconds: 100, stopAfterOne: true });
    expect(last().budgetWallClockSeconds).toBeUndefined();
    await listener({ stopAfterOne: true });
    expect(last().budgetWallClockSeconds).toBe(500);
  });

  it('a child follows the resume of its parent', async () => {
    writeFlow(9, 'wall_clock_minutes: 10');
    await start({ seconds: 500, stopAfterOne: true });
    const parent = ['--budget-wall-clock-seconds', '300'];
    await listener({ stopAfterOne: true }, parent);
    expect(last().budgetWallClockSeconds).toBe(100);
    await listener({ stopAfterOne: true }, parent, newResumeClaim(false, false, true));
    expect(last().budgetWallClockSeconds).toBe(300);
    expect(drivenSeconds(db, RUN)).toBe(0);
  });

  it('is per pass, while tokens stay shared', async () => {
    writeFlow(2, 'wall_clock_minutes: 10, max_tokens: 200');
    expect(await start({ seconds: 250 })).toBe(0);
    expect(drivenSeconds(db, RUN)).toBe(500);
    const append = ['run', flowPath(), '--run-id', RUN, '--append-pass', '--input-inline', '{"a":2}'];
    expect(await conduit(append, engine({ seconds: 100, stopAfterOne: true }))).toBe('gone');
    expect(last().budgetWallClockSeconds).toBeUndefined();
    expect(last().budgetMaxTokens).toBe(120);

    await listener();
    expect(last().budgetWallClockSeconds).toBe(500);
    expect(last().budgetMaxTokens).toBe(80);
  });
});

it('a refused manual resume leaves a finished run finished', async () => {
  writeFlow(1, 'max_tokens: 100');
  expect(await start()).toBe(0);
  const append = ['run', flowPath(), '--run-id', RUN, '--append-pass', '--input-inline', '{"a":2}'];
  await conduit(append, engine());
  const finished = { status: 'done', outcome: 'complete', holder_pid: null };
  expect(db.getRun(RUN)).toMatchObject(finished);

  // Its flow was given a smaller budget since.
  writeFlow(1, 'max_tokens: 60');
  expect(await manual()).toBe(1);
  expect(errors.at(-1)).toContain('has spent the run token budget (60)');
  expect(db.getRun(RUN)).toMatchObject(finished);
  expect(getRunStopCause(db, RUN)).toBeNull();
});

it('run status says what a manual resume grants once the listener has stopped', async () => {
  writeFlow(3, 'max_tokens: 100');
  await start({ stopAfterOne: true });
  db.acceptIngressEvent('e', 1, { runId: RUN, flowId: 'allowance', flowPath: flowPath(), substrateJson: '{}' });
  db.markIngressSpawned('e');
  db.getStateDb().query('UPDATE runs SET resume_stopped = 1, holder_pid = NULL').run();
  const out: string[] = [];
  await main(['run', 'status', '--run', RUN], {
    io: { out: (l) => out.push(l), err: () => {} }, now: () => clock, db,
    adapter: { call: async () => { throw new Error('unused'); } }, runEngine: runExecutor, prereqs: [],
  });
  expect(out[0]).toContain('the listener stopped trying. A manual resume grants a new token, cost and wall-clock allowance. halted (');
  expect(formatRunState(RUN, getRunState(db, RUN), undefined, true)).toContain('stopped trying. halted');
});

it('says that a manual resume of a run with several passes keeps its shared token budget', async () => {
  writeFlow(1, 'max_tokens: 200');
  await start();
  expect(manualResumeGrant(db, RUN)).toContain('a new token, cost and wall-clock allowance');
  await conduit(['run', flowPath(), '--run-id', RUN, '--append-pass', '--input-inline', '{"a":2}'], engine());
  expect(manualResumeGrant(db, RUN)).toBe('A manual resume grants a new wall-clock allowance. Tokens and cost stay shared by all passes of the run.');
});

it('a version 15 database opens, and time spent before the upgrade counts as zero', async () => {
  writeFlow(3, 'wall_clock_minutes: 10, max_tokens: 100');
  await start({ seconds: 200, stopAfterOne: true });
  db.close();
  const raw = new Database(paths.stateDbPath);
  raw.exec(`ALTER TABLE runs ADD COLUMN spare TEXT;
    ALTER TABLE runs DROP COLUMN driven_seconds;
    ALTER TABLE runs DROP COLUMN tokens_before_allowance;
    PRAGMA user_version = 15;`);
  raw.close();
  db = openConduitDB(paths);
  expect(drivenSeconds(db, RUN)).toBe(0);
  await listener();
  expect(last().budgetWallClockSeconds).toBe(600);
  // The journal has the tokens of old runs, so those are deducted.
  expect(last().budgetMaxTokens).toBe(60);
});

/**
 * Every typed stop cause a card can carry (issues #217 and #208), reached
 * through `runExecutor` and read back from the state DB.
 *
 * `CASES` is keyed by code, so a new code does not compile until it has a case
 * here. The one exception is `service_binding_exposed`, which needs a second
 * login and is covered in executor-harness-run-as.container.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, test } from 'bun:test';
import { closeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { RunEngineArgs } from '../cli/main';
import { loadFlow } from '../flow/load';
import { openConduitDB, type ConduitDB, type StoredCardLogEntry } from '../persistence/db';
import { applyHitlReply, applyHoldTimeout } from '../channels/slack';
import { buildRunStatus } from '../run/run-json';
import { parseStopCause, type CardStopCause, type CardStopCode, type RunStopCause, type RunStopCode } from '../run/stop-cause';
import type { Card } from '../types/kernel';
import type { ModelAdapter, ModelCall } from '../worker/adapter';
import { createHarnessRegistry, type HarnessAdapter, type HarnessInvocation } from '../worker/harness-adapter';
import { HARNESS_GATE_HOLD_CODE } from '../worker/harness-gate';
import { tryHostLock } from '../worker/host-lock';
import type { WorkerMessage } from '../worker/ipc-protocol';
import { runExecutor } from './executor';

const RUN = 'r';
const CARD = 'c1';

let dir: string;
let db: ConduitDB;
let slack: ReturnType<typeof Bun.serve> | undefined;
const savedEnv = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-stop-causes-'));
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
});

afterEach(async () => {
  db.close();
  await slack?.stop(true);
  slack = undefined;
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FlowOptions {
  stations: string;
  /** Extra top-level YAML. */
  extra?: string;
  files?: Record<string, string>;
  attempts?: number;
  budgets?: string;
  harness?: HarnessAdapter;
}

function loadFixture({ stations, extra = '', files = {}, attempts = 1, budgets = '', harness }: FlowOptions) {
  const registry = createHarnessRegistry(harness === undefined ? [] : [harness]);
  for (const [name, text] of Object.entries({ 'p.md': 'Do it.', ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  writeFileSync(join(dir, 'flow.yaml'), `
flow: stop-causes
project_root: .
flow_version: 1
budgets:
  per_card: { max_execution_attempts: ${attempts} }
  liveness: { no_progress_minutes: 60 }
${budgets || '  run: { wall_clock_minutes: 60, max_tokens: 100000 }'}
terminal_lanes: [done, scrap, hold, parked-elsewhere]
security: { bash: { allow: ["true", "false", sh, sleep, touch] } }
${extra}
stations:
${stations}`);
  const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry: registry });
  if (!loaded.ok) throw new Error(`fixture flow invalid: ${JSON.stringify(loaded.errors)}`);
  return { flow: loaded.flow, registry };
}

function seed(lane: string, over: Partial<Card> = {}): void {
  db.insertCard({
    run_id: RUN, id: CARD, parent_id: null, lane, status: 'ready', attempt: 0, wave: 0, owned_paths: [], rework_count: 0, ...over,
  });
}

const io = { out: () => {}, err: () => {} };

/** A virtual clock: it moves only when the loop sleeps toward a release gate. */
function virtualClock() {
  let at = 1000;
  return { now: () => at, sleep: async (ms: number) => void (at += ms / 1000), advance: (s: number) => void (at += s) };
}

async function drive(options: FlowOptions, over: Partial<RunEngineArgs> = {}): Promise<RunStopCause | null> {
  const { flow, registry } = loadFixture(options);
  const clock = virtualClock();
  return runExecutor({
    db, flow, projectRoot: dir, runId: RUN, io, harnessRegistry: registry, now: clock.now, sleep: clock.sleep,
    adapter: model(() => { throw new Error('no model call expected'); }),
    ...over,
  });
}

function model(answer: (call: ModelCall, n: number) => unknown): ModelAdapter {
  let n = 0;
  return {
    async call(call) {
      const text = answer(call, n++);
      return { text: typeof text === 'string' ? text : JSON.stringify(text), inputTokens: 10, outputTokens: 5, costUsd: 0 };
    },
  };
}

function harness(invoke: (call: HarnessInvocation, n: number) => void): HarnessAdapter {
  let n = 0;
  return {
    name: 'fake-harness',
    reportsUsage: true,
    canRestrictTools: true,
    probeBinary: async () => ({ present: true }),
    async invoke(call) {
      invoke(call, n++);
      return { outputs: [], usage: { tokens: 1, cost: 0 } };
    },
  };
}

function throwing(code: string | undefined, message: string, extra: object = {}): HarnessAdapter {
  return harness(() => { throw Object.assign(new Error(message), { ...(code !== undefined && { code }), ...extra }); });
}

const deterministic = (command: string, args: string[] = [], rest = '') => `
  - id: work
    worker: { kind: deterministic, command: "${command}", args: ${JSON.stringify(args)}${rest} }
    next: done
`;

const HARNESS_STATION = `
  - id: work
    worker:
      kind: harness
      harness: fake-harness
      model: m
      prompt_file: p.md
      prompt_version: "1"
      timeout_seconds: 90
      idle_timeout_seconds: 45
      tools: [Read]
      output_schema: { fields: [{ name: summary, type: string, required: true }] }
    outputs: [result.json]
    next: done
`;

const transform = (id: string, next: string, rest = '', field = '{ name: idea, type: string, required: true }') => `
  - id: ${id}
    worker:
      kind: transform
      model: maker
      prompt_file: p.md
      prompt_version: "1"
      output_schema: { fields: [${field}] }
    outputs: [${id}.json]
    next: ${next}${rest}
`;

const gate = (cap: number) => `
    check:
      kind: gate
      critic: { role: critic, model: critic, prompt_file: p.md, prompt_version: "1" }
      on_reject: work
      rework_cap: ${cap}`;

const SLACK_CHANNEL = (rest = '') => `
channels:
  egress:
    - { type: slack, target: "#x"${rest} }
`;

/** A Slack API that answers every call with `answer`, and points the engine at it. */
function fakeSlack(answer: (path: string) => Response): void {
  slack = Bun.serve({ port: 0, fetch: (req) => answer(new URL(req.url).pathname) });
  process.env.SLACK_API_BASE_URL = slack.url.toString().replace(/\/$/, '');
  process.env.SLACK_BOT_TOKEN = 'xoxb-test';
}

// ---------------------------------------------------------------------------
// Reading back
// ---------------------------------------------------------------------------

const cardCause = (id = CARD): CardStopCause | null =>
  parseStopCause<CardStopCause>(
    (db.getStateDb().prepare('SELECT stop_cause_json AS json FROM cards WHERE run_id = ? AND id = ?').get(RUN, id) as { json: string | null }).json,
  );

const terminals = (id = CARD) =>
  db.getCardLogForRun(RUN, id).filter((e): e is Extract<StoredCardLogEntry, { kind: 'terminal' }> => e.kind === 'terminal');

/** The causes recorded on failed attempts' spans, in order. */
const spanCauses = (name: string) =>
  db.getJournalSpansForRun(RUN).filter((s) => s.name === name).map((s) => s.attributes.cause);

/** The cause on the card, checked against the one its log entry carries. */
function recorded(id = CARD): CardStopCause {
  const cause = cardCause(id);
  expect(cause).not.toBeNull();
  const last = terminals(id).at(-1);
  expect(last?.cause).toEqual(cause);
  return cause!;
}

// ---------------------------------------------------------------------------
// Every code
// ---------------------------------------------------------------------------

type Expected<C extends CardStopCode> = Partial<Extract<CardStopCause, { code: C }>['detail']>;

const CASES: { [C in Exclude<CardStopCode, 'service_binding_exposed'>]: () => Promise<Expected<C>> } = {
  timeout: async () => {
    seed('work');
    await drive({ stations: deterministic('sleep', ['30'], ', timeout_seconds: 1') });
    return { bound: 'wall_clock', limit_seconds: 1, attempts: 1 };
  },
  nonzero_exit: async () => {
    seed('work');
    await drive({ stations: deterministic('false'), attempts: 2 });
    return { exit_code: 1, attempts: 2 };
  },
  invoke_failed: async () => {
    seed('work');
    await drive({ stations: HARNESS_STATION, harness: throwing('harness-spawn-failed', 'no such binary') });
    expect(cardCause()?.message).toBe('no such binary');
    return { adapter: 'fake-harness', adapter_code: 'harness-spawn-failed', attempts: 1 };
  },
  output_missing: async () => {
    seed('work');
    await drive({ stations: HARNESS_STATION, harness: harness(() => {}) });
    return { files: ['result.json'], attempts: 1 };
  },
  output_invalid: async () => {
    seed('work');
    await drive({ stations: transform('work', 'done') }, { adapter: model(() => ({ idea: 7 })) });
    return { problem: 'schema', file: 'work.json', attempts: 1 };
  },
  model_unsupported: async () => {
    seed('work');
    const adapter = model(() => { throw Object.assign(new Error('no images'), { code: 'vision-unsupported' }); });
    await drive({ stations: transform('work', 'done') }, { adapter });
    return { model: 'maker' };
  },
  integrity_violation: async () => {
    seed('work', { owned_paths: ['mine.txt'] });
    await drive({ stations: deterministic('touch', ['theirs.txt']), extra: 'defaults: { enforce_owned_paths: true }' });
    return { paths: [join(realpathSync(dir), 'theirs.txt')] };
  },
  flow_routed: async () => {
    seed('work');
    await drive({ stations: '  - { id: work, worker: { kind: deterministic, command: "true" }, next: parked-elsewhere }\n' });
    return { lane: 'parked-elsewhere' };
  },
  rework_cap: async () => {
    seed('work');
    const adapter = model((call, n) => (call.model === 'critic' ? { verdict: 'reject', findings: [`finding ${n}`] } : { idea: 'x' }));
    await drive({ stations: transform('work', 'done', gate(1)) }, { adapter });
    return { gate: 'work', cap: 1 };
  },
  no_progress: async () => {
    seed('work');
    const adapter = model((call) => (call.model === 'critic' ? { verdict: 'reject', findings: ['same'] } : { idea: 'x' }));
    await drive({ stations: transform('work', 'done', gate(5)) }, { adapter });
    return { gate: 'work' };
  },
  critic_failed: async () => {
    seed('work');
    const adapter = model((call) => (call.model === 'critic' ? 'not a verdict' : { idea: 'x' }));
    await drive({ stations: transform('work', 'done', gate(5)) }, { adapter });
    return { gate: 'work', critic_reason: 'critic-verdict-unparseable' };
  },
  no_selection: async () => {
    seed('pick');
    const adapter = model(() => ({ ranking: ['a', 'b'], findings: [] }));
    await drive({ stations: rankStation('critic: { model: critic, prompt_file: p.md, prompt_version: "1" }') }, { adapter });
    return {};
  },
  host_lock_timeout: async () => {
    seed('work');
    process.env.CONDUIT_HOST_LOCK_DIR = dir;
    const other = tryHostLock('gpu')!;
    try {
      await drive({ stations: deterministic('true', [], ', host_lock: { name: gpu, wait_seconds: 3 }') });
    } finally {
      closeSync(other);
    }
    expect(db.getCard(RUN, CARD)).toMatchObject({ lane: 'work', status: 'held', attempt: 0 });
    return { lock: 'gpu', waited_seconds: 3 };
  },
  awaiting_human: async () => {
    const stop = await driveToHumanHold();
    const cause = recorded();
    if (cause.code !== 'awaiting_human') throw new Error(`held as ${cause.code}`);
    expect(cause.detail.correlation_id).toContain(CARD);
    expect(stop).toMatchObject({ code: 'awaiting_human', detail: { card_ids: [CARD] } });
    return {};
  },
  hold_timed_out: async () => {
    await driveToHumanHold('scrap');
    await driveToHumanHold('scrap', { now: () => 100_000 });
    return { applied: 'scrap' };
  },
  tool_gate_hold: async () => {
    seed('work');
    await drive({ stations: HARNESS_STATION, harness: throwing(HARNESS_GATE_HOLD_CODE, 'which branch?') });
    return { role: 'maker' };
  },
  rate_limit_not_clearing: async () => {
    seed('work');
    await drive({
      stations: HARNESS_STATION, harness: throwing('harness-rate-limited', 'session limit'),
      budgets: '  run: { wall_clock_minutes: 100000, max_tokens: 100000 }',
    });
    // Every parked attempt keeps its own cause, though none of them scrapped the card.
    expect(spanCauses('work.harness')).toHaveLength(12);
    // A park is not a failed attempt, so its span carries no cause.
    expect(spanCauses('work.harness')[0]).toBeUndefined();
    return { parks: 12 };
  },
  effect_unresolved: async () => {
    seed('work');
    await drive({ stations: '  - { id: work, worker: { kind: deterministic, command: "false" }, effectful: true, next: done }\n' });
    const { idempotency_key } = db.getStateDb().prepare('SELECT idempotency_key FROM outbox').get() as { idempotency_key: string };
    return { idempotency_key };
  },
  delivery_failed: async () => {
    seed('work');
    fakeSlack(() => Response.json({ ok: true }));
    await drive({
      extra: SLACK_CHANNEL(),
      stations: `
  - id: work
    worker: { kind: deterministic, command: "true" }
    deliver: { files: [empty.bin] }
    next: done
`,
      files: { 'empty.bin': '' },
    });
    return { file: 'empty.bin' };
  },
  setup_failed: async () => {
    const options = { stations: transform('work', 'done') };
    seed('work');
    const { flow } = loadFixture(options);
    rmSync(join(dir, 'p.md'));
    await runExecutor({ db, flow, projectRoot: dir, runId: RUN, io, now: () => 1000, adapter: model(() => ({ idea: 'x' })) });
    return { what: 'prompt' };
  },
  fan_out_rejected: async () => {
    seed('plan');
    const child = (id: string, dep: string) => ({ id, depends_on: [dep], owned_paths: [`out/${id}`] });
    await drive({ stations: FAN_OUT }, { adapter: model(() => ({ children: [child('a', 'b'), child('b', 'a')] })) });
    return { validation_code: 'dependency_cycle' };
  },
  fan_in_failed: async () => {
    seed('plan');
    const children = ['a', 'b'].map((id) => ({ id, depends_on: [], owned_paths: [`out/${id}`] }));
    const stop = await drive({ stations: FAN_OUT }, { adapter: model(() => ({ children })) });
    expect(stop).toMatchObject({ code: 'cards_stopped', detail: { scrapped: 2, held: 1 } });
    return { rule: 'child_scrapped' };
  },
  subflow_failed: async () => {
    seed('work');
    const childCause: RunStopCause = { code: 'cards_stopped', detail: { scrapped: 1, held: 0 }, message: '1 card(s) scrapped, 0 held' };
    await drive(
      {
        stations: `
  - id: work
    worker: { kind: subflow, flow: ./child.yaml }
    outputs: [out.json]
    next: done
`,
        files: { 'child.yaml': 'flow: child\nflow_version: 1\nterminal_lanes: [done]\nstations:\n  - { id: s, worker: { kind: deterministic, command: "true" }, next: done }\nsecurity: { bash: { allow: ["true"] } }\n' },
      },
      { runSubflow: async () => ({ outcome: 'scrap', reason: 'child scrapped', cause: childCause, tokens: 0, costUsd: 0 }) },
    );
    return { child_cause: childCause, attempts: 1 };
  },
  wave_budget: async () => {
    seed('one', { parent_id: 'epic' });
    await drive(
      { stations: transform('one', 'two') + transform('two', 'three') + transform('three', 'done'), budgets: '  per_wave: { max_tokens: 10 }' },
      { adapter: model(() => ({ idea: 'x' })) },
    );
    return { parent_id: 'epic', budget: 'tokens', limit: 10, used: 15 };
  },
  worker_spawn_failed: async () => {
    seed('work');
    await drive({ stations: deterministic('true') }, {
      concurrency: 2, onMessage: () => {}, spawn: () => { throw new Error('EMFILE'); },
    });
    return {};
  },
  kernel_error: async () => {
    // Claimed with no active_workers row: no process owns it.
    seed('work', { status: 'claimed' });
    await drive({ stations: deterministic('true') });
    return {};
  },
};

const FAN_OUT = `${transform('plan', 'merge', `
    fan_out: 2
    child_entry: cwork
    child_terminal: done
    resume_at: merge`, '{ name: children, type: array, items: object, required: true }')}
  - { id: cwork, worker: { kind: deterministic, command: "false" }, next: done }
  - { id: merge, worker: { kind: deterministic, command: "true" }, fan_in: all, next: done }
`;

const rankStation = (source: string) => `
  - id: pick
    worker: { kind: deterministic, command: "true" }
    check:
      kind: rank
      ${source}
    next: done
`;

/** Rank a card into a hold for a person's choice, or drive the run that holds one. */
async function driveToHumanHold(onTimeout = 'escalate', over: Partial<RunEngineArgs> = {}): Promise<RunStopCause | null> {
  if (db.getCard(RUN, CARD) === null) seed('pick');
  if (slack === undefined) fakeSlack(() => Response.json({ ok: true, ts: '1.1' }));
  return drive({
    stations: rankStation('candidates_from: candidates.json'),
    files: { 'candidates.json': JSON.stringify([{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]) },
    extra: SLACK_CHANNEL(`, uses: [hitl], hold_timeout_seconds: 60, on_timeout: ${onTimeout}`),
  }, over);
}

const DOC = readFileSync(join(import.meta.dir, '..', '..', 'docs', 'run-json.md'), 'utf8');

/** The row for `code` in one of the two code tables of docs/run-json.md. */
function docRow(code: string, section: string): string {
  const row = DOC.split(`### ${section}\n`)[1]!.split('\n## ')[0]!.split('\n### ')[0]!.split('\n').find((l) => l.startsWith(`| \`${code}\` |`));
  if (row === undefined) throw new Error(`docs/run-json.md has no row for ${code} under "${section}"`);
  return row;
}

const RUN_CODES: Record<RunStopCode, string[]> = {
  cards_stopped: ['scrapped', 'held'],
  awaiting_human: ['card_ids'],
  rate_limited: ['release_at', 'budget'],
  budget_exceeded: ['budget', 'limit', 'used'],
  stalled: ['blocking_reason'],
  engine_error: ['http_status'],
  launch_failed: [],
  driver_died: [],
};

test('docs/run-json.md lists every code, with the keys of a run code’s detail', () => {
  docRow('service_binding_exposed', 'Why a card stopped');
  for (const [code, keys] of Object.entries(RUN_CODES)) {
    const row = docRow(code, 'Why a run stopped');
    for (const key of keys) expect(row).toContain(`\`${key}\``);
  }
});

describe('every card stop code is reached through runExecutor and read back', () => {
  test.each(Object.entries(CASES))('%s', async (code, run) => {
    const detail = await run();
    const cause = code === 'hold_timed_out' ? cardCause() : recorded();
    expect(cause).toMatchObject({ code, detail });
    expect(cause!.message).not.toBe('');
    const row = docRow(code, 'Why a card stopped');
    for (const key of Object.keys(cause!.detail)) if (key !== 'attempts') expect(row).toContain(`\`${key}\``);
  }, 15_000);
});

// ---------------------------------------------------------------------------
// #208: what happened on each deterministic attempt
// ---------------------------------------------------------------------------

/** A pool whose worker answers each START_WORK with the next failure, then success. */
function fakePool(failures: Array<'refused' | { exitCode: number; timedOut?: boolean }>): Partial<RunEngineArgs> {
  let handler: (msg: WorkerMessage) => void = () => {};
  let n = 0;
  return {
    concurrency: 2,
    onMessage: (h) => void (handler = h),
    spawn: () => ({
      pid: 2 ** 30,
      send: (msg) => {
        if (msg.type !== 'START_WORK') return;
        const failure = failures[n++];
        queueMicrotask(() => handler({
          type: 'MARK_DONE', cardId: msg.cardId, station: msg.station, attempt: msg.attempt,
          ...(failure === undefined ? { outcome: 'success' } : failure === 'refused' ? { outcome: 'hold', hold: { what: 'containment', reason: 'no cgroup' } } : { outcome: 'failed', failure: { stderrTail: '', ...failure } }),
        } as WorkerMessage));
      },
    }),
  };
}

it('a pooled worker that could not use the engine’s cgroup holds its card, and other cards keep going (issue #244)', async () => {
  seed('work');
  seed('work', { id: 'c2' });
  await drive({ stations: deterministic('true') }, fakePool(['refused']));
  expect(recorded()).toEqual({
    code: 'setup_failed', detail: { what: 'containment' }, message: "the worker of station 'work' could not run the command: no cgroup",
  });
  expect(db.getCard(RUN, CARD)).toMatchObject({ lane: 'work', status: 'held', attempt: 0 });
  expect(db.getCard(RUN, 'c2')?.lane).toBe('done');
});

it('masks a credential in the error of any stop, on the card and in the log', async () => {
  process.env.SOME_VENDOR_API_KEY = 'sk-live-0123456789abcdef';
  seed('work');
  await drive({ stations: deterministic('true') }, {
    concurrency: 2, onMessage: () => {}, spawn: () => { throw new Error('refused sk-live-0123456789abcdef by host'); },
  });
  expect(recorded().message).toContain('refused [REDACTED] by host');
});

it('masks a credential a failed command printed, in the reason of its scrap too', async () => {
  process.env.SOME_VENDOR_API_KEY = 'sk-live-0123456789abcdef';
  seed('work');
  await drive({ stations: deterministic('sh', ['leak.sh']), files: { 'leak.sh': 'echo "key sk-live-0123456789abcdef refused" >&2\nexit 1\n' } });
  expect(recorded().message).toContain('key [REDACTED] refused');
  expect(JSON.stringify(terminals())).not.toContain('sk-live');
});

describe('deterministic failures tell a timeout from an exit (issue #208)', () => {
  // A pooled worker reports what runDeterministic told it. The same command
  // runs for real on the synchronous path.
  const paths: Array<'synchronous' | 'pooled'> = ['synchronous', 'pooled'];

  test.each(paths)('%s: a command that exits 137 on its own is a nonzero exit', async (path) => {
    seed('work');
    await drive({ stations: deterministic('sh', ['exit137.sh']), files: { 'exit137.sh': 'exit 137\n' } }, path === 'pooled' ? fakePool([{ exitCode: 137 }]) : {});
    expect(recorded()).toMatchObject({ code: 'nonzero_exit', detail: { exit_code: 137, attempts: 1 } });
  });

  test.each(paths)('%s: a command killed for its timeout is a timeout, with the limit', async (path) => {
    seed('work');
    await drive({ stations: deterministic('sleep', ['30'], ', timeout_seconds: 1') }, path === 'pooled' ? fakePool([{ exitCode: 137, timedOut: true }]) : {});
    expect(recorded()).toMatchObject({ code: 'timeout', detail: { bound: 'wall_clock', limit_seconds: 1, exit_code: 137, attempts: 1 } });
  });

  test.each(paths)('%s: a retry that then succeeds leaves its cause on the span and none on the card', async (path) => {
    seed('work');
    await drive(
      { stations: deterministic('sh', ['flaky.sh']), attempts: 3, files: { 'flaky.sh': 'test -e seen && exit 0\ntouch seen\nexit 9\n' } },
      path === 'pooled' ? fakePool([{ exitCode: 9 }]) : {},
    );
    expect(db.getCard(RUN, CARD)?.lane).toBe('done');
    expect(cardCause()).toBeNull();
    expect(spanCauses('deterministic.retry')).toEqual([
      { code: 'nonzero_exit', detail: { exit_code: 9 }, message: expect.stringContaining('failed (exit 9)') },
    ]);
  });

  test.each(paths)('%s: a timeout at the attempt limit carries the count, and the earlier one its own span', async (path) => {
    seed('work');
    const timedOut = { exitCode: 137, timedOut: true };
    await drive({ stations: deterministic('sleep', ['30'], ', timeout_seconds: 1'), attempts: 2 }, path === 'pooled' ? fakePool([timedOut, timedOut]) : {});
    expect(recorded()).toMatchObject({ code: 'timeout', detail: { limit_seconds: 1, attempts: 2 } });
    expect(spanCauses('deterministic.retry')).toEqual([expect.objectContaining({ code: 'timeout' })]);
  });
});

// ---------------------------------------------------------------------------
// Harness failures
// ---------------------------------------------------------------------------

describe('harness failures', () => {
  it('keeps each retried attempt’s cause on its span and the last one on the card', async () => {
    seed('work');
    const failures = [
      { code: 'harness-idle-timeout', message: 'no output for 45s' },
      { code: 'harness-nonzero-exit', message: 'exit 2', exitCode: 2 },
      { code: 'harness-timeout', message: 'ran too long' },
    ];
    const adapter = harness((_call, n) => { throw Object.assign(new Error(failures[n]!.message), failures[n]); });
    await drive({ stations: HARNESS_STATION, harness: adapter, attempts: 3 });
    expect(spanCauses('work.harness')).toMatchObject([
      { code: 'timeout', detail: { bound: 'idle', limit_seconds: 45 }, message: 'no output for 45s' },
      { code: 'nonzero_exit', detail: { exit_code: 2 }, message: 'exit 2' },
      { code: 'timeout', detail: { bound: 'wall_clock', limit_seconds: 90 }, message: 'ran too long' },
    ]);
    expect(recorded()).toMatchObject({ code: 'timeout', detail: { bound: 'wall_clock', attempts: 3 } });
  });

  it('writes no credential from the environment to either database, on a retry or at the limit', async () => {
    db.close();
    const files = { stateDbPath: join(dir, 'state.sqlite'), journalDbPath: join(dir, 'journal.sqlite') };
    db = openConduitDB(files);
    const secret = 'sk-live-0123456789abcdef';
    process.env.SOME_VENDOR_API_KEY = secret;
    seed('work');
    // The second message is cut inside the secret, as a stderr tail can be.
    const adapter = harness((_call, n) => {
      throw Object.assign(new Error(n === 0 ? `401 for key ${secret}, check it` : `401 for key ${secret.slice(0, 15)}`), { code: 'harness-nonzero-exit', exitCode: 1 });
    });
    await drive({ stations: HARNESS_STATION, harness: adapter, attempts: 2 });
    expect(spanCauses('work.harness')[0]).toMatchObject({ message: '401 for key [REDACTED], check it' });
    expect(recorded().message).toBe('401 for key [REDACTED]');
    db.getStateDb().exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for (const file of Object.values(files)) {
      for (const suffix of ['', '-wal']) {
        let bytes = '';
        try { bytes = readFileSync(file + suffix, 'latin1'); } catch { /* no wal file */ }
        expect(bytes).not.toContain(secret.slice(0, 15));
      }
    }
  });
});

// ---------------------------------------------------------------------------
// A card that stops twice, and run-level causes
// ---------------------------------------------------------------------------

it('a card held for a person and scrapped at its deadline in the same attempt reports the scrap', async () => {
  await driveToHumanHold('scrap');
  expect(cardCause()?.code).toBe('awaiting_human');
  const stop = await driveToHumanHold('scrap', { now: () => 100_000 });
  expect(db.getCard(RUN, CARD)).toMatchObject({ lane: 'scrap', attempt: 0 });
  expect(cardCause()).toMatchObject({ code: 'hold_timed_out', detail: { applied: 'scrap' } });
  // The log keeps the first terminal row of the attempt, which is why the card carries its own.
  expect(terminals().map((t) => t.cause?.code)).toEqual(['awaiting_human']);
  expect(stop).toMatchObject({ code: 'cards_stopped', detail: { scrapped: 1, held: 0 } });
  const [stopped] = buildRunStatus(db, RUN, 100_000).stopped_cards;
  expect(stopped).toMatchObject({ lane: 'scrap', station: 'pick', cause: { code: 'hold_timed_out' } });
  expect(stopped!.reason).toBe(stopped!.cause!.message);
});

describe('what happens to a human hold’s cause', () => {
  function correlationId(): string {
    const held = cardCause();
    if (held?.code !== 'awaiting_human') throw new Error('not held for a person');
    return held.detail.correlation_id;
  }

  it('escalate at the deadline replaces it', async () => {
    await driveToHumanHold('escalate');
    applyHoldTimeout(db, correlationId(), 'escalate', RUN);
    expect(db.getCard(RUN, CARD)).toMatchObject({ lane: 'hold', status: 'held' });
    expect(cardCause()).toMatchObject({ code: 'hold_timed_out', detail: { applied: 'escalate' } });
  });

  it('proceed_with_findings at the deadline clears it', async () => {
    await driveToHumanHold('proceed_with_findings');
    applyHoldTimeout(db, correlationId(), 'proceed_with_findings', RUN);
    expect(db.getCard(RUN, CARD)).toMatchObject({ status: 'ready' });
    expect(cardCause()).toBeNull();
  });

  it('a reply clears it', async () => {
    await driveToHumanHold();
    expect(applyHitlReply(db, correlationId(), 'a', RUN)).toMatchObject({ resumed: true });
    expect(cardCause()).toBeNull();
  });
});

describe('runExecutor returns why the run stopped', () => {
  it('null when every card is at done', async () => {
    seed('work');
    expect(await drive({ stations: deterministic('true') })).toBeNull();
  });

  it('budget_exceeded for tokens, over a scrapped card in the same run', async () => {
    seed('work');
    seed('one', { id: 'c2' });
    const stations = deterministic('false') + transform('one', 'two') + transform('two', 'done');
    const stop = await drive({ stations, budgets: '  run: { wall_clock_minutes: 60, max_tokens: 12 }' }, { adapter: model(() => ({ idea: 'x' })) });
    expect(recorded()).toMatchObject({ code: 'nonzero_exit' });
    expect(stop).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'tokens', limit: 12, used: 15 } });
  });

  it('budget_exceeded for the wall clock', async () => {
    seed('work');
    const clock = virtualClock();
    const adapter = model(() => { clock.advance(400); return { idea: 'x' }; });
    const stations = transform('work', 'two') + transform('two', 'done');
    const stop = await drive({ stations, budgets: '  run: { wall_clock_minutes: 5, max_tokens: 1000 }' }, { adapter, now: clock.now });
    expect(stop).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'wall_clock', limit: 300, used: 400 } });
  });

  it('budget_exceeded with the caller’s own figures when a parent run’s budget is spent', async () => {
    seed('work');
    const stop = await drive({ stations: transform('work', 'two') + transform('two', 'done') }, { adapter: model(() => ({ idea: 'x' })), callerBudgets: [{ limit: 14 }] });
    expect(stop).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'tokens', limit: 14, used: 15 } });
  });

  it('rate_limited, not budget_exceeded, when the budget only ended the wait for a provider', async () => {
    seed('work');
    const reset = Date.now() + 3_600_000;
    const stop = await drive({
      stations: HARNESS_STATION, harness: throwing('harness-rate-limited', 'session limit', { resetAtMs: reset }),
      budgets: '  run: { wall_clock_minutes: 1, max_tokens: 1000 }',
    });
    expect(stop).toMatchObject({ code: 'rate_limited', detail: { budget: 'wall_clock' } });
    if (stop?.code !== 'rate_limited') throw new Error('unreachable');
    expect(new Date(stop.detail.release_at).toISOString()).toBe(stop.detail.release_at);
  });

  it('budget_exceeded, not rate_limited, when the provider’s reset passed during the call', async () => {
    seed('work');
    const clock = virtualClock();
    const adapter = harness(() => {
      clock.advance(400);
      throw Object.assign(new Error('session limit'), { code: 'harness-rate-limited', usage: { tokens: 50, cost: 0 } });
    });
    const stop = await drive({ stations: HARNESS_STATION, harness: adapter, budgets: '  run: { wall_clock_minutes: 60, max_tokens: 10 }' }, { now: clock.now });
    expect(stop).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'tokens', used: 50 } });
  });

  it('awaiting_human when the reply arrives just as the run stops for it', async () => {
    const stop = await driveToHumanHold('escalate', {
      onHalt: () => db.getStateDb().run("UPDATE cards SET status = 'ready', stop_cause_json = NULL"),
    });
    expect(stop).toMatchObject({ code: 'awaiting_human', detail: { card_ids: [CARD] } });
  });

  it('stalled when a card has no legal action', async () => {
    seed('work', { status: 'done_pending_ack' });
    const stop = await drive({ stations: deterministic('true') });
    expect(stop).toMatchObject({ code: 'stalled', detail: { blocking_reason: 'no_legal_action' } });
  });

  it('awaiting_human only when nothing else stopped: a scrapped sibling makes it cards_stopped', async () => {
    db.insertCard({ run_id: RUN, id: 'c0', parent_id: null, lane: 'scrap', status: 'scrapped', attempt: 0, wave: 0, owned_paths: [], rework_count: 0 });
    expect(await driveToHumanHold()).toMatchObject({ code: 'cards_stopped', detail: { scrapped: 1, held: 1 } });
  });

  it('awaiting_human counts a parent waiting on the held child, and names only the held card', async () => {
    seed('plan', { id: 'parent', status: 'awaiting_children' });
    seed('pick', { parent_id: 'parent' });
    fakeSlack(() => Response.json({ ok: true, ts: '1.1' }));
    const stop = await drive({
      stations: FAN_OUT + rankStation('candidates_from: candidates.json'),
      files: { 'candidates.json': JSON.stringify([{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]) },
      extra: SLACK_CHANNEL(', uses: [hitl], hold_timeout_seconds: 60, on_timeout: escalate'),
    });
    expect(stop).toMatchObject({ code: 'awaiting_human', detail: { card_ids: [CARD] } });
  });
});

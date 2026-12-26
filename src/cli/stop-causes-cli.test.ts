/**
 * Run-level stop causes (issue #217) through the CLI: what `conduit run` and
 * `conduit resume` record, and what `run status` and `run export` read back.
 * The engine is the real one unless a test needs a process to die.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureCheckpointSchema, writePendingIntent } from '../checkpoint/checkpoint';
import { runExecutor } from '../controller/executor';
import { openConduitDB, SCHEMA_VERSION, type ConduitDB } from '../persistence/db';
import { leaseClaimFor } from '../run/run-lock';
import { getRunState, getRunStopCause } from '../run/run-state';
import { cardStop } from '../run/stop-cause';
import { createOpenAiAdapter } from '../worker/openai-adapter';
import { main, type CliDeps, type RunEngineArgs } from './main';

const RUN = 'job-1';
/** Above the kernel's pid_max, so it never names a live process. */
const DEAD_PID = 2 ** 30;

const head = (wallClockMinutes = 10) => `
flow: stop-causes-cli
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: ${wallClockMinutes}, max_tokens: 100000 }
  per_card: { max_execution_attempts: 1 }
  liveness: { no_progress_minutes: 1000 }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: ["true", "false"] } }
stations:
`;
const command = (id: string, name: string, next: string) =>
  `  - { id: ${id}, worker: { kind: deterministic, command: "${name}" }, inputs: [in.json], next: ${next} }\n`;
const TRANSFORM = `
  - id: draft
    worker:
      kind: transform
      model: m
      prompt_file: p.md
      prompt_version: "1"
      output_schema: { fields: [{ name: idea, type: string, required: true }] }
    inputs: [in.json]
    outputs: [idea.json]
    next: done
`;

let dir: string;
let db: ConduitDB;
let paths: { stateDbPath: string; journalDbPath: string };
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-stop-causes-cli-'));
  paths = { stateDbPath: join(dir, 'state.db'), journalDbPath: join(dir, 'journal.db') };
  process.env.CONDUIT_STATE_DB = paths.stateDbPath;
  process.env.CONDUIT_JOURNAL_DB = paths.journalDbPath;
  db = openConduitDB(paths);
  writeFileSync(join(dir, 'p.md'), 'Idea from {{in.json}}');
});

afterEach(() => {
  db.close();
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

function writeFlow(yaml: string): string {
  const path = join(dir, 'flow.yaml');
  writeFileSync(path, yaml);
  return path;
}

async function conduit(argv: string[], over: Partial<CliDeps> = {}): Promise<{ code: number; out: string[]; json: any }> {
  const out: string[] = [];
  const code = await main(argv, {
    io: { out: (l) => out.push(l), err: () => {} },
    now: () => Math.floor(Date.now() / 1000),
    db,
    adapter: { call: async () => { throw new Error('no model call expected'); } },
    runEngine: runExecutor,
    prereqs: [],
    ...over,
  });
  let json: unknown;
  try { json = JSON.parse(out.join('\n')); } catch { /* text output */ }
  return { code, out, json };
}

const flowPath = () => join(dir, 'flow.yaml');
const start = (over: Partial<CliDeps> = {}) => conduit(['run', flowPath(), '--run-id', RUN, '--input-inline', '{"a":1}', '--json'], over);
const resume = (over: Partial<CliDeps> = {}) => conduit(['resume', flowPath(), '--run', RUN, '--json'], over);
const status = async () => (await conduit(['run', 'status', '--run', RUN, '--json'])).json;
const statusText = async () => (await conduit(['run', 'status', '--run', RUN])).out[0];

/** Leaves the run halted with its entry card ready, for `resume` to pick up. */
const idleEngine = async () => {};

/** The real engine on a clock that moves ten minutes at every read, as slow stations would make it. */
const slowEngine = (args: RunEngineArgs) => {
  const base = args.now();
  let reads = 0;
  return runExecutor({ ...args, now: () => base + 600 * reads++ });
};

function gateway(httpStatus: number): Partial<CliDeps> {
  const env = { OPENAI_API_KEY: 'test-key', CONDUIT_BASE_URL: 'http://gateway.invalid' };
  const fetchFn = (async () => Response.json({ error: { message: 'context window exceeded' } }, { status: httpStatus })) as unknown as typeof fetch;
  return { adapter: createOpenAiAdapter({ fetchFn, env, sleepFn: async () => {} }) };
}

describe('three runs that all read halted/halted differ by cause, for run and for resume', () => {
  const via = {
    run: async (over?: Partial<CliDeps>) => start(over),
    resume: async (over?: Partial<CliDeps>) => {
      await start({ runEngine: idleEngine });
      expect(getRunStopCause(db, RUN)).toBeNull();
      return resume(over);
    },
  };

  describe.each(Object.entries(via))('conduit %s', (_name, drive) => {
    it('a command that fails until its card is scrapped: cards_stopped', async () => {
      writeFlow(head() + command('work', 'false', 'done'));
      const { json } = await drive();
      expect(json).toMatchObject({
        outcome: 'halted',
        cause: { code: 'cards_stopped', detail: { scrapped: 1, held: 0 } },
        stopped_cards: [{ station: 'work', cause: { code: 'nonzero_exit', detail: { exit_code: 1, attempts: 1 } } }],
      });
      expect(await status()).toEqual(json);
    });

    it('a spent wall-clock budget: budget_exceeded', async () => {
      writeFlow(head(5) + command('one', 'true', 'two') + command('two', 'true', 'done'));
      const { json } = await drive({ runEngine: slowEngine });
      expect(json).toMatchObject({
        state: 'halted', outcome: 'halted', stopped_cards: [],
        cause: { code: 'budget_exceeded', detail: { budget: 'wall_clock', limit: 300 } },
      });
      expect(json.cause.detail.used).toBeGreaterThanOrEqual(300);
      expect(await statusText()).toContain('halted (budget_exceeded: wall_clock) with 1 unfinished card; resume with: conduit resume');
    });

    it('a gateway that answers HTTP 400: engine_error with the status', async () => {
      writeFlow(head() + TRANSFORM);
      const { code, json } = await drive(gateway(400));
      expect(code).toBe(1);
      expect(json).toMatchObject({ schema: 'conduit.error/v1', code: 'engine_error' });
      expect(await status()).toMatchObject({
        state: 'halted', outcome: 'halted', driven: false, stopped_cards: [],
        cause: { code: 'engine_error', detail: { http_status: 400 }, message: expect.stringContaining('context window exceeded') },
      });
      expect(await statusText()).toContain('halted (engine_error: HTTP 400) with 1 unfinished card');
    });
  });
});

describe('what clears a cause', () => {
  it('a resume that completes the run', async () => {
    writeFlow(head() + command('work', 'true', 'done'));
    await start({ runEngine: async () => { throw new Error('boom'); } });
    expect(await status()).toMatchObject({ cause: { code: 'engine_error', detail: {}, message: 'boom' } });
    expect((await resume()).json).toMatchObject({ outcome: 'complete', cause: null });
    expect(db.getStateDb().query('SELECT stop_cause_json AS json FROM runs').get()).toEqual({ json: null });
  });

  it('a live driver hides the last exit’s, and a resume clears it before the engine runs', async () => {
    writeFlow(head() + command('work', 'true', 'done'));
    await start({ runEngine: async () => { throw new Error('boom'); } });
    let seen: unknown;
    await resume({
      runEngine: async (args: RunEngineArgs) => {
        seen = args.db.getStateDb().query('SELECT stop_cause_json AS json FROM runs').get();
        expect(getRunStopCause(args.db, RUN)).toBeNull();
      },
    });
    expect(seen).toEqual({ json: null });
  });
});

describe('a run the engine never drove to an end', () => {
  it('launch_failed: the launch failed before a card was seeded, with the reason', async () => {
    writeFlow(head() + command('work', 'true', 'done'));
    // No input and no card: nothing to seed.
    await conduit(['run', flowPath(), '--run-id', RUN, '--json']);
    expect(await status()).toMatchObject({
      state: 'launch_failed', cause: { code: 'launch_failed', detail: {}, message: expect.stringContaining('nothing to seed') },
    });
  });

  it('launch_failed, not driver_died, for a launch killed before it recorded anything', async () => {
    db.insertRun({ run_id: RUN, flow: flowPath(), input_fingerprint: 'fp', status: 'running', holder_pid: DEAD_PID, holder_start_time: 1, lease_acquired_at: 1 });
    expect(await status()).toMatchObject({ state: 'launch_failed', cause: { code: 'launch_failed' } });
  });

  it('driver_died is derived from a dead holder that recorded nothing, and is never stored', async () => {
    writeFlow(head() + command('work', 'true', 'done'));
    await start({ runEngine: async () => { throw new Error('boom'); } });
    const state = db.getStateDb();
    // The driver recorded its cause but could not release the lease: the cause stands.
    state.query('UPDATE runs SET holder_pid = ?, holder_start_time = 1, lease_acquired_at = 1').run(DEAD_PID);
    expect(await status()).toMatchObject({ driven: false, cause: { code: 'engine_error', message: 'boom' } });
    // Taking the lease clears the cause, so a driver that died later left none.
    state.query('UPDATE runs SET stop_cause_json = NULL').run();
    expect(await status()).toMatchObject({ state: 'halted', driven: false, cause: { code: 'driver_died', detail: {} } });
    expect(await statusText()).toContain('halted (driver_died) with 1 unfinished card');
    expect(state.query('SELECT stop_cause_json AS json FROM runs').get()).toEqual({ json: null });
    // The same row with a live holder is being driven, so nothing stopped it.
    const live = leaseClaimFor(process.pid, 1);
    state.query('UPDATE runs SET holder_pid = ?, holder_start_time = ?').run(live.pid, live.startTime ?? null);
    expect(getRunStopCause(db, RUN)).toBeNull();
    // With no unfinished card there is nothing the dead driver left undone.
    state.query("UPDATE cards SET lane = 'scrap', status = 'scrapped'").run();
    state.query('UPDATE runs SET holder_pid = ?, holder_start_time = 1').run(DEAD_PID);
    expect(getRunStopCause(db, RUN)).toBeNull();
  });
});

it('resume holds a card whose effect may have landed, naming the outbox key', async () => {
  writeFlow(`${head()}  - { id: work, worker: { kind: deterministic, command: "true" }, effectful: true, inputs: [in.json], next: done }\n`);
  await start({ runEngine: idleEngine });
  const cardId = `entry-${RUN}`;
  ensureCheckpointSchema(db.getStateDb());
  writePendingIntent(db.getStateDb(), { run: RUN, flow: '1', card: cardId, station: 'work', attempt: 0, idempotencyKey: 'key-1', intent: {} });
  const { json } = await resume();
  const cause = { code: 'effect_unresolved', detail: { idempotency_key: 'key-1' }, message: expect.any(String) };
  expect(json).toMatchObject({
    state: 'held', cause: { code: 'cards_stopped', detail: { scrapped: 0, held: 1 } },
    stopped_cards: [{ card_id: cardId, station: 'work', cause }],
  });
  const exported = (await conduit(['run', 'export', '--run', RUN])).json;
  expect(exported.card_log).toContainEqual(expect.objectContaining({ kind: 'terminal', station: 'work', cause }));
  // A second resume finds the card already held and adds nothing.
  await resume();
  expect((await conduit(['run', 'export', '--run', RUN])).json.card_log).toHaveLength(exported.card_log.length);
});

it('resume holds a card with an unresolved effect even when the journal cannot be written', async () => {
  writeFlow(`${head()}  - { id: work, worker: { kind: deterministic, command: "true" }, effectful: true, inputs: [in.json], next: done }\n`);
  await start({ runEngine: idleEngine });
  const cardId = `entry-${RUN}`;
  ensureCheckpointSchema(db.getStateDb());
  writePendingIntent(db.getStateDb(), { run: RUN, flow: '1', card: cardId, station: 'work', attempt: 0, idempotencyKey: 'key-1', intent: {} });
  const append = db.appendCardLog;
  db.appendCardLog = () => { throw new Error('disk full'); };
  try { await resume().catch(() => {}); } finally { db.appendCardLog = append; }
  expect(db.getCard(RUN, cardId)).toMatchObject({ lane: 'hold', status: 'held' });
  expect((await status()).stopped_cards).toMatchObject([{ cause: { code: 'effect_unresolved' }, reason: expect.stringContaining('key-1') }]);
});

it('run export carries causes on card_log rows and in span attributes', async () => {
  writeFlow(head().replace('max_execution_attempts: 1', 'max_execution_attempts: 2') + command('work', 'false', 'done'));
  await start();
  const { json } = await conduit(['run', 'export', '--run', RUN]);
  const failed = { code: 'nonzero_exit', detail: { exit_code: 1 }, message: expect.stringContaining('exit 1') };
  expect(json.card_log.find((e: any) => e.kind === 'terminal').cause).toEqual({ ...failed, detail: { exit_code: 1, attempts: 2 } });
  expect(json.card_log.find((e: any) => e.kind === 'entered_lane').cause).toBeNull();
  expect(json.spans.map((s: any) => [s.span, s.attributes.cause])).toContainEqual(['deterministic.retry', failed]);
});

describe('opening a database from before stop causes', () => {
  it.each([13, 14])('v%d migrates, and its rows read back with a null cause', (version) => {
    db.insertRun({ run_id: RUN, flow: '/f.yaml', input_fingerprint: 'fp', status: 'halted', outcome: 'halted' });
    db.insertCard({ run_id: RUN, id: 'c', parent_id: null, lane: 'scrap', status: 'scrapped', attempt: 1, wave: 0, owned_paths: [], rework_count: 0 });
    db.insertCard({ run_id: RUN, id: 'd', parent_id: null, lane: 'work', status: 'ready', attempt: 0, wave: 0, owned_paths: [], rework_count: 0 });
    db.appendCardLog({ runId: RUN, cardId: 'c', station: 'work', attempt: 1, kind: 'terminal', reason: 'why', cause: cardStop('kernel_error', {}, 'why') });
    db.close();
    const state = new Database(paths.stateDbPath);
    // Bun 1.3's SQLite cannot drop a last column that follows a comment, so add one after it.
    state.exec('ALTER TABLE runs ADD COLUMN spare TEXT');
    state.exec('ALTER TABLE cards DROP COLUMN stop_cause_json; ALTER TABLE runs DROP COLUMN stop_cause_json;');
    if (version === 13) {
      for (const column of ['flow_version', 'resume_attempts', 'resume_stopped', 'resume_claim', 'halt_cause']) {
        state.exec(`ALTER TABLE runs DROP COLUMN ${column}`);
      }
    }
    state.exec(`PRAGMA user_version = ${version}`);
    state.close();
    const journal = new Database(paths.journalDbPath);
    journal.exec('ALTER TABLE card_log DROP COLUMN cause_json');
    journal.close();

    for (let open = 0; open < 2; open++) {
      db = openConduitDB(paths);
      expect(db.getStateDb().query('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(getRunStopCause(db, RUN)).toBeNull();
      expect(getRunState(db, RUN)).toEqual({ status: 'halted', unfinished: 1, flow: '/f.yaml', cause: null });
      expect(db.getStateDb().query('SELECT stop_cause_json AS json FROM cards').all()).toEqual([{ json: null }, { json: null }]);
      expect(db.getCardLogForRun(RUN, 'c')).toMatchObject([{ kind: 'terminal', reason: 'why', cause: null }]);
      if (open === 0) db.close();
    }
  });
});

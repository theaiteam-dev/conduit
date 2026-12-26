/**
 * The CLI side of the JSON run objects (issue #216): the read commands never
 * write, stdout holds one object, and every failure has its code.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { leaseClaimFor } from '../run/run-lock';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, SCHEMA_VERSION, SchemaMismatchError, withReadOnlyConduitDB, type ConduitDB } from '../persistence/db';
import { leaseClaimFor } from '../run/run-lock';
import { main, type CliDeps, type RunEngineArgs, type WorkerPoolArgs } from './main';
import { hasFlag, runReadCommand, wantsJson } from './run-json-commands';

const FLOW = `
flow: run-json-cli
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 10, max_tokens: 1000 }
  per_card: { max_execution_attempts: 4 }
  liveness: { no_progress_minutes: 3 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: ideate
    worker:
      kind: transform
      model: m
      prompt_file: ideate.md
      prompt_version: "1"
      output_schema:
        fields:
          - { name: idea, type: string, required: true }
    inputs: [request.json]
    outputs: [idea.json]
    next: done
`;

let dir: string;
let statePath: string;
let journalPath: string;
let flowPath: string;
let db: ConduitDB;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-run-json-cli-'));
  mkdirSync(join(dir, 'db'));
  statePath = join(dir, 'db', 'state.db');
  journalPath = join(dir, 'db', 'journal.db');
  flowPath = join(dir, 'flow.yaml');
  writeFileSync(flowPath, FLOW);
  writeFileSync(join(dir, 'ideate.md'), 'Idea from {{request.json}}');
  process.env.CONDUIT_STATE_DB = statePath;
  process.env.CONDUIT_JOURNAL_DB = journalPath;
  db = openConduitDB({ stateDbPath: statePath, journalDbPath: journalPath });
});

afterEach(() => {
  try {
    db.close();
  } catch {
    /* closed by the test */
  }
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

interface Result {
  code: number;
  out: string[];
  err: string[];
  /** The one line of stdout, parsed. */
  json: any;
}

async function conduit(argv: string[], over: Partial<CliDeps> = {}): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    now: () => Math.floor(Date.now() / 1000),
    db,
    adapter: { call: async () => { throw new Error('no model call expected'); } },
    runEngine: async () => { throw new Error('no engine expected'); },
    prereqs: [{ name: 'noop', check: () => ({ ok: true, detail: 'fine' }) }],
    ...over,
  });
  let json: unknown;
  try {
    if (out.length === 1) json = JSON.parse(out[0]!);
  } catch {
    /* text output */
  }
  return { code, out, err, json };
}

/** An engine that leaves the run's entry card where `lane` says. */
const engine = (lane: string, status: string) => async (args: RunEngineArgs) => {
  args.db.getStateDb().prepare('UPDATE cards SET lane = ?, status = ? WHERE run_id = ?').run(lane, status, args.runId!);
};

const run = (args: string[], over: Partial<CliDeps> = {}) =>
  conduit(['run', flowPath, '--run-id', 'job-1', '--input-inline', '{"a":1}', ...args], over);

function errorOf(result: Result): string {
  expect(result.json).toEqual({ schema: 'conduit.error/v1', code: expect.any(String), message: expect.any(String) });
  expect(result.code).not.toBe(0);
  return result.json.code;
}

function seedRun(runId: string): void {
  db.insertRun({ run_id: runId, flow: flowPath, input_fingerprint: 'fp', status: 'done', outcome: 'complete' });
}

describe('which command promises JSON', () => {
  it("a flag's value is not a flag", () => {
    expect(hasFlag(['run', 'f.yaml', '--input-inline', '--json'], '--json')).toBe(false);
    expect(wantsJson(['run', 'f.yaml', '--input-inline', '--json', '--json'])).toBe(true);
    expect(wantsJson(['resume', '--json', 'f.yaml'])).toBe(true);
    expect(wantsJson(['run', 'status', '--run', '--json'])).toBe(true);
  });

  it('run status is a read command only with --json, usage and export always are', () => {
    expect(runReadCommand(['run', 'status', '--run', 'x'])).toBeNull();
    expect(runReadCommand(['run', 'status', '--run', 'x', '--json'])).toBe('status');
    expect(runReadCommand(['run', 'usage', '--run', 'x'])).toBe('usage');
    expect(wantsJson(['run', 'usage', '--run', 'x'])).toBe(false);
    expect(wantsJson(['run', 'export', '--run', 'x'])).toBe(true);
    expect(wantsJson(['run', 'delete', '--run', 'x', '--json'])).toBe(false);
    expect(wantsJson(['doctor', '--json'])).toBe(false);
  });
});

it('the text status names a card that waits for a host lock, also next to a held card (issue #230)', async () => {
  const { pid, startTime } = leaseClaimFor(process.pid, 100);
  db.insertRun({
    run_id: 'job-1', flow: flowPath, input_fingerprint: 'fp', status: 'running',
    holder_pid: pid, holder_start_time: startTime, lease_acquired_at: 100,
  });
  const card = (id: string, status: 'ready' | 'held') =>
    db.insertCard({ run_id: 'job-1', id, parent_id: null, lane: 'render', status, attempt: 0, wave: 0, owned_paths: [], rework_count: 0 });
  card('stopped', 'held');
  card('queued', 'ready');
  db.appendJournalSpan({
    runId: 'job-1', cardId: 'queued', station: 'render', attempt: 0, name: 'render.host-lock-wait', attributes: { host_lock: 'gpu', since: 200 },
  });
  const text = async () => (await conduit(['run', 'status', '--run', 'job-1'])).out.join('\n');
  expect(await text()).toContain("card queued waits for host lock 'gpu' at station 'render' since 1970-01-01T00:03:20.000Z");
  db.getStateDb().exec('UPDATE runs SET holder_pid = NULL');
  expect(await text()).not.toContain('waits for host lock');
});

describe('the read commands', () => {
  const READS = [
    ['run', 'status', '--run', 'job-1', '--json'],
    ['run', 'usage', '--run', 'job-1', '--json'],
    ['run', 'usage', '--run', 'job-1'],
    ['run', 'export', '--run', 'job-1', '--harness-events'],
  ];

  it('leave both database files byte-identical', async () => {
    seedRun('job-1');
    db.appendJournalSpan({
      runId: 'job-1', cardId: 'c', station: 'ideate', attempt: 0, name: 'ideate.transform',
      usage: { model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.1 },
    });
    // Settle the kernel's WAL first, so only a reader could change a byte.
    for (const path of [statePath, journalPath]) {
      const file = new Database(path);
      file.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      file.close();
    }
    db.close();
    const bytes = () => [statePath, journalPath].map((path) => readFileSync(path).toString('base64'));
    const before = bytes();
    for (const argv of READS) expect(await conduit(argv)).toMatchObject({ code: 0, err: [] });
    expect(bytes()).toEqual(before);
  });

  it('read rows a live engine has committed and not yet checkpointed', async () => {
    seedRun('job-1');
    expect((await conduit(READS[0]!)).json).toMatchObject({ state: 'terminal', outcome: 'complete' });
  });

  it('create nothing when the databases are missing', async () => {
    db.close();
    rmSync(join(dir, 'db'), { recursive: true });
    mkdirSync(join(dir, 'db'));
    for (const argv of READS) {
      const result = await conduit(argv);
      if (wantsJson(argv)) expect(errorOf(result)).toBe('database_not_found');
      else expect(result).toMatchObject({ code: 1, out: [], err: [expect.stringContaining('state database not found')] });
    }
    expect(readdirSync(join(dir, 'db'))).toEqual([]);
  });

  it('a missing journal is reported too', async () => {
    seedRun('job-1');
    db.close();
    rmSync(journalPath);
    const result = await conduit(READS[0]!);
    expect(errorOf(result)).toBe('database_not_found');
    expect(result.json.message).toContain('journal database');
  });

  it.each([SCHEMA_VERSION - 1, SCHEMA_VERSION + 1])('refuse a state DB at version %d and do not migrate it', async (version) => {
    db.getStateDb().exec(`PRAGMA user_version = ${version}`);
    db.close();
    for (const argv of READS.filter(wantsJson)) expect(errorOf(await conduit(argv))).toBe('schema_mismatch');
    const file = new Database(statePath, { readonly: true });
    expect(file.query('PRAGMA user_version').get()).toEqual({ user_version: version });
    file.close();
  });

  it('report a journal that lacks a column this binary reads as a schema mismatch', async () => {
    seedRun('job-1');
    db.close();
    const file = new Database(journalPath);
    file.exec('ALTER TABLE journal DROP COLUMN invocation_id');
    file.close();
    expect(errorOf(await conduit(READS[3]!))).toBe('schema_mismatch');
  });

  it('a query that is wrong for a journal of this version is not called a mismatch', () => {
    db.close();
    const read = () =>
      withReadOnlyConduitDB({ stateDbPath: statePath, journalDbPath: journalPath }, (ro) =>
        ro.getStateDb().query('SELECT nope FROM runs').get(),
      );
    expect(read).toThrow('no such column: nope');
    expect(read).not.toThrow(SchemaMismatchError);
  });

  it('a --run with no id is a JSON error', async () => {
    expect(errorOf(await conduit(['run', 'status', '--run', '--json']))).toBe('usage');
  });

  it('an unknown run is a state to status, and an error to usage and export', async () => {
    expect(await conduit(READS[0]!)).toMatchObject({ code: 1, json: { run_id: 'job-1', state: 'not_found' } });
    expect(errorOf(await conduit(READS[1]!))).toBe('run_not_found');
    expect(errorOf(await conduit(READS[3]!))).toBe('run_not_found');
    expect(await conduit(READS[2]!)).toMatchObject({ code: 1, out: [], err: ['error: run job-1 is not in the state database'] });
  });

  it('find a run by its flow id and run key', async () => {
    seedRun('keyed');
    db.upsertKeyedRun({ runId: 'keyed', flowId: 'pr-review', flowPath, runKey: ['acme/app', '7'], maxPasses: null });
    const key = ['--flow', 'pr-review', '--run-key', 'acme/app', '--run-key', '7'];
    expect((await conduit(['run', 'status', ...key, '--json'])).json).toMatchObject({
      run_id: 'keyed', state: 'terminal', ingress: { run_key: ['acme/app', '7'] },
    });
    expect((await conduit(['run', 'usage', ...key, '--json'])).json.run_id).toBe('keyed');
    expect((await conduit(['run', 'export', ...key])).json.run_id).toBe('keyed');
    expect((await conduit(['run', 'status', ...key])).out).toEqual(['run keyed: terminal (outcome=complete)']);
    const other = ['--flow', 'pr-review', '--run-key', '7', '--run-key', 'acme/app'];
    expect((await conduit(['run', 'status', ...other, '--json'])).json).toMatchObject({ state: 'not_found' });
    expect(errorOf(await conduit(['run', 'usage', ...other, '--json']))).toBe('run_not_found');
  });

  it.each([
    [[]],
    [['--run', 'a', '--flow', 'f', '--run-key', 'k']],
    [['--flow', 'f']],
    [['--run-key', 'k']],
    [['--run']],
    [['--run', 'a', '--bogus']],
  ])('%j is a usage error', async (args) => {
    for (const sub of ['status', 'usage', 'export']) {
      expect(errorOf(await conduit(['run', sub, '--json', ...args]))).toBe('usage');
    }
  });

  it('text status refuses both forms at once, and a half-given key', async () => {
    for (const args of [['--run', 'a', '--flow', 'f', '--run-key', 'k'], ['--flow', 'f']]) {
      expect(await conduit(['run', 'status', ...args])).toMatchObject({ code: 1, out: [], err: [expect.stringContaining('usage:')] });
    }
  });

  it('a malformed run id has its own code', async () => {
    expect(errorOf(await conduit(['run', 'status', '--run', 'a b', '--json']))).toBe('invalid_run_id');
  });
});

describe('run --json and resume --json', () => {
  it('print the same object as run status --json, and send everything else to stderr', async () => {
    const result = await run(['--json'], { runEngine: engine('done', 'complete') });
    expect(result).toMatchObject({ code: 0, json: { state: 'terminal', outcome: 'complete', driven: false } });
    expect(result.err).toContain('  noop: ok — fine');
    expect(result.json).toEqual((await conduit(['run', 'status', '--run', 'job-1', '--json'])).json);
  });

  it('without --json, the probes stay on stdout', async () => {
    const result = await run([], { runEngine: engine('done', 'complete') });
    expect(result).toMatchObject({ code: 0, out: ['  noop: ok — fine'] });
  });

  it('a run that fails exits 1 with its status, not an error', async () => {
    const result = await run(['--json'], { runEngine: engine('scrap', 'scrapped') });
    expect(result).toMatchObject({
      code: 1,
      json: { schema: 'conduit.run-status/v1', state: 'terminal', outcome: 'halted', stopped_cards: [{ lane: 'scrap' }] },
    });
  });

  it('a repeat of a finished run reports its state', async () => {
    await run([], { runEngine: engine('done', 'complete') });
    expect(await run(['--json'])).toMatchObject({ code: 0, json: { outcome: 'complete' } });
  });

  it('resume exits 0 for a run that halts again, and the object says so', async () => {
    await run([], { runEngine: engine('ideate', 'ready') });
    const resume = ['resume', flowPath, '--run', 'job-1', '--json'];
    expect(await conduit(resume, { runEngine: engine('ideate', 'ready') })).toMatchObject({
      code: 0, json: { state: 'halted', outcome: 'halted', cards: { unfinished: 1 } },
    });
    expect(await conduit(resume, { runEngine: engine('done', 'complete') })).toMatchObject({
      code: 0, json: { state: 'terminal', outcome: 'complete' },
    });
  });

  it('tell the worker pool to keep off stdout only with --json', async () => {
    const pools: WorkerPoolArgs[] = [];
    const makeWorkerPool = (args: WorkerPoolArgs) => {
      pools.push(args);
      return { spawn: () => { throw new Error('unused'); }, onMessage: () => {}, dispose: () => {} };
    };
    const over = { makeWorkerPool, runEngine: engine('ideate', 'ready') };
    await run(['--json', '--concurrency', '2'], over);
    await conduit(['resume', flowPath, '--run', 'job-1', '--json', '--concurrency', '2'], over);
    await conduit(['resume', flowPath, '--run', 'job-1', '--concurrency', '2'], over);
    expect(pools.map((p) => p.stdoutToStderr)).toEqual([true, true, false]);
  });

  describe('errors', () => {
    it.each([
      ['no flow', ['run', '--json']],
      ['a bad --concurrency', ['run', 'f.yaml', '--json', '--concurrency', '0']],
      ['a pass without a run id', ['run', 'f.yaml', '--json', '--append-pass']],
      ['resume without --run', ['resume', 'f.yaml', '--json']],
    ])('usage: %s', async (_name, argv) => {
      expect(errorOf(await conduit(argv))).toBe('usage');
    });

    it('usage: a run id already used for other input', async () => {
      await run([], { runEngine: engine('done', 'complete') });
      rmSync(join(dir, 'request.json'));
      expect(errorOf(await conduit(['run', flowPath, '--run-id', 'job-1', '--input-inline', '{}', '--json']))).toBe('usage');
    });

    it('preflight_failed names the probe', async () => {
      const result = await run(['--json'], { prereqs: [{ name: 'gateway', check: () => ({ ok: false, detail: 'unset' }) }] });
      expect(errorOf(result)).toBe('preflight_failed');
      expect(result.json.message).toBe('gateway: unset');
    });

    it('invalid_flow carries every validation error', async () => {
      writeFileSync(flowPath, FLOW.replace('kind: transform', 'kind: agentic'));
      const result = await run(['--json']);
      expect(errorOf(result)).toBe('invalid_flow');
      expect(result.json.message).toContain('RETIRED_WORKER_KIND');
      expect(errorOf(await conduit(['resume', flowPath, '--run', 'job-1', '--json']))).toBe('invalid_flow');
    });

    it('invalid_run_id', async () => {
      expect(errorOf(await conduit(['run', flowPath, '--run-id', 'a b', '--json']))).toBe('invalid_run_id');
      expect(errorOf(await conduit(['resume', flowPath, '--run', 'a b', '--json']))).toBe('invalid_run_id');
    });

    it('run_locked while another live process drives the run', async () => {
      await run([], { runEngine: engine('ideate', 'ready') });
      const other = Bun.spawn(['sleep', '60']);
      try {
        const holder = leaseClaimFor(other.pid, 0);
        db.getStateDb().prepare('UPDATE runs SET holder_pid = ?, holder_start_time = ?').run(holder.pid, holder.startTime);
        expect(errorOf(await run(['--json']))).toBe('run_locked');
        expect(errorOf(await conduit(['resume', flowPath, '--run', 'job-1', '--json']))).toBe('run_locked');
        const pass = await run(['--append-pass', '--json']);
        expect(errorOf(pass)).toBe('run_locked');
        expect(pass.code).toBe(75);
      } finally {
        other.kill();
        await other.exited;
      }
    });

    it('pass_refused, with the exit code the listener reads', async () => {
      await run([], { runEngine: engine('ideate', 'ready') });
      const result = await run(['--append-pass', '--json']);
      expect(errorOf(result)).toBe('pass_refused');
      expect(result.code).toBe(3);
      expect(result.json.message).toContain('1 unfinished card(s)');
    });

    it('engine_error when the engine throws, and the run reads halted', async () => {
      const result = await run(['--json'], { runEngine: async () => { throw new Error('disk full'); } });
      expect(errorOf(result)).toBe('engine_error');
      expect(result).toMatchObject({ code: 1, json: { message: 'disk full' } });
      expect(result.err).toContain('fatal: disk full');
      expect((await conduit(['run', 'status', '--run', 'job-1', '--json'])).json).toMatchObject({ state: 'halted' });
    });
  });
});

/**
 * `conduit run --append-pass` (issue #36): start the next pass of a finished run.
 *
 * A keyed ingress run takes each event about its subject as a new pass. The
 * ordinary `conduit run --run-id X` cannot do that: it fingerprints the input,
 * so a second input is a run-id conflict, and `conduit resume` takes no new
 * input and has nothing to do once every card is terminal. `--append-pass`:
 *
 *   - requires an existing run with the same flow path and project root
 *     (else exit 1); the input fingerprint is NOT compared, and
 *     runs.input_fingerprint keeps the FIRST pass's value;
 *   - requires the run's previous pass to have concluded (every card in done
 *     or scrap, none held; a scrapped pass counts); a running, parked,
 *     card-holding, or unfinished run is refused with EXIT_PASS_REFUSED (3);
 *   - takes the run lease like any driving run; a live holder is
 *     EXIT_RUN_LEASE_CONFLICT (75);
 *   - rewrites the entry seed (the pre-staged-overwrite guard does not apply)
 *     and seeds `entry-<runId>-p<N>`, N from the cards table;
 *   - marks the run running and drives it through the same engine path;
 *   - caps the pass's token budget at what the run has left, since the run
 *     budget is a ceiling over every pass (refused when none is left);
 *   - records the ingress events named by `--pass-event` with the pass's
 *     entry card, and exits 0 without seeding when one was already consumed.
 *
 * `conduit resume` of a run with more than one pass applies the same budget
 * ceiling, and refuses when nothing is left.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import type { ModelAdapter, ModelCall } from '../worker/adapter';
import { runExecutor } from '../controller/executor';
import { EXIT_PASS_REFUSED, EXIT_RUN_LEASE_CONFLICT } from '../run/run-passes';
import { resumeInterruptedRuns } from '../ingress/interrupted';
import { createRunSlots } from '../ingress/run-slots';
import { runFlowVersion } from '../run/interruption';
import { getPinnedFlowVersion, main, type CliDeps, type CliIO, type RunEngineArgs } from './main';
import { peekRunLeaseHolder } from '../run/run-lock';
import { getRunState, getRunStopCause } from '../run/run-state';

function makeIO(): CliIO & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l) };
}

let db: ConduitDB;
let io: ReturnType<typeof makeIO>;
let flowRoot: string;

beforeEach(() => {
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  io = makeIO();
  flowRoot = mkdtempSync(join(tmpdir(), 'conduit-append-pass-'));
  writeFileSync(join(flowRoot, 'p.md'), 'Echo: {{in.json}}\n', 'utf-8');
});

afterEach(() => {
  db.close();
  rmSync(flowRoot, { recursive: true, force: true });
});

const RUN = 'igk-pr-loop-abc';

function writeFlow(maxTokens = 100_000): string {
  const yaml = `flow: pr-loop
flow_version: 1
project_root: .
terminal_lanes: [done, scrap, hold]
budgets:
  run: { wall_clock_minutes: 10, max_tokens: ${maxTokens} }
stations:
  - id: only
    worker:
      kind: transform
      role: writer
      model: test-model
      prompt_file: p.md
      prompt_version: "1"
      output_schema:
        fields:
          - { name: text, type: string, required: true }
    inputs: [in.json]
    outputs: [out.json]
    next: done
`;
  const flowPath = join(flowRoot, 'flow.yaml');
  writeFileSync(flowPath, yaml, 'utf-8');
  return flowPath;
}

/** An engine double that completes every ready card and records what it was given. */
function completingEngine(): { runEngine: (args: RunEngineArgs) => Promise<void>; calls: RunEngineArgs[] } {
  const calls: RunEngineArgs[] = [];
  return {
    calls,
    runEngine: async (args) => {
      calls.push(args);
      args.db
        .getStateDb()
        .prepare("UPDATE cards SET lane = 'done', status = 'complete' WHERE run_id = $r AND status = 'ready'")
        .run({ $r: args.runId ?? "" });
    },
  };
}

function makeDeps(over: Partial<CliDeps> = {}): CliDeps {
  return {
    io,
    now: () => 1_000,
    db,
    adapter: { async call() { return { text: '{"text":"x"}', inputTokens: 1, outputTokens: 1, costUsd: 0 }; } },
    runEngine: async () => {},
    prereqs: [{ name: 'noop', check: () => ({ ok: true }) }],
    ...over,
  };
}

function cardIds(runId = RUN): string[] {
  return (db.getStateDb().prepare('SELECT id FROM cards WHERE run_id = $r ORDER BY id').all({ $r: runId }) as Array<{ id: string }>).map((r) => r.id);
}

async function runPass1(flowPath: string, deps: CliDeps): Promise<number> {
  return main(['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":1}'], deps);
}

async function appendPass(flowPath: string, deps: CliDeps, input = '{"n":2}'): Promise<number> {
  return main(['run', flowPath, '--run-id', RUN, '--input-inline', input, '--append-pass'], deps);
}

it('records a real token halt on run and resume even when a pick arrives during exit', async () => {
  const flowPath = writeFlow(2);
  const deps = makeDeps({ runEngine: async args => {
    await runExecutor(args);
    db.getStateDb().exec(`INSERT OR REPLACE INTO pending_hitl_resumes
      SELECT run_id, id, lane, attempt FROM cards`);
  } });
  expect(await runPass1(flowPath, deps)).toBe(1);
  const verdict = () => db.getStateDb().query('SELECT halt_cause, holder_pid FROM runs').get();
  expect(verdict()).toEqual({ halt_cause: 'budget', holder_pid: null });
  expect(db.getCard(RUN, `entry-${RUN}`)?.lane).toBe('only');
  expect(await main(['resume', '--run', RUN, flowPath], deps)).toBe(0);
  expect(verdict()).toEqual({ halt_cause: 'budget', holder_pid: null });
  expect(db.getCard(RUN, `entry-${RUN}`)?.status).toBe('ready');
  expect(io.errors.filter(line => line.includes('tokens budget exceeded'))).toHaveLength(2);
});

it('publishes a clean halt and lease release together', async () => {
  db.getStateDb().exec(`
    CREATE TRIGGER require_verdict BEFORE UPDATE OF holder_pid ON runs
    WHEN NEW.holder_pid IS NULL AND NEW.outcome IS NOT 'halted'
    BEGIN SELECT RAISE(ABORT, 'lease released before verdict'); END
  `);
  expect(await runPass1(writeFlow(), makeDeps())).toBe(1);
  expect(db.getRun(RUN)).toMatchObject({ holder_pid: null, status: 'halted', outcome: 'halted' });
});

it('blocks automatic recovery of a deliberate halt when lease release fails', async () => {
  db.getStateDb().exec(`
    CREATE TRIGGER fail_release BEFORE UPDATE OF holder_pid ON runs
    WHEN NEW.holder_pid IS NULL BEGIN SELECT RAISE(ABORT, 'release failed'); END
  `);
  expect(await runPass1(writeFlow(), makeDeps())).toBe(1);
  expect(db.getRun(RUN)).toMatchObject({ holder_pid: process.pid, status: 'halted', outcome: 'halted' });
  expect(db.getStateDb().query('SELECT resume_stopped FROM runs').get()).toEqual({ resume_stopped: 1 });
  expect(io.errors.join(' ')).toContain('release failed');
});

it('does not overwrite a replacement driver on exit', async () => {
  const deps = makeDeps({ runEngine: async () => {
    db.getStateDb().exec("UPDATE runs SET holder_pid = 123456, status = 'running', outcome = NULL");
  } });
  await runPass1(writeFlow(), deps);
  expect(db.getRun(RUN)).toMatchObject({ holder_pid: 123456, status: 'running', outcome: null });
});

describe('conduit run --append-pass: happy path', () => {
  it('seeds entry-<run>-p2, rewrites the seed, drives the engine, and records the run done', async () => {
    const flowPath = writeFlow();
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    expect(await runPass1(flowPath, deps)).toBe(0);
    const fingerprint = db.getRun(RUN)!.input_fingerprint;

    expect(await appendPass(flowPath, deps)).toBe(0);

    expect(cardIds()).toEqual([`entry-${RUN}`, `entry-${RUN}-p2`]);
    expect(db.getCard(RUN, `entry-${RUN}-p2`)!.lane).toBe('done');
    expect(readFileSync(join(flowRoot, 'in.json'), 'utf-8')).toBe('{"n":2}');
    expect(engine.calls).toHaveLength(2);
    expect(engine.calls[1]!.runId).toBe(RUN);
    const run = db.getRun(RUN)!;
    expect(run.status).toBe('done');
    expect(run.outcome).toBe('complete');
    // The founding input keeps the fingerprint; passes do not rewrite it.
    expect(run.input_fingerprint).toBe(fingerprint);
  });

  it('numbers passes from the cards table', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    await runPass1(flowPath, deps);
    expect(await appendPass(flowPath, deps, '{"n":2}')).toBe(0);
    expect(await appendPass(flowPath, deps, '{"n":3}')).toBe(0);
    expect(cardIds()).toEqual([`entry-${RUN}`, `entry-${RUN}-p2`, `entry-${RUN}-p3`]);
  });

  it('gives the pass card the same owned paths as the first entry card', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    await runPass1(flowPath, deps);
    await appendPass(flowPath, deps);
    expect(db.getCard(RUN, `entry-${RUN}-p2`)!.owned_paths).toEqual(db.getCard(RUN, `entry-${RUN}`)!.owned_paths);
  });

  it('appends a pass to a run whose previous pass scrapped', async () => {
    const flowPath = writeFlow();
    const engine = completingEngine();
    await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }));
    const scrapping = async (args: RunEngineArgs) => {
      args.db.getStateDb().prepare("UPDATE cards SET lane = 'scrap', status = 'scrapped' WHERE run_id = $r AND status = 'ready'").run({ $r: args.runId ?? '' });
    };
    expect(await appendPass(flowPath, makeDeps({ runEngine: scrapping }), '{"n":2}')).toBe(1);
    expect(db.getRun(RUN)!.status).toBe('halted');

    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }), '{"n":3}')).toBe(0);
    expect(cardIds()).toEqual([`entry-${RUN}`, `entry-${RUN}-p2`, `entry-${RUN}-p3`]);
    expect(db.getCard(RUN, `entry-${RUN}-p2`)!.lane).toBe('scrap');
    expect(db.getCard(RUN, `entry-${RUN}-p3`)!.lane).toBe('done');
    expect(db.getRun(RUN)!.status).toBe('done');
  });

  it('exits 1 when the pass card does not reach done, recording the run halted', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    await runPass1(flowPath, deps);
    const scrapping = async (args: RunEngineArgs) => {
      args.db.getStateDb().prepare("UPDATE cards SET lane = 'scrap', status = 'scrapped' WHERE run_id = $r AND status = 'ready'").run({ $r: args.runId ?? "" });
    };
    expect(await appendPass(flowPath, makeDeps({ runEngine: scrapping }))).toBe(1);
    expect(db.getRun(RUN)!.status).toBe('halted');
  });
});

describe('conduit run --append-pass: the real engine does not replay pass 1', () => {
  it('runs the station again for pass 2 on its own input, with its own checkpoint', async () => {
    const flowPath = writeFlow();
    const prompts: string[] = [];
    const adapter: ModelAdapter = {
      async call(req: ModelCall) {
        prompts.push(req.prompt.trim());
        return { text: JSON.stringify({ text: req.prompt.trim() }), inputTokens: 10, outputTokens: 5, costUsd: 0 };
      },
    };
    const deps = makeDeps({ adapter, runEngine: runExecutor });

    expect(await runPass1(flowPath, deps)).toBe(0);
    expect(await appendPass(flowPath, deps)).toBe(0);

    expect(prompts).toEqual(['Echo: {"n":1}', 'Echo: {"n":2}']);
    // Checkpoints are keyed (run, flow, card, station, attempt): the pass card
    // gets its own, with its own binding stamp over its own input hash, and
    // pass 1's checkpoint is left exactly as it was.
    const checkpoints = db
      .getStateDb()
      .prepare('SELECT card, binding_stamp, output_json FROM checkpoints WHERE run_id = $r ORDER BY card')
      .all({ $r: RUN }) as Array<{ card: string; binding_stamp: string; output_json: string }>;
    expect(checkpoints.map((c) => c.card)).toEqual([`entry-${RUN}`, `entry-${RUN}-p2`]);
    expect(checkpoints[0]!.output_json).toContain('{\\"n\\":1}');
    expect(checkpoints[1]!.output_json).toContain('{\\"n\\":2}');
    expect(checkpoints[0]!.binding_stamp).not.toBe(checkpoints[1]!.binding_stamp);
    expect(db.getCard(RUN, `entry-${RUN}`)!.lane).toBe('done');
    expect(db.getCard(RUN, `entry-${RUN}-p2`)!.lane).toBe('done');
  });
});

describe('conduit run --append-pass: the run token budget is a ceiling over every pass', () => {
  it('caps the pass at the tokens the run has left', async () => {
    const flowPath = writeFlow(1_000);
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await runPass1(flowPath, deps);
    db.appendJournalSpan({
      runId: RUN, cardId: `entry-${RUN}`, station: 'only', attempt: 0, name: 'only.transform',
      usage: { model: 'm', inputTokens: 600, outputTokens: 100, costUsd: 0 },
    });

    expect(await appendPass(flowPath, deps)).toBe(0);
    expect(engine.calls[1]!.budgetMaxTokens).toBe(300);
  });

  it('keeps a tighter caller ceiling', async () => {
    const flowPath = writeFlow(1_000);
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await runPass1(flowPath, deps);
    expect(
      await main(['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}', '--append-pass', '--budget-tokens', '50'], deps),
    ).toBe(0);
    expect(engine.calls[1]!.budgetMaxTokens).toBe(50);
  });

  it('refuses the pass when the run has no tokens left, seeding nothing', async () => {
    const flowPath = writeFlow(1_000);
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await runPass1(flowPath, deps);
    db.appendJournalSpan({
      runId: RUN, cardId: `entry-${RUN}`, station: 'only', attempt: 0, name: 'only.transform',
      usage: { model: 'm', inputTokens: 1_000, outputTokens: 0, costUsd: 0 },
    });

    expect(await appendPass(flowPath, deps)).toBe(EXIT_PASS_REFUSED);
    expect(cardIds()).toEqual([`entry-${RUN}`]);
    expect(engine.calls).toHaveLength(1);
    expect(io.errors.join('\n')).toContain('token budget');
  });
});

describe('conduit run --append-pass: the run cost cap covers every pass (issue #236)', () => {
  async function secondPass(spentUsd: number | null, extra: string[] = []) {
    const flowPath = writeFlow(1_000);
    writeFileSync(flowPath, readFileSync(flowPath, 'utf-8').replace('max_tokens: 1000', 'max_tokens: 1000, max_cost_usd: 2'));
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await runPass1(flowPath, deps);
    db.appendJournalSpan({
      runId: RUN, cardId: `entry-${RUN}`, station: 'only', attempt: 0, name: 'only.transform',
      usage: { model: 'm', inputTokens: 1, outputTokens: 1, costUsd: spentUsd },
    });
    const code = await main(['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}', '--append-pass', ...extra], deps);
    return { code, caps: engine.calls.map((c) => c.budgetMaxCostUsd) };
  }

  it('gives the pass what is left of it, or a lower caller ceiling', async () => {
    expect(await secondPass(1.25)).toEqual({ code: 0, caps: [undefined, 0.75] });
  });

  it('keeps a tighter caller ceiling', async () => {
    expect(await secondPass(1.25, ['--budget-cost-usd', '0.5'])).toEqual({ code: 0, caps: [undefined, 0.5] });
  });

  it('counts a call with no reported cost as nothing spent', async () => {
    expect(await secondPass(null)).toEqual({ code: 0, caps: [undefined, 2] });
  });

  it('refuses the pass when it is spent, seeding nothing', async () => {
    expect(await secondPass(2)).toEqual({ code: EXIT_PASS_REFUSED, caps: [undefined] });
    expect(cardIds()).toEqual([`entry-${RUN}`]);
    expect(io.errors.join('\n')).toContain('the run cost budget ($2.00) is spent by earlier passes');
  });

  it.each(['-1', 'x', ''])('refuses --budget-cost-usd %p', async (value) => {
    expect((await secondPass(0, ['--budget-cost-usd', value])).code).toBe(1);
    expect(io.errors.join('\n')).toContain('invalid --budget-cost-usd value');
  });
});

describe('conduit run --pass-event: the kernel records which events a pass consumed', () => {
  it('records pass 1 events with the entry card', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    expect(
      await main(['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":1}', '--pass-event', 'ev-1'], deps),
    ).toBe(0);
    expect(db.getPassForEvent('ev-1')).toEqual({ run_id: RUN, pass: 1 });
  });

  it('records every event an appended pass covers against that pass', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    await runPass1(flowPath, deps);
    expect(
      await main(
        ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}', '--append-pass', '--pass-event', 'ev-2', '--pass-event', 'ev-3'],
        deps,
      ),
    ).toBe(0);
    expect(db.getPassForEvent('ev-2')).toEqual({ run_id: RUN, pass: 2 });
    expect(db.getPassForEvent('ev-3')).toEqual({ run_id: RUN, pass: 2 });
  });

  it('treats a repeat launch of a consumed event as done: exit 0, nothing seeded or driven, lease released', async () => {
    const flowPath = writeFlow();
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await runPass1(flowPath, deps);
    const pass2 = ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}', '--append-pass', '--pass-event', 'ev-2'];
    expect(await main(pass2, deps)).toBe(0);

    expect(await main(pass2, deps)).toBe(0);

    expect(cardIds()).toEqual([`entry-${RUN}`, `entry-${RUN}-p2`]);
    expect(engine.calls).toHaveLength(2);
    expect(io.lines.join('\n')).toContain('already consumed by pass 2');
    // The lease was released: a pass for a new event still goes through.
    expect(
      await main(['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":3}', '--append-pass', '--pass-event', 'ev-3'], deps),
    ).toBe(0);
    expect(cardIds()).toContain(`entry-${RUN}-p3`);
  });

  it('requires a named run', async () => {
    const flowPath = writeFlow();
    expect(await main(['run', flowPath, '--input-inline', '{"n":1}', '--pass-event', 'ev-1'], makeDeps())).toBe(1);
    expect(io.errors.join('\n')).toContain('--pass-event requires --run-id');
  });

  describe('a mixed set of consumed and new events', () => {
    it('refuses --append-pass rather than silently dropping the new event, and releases the lease', async () => {
      const flowPath = writeFlow();
      const engine = completingEngine();
      const deps = makeDeps({ runEngine: engine.runEngine });
      await runPass1(flowPath, deps);
      expect(
        await main(
          ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}', '--append-pass', '--pass-event', 'ev-2', '--pass-event', 'ev-3'],
          deps,
        ),
      ).toBe(0);
      // ev-2 and ev-3 are now consumed by pass 2. A third launch names one
      // consumed event (ev-3) alongside one new one (ev-4): ambiguous.
      const mixed = [
        'run', flowPath, '--run-id', RUN, '--input-inline', '{"n":3}', '--append-pass',
        '--pass-event', 'ev-3', '--pass-event', 'ev-4',
      ];

      expect(await main(mixed, deps)).toBe(EXIT_PASS_REFUSED);

      const errors = io.errors.join('\n');
      expect(errors).toContain('ev-3');
      expect(errors).toContain('pass 2');
      // Nothing was seeded for the refused launch, and ev-4 was never recorded.
      expect(cardIds()).toEqual([`entry-${RUN}`, `entry-${RUN}-p2`]);
      expect(db.getPassForEvent('ev-4')).toBeNull();
      // The lease was released: a corrected retry still goes through.
      expect(
        await main(
          ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":3}', '--append-pass', '--pass-event', 'ev-4'],
          deps,
        ),
      ).toBe(0);
      expect(db.getPassForEvent('ev-4')).toEqual({ run_id: RUN, pass: 3 });
    });

    it('refuses a fresh run (pass 1) whose --pass-event ids mix a consumed event with a new one', async () => {
      const flowPath = writeFlow();
      const deps = makeDeps({ runEngine: completingEngine().runEngine });
      // ev-1 is consumed by RUN's pass 1.
      await main(['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":1}', '--pass-event', 'ev-1'], deps);

      const otherRun = 'igk-pr-loop-other';
      expect(
        await main(
          ['run', flowPath, '--run-id', otherRun, '--input-inline', '{"n":1}', '--pass-event', 'ev-1', '--pass-event', 'ev-9'],
          deps,
        ),
      ).toBe(EXIT_PASS_REFUSED);

      const errors = io.errors.join('\n');
      expect(errors).toContain('ev-1');
      expect(errors).toContain('pass 1');
      // No run was ever registered for the refused launch, and ev-9 stays unrecorded.
      expect(db.getRun(otherRun)).toBeNull();
      expect(db.getPassForEvent('ev-9')).toBeNull();
    });

    it('treats a fresh run (pass 1) whose only --pass-event id is fully consumed as a no-op, exit 0', async () => {
      const flowPath = writeFlow();
      const deps = makeDeps({ runEngine: completingEngine().runEngine });
      await main(['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":1}', '--pass-event', 'ev-1'], deps);

      const otherRun = 'igk-pr-loop-other2';
      expect(
        await main(['run', flowPath, '--run-id', otherRun, '--input-inline', '{"n":1}', '--pass-event', 'ev-1'], deps),
      ).toBe(0);

      expect(io.lines.join('\n')).toContain('already consumed by pass 1');
      expect(db.getRun(otherRun)).toBeNull();
    });
  });

  describe('a concurrent launch consumes an event between the pre-check and the seed', () => {
    /**
     * Wrap `db` so `getPassForEvent` answers `null` the first time it is
     * asked about `raceEventId` — as if no pass had consumed it yet — and
     * the real answer on every call after. A real row for that event,
     * inserted directly below (simulating a concurrent launch that already
     * won the race), sits behind a pre-check that still sees it as free: the
     * launch under test proceeds past `decidePassEventAdmission` and only
     * discovers the collision when its own seed transaction's
     * `recordPassEvents` hits the table's PRIMARY KEY.
     */
    function racedGetPassForEvent(base: ConduitDB, raceEventId: string): ConduitDB {
      let sawRaceEventOnce = false;
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === 'getPassForEvent') {
            return (eventId: string) => {
              if (eventId === raceEventId && !sawRaceEventOnce) {
                sawRaceEventOnce = true;
                return null;
              }
              return target.getPassForEvent(eventId);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as ConduitDB;
    }

    /**
     * Layered on top of `racedGetPassForEvent`: simulate the concurrent
     * winner committing its own seed write to `seedPath` right in the
     * window between this launch's own seed write and its (real,
     * naturally-thrown) `recordPassEvents` PRIMARY KEY violation. The real
     * `recordPassEvents` still runs afterward and still throws — this only
     * adds the winner's file write ahead of it.
     */
    function winnerWritesSeedBeforeRace(base: ConduitDB, seedPath: string, winnerBytes: string): ConduitDB {
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === 'recordPassEvents') {
            return (...args: Parameters<ConduitDB['recordPassEvents']>) => {
              writeFileSync(seedPath, winnerBytes, 'utf-8');
              return target.recordPassEvents(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as ConduitDB;
    }

    it('treats a fresh run (pass 1) racing to a fully-consumed event as a no-op, exit 0, no run row', async () => {
      const flowPath = writeFlow();
      const raced = racedGetPassForEvent(db, 'ev-race');
      // A concurrent launch already recorded this event against a different
      // run's pass, landing after this launch's own pre-check ran — and it
      // covers every --pass-event id this launch named, so this is the same
      // harmless repeat launch decidePassEventAdmission's pre-check would
      // have caught, just discovered one step later.
      db.recordPassEvents('other-run', 1, ['ev-race']);

      const deps = makeDeps({ db: raced, runEngine: completingEngine().runEngine });
      const exitCode = await main(
        ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":1}', '--pass-event', 'ev-race'],
        deps,
      );

      expect(exitCode).toBe(0);
      const lines = io.lines.join('\n');
      expect(lines).toContain('ev-race');
      expect(lines).toContain('pass 1');
      expect(lines).toContain('other-run');
      expect(lines).toContain('nothing to do');
      // No entry card was left behind by the rolled-back seed transaction...
      expect(cardIds(RUN)).toEqual([]);
      // ...and, like the pre-check no-op path (above), no run row either:
      // this invocation's own registerRun call is undone on this no-op.
      expect(db.getRun(RUN)).toBeNull();
    });

    it('leaves no seed file behind on a pass-1 race no-op of a fresh run with none pre-staged', async () => {
      const flowPath = writeFlow();
      const raced = racedGetPassForEvent(db, 'ev-race');
      db.recordPassEvents('other-run', 1, ['ev-race']);

      const deps = makeDeps({ db: raced, runEngine: completingEngine().runEngine });
      const exitCode = await main(
        ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":1}', '--pass-event', 'ev-race'],
        deps,
      );

      expect(exitCode).toBe(0);
      // The seed transaction rolled back with the card — the write to
      // in.json that happened before it must be undone too, not left behind
      // as an orphaned file for a run that no longer exists.
      expect(existsSync(join(flowRoot, 'in.json'))).toBe(false);
    });

    it("does not clobber a concurrent winner's committed seed file on a pass-1 race", async () => {
      const flowPath = writeFlow();
      const seedPath = join(flowRoot, 'in.json');
      db.recordPassEvents('other-run', 1, ['ev-race']);

      const winnerBytes = '{"winner":true}';
      const raced = winnerWritesSeedBeforeRace(racedGetPassForEvent(db, 'ev-race'), seedPath, winnerBytes);

      const deps = makeDeps({ db: raced, runEngine: completingEngine().runEngine });
      const exitCode = await main(
        ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":1}', '--pass-event', 'ev-race'],
        deps,
      );

      expect(exitCode).toBe(0);
      // The winner already committed its own seed write (there is no prior
      // pass here, so the restore-by-delete branch would otherwise have
      // removed it): this launch's rollback must never touch bytes it did
      // not itself write.
      expect(readFileSync(seedPath, 'utf-8')).toBe(winnerBytes);
    });

    it('refuses when the race only covers SOME of --pass-event ids (mixed), exit EXIT_PASS_REFUSED', async () => {
      const flowPath = writeFlow();
      const raced = racedGetPassForEvent(db, 'ev-race');
      // Only ev-race was consumed by a concurrent launch; ev-new was not
      // seen by anyone, so this launch's set is a mix of consumed and new.
      db.recordPassEvents('other-run', 1, ['ev-race']);

      const deps = makeDeps({ db: raced, runEngine: completingEngine().runEngine });
      const exitCode = await main(
        [
          'run', flowPath, '--run-id', RUN, '--input-inline', '{"n":1}',
          '--pass-event', 'ev-race', '--pass-event', 'ev-new',
        ],
        deps,
      );

      expect(exitCode).toBe(EXIT_PASS_REFUSED);
      const errors = io.errors.join('\n');
      expect(errors).toContain('ev-race');
      expect(errors).toContain('pass 1');
      expect(errors).toContain('other-run');
      // No entry card was left behind by the rolled-back seed transaction,
      // and no run row either — same cleanup as the fully-consumed case.
      expect(cardIds(RUN)).toEqual([]);
      expect(db.getRun(RUN)).toBeNull();
    });

    it('treats a racing --append-pass to a fully-consumed event as a no-op, exit 0, releases the lease', async () => {
      const flowPath = writeFlow();
      const engine = completingEngine();
      await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }));

      const raced = racedGetPassForEvent(db, 'ev-race');
      db.recordPassEvents('other-run', 1, ['ev-race']);

      const deps = makeDeps({ db: raced, runEngine: engine.runEngine });
      const exitCode = await main(
        ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}', '--append-pass', '--pass-event', 'ev-race'],
        deps,
      );

      expect(exitCode).toBe(0);
      const lines = io.lines.join('\n');
      expect(lines).toContain('ev-race');
      expect(lines).toContain('pass 1');
      expect(lines).toContain('other-run');
      expect(lines).toContain('nothing to do');
      // No pass-2 card was left behind by the rolled-back seed transaction,
      // and the run itself (which pre-existed this invocation) is untouched.
      expect(cardIds()).toEqual([`entry-${RUN}`]);
      expect(db.getRun(RUN)).not.toBeNull();
      // The lease admitAppendPass took was released on this no-op.
      expect(db.getRun(RUN)!.holder_pid ?? null).toBeNull();
    });

    it("leaves the previous pass's seed file byte-identical on an append-pass race no-op", async () => {
      const flowPath = writeFlow();
      const engine = completingEngine();
      await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }));
      const seedPath = join(flowRoot, 'in.json');
      expect(readFileSync(seedPath, 'utf-8')).toBe('{"n":1}');

      setVersion(flowPath, 2);
      db.getStateDb().exec("UPDATE runs SET resume_claim = 'previous'");
      const raced = racedGetPassForEvent(db, 'ev-race');
      db.recordPassEvents('other-run', 1, ['ev-race']);

      const deps = makeDeps({ db: raced, runEngine: engine.runEngine });
      const exitCode = await main(
        ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}', '--append-pass', '--pass-event', 'ev-race'],
        deps,
      );

      expect(exitCode).toBe(0);
      expect(runFlowVersion(db, RUN)).toBe(1);
      expect(db.getStateDb().query('SELECT resume_claim FROM runs').get()).toEqual({ resume_claim: 'previous' });
      // The refused pass's own seed write, done before the rolled-back
      // transaction, must not stick: the file must still hold what pass 1
      // (the last pass that actually committed) consumed.
      expect(readFileSync(seedPath, 'utf-8')).toBe('{"n":1}');
    });

    it("does not clobber a concurrent winner's committed seed file on an append-pass race", async () => {
      const flowPath = writeFlow();
      const engine = completingEngine();
      await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }));
      const seedPath = join(flowRoot, 'in.json');

      db.recordPassEvents('other-run', 1, ['ev-race']);
      const winnerBytes = '{"winner":true}';
      const raced = winnerWritesSeedBeforeRace(racedGetPassForEvent(db, 'ev-race'), seedPath, winnerBytes);

      const deps = makeDeps({ db: raced, runEngine: engine.runEngine });
      const exitCode = await main(
        ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}', '--append-pass', '--pass-event', 'ev-race'],
        deps,
      );

      expect(exitCode).toBe(0);
      // The winner already committed its own seed write over the previous
      // pass's file: this launch's restore-by-write-back must never
      // overwrite bytes it did not itself write.
      expect(readFileSync(seedPath, 'utf-8')).toBe(winnerBytes);
    });
  });
});

describe('conduit resume: a run that has taken passes spends from one budget', () => {
  /** Leave pass 2 unfinished, as a crashed or halted driver would. */
  async function haltedPass2(flowPath: string, deps: CliDeps): Promise<void> {
    await runPass1(flowPath, deps);
    await appendPass(flowPath, deps);
    db.getStateDb()
      .prepare("UPDATE cards SET lane = 'only', status = 'ready' WHERE run_id = $r AND id = $id")
      .run({ $r: RUN, $id: `entry-${RUN}-p2` });
    db.getStateDb().prepare("UPDATE runs SET status = 'halted', outcome = 'halted' WHERE run_id = $r").run({ $r: RUN });
  }

  function spend(tokens: number): void {
    db.appendJournalSpan({
      runId: RUN, cardId: `entry-${RUN}`, station: 'only', attempt: 0, name: 'only.transform',
      usage: { model: 'm', inputTokens: tokens, outputTokens: 0, costUsd: 0 },
    });
  }

  it('caps the resume at what every earlier invocation left', async () => {
    const flowPath = writeFlow(1_000);
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await haltedPass2(flowPath, deps);
    spend(700);

    expect(await main(['resume', '--run', RUN, flowPath], deps)).toBe(0);

    expect(engine.calls).toHaveLength(3);
    expect(engine.calls[2]!.budgetMaxTokens).toBe(300);
  });

  it('tracks the exact child spend included in the pass allowance before a repair finishes', async () => {
    const flowPath = writeFlow(300);
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine, runSubflow: async () => ({ outcome: 'done', tokens: 200 }) });
    await haltedPass2(flowPath, deps);
    db.insertRun({ run_id: 'child', status: 'running', input_fingerprint: 'fp', flow: 'child.yaml' });
    db.appendJournalSpan({ runId: RUN, cardId: `entry-${RUN}-p2`, station: 'call', attempt: 0,
      name: 'call.subflow', adapter: 'subflow:child.yaml', attributes: { child_run_id: 'child' },
      usage: { model: '', inputTokens: 100, outputTokens: 0, costUsd: 0 } });
    db.appendJournalSpan({ runId: 'child', cardId: 'c', station: 'draft', attempt: 0, name: 'draft.transform',
      usage: { model: 'm', inputTokens: 100, outputTokens: 0, costUsd: 0 } });

    expect(await main(['resume', '--run', RUN, flowPath], deps)).toBe(0);
    const resumed = engine.calls[2]!;
    expect(resumed.budgetMaxTokens).toBe(200);
    db.appendJournalSpan({ runId: 'child', cardId: 'c', station: 'finish', attempt: 0, name: 'finish.transform',
      usage: { model: 'm', inputTokens: 100, outputTokens: 0, costUsd: 0 } });
    db.getStateDb().exec("UPDATE runs SET status = 'done', outcome = 'complete' WHERE run_id = 'child'");
    const report = await resumed.runSubflow!({ flowPath: 'child.yaml', projectRoot: flowRoot, runId: 'child',
      parentRunId: RUN, parentStation: 'call' });
    expect(report).toMatchObject({ tokens: 200, deductedTokens: 100 });
  });

  it('reports the child cost already in the pass allowance (issue #236)', async () => {
    const flowPath = writeFlow(1_000);
    writeFileSync(flowPath, readFileSync(flowPath, 'utf-8').replace('max_tokens: 1000', 'max_tokens: 1000, max_cost_usd: 2'));
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine, runSubflow: async () => ({ outcome: 'done', tokens: 2, costUsd: 0.75 }) });
    await haltedPass2(flowPath, deps);
    db.insertRun({ run_id: 'child', status: 'running', input_fingerprint: 'fp', flow: 'child.yaml' });
    db.appendJournalSpan({ runId: RUN, cardId: `entry-${RUN}-p2`, station: 'call', attempt: 0,
      name: 'call.subflow', adapter: 'subflow:child.yaml', attributes: { child_run_id: 'child' },
      usage: { model: '', inputTokens: 1, outputTokens: 0, costUsd: 0.5 } });
    db.appendJournalSpan({ runId: 'child', cardId: 'c', station: 'draft', attempt: 0, name: 'draft.transform',
      usage: { model: 'm', inputTokens: 1, outputTokens: 0, costUsd: 0.5 } });

    expect(await main(['resume', '--run', RUN, flowPath], deps)).toBe(0);
    const resumed = engine.calls[2]!;
    expect(resumed.budgetMaxCostUsd).toBe(1.5);
    expect(await resumed.runSubflow!({ flowPath: 'child.yaml', projectRoot: flowRoot, runId: 'child', parentRunId: RUN, parentStation: 'call' }))
      .toMatchObject({ costUsd: 0.75, deductedCostUsd: 0.5 });
  });

  it('deducts prior child usage from its own ceiling before accepting a parent allowance', async () => {
    const flowPath = writeFlow(1000);
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await runPass1(flowPath, deps);
    db.getStateDb().exec("UPDATE cards SET lane = 'only', status = 'ready'");
    spend(700);
    expect(await main(['resume', '--run', RUN, flowPath, '--budget-tokens', '500'], deps)).toBe(0);
    expect(engine.calls[1]!.budgetMaxTokens).toBe(300);
  });

  it('leaves a single-pass run with its per-invocation budget', async () => {
    const flowPath = writeFlow(1_000);
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await runPass1(flowPath, deps);
    db.getStateDb().prepare("UPDATE cards SET lane = 'only', status = 'ready' WHERE run_id = $r").run({ $r: RUN });
    spend(700);

    expect(await main(['resume', '--run', RUN, flowPath], deps)).toBe(0);

    expect(engine.calls[1]!.budgetMaxTokens).toBeUndefined();
  });

  it('refuses to resume, without calling the model, when earlier passes spent the whole budget', async () => {
    const flowPath = writeFlow(1_000);
    let calls = 0;
    const adapter: ModelAdapter = {
      async call() {
        calls++;
        return { text: '{"text":"x"}', inputTokens: 1, outputTokens: 1, costUsd: 0 };
      },
    };
    const deps = makeDeps({ adapter, runEngine: runExecutor });
    await haltedPass2(flowPath, deps);
    // Pass 2's station has to run again: without its checkpoint, resume
    // cannot skip it.
    db.getStateDb().prepare('DELETE FROM checkpoints WHERE run_id = $r AND card = $c').run({ $r: RUN, $c: `entry-${RUN}-p2` });
    const callsBefore = calls;
    spend(1_000);

    expect(await main(['resume', '--run', RUN, flowPath], deps)).toBe(1);

    expect(calls).toBe(callsBefore);
    expect(db.getCard(RUN, `entry-${RUN}-p2`)!.lane).toBe('only');
    expect(io.errors.join('\n')).toContain('spent the run token budget');
    expect(db.getRun(RUN)!.holder_pid ?? null).toBeNull();
    expect(getRunStopCause(db, RUN)).toMatchObject({ code: 'budget_exceeded', detail: { budget: 'tokens', limit: 1_000 } });
  });
});

describe('conduit run --append-pass: refusals', () => {
  async function finishedRun(): Promise<{ flowPath: string; engine: ReturnType<typeof completingEngine> }> {
    const flowPath = writeFlow();
    const engine = completingEngine();
    await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }));
    return { flowPath, engine };
  }

  function expectNothingSeeded(engine: ReturnType<typeof completingEngine>): void {
    expect(cardIds()).toEqual([`entry-${RUN}`]);
    expect(engine.calls).toHaveLength(1);
    expect(readFileSync(join(flowRoot, 'in.json'), 'utf-8')).toBe('{"n":1}');
  }

  it('requires --run-id', async () => {
    const flowPath = writeFlow();
    expect(await main(['run', flowPath, '--input-inline', '{}', '--append-pass'], makeDeps())).toBe(1);
    expect(io.errors.join('\n')).toContain('--append-pass requires --run-id');
  });

  it('refuses the default run, whose entry card is outside the pass naming scheme', async () => {
    const flowPath = writeFlow();
    expect(await main(['run', flowPath, '--run-id', 'default', '--input-inline', '{}', '--append-pass'], makeDeps())).toBe(1);
    expect(io.errors.join('\n')).toContain('not the default run');
  });

  it('requires an input', async () => {
    const { flowPath, engine } = await finishedRun();
    expect(await main(['run', flowPath, '--run-id', RUN, '--append-pass'], makeDeps({ runEngine: engine.runEngine }))).toBe(1);
    expect(io.errors.join('\n')).toContain('--append-pass requires --input or --input-inline');
    expectNothingSeeded(engine);
  });

  it('refuses a run that does not exist with exit 1', async () => {
    const flowPath = writeFlow();
    const engine = completingEngine();
    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(1);
    expect(io.errors.join('\n')).toContain('does not exist');
    expect(engine.calls).toHaveLength(0);
    expect(db.getRun(RUN)).toBeNull();
  });

  it('refuses a run recorded against a different flow path with exit 1', async () => {
    const { engine } = await finishedRun();
    const otherFlow = join(flowRoot, 'other.yaml');
    writeFileSync(otherFlow, readFileSync(join(flowRoot, 'flow.yaml')));
    expect(await appendPass(otherFlow, makeDeps({ runEngine: engine.runEngine }))).toBe(1);
    expect(io.errors.join('\n')).toContain('different flow');
    expectNothingSeeded(engine);
  });

  it('refuses a run recorded against a different project root with exit 1', async () => {
    const { flowPath, engine } = await finishedRun();
    const otherRoot = mkdtempSync(join(tmpdir(), 'conduit-append-other-'));
    try {
      expect(
        await main(['run', flowPath, '--run-id', RUN, '--input-inline', '{}', '--append-pass', '--project-root', otherRoot], makeDeps({ runEngine: engine.runEngine })),
      ).toBe(1);
      expect(io.errors.join('\n')).toContain('different project root');
      expectNothingSeeded(engine);
    } finally {
      rmSync(otherRoot, { recursive: true, force: true });
    }
  });

  it('refuses a run the andon halted with an unfinished card, with EXIT_PASS_REFUSED', async () => {
    const { flowPath, engine } = await finishedRun();
    db.getStateDb().prepare("UPDATE runs SET status = 'halted', outcome = 'halted' WHERE run_id = $r").run({ $r: RUN });
    db.getStateDb().prepare("UPDATE cards SET lane = 'only', status = 'ready' WHERE run_id = $r").run({ $r: RUN });
    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(EXIT_PASS_REFUSED);
    expect(io.errors.join('\n')).toContain('unfinished');
    expectNothingSeeded(engine);
    expect(db.getRun(RUN)!.status).toBe('halted');
  });

  it('refuses a run holding a card with EXIT_PASS_REFUSED', async () => {
    const { flowPath, engine } = await finishedRun();
    db.getStateDb().prepare("UPDATE cards SET lane = 'hold', status = 'held' WHERE run_id = $r").run({ $r: RUN });
    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(EXIT_PASS_REFUSED);
    expect(io.errors.join('\n')).toContain('holding');
    expect(cardIds()).toEqual([`entry-${RUN}`]);
  });

  it('refuses a parked run with EXIT_PASS_REFUSED', async () => {
    const { flowPath, engine } = await finishedRun();
    db.getStateDb().prepare("UPDATE runs SET status = 'halted', outcome = 'parked' WHERE run_id = $r").run({ $r: RUN });
    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(EXIT_PASS_REFUSED);
    expect(io.errors.join('\n')).toContain('parked');
    expectNothingSeeded(engine);
  });

  it('refuses a run whose driver died mid-pass with EXIT_PASS_REFUSED', async () => {
    const { flowPath, engine } = await finishedRun();
    db.getStateDb().prepare("UPDATE runs SET status = 'running', outcome = NULL, holder_pid = 999999999 WHERE run_id = $r").run({ $r: RUN });
    db.getStateDb().prepare("UPDATE cards SET lane = 'only', status = 'working' WHERE run_id = $r").run({ $r: RUN });
    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(EXIT_PASS_REFUSED);
    expect(io.errors.join('\n')).toContain('conduit resume');
  });

  it('exits EXIT_RUN_LEASE_CONFLICT while another live process holds the run lease', async () => {
    const { flowPath, engine } = await finishedRun();
    // The test runner's parent is alive and is not this process.
    db.getStateDb().prepare('UPDATE runs SET holder_pid = $p, lease_acquired_at = 1 WHERE run_id = $r').run({ $p: process.ppid, $r: RUN });
    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(EXIT_RUN_LEASE_CONFLICT);
    expect(io.errors.join('\n')).toContain('another conduit process');
    expectNothingSeeded(engine);
  });

  it('releases the lease after a refusal', async () => {
    const { flowPath, engine } = await finishedRun();
    db.getStateDb().prepare("UPDATE runs SET status = 'halted', outcome = 'halted' WHERE run_id = $r").run({ $r: RUN });
    await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }));
    expect(db.getRun(RUN)!.holder_pid ?? null).toBeNull();
  });
});

describe('conduit run --append-pass: lease release on a post-admission throw', () => {
  /** Wrap `db` so `methodName` throws, delegating everything else unchanged. */
  function throwingDb(base: ConduitDB, methodName: keyof ConduitDB, err: Error): ConduitDB {
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === methodName) return () => { throw err; };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ConduitDB;
  }

  it('releases the run lease when the post-admission card-seeding transaction throws', async () => {
    const flowPath = writeFlow();
    const engine = completingEngine();
    await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }));

    const boom = new Error('boom: insertCard failed');
    const deps = makeDeps({ db: throwingDb(db, 'insertCard', boom), runEngine: engine.runEngine });

    await expect(appendPass(flowPath, deps, '{"n":2}')).rejects.toThrow('boom: insertCard failed');

    // The lease was released despite the throw: nothing but the real db was
    // touched, so this reads the live holder_pid column. The failed insertCard
    // rolled back inside its own transaction, so no p2 card exists either.
    expect(db.getRun(RUN)!.holder_pid ?? null).toBeNull();
    expect(cardIds()).toEqual([`entry-${RUN}`]);

    // A second append-pass (through the real, non-throwing db) is not a lease
    // conflict, and gets pass number 2 since the failed attempt seeded nothing.
    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }), '{"n":3}')).toBe(0);
    expect(cardIds()).toEqual([`entry-${RUN}`, `entry-${RUN}-p2`]);
  });

  it("restores the previous pass's seed file when the seed transaction throws", async () => {
    const flowPath = writeFlow();
    const engine = completingEngine();
    await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }));
    const seedPath = join(flowRoot, 'in.json');
    expect(readFileSync(seedPath, 'utf-8')).toBe('{"n":1}');

    const boom = new Error('boom: insertCard failed');
    const deps = makeDeps({ db: throwingDb(db, 'insertCard', boom), runEngine: engine.runEngine });

    await expect(appendPass(flowPath, deps, '{"n":2}')).rejects.toThrow('boom: insertCard failed');

    // insertCard threw before the transaction committed, but the seed write
    // to in.json happens before the transaction — it must be undone too, or
    // a later resume/retry reads pass 2's input as if it were pass 1's.
    expect(readFileSync(seedPath, 'utf-8')).toBe('{"n":1}');
  });
});

// Issue #83 review: a launch that registered the run and then threw before
// the engine ran left a 'running' row that `run status` reported as running
// forever. The registration now carries the lease, and the failure path
// records how the launch ended and releases it.
describe('conduit run: a launch that throws after registering the run', () => {
  function throwingDb(base: ConduitDB, methodName: keyof ConduitDB, err: Error): ConduitDB {
    return new Proxy(base, {
      get(target, prop) {
        if (prop === methodName) return () => { throw err; };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ConduitDB;
  }
  const throwingRegistry = () => {
    throw new Error('boom: harness registry');
  };

  // abandonLaunch's two steps (updateRunStatus, releaseRunLease) both reach
  // the DB through db.getStateDb().prepare(sql).run(...) — neither is its own
  // named ConduitDB method, so a proxy on a method name (throwingDb above)
  // can't target either one alone. This proxies getStateDb() itself and fails
  // only the statement whose SQL matches `matchSql`, leaving every other
  // statement (registerRun's, the other of the pair, etc.) to run for real.
  function dbWithFailingStatement(base: ConduitDB, matchSql: (sql: string) => boolean, err: Error): ConduitDB {
    return new Proxy(base, {
      get(target, prop) {
        if (prop === 'getStateDb') {
          return () => {
            const stateDb = target.getStateDb();
            return new Proxy(stateDb, {
              get(dbTarget, dbProp) {
                if (dbProp === 'prepare') {
                  return (sql: string) => {
                    if (matchSql(sql)) return { run: () => { throw err; } };
                    return dbTarget.prepare(sql);
                  };
                }
                const value = Reflect.get(dbTarget, dbProp, dbTarget);
                return typeof value === 'function' ? value.bind(dbTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ConduitDB;
  }

  // releaseRunLease already catches whatever its own UPDATE statement throws
  // (see run-lock.ts) — that's not the bug under test. The only way it can
  // throw OUT of abandonLaunch is db.getStateDb() itself failing (a broken DB
  // connection), which is outside that internal try. This makes getStateDb()
  // start throwing right after the recording statement (matched by
  // `matchSql`) has run — i.e. everything up to and including "record the
  // halt" still works, and only what comes after (the release) hits a dead DB.
  function dbWhereGetStateDbDiesAfter(base: ConduitDB, matchSql: (sql: string) => boolean, err: Error): ConduitDB {
    let dead = false;
    return new Proxy(base, {
      get(target, prop) {
        if (prop === 'getStateDb') {
          return () => {
            if (dead) throw err;
            const stateDb = target.getStateDb();
            return new Proxy(stateDb, {
              get(dbTarget, dbProp) {
                if (dbProp === 'prepare') {
                  return (sql: string) => {
                    const stmt = dbTarget.prepare(sql);
                    if (matchSql(sql)) dead = true;
                    return stmt;
                  };
                }
                const value = Reflect.get(dbTarget, dbProp, dbTarget);
                return typeof value === 'function' ? value.bind(dbTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ConduitDB;
  }
  const isUpdateRunStatusSql = (sql: string) => sql.includes('SET status = $status');

  it('holds the run lease from registration: seeding already runs under it', async () => {
    const flowPath = writeFlow();
    let holderAtSeed: ReturnType<typeof peekRunLeaseHolder> = null;
    const spyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'insertCard') {
          return (card: Parameters<ConduitDB['insertCard']>[0]) => {
            holderAtSeed = peekRunLeaseHolder(target, RUN);
            target.insertCard(card);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ConduitDB;
    expect(await runPass1(flowPath, makeDeps({ db: spyDb, runEngine: completingEngine().runEngine }))).toBe(0);
    expect(holderAtSeed).toMatchObject({ holderPid: process.pid });
    // The engine's finally still releases it.
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
  });

  it('records the run halted with zero cards when the seed transaction throws, and releases the lease', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ db: throwingDb(db, 'insertCard', new Error('boom: insertCard failed')) });
    await expect(runPass1(flowPath, deps)).rejects.toThrow('boom: insertCard failed');

    const run = db.getRun(RUN)!;
    expect(run.status).toBe('halted');
    expect(run.outcome).toBe('halted');
    expect(cardIds()).toEqual([]);
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
    expect(getRunState(db, RUN)).toEqual({ status: 'launch_failed', flow: flowPath });
  });

  it('records the run halted with zero cards when there is no input and no runnable card', async () => {
    const flowPath = writeFlow();
    expect(await main(['run', flowPath, '--run-id', RUN], makeDeps())).toBe(1);

    const run = db.getRun(RUN)!;
    expect(run.status).toBe('halted');
    expect(cardIds()).toEqual([]);
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
  });

  it('prints the launch-failed line on run status', async () => {
    const flowPath = writeFlow();
    await expect(
      runPass1(flowPath, makeDeps({ db: throwingDb(db, 'insertCard', new Error('boom: insertCard failed')) })),
    ).rejects.toThrow();
    expect(await main(['run', 'status', '--run', RUN], makeDeps())).toBe(0);
    expect(io.lines.at(-1)).toBe(
      `run ${RUN}: launch failed before any card was seeded; re-run the same conduit run command to retry`,
    );
  });

  it('records the run halted and releases the lease when it throws after the entry card is seeded', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ bindHarnessRegistry: throwingRegistry });
    await expect(runPass1(flowPath, deps)).rejects.toThrow('boom: harness registry');

    const run = db.getRun(RUN)!;
    expect(run.status).toBe('halted');
    expect(run.outcome).toBe('halted');
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
    expect(getRunState(db, RUN)).toMatchObject({ status: 'halted', unfinished: 1 });
  });

  it('records an appended pass halted and releases the lease when it throws after the pass card is seeded', async () => {
    const flowPath = writeFlow();
    await runPass1(flowPath, makeDeps({ runEngine: completingEngine().runEngine }));

    const deps = makeDeps({ bindHarnessRegistry: throwingRegistry });
    await expect(appendPass(flowPath, deps)).rejects.toThrow('boom: harness registry');

    const run = db.getRun(RUN)!;
    expect(run.status).toBe('halted');
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
    expect(getRunState(db, RUN)).toMatchObject({ status: 'halted', unfinished: 1 });
  });

  it('leaves a finished run as it was when an appended pass throws before seeding', async () => {
    const flowPath = writeFlow();
    await runPass1(flowPath, makeDeps({ runEngine: completingEngine().runEngine }));

    const deps = makeDeps({ db: throwingDb(db, 'insertCard', new Error('boom: insertCard failed')) });
    await expect(appendPass(flowPath, deps)).rejects.toThrow('boom: insertCard failed');

    const run = db.getRun(RUN)!;
    expect(run.status).toBe('done');
    expect(run.outcome).toBe('complete');
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
  });

  it('rejects with the seeding error, and still releases the lease, when recording the halt also fails', async () => {
    const flowPath = writeFlow();
    const seedErr = new Error('boom: insertCard failed');
    const recordErr = new Error('boom: runs table is locked');
    const deps = makeDeps({
      db: dbWithFailingStatement(throwingDb(db, 'insertCard', seedErr), isUpdateRunStatusSql, recordErr),
    });

    await expect(runPass1(flowPath, deps)).rejects.toThrow('boom: insertCard failed');

    expect(io.errors.join('\n')).toContain(
      `run: could not record the failed launch of run ${JSON.stringify(RUN)}: boom: runs table is locked`,
    );
    // The failed recording never reached the row, so it reads however
    // registerRun left it — but the lease release, which does not depend on
    // recording having succeeded, still ran.
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
  });

  it('rejects with the seeding error, not the release error, when releasing the lease fails', async () => {
    const flowPath = writeFlow();
    const seedErr = new Error('boom: insertCard failed');
    const releaseErr = new Error('boom: connection reset');
    const deps = makeDeps({
      db: dbWhereGetStateDbDiesAfter(throwingDb(db, 'insertCard', seedErr), isUpdateRunStatusSql, releaseErr),
    });

    await expect(runPass1(flowPath, deps)).rejects.toThrow('boom: insertCard failed');

    expect(io.errors.join('\n')).toContain(
      `run: could not release the run lease of run ${JSON.stringify(RUN)}: boom: connection reset`,
    );
    // Recording the halt happened before the DB died, so it is on record —
    // unlike the lease, which the dead DB left stuck.
    const run = db.getRun(RUN)!;
    expect(run.status).toBe('halted');
    expect(run.outcome).toBe('halted');
  });
});

// The maintainer's decision on issue #83: a failed launch is recorded, not
// deleted, so the same `conduit run` command must retry it rather than report
// the halted row as an existing run. This is also the ingress listener's
// re-drive: it relaunches a failed event with exactly this argv (flow,
// --input-inline, --run-id), so this retry is what makes the re-drive seed.
describe('conduit run: retrying a launch that failed before seeding', () => {
  function throwingDb(base: ConduitDB, methodName: keyof ConduitDB, err: Error): ConduitDB {
    return new Proxy(base, {
      get(target, prop) {
        if (prop === methodName) return () => { throw err; };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as ConduitDB;
  }
  async function failFirstLaunch(flowPath: string): Promise<void> {
    await expect(
      runPass1(flowPath, makeDeps({ db: throwingDb(db, 'insertCard', new Error('boom: insertCard failed')) })),
    ).rejects.toThrow('boom: insertCard failed');
  }

  it('seeds and drives the run when the same command is run again', async () => {
    const flowPath = writeFlow();
    await failFirstLaunch(flowPath);

    const engine = completingEngine();
    expect(await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(0);
    expect(engine.calls).toHaveLength(1);
    expect(cardIds()).toEqual([`entry-${RUN}`]);
    const run = db.getRun(RUN)!;
    expect(run.status).toBe('done');
    expect(run.outcome).toBe('complete');
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
  });

  it('accepts a corrected input on the retry and records its fingerprint', async () => {
    const flowPath = writeFlow();
    await failFirstLaunch(flowPath);
    const firstFingerprint = db.getRun(RUN)!.input_fingerprint;

    const engine = completingEngine();
    const code = await main(
      ['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":"corrected"}'],
      makeDeps({ runEngine: engine.runEngine }),
    );
    expect(code).toBe(0);
    expect(engine.calls).toHaveLength(1);
    expect(db.getRun(RUN)!.input_fingerprint).not.toBe(firstFingerprint);
    expect(readFileSync(join(flowRoot, 'in.json'), 'utf-8')).toBe('{"n":"corrected"}');
  });

  it('refuses the retry as a lease conflict while another live process holds the lease', async () => {
    const flowPath = writeFlow();
    await failFirstLaunch(flowPath);
    db.getStateDb().prepare('UPDATE runs SET holder_pid = $p, lease_acquired_at = 1 WHERE run_id = $r').run({ $p: process.ppid, $r: RUN });

    const engine = completingEngine();
    expect(await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(1);
    expect(engine.calls).toHaveLength(0);
    expect(io.errors.join('\n')).toContain(`another conduit process (pid ${process.ppid}) is driving run`);
    expect(db.getRun(RUN)!.status).toBe('halted');
    expect(cardIds()).toEqual([]);
  });

  it('still reports a halted run WITH cards as existing, without driving it', async () => {
    const flowPath = writeFlow();
    await expect(
      runPass1(flowPath, makeDeps({ bindHarnessRegistry: () => { throw new Error('boom: harness registry'); } })),
    ).rejects.toThrow('boom: harness registry');
    expect(cardIds()).toEqual([`entry-${RUN}`]);

    const engine = completingEngine();
    expect(await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(0);
    expect(engine.calls).toHaveLength(0);
    expect(io.lines.at(-1)).toContain('halted (engine_error) with 1 unfinished card');
  });

  it('retries a launch killed before it could record anything: the row reads running with a dead holder', async () => {
    const flowPath = writeFlow();
    await failFirstLaunch(flowPath);
    // What a SIGKILL during seeding leaves: the registration's 'running' row
    // and its holder, whose process is gone.
    db.getStateDb()
      .prepare("UPDATE runs SET status = 'running', outcome = NULL, holder_pid = 999999999, lease_acquired_at = 1 WHERE run_id = $r")
      .run({ $r: RUN });
    expect(await main(['run', 'status', '--run', RUN], makeDeps())).toBe(0);
    expect(io.lines.at(-1)).toContain('launch failed before any card was seeded');

    const engine = completingEngine();
    expect(await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(0);
    expect(engine.calls).toHaveLength(1);
    expect(db.getRun(RUN)!.status).toBe('done');
  });

  it('refuses --append-pass on a failed launch, pointing at a plain conduit run', async () => {
    const flowPath = writeFlow();
    await failFirstLaunch(flowPath);

    expect(await appendPass(flowPath, makeDeps({ runEngine: completingEngine().runEngine }))).toBe(EXIT_PASS_REFUSED);
    expect(io.errors.join('\n')).toContain('without --append-pass');
    expect(cardIds()).toEqual([]);
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
  });

  it('refuses conduit resume of a failed launch rather than recording it complete', async () => {
    const flowPath = writeFlow();
    await failFirstLaunch(flowPath);

    const engine = completingEngine();
    expect(await main(['resume', flowPath, '--run', RUN], makeDeps({ runEngine: engine.runEngine }))).toBe(1);
    expect(engine.calls).toHaveLength(0);
    expect(io.errors.join('\n')).toContain('re-run the same conduit run command to retry');
    expect(db.getRun(RUN)!.status).toBe('halted');
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();

    // The retry still works afterwards.
    expect(await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }))).toBe(0);
    expect(engine.calls).toHaveLength(1);
  });

  it('skips a failed launch in a bare resume sweep, with a warning', async () => {
    const flowPath = writeFlow();
    await failFirstLaunch(flowPath);

    const engine = completingEngine();
    expect(await main(['resume', flowPath], makeDeps({ runEngine: engine.runEngine }))).toBe(0);
    expect(engine.calls).toHaveLength(0);
    expect(io.errors.join('\n')).toContain(`skipping run ${JSON.stringify(RUN)}`);
    expect(db.getRun(RUN)!.status).toBe('halted');
  });
});

describe('conduit run --append-pass: refusal ordering', () => {
  it('leaves a pre-staged entry input file untouched when admission refuses the pass', async () => {
    const flowPath = writeFlow();
    const engine = completingEngine();
    await runPass1(flowPath, makeDeps({ runEngine: engine.runEngine }));
    // Halt the run mid-pass so admitAppendPass refuses with EXIT_PASS_REFUSED
    // (checkRunAppendable sees an unfinished card).
    db.getStateDb().prepare("UPDATE runs SET status = 'halted', outcome = 'halted' WHERE run_id = $r").run({ $r: RUN });
    db.getStateDb().prepare("UPDATE cards SET lane = 'only', status = 'ready' WHERE run_id = $r").run({ $r: RUN });

    // Stage a distinct file at the entry input path — the seed write happens
    // in the "Card seeding" block, AFTER admitAppendPass runs, so a refused
    // invocation must never reach it.
    const stagedContent = '{"staged":"do-not-touch"}';
    writeFileSync(join(flowRoot, 'in.json'), stagedContent);

    expect(await appendPass(flowPath, makeDeps({ runEngine: engine.runEngine }), '{"n":"new-pass-input"}')).toBe(
      EXIT_PASS_REFUSED,
    );

    expect(readFileSync(join(flowRoot, 'in.json'), 'utf-8')).toBe(stagedContent);
  });
});

describe('conduit run --append-pass: the pre-staged-overwrite guard', () => {
  it('lets append-pass replace the previous pass seed', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    await runPass1(flowPath, deps);
    expect(await appendPass(flowPath, deps, '{"n":"new"}')).toBe(0);
    expect(readFileSync(join(flowRoot, 'in.json'), 'utf-8')).toBe('{"n":"new"}');
  });

  it('still refuses a non-file at the seed path', async () => {
    const flowPath = writeFlow();
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    await runPass1(flowPath, deps);
    rmSync(join(flowRoot, 'in.json'));
    mkdirSync(join(flowRoot, 'in.json'));
    expect(await appendPass(flowPath, deps)).toBe(1);
    expect(cardIds()).toEqual([`entry-${RUN}`]);
  });

  it('still protects the normal path: a fresh run over a differing pre-staged seed is refused', async () => {
    const flowPath = writeFlow();
    writeFileSync(join(flowRoot, 'in.json'), '{"staged":true}');
    const engine = completingEngine();
    expect(await main(['run', flowPath, '--run-id', 'fresh', '--input-inline', '{"n":1}'], makeDeps({ runEngine: engine.runEngine }))).toBe(1);
    expect(io.errors.join('\n')).toContain('refusing to overwrite pre-staged entry input');
    expect(engine.calls).toHaveLength(0);
  });

  it('a plain second run with new input is still a run-id conflict', async () => {
    const flowPath = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    await runPass1(flowPath, deps);
    rmSync(join(flowRoot, 'in.json'));
    expect(await main(['run', flowPath, '--run-id', RUN, '--input-inline', '{"n":2}'], deps)).toBe(1);
    expect(io.errors.join('\n')).toContain('run-id conflict');
  });
});

function setVersion(path: string, version: number) {
  writeFileSync(path, readFileSync(path, 'utf8').replace(/flow_version: \d+/, 'flow_version: ' + version));
}

describe('pass version', () => {
  it('a delayed supervisor cannot stop a successor that died after seeding', async () => {
    const path = writeFlow();
    const state = db.getStateDb();
    expect(await runPass1(path, makeDeps())).toBe(1);
    db.acceptIngressEvent('old', 1, { runId: RUN, flowId: 'a', flowPath: path, substrateJson: '{}' });
    db.markIngressSpawned('old');
    state.exec("UPDATE runs SET holder_pid = 2147483647, status = 'running'");
    const slots = createRunSlots();
    const exit = Promise.withResolvers<void>();
    const sweep = () => resumeInterruptedRuns({
      db, slots, now: Date.now,
      resumeSpawn: async () => {
        state.exec(`
          UPDATE cards SET lane = 'done', status = 'complete';
          UPDATE runs SET holder_pid = NULL, status = 'done', outcome = 'complete', resume_attempts = 0
        `);
        await exit.promise;
        return { ok: true };
      },
    });

    expect(sweep().resumed).toEqual([RUN]);
    // The CLI can append between verdict publication and child exit.
    expect(await appendPass(path, makeDeps({ runEngine: async () => {
      state.exec('UPDATE runs SET holder_pid = 2147483647');
    } }))).toBe(1);
    exit.resolve();
    await Bun.sleep(0);
    expect(db.getIngressLog({ outcome: 'spawn_failed' })).toEqual([]);
    expect(state.query('SELECT resume_stopped FROM runs').get()).toEqual({ resume_stopped: 0 });
    expect(sweep().resumed).toEqual([RUN]);
    await Bun.sleep(0);
  });

  it('pins the new version when a concluded run takes another pass', async () => {
    const path = writeFlow();
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    expect(await runPass1(path, deps)).toBe(0);
    expect(runFlowVersion(db, RUN)).toBe(1);
    setVersion(path, 2);
    expect(await appendPass(path, deps)).toBe(0);
    expect(engine.calls.map(call => call.flow.version)).toEqual([1, 2]);
    expect(runFlowVersion(db, RUN)).toBe(2);
    expect(db.getCard(RUN, `entry-${RUN}-p2`)?.lane).toBe('done');
  });

  it('protects an unfinished second pass against another append and a changed resume', async () => {
    const path = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    expect(await runPass1(path, deps)).toBe(0);
    setVersion(path, 2);
    expect(await appendPass(path, makeDeps())).toBe(1);
    setVersion(path, 3);
    expect(await appendPass(path, deps)).toBe(EXIT_PASS_REFUSED);
    expect(await main(['resume', path, '--run', RUN], deps)).toBe(1);
    expect(io.errors.join(' ')).toContain('pinned=2, current=3');
    expect(runFlowVersion(db, RUN)).toBe(2);
    setVersion(path, 2);
    expect(await main(['resume', path, '--run', RUN], deps)).toBe(0);
    expect(db.getCard(RUN, `entry-${RUN}-p2`)?.lane).toBe('done');
  });

  it('leaves the pin and input alone when recovery has stopped', async () => {
    const path = writeFlow();
    const deps = makeDeps({ runEngine: completingEngine().runEngine });
    expect(await runPass1(path, deps)).toBe(0);
    db.getStateDb().query('UPDATE runs SET resume_stopped = 1 WHERE run_id = ?').run(RUN);
    setVersion(path, 2);
    expect(await appendPass(path, deps)).toBe(EXIT_PASS_REFUSED);
    expect(io.errors.join(' ')).toContain('stopped');
    expect(runFlowVersion(db, RUN)).toBe(1);
    expect(readFileSync(join(flowRoot, 'in.json'), 'utf8')).toBe('{"n":1}');
    expect(peekRunLeaseHolder(db, RUN)).toBeNull();
  });

  it('ignores a different flow’s shared pin when appending after a v13 upgrade', async () => {
    const paths = { stateDbPath: join(flowRoot, 'state.sqlite'), journalDbPath: join(flowRoot, 'journal.sqlite') };
    db.close();
    db = openConduitDB(paths);
    const a = writeFlow();
    const b = join(flowRoot, 'other.yaml');
    writeFileSync(b, readFileSync(a, 'utf8').replace('pr-loop', 'other').replace('in.json', 'other.json').replace('p.md', 'other.md'));
    writeFileSync(join(flowRoot, 'other.md'), 'Echo: {{other.json}}');
    setVersion(b, 2);
    const engine = completingEngine();
    const deps = makeDeps({ runEngine: engine.runEngine });
    expect(await runPass1(a, deps)).toBe(0);
    expect(await main(['run', b, '--run-id', 'other', '--input-inline', '{"n":2}'], deps)).toBe(0);

    // Reopen the two concluded runs with the v13 schema and its sole shared pin.
    db.getStateDb().exec(`ALTER TABLE active_workers DROP COLUMN pid_start_time;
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
    db.close();
    db = openConduitDB(paths);
    expect(getPinnedFlowVersion(db)).toBe(2);
    expect(runFlowVersion(db, RUN)).toBeNull();
    expect(await appendPass(a, makeDeps({ runEngine: engine.runEngine }))).toBe(0);
    expect(runFlowVersion(db, RUN)).toBe(1);
    expect(runFlowVersion(db, 'other')).toBeNull();
    expect(getPinnedFlowVersion(db)).toBe(2);
  });
});

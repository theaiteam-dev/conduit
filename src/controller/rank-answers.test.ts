/**
 * Issue #261: a rank station uses an answer only for the question it answers.
 * Real loader, executor, reply and Slack transport, against a local server.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyHitlReply } from '../channels/slack';
import { ensureCheckpointSchema } from '../checkpoint/checkpoint';
import { loadFlow } from '../flow/load';
import { DEFAULT_RUN_ID, openConduitDB, type ConduitDB } from '../persistence/db';
import { reclaimOrphanedWorkers } from '../dispatch/claim';
import { cardStop, type CardStopCause } from '../run/stop-cause';
import type { FlowConfig } from '../types/kernel';
import type { ModelAdapter } from '../worker/adapter';
import { runExecutor } from './executor';

const CARD = 'part-1';
const WINDOW = 30;
const question = (station: string, attempt = 0, run = 'one') => `hitl::${run}::${CARD}::${station}::${attempt}`;
const olderQuestion = (station: string, attempt = 0) => `hitl::${CARD}::${station}::${attempt}`;

let dir: string;
let db: ConduitDB;
let slack: ReturnType<typeof Bun.serve>;
let asks: number;
let replies: Record<string, unknown[]>;
let env: Array<string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-rank-answers-'));
  for (const name of ['prompt.md', 'review.md', 'critic.md']) writeFileSync(join(dir, name), 'Do it');
  writeFileSync(join(dir, 'board.json'), '["A","B"]');
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  ensureCheckpointSchema(db.getStateDb());
  asks = 0;
  replies = {};
  slack = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ ok: true, ts: `1.${++asks}`, channel: 'C' }) });
  env = [process.env.SLACK_API_BASE_URL, process.env.SLACK_BOT_TOKEN];
  process.env.SLACK_API_BASE_URL = `http://127.0.0.1:${slack.port}`;
  process.env.SLACK_BOT_TOKEN = 'test';
});
afterEach(() => {
  for (const [i, name] of ['SLACK_API_BASE_URL', 'SLACK_BOT_TOKEN'].entries()) {
    if (env[i] === undefined) delete process.env[name];
    else process.env[name] = env[i];
  }
  slack.stop(true);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Answers each model from `replies`, in order, then with a passing default. */
const model: ModelAdapter = {
  async call(request) {
    const next = replies[request.model]?.shift() ?? (request.model === 'review' ? { verdict: 'pass', findings: [] }
      : request.model === 'ranker' ? { ranking: ['A', 'B'], findings: [] } : { summary: 'done' });
    return { text: JSON.stringify(next), inputTokens: 1, outputTokens: 1, costUsd: 0 };
  },
};

/** pick -> draft (a gate that can send the card back to pick) -> pick2 -> done. */
function load({ onTimeout = 'scrap', source = 'candidates_from: board.json' } = {}): FlowConfig {
  const rank = (id: string, next: string, from: string) => `  - id: ${id}
    next: ${next}
    inputs: [board.json]
    outputs: []
    check: { kind: rank, ${from}, selection_out: ${id}.json, no_selection_policy: scrap }
`;
  writeFileSync(join(dir, 'flow.yaml'), `flow: picks
project_root: .
flow_version: 1
terminal_lanes: [done, scrap, hold]
channels: { egress: [{ type: slack, target: "#c", uses: [hitl], hold_timeout_seconds: ${WINDOW}, on_timeout: ${onTimeout} }] }
stations:
${rank('pick', 'draft', source)}  - id: draft
    next: pick2
    worker: { kind: transform, model: m, prompt_file: prompt.md, prompt_version: "1", output_schema: { fields: [{ name: summary, type: string, required: true }] } }
    inputs: [board.json]
    outputs: [draft.json]
    check: { critic: { model: review, prompt_file: review.md }, on_reject: pick, rework_cap: 3 }
${rank('pick2', 'done', 'candidates_from: board.json')}`);
  const loaded = loadFlow(join(dir, 'flow.yaml'));
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return loaded.flow;
}

const seed = (run = 'one', lane = 'pick') => db.insertCard({
  run_id: run, id: CARD, parent_id: null, lane, status: 'ready', attempt: 0, wave: 0, owned_paths: ['out'], rework_count: 0,
});
const drive = (flow: FlowConfig, now = 1000, run = 'one') => runExecutor({
  db, flow, runId: run, projectRoot: dir, now: () => now, adapter: model, io: { out: () => {}, err: () => {} },
});
const reply = (id: string, selection: string, run = 'one') =>
  expect(applyHitlReply(db, id, selection, run).resumed).toBe(true);
const card = (run = 'one') => db.getStateDb()
  .query('SELECT lane, status, attempt, stop_cause_json AS cause FROM cards WHERE run_id = ? AND id = ?')
  .get(run, CARD) as { lane: string; status: string; attempt: number; cause: string | null };
const where = (run = 'one') => `${card(run).lane} ${card(run).status}`;
const chosen = (station: string) =>
  existsSync(join(dir, `${station}.json`)) ? JSON.parse(readFileSync(join(dir, `${station}.json`), 'utf8')) : null;
/** Hold the card where it is, as the engine or an older version would have left it. */
function hold(cause: CardStopCause | null, loggedReason: string, run = 'one'): void {
  const { lane, attempt } = card(run);
  db.appendCardLog({ runId: run, kind: 'terminal', cardId: CARD, station: lane, attempt, reason: loggedReason, cause: cause ?? cardStop('no_selection', {}, 'unused') });
  db.getStateDb().query("UPDATE cards SET status = 'held', stop_cause_json = ? WHERE run_id = ?").run(cause && JSON.stringify(cause), run);
}
const recordAnswer = (id: string, selection: string, station = 'pick', attempt = 0, run = 'one') => db.appendJournalSpan({
  runId: run, cardId: CARD, station, attempt, name: 'hitl.selection', attributes: { selection, correlation_id: id },
});

describe('each question needs its own answer', () => {
  it('asks at a second rank station, and gives each station its own answer', async () => {
    const flow = load();
    seed();
    await drive(flow);
    reply(question('pick'), 'A');
    await drive(flow);
    expect([where(), asks, chosen('pick2')]).toEqual(['pick2 held', 2, null]);
    reply(question('pick2'), 'B');
    await drive(flow);
    expect(where()).toBe('done complete');
    expect(chosen('pick')).toEqual({ selection: 'A', correlation_id: question('pick') });
    expect(chosen('pick2')).toEqual({ selection: 'B', correlation_id: question('pick2') });
  });

  it('asks again, with a new message, when rework brings the card back', async () => {
    const flow = load();
    seed();
    replies.review = [{ verdict: 'reject', findings: [{ note: 'wrong pick' }] }];
    await drive(flow);
    reply(question('pick'), 'A');
    await drive(flow);
    expect([where(), card().attempt, asks]).toEqual(['pick held', 1, 2]);
    expect(card().cause).toContain(question('pick', 1));
    reply(question('pick', 1), 'B');
    await drive(flow);
    expect([where(), asks]).toEqual(['pick2 held', 3]);
    expect(chosen('pick')).toEqual({ selection: 'B', correlation_id: question('pick', 1) });
  });

  it('a late answer to an earlier question leaves the card waiting, with no new message or time', async () => {
    const flow = load();
    seed();
    await drive(flow);
    reply(question('pick'), 'A');
    await drive(flow);
    reply(question('pick'), 'B');
    await drive(flow, 1010);
    expect([where(), asks, chosen('pick2')]).toEqual(['pick2 held', 2, null]);
    await drive(flow, 1000 + WINDOW);
    expect(where()).toBe('scrap scrapped');
  });

  it('a retry of the ranking model does not change the question', async () => {
    const flow = load({ source: 'critic: { model: ranker, prompt_file: critic.md }' });
    seed();
    replies.ranker = ['not a ranking'];
    await drive(flow);
    expect([where(), asks]).toEqual(['pick held', 1]);
    expect(replies.ranker).toEqual([]);
    reply(question('pick'), 'A');
    await drive(flow);
    expect(chosen('pick')).toEqual({ selection: 'A', correlation_id: question('pick') });
    expect(where()).toBe('pick2 held');
  });
});

describe('an answer survives a crash and an upgrade', () => {
  it('counts when the engine died after it took the card', async () => {
    const flow = load();
    seed();
    await drive(flow);
    reply(question('pick'), 'A');
    const state = db.getStateDb();
    state.query("UPDATE cards SET status = 'working'").run();
    state.query("INSERT INTO active_workers (run_id, card_id, station, worker_id, lease_until) VALUES ('one', ?, 'pick', 'w', 9999)").run(CARD);
    reclaimOrphanedWorkers(db, 1000, undefined, 'one');
    await drive(flow);
    expect([where(), asks]).toEqual(['pick2 held', 2]);
    expect(chosen('pick')?.selection).toBe('A');
  });

  it('counts for a question an older engine asked, whose id has no run', async () => {
    const flow = load();
    seed();
    hold(null, olderQuestion('pick'));
    reply(olderQuestion('pick'), 'A');
    await drive(flow);
    expect(chosen('pick')).toEqual({ selection: 'A', correlation_id: olderQuestion('pick') });
    expect([where(), asks]).toEqual(['pick2 held', 1]);
  });

  it.each([
    ['its stored cause', cardStop('awaiting_human', { correlation_id: question('pick') }, 'waiting')],
    ['the card log, when an older engine stored no cause', null],
  ])('releases a card that is still held after its answer, by %s', async (_by, cause) => {
    const flow = load();
    seed();
    const id = cause === null ? olderQuestion('pick') : question('pick');
    hold(cause, id);
    recordAnswer(id, 'A');
    await drive(flow);
    expect(where()).toBe('pick2 held');
  });
});

describe('only a card that waits for a person is released', () => {
  const others: CardStopCause[] = [
    cardStop('integrity_violation', { paths: ['x'] }, 'wrote outside its paths'),
    cardStop('effect_unresolved', { idempotency_key: 'k' }, 'unknown effect'),
  ];
  it.each(others.map((c) => [c.code, c] as const))('a card held for %s stays held, answered or not, and past the deadline', async (_code, cause) => {
    const flow = load();
    seed();
    hold(cause, question('pick'));
    const before = card();
    await drive(flow);
    await drive(flow, 1000 + 2 * WINDOW);
    expect(card()).toEqual(before);
    recordAnswer(question('pick'), 'A');
    await drive(flow, 1000 + 3 * WINDOW);
    expect(card()).toEqual(before);
  });

  it('a card without a stored cause stays held when the log names no question', async () => {
    const flow = load();
    seed();
    hold(null, 'wrote outside its paths');
    recordAnswer(question('pick'), 'A');
    await drive(flow, 1000);
    await drive(flow, 1000 + 2 * WINDOW);
    expect(where()).toBe('pick held');
  });

  it.each([['one', DEFAULT_RUN_ID], [DEFAULT_RUN_ID, 'one'], ['one', 'two']])('run %s leaves the waiting card of %s alone, whatever was answered there', async (run, other) => {
    const flow = load();
    seed(run);
    seed(other);
    hold(cardStop('awaiting_human', { correlation_id: question('pick', 0, other) }, 'waiting'), question('pick', 0, other), other);
    recordAnswer(question('pick', 0, other), 'A', 'pick', 0, other);
    const before = card(other);
    await drive(flow, 1000, run);
    await drive(flow, 1000 + WINDOW - 1, run);
    expect(card(other)).toEqual(before);
    expect(where(run)).toBe('pick held');
  });
});

describe('the timeout belongs to the current question', () => {
  it.each([['scrap', 'scrap scrapped'], ['escalate', 'hold held'], ['proceed_with_findings', 'done complete']])('%s applies to a second question, at its own deadline', async (onTimeout, end) => {
    const flow = load({ onTimeout });
    seed();
    await drive(flow, 1000);
    reply(question('pick'), 'A');
    await drive(flow, 1020);
    await drive(flow, 1000 + WINDOW + 5);
    expect(where()).toBe('pick2 held');
    await drive(flow, 1020 + WINDOW);
    expect(where()).toBe(end);
    const timeouts = db.getJournalSpansForRun('one', CARD).filter((s) => s.name === 'hitl.timeout');
    expect(timeouts.map((s) => s.attributes.correlation_id)).toEqual([question('pick2')]);
  });

  it('applies to a question an older engine asked', async () => {
    const flow = load();
    seed();
    hold(null, olderQuestion('pick'));
    await drive(flow, 1000);
    expect(where()).toBe('pick held');
    await drive(flow, 1000 + WINDOW);
    expect(where()).toBe('scrap scrapped');
  });
});

/**
 * The JSON run objects (issue #216). The first block is the contract: the
 * exact keys and value types of each object. A renamed, removed or added field
 * fails it. An added field may keep the version, so add it here and to
 * docs/run-json.md. A renamed or removed one needs a new schema version.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { saveRunSettings } from './run-settings';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RUN_ID, openConduitDB, type ConduitDB, type JournalSpanInput } from '../persistence/db';
import type { Card } from '../types/kernel';
import { deriveKeyedIngressRunId } from '../ingress/run-id';
import {
  buildErrorJson,
  buildRunExport,
  buildRunStatus,
  buildRunUsage,
  formatRunUsage,
  resolveKeyedRunId,
} from './run-json';
import { leaseClaimFor } from './run-lock';
import type { Database } from 'bun:sqlite';
import { cardStop } from './stop-cause';

const NOW = 1_800_000_000;
const CREATED = 1_799_990_000;
/** Above the kernel's pid_max, so it never names a live process. */
const DEAD_PID = 2 ** 30;
const RUN = 'job-1';

let db: ConduitDB;
let dir: string;
let flowPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-run-json-'));
  flowPath = join(dir, 'flow.yaml');
  writeFileSync(flowPath, 'budgets:\n  run: { max_tokens: 6000 }\n');
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedRun(status: string, outcome: string | null, over: { runId?: string; holder?: 'live' | 'dead' } = {}): void {
  const runId = over.runId ?? RUN;
  const live = leaseClaimFor(process.pid, NOW);
  db.insertRun({
    run_id: runId, flow: flowPath, project_root: dir, input_fingerprint: 'fp', status, outcome: outcome ?? undefined,
    ...(over.holder === 'live' && { holder_pid: live.pid, holder_start_time: live.startTime, lease_acquired_at: NOW - 600 }),
    ...(over.holder === 'dead' && { holder_pid: DEAD_PID, holder_start_time: 1, lease_acquired_at: NOW }),
  });
  db.getStateDb().prepare('UPDATE runs SET created_at = ? WHERE run_id = ?').run(CREATED, runId);
}

function seedCard(id: string, lane: string, status: Card['status'], over: Partial<Card> = {}): void {
  db.insertCard({
    run_id: RUN, id, parent_id: null, lane, status, attempt: 1, wave: 0, owned_paths: [], rework_count: 0, ...over,
  });
}

/** Record why a card stopped, on the card and in its log, as the kernel does. */
function terminal(cardId: string, station: string, reason: string, attempt = 1): void {
  const cause = cardStop('kernel_error', {}, reason);
  db.appendCardLog({ runId: RUN, cardId, station, attempt, kind: 'terminal', reason, cause });
  db.getStateDb().prepare('UPDATE cards SET stop_cause_json = ? WHERE run_id = ? AND id = ?').run(JSON.stringify(cause), RUN, cardId);
}

function span(name: string, over: Partial<JournalSpanInput> = {}): void {
  db.appendJournalSpan({ runId: RUN, cardId: `entry-${RUN}`, station: name.split('.')[0]!, attempt: 0, name, ...over });
}

const status = () => buildRunStatus(db, RUN, NOW);
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

type Shape = string | { [key: string]: Shape } | [Shape];

function typeName(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

/** Every key of `shape` and no other, each value of a listed type (`string|null`), arrays of one item shape. */
function expectShape(value: unknown, shape: Shape, at = '$'): void {
  if (typeof shape === 'string') {
    if (!shape.split('|').includes(typeName(value))) throw new Error(`${at} is ${typeName(value)}, not ${shape}`);
    return;
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) throw new Error(`${at} is ${typeName(value)}, not an array`);
    if (value.length === 0) throw new Error(`${at} is empty, so its item shape went unchecked`);
    value.forEach((item, i) => expectShape(item, shape[0], `${at}[${i}]`));
    return;
  }
  if (typeName(value) !== 'object') throw new Error(`${at} is ${typeName(value)}, not an object`);
  const keys = Object.keys(value as object);
  expect({ at, keys: keys.toSorted() }).toEqual({ at, keys: Object.keys(shape).toSorted() });
  for (const key of keys) expectShape((value as Record<string, unknown>)[key], shape[key]!, `${at}.${key}`);
}

const STATUS_SHAPE: Shape = {
  schema: 'string', run_id: 'string', flow_path: 'string|null', state: 'string', outcome: 'string|null',
  created_at: 'string|null', driven: 'boolean', files_removal_started_at: 'string|null', files_removed_at: 'string|null', release_at: 'string|null', cause: 'object|null',
  cards: { total: 'number', done: 'number', scrapped: 'number', held: 'number', unfinished: 'number' },
  stopped_cards: [{
    card_id: 'string', lane: 'string', status: 'string', station: 'string', attempt: 'number', reason: 'string|null',
    cause: { code: 'string', detail: 'object', message: 'string' },
  }],
  fallbacks: [{ card_id: 'string', station: 'string', attempt: 'number', cause: { code: 'string', detail: 'object', message: 'string' } }],
  host_lock_waits: [{ card_id: 'string', station: 'string', lock: 'string', since: 'string' }],
  settings: [{ name: 'string', value: 'string|number|boolean', source: 'string' }],
  passes: { last: 'number', can_append: 'boolean', blocked_by: 'string|null', detail: 'string|null' },
  ingress: {
    flow_id: 'string|null', run_key: ['string'], max_passes: 'number|null', pending_event_id: 'string|null',
    events: { accepted: 'number', failed: 'number', spawned: 'number' },
  },
};

const TOTALS_SHAPE = {
  calls: 'number', calls_without_usage: 'number', calls_without_cache_split: 'number', calls_without_cost: 'number',
  input_tokens_total: 'number', uncached_input_tokens: 'number|null', cache_read_input_tokens: 'number|null',
  cache_creation_input_tokens: 'number|null', output_tokens: 'number', cost_usd: 'number|null', duration_ms: 'number|null',
} satisfies Shape;

const USAGE_SHAPE: Shape = {
  schema: 'string', run_id: 'string',
  budget: { used: 'number|null', max: 'number|null', raw: 'number', max_cost_usd: 'number|null' },
  totals: TOTALS_SHAPE,
  rows: [{
    run_id: 'string', station: 'string', span: 'string', adapter: 'string|null', model: 'string|null', ...TOTALS_SHAPE,
  }],
};

const EXPORT_SHAPE = {
  schema: 'string', run_id: 'string', status: STATUS_SHAPE,
  cards: [{
    card_id: 'string', parent_id: 'string|null', lane: 'string', status: 'string', attempt: 'number', rework_count: 'number',
  }],
  card_log: [{
    card_id: 'string', station: 'string', attempt: 'number', kind: 'string',
    source_lane: 'string|null', dest_lane: 'string|null', reason_class: 'string|null',
    verdict: 'string|null', findings: 'array|null', return_to: 'string|null', reason: 'string|null',
    cause: 'object|null',
  }],
  spans: [{
    card_id: 'string', station: 'string', attempt: 'number', name: 'string', span: 'string',
    adapter: 'string|null', model: 'string|null', usage_unknown: 'boolean',
    input_tokens_total: 'number|null', uncached_input_tokens: 'number|null', cache_read_input_tokens: 'number|null',
    cache_creation_input_tokens: 'number|null', output_tokens: 'number|null', cost_usd: 'number|null',
    duration_ms: 'number|null', prompt_version: 'string|null', agent: 'string|null', agent_sha256: 'string|null',
    binding_stamp: 'string|null', invocation_id: 'string|null', child_run_id: 'string|null', created_at: 'string|null',
    attributes: 'object',
  }],
} satisfies Shape;

const HARNESS_EVENT_SHAPE: Shape = {
  card_id: 'string', station: 'string', attempt: 'number', invocation_id: 'string', seq: 'number', kind: 'string',
  received_at: 'string', tool_call_id: 'string|null', tool_name: 'string|null', path: 'string|null',
  exit_code: 'number|null', is_error: 'boolean|null', tokens_total: 'number|null',
  uncached_input_tokens: 'number|null', cache_read_input_tokens: 'number|null',
  cache_creation_input_tokens: 'number|null', output_tokens: 'number|null', cost_usd: 'number|null',
  context_tokens: 'number|null', rate_limit_status: 'string|null', rate_limit_windows: 'array|null',
  phase: 'string|null', decision: 'string|null', gate_code: 'string|null', agent_id: 'string|null', reason: 'string|null',
};

/** A run that fills every nested object at least once. */
function seedFullRun(): void {
  seedRun('running', null, { holder: 'live' });
  saveRunSettings(db.getStateDb(), RUN, 1, [{ name: 'depth', value: 'deep', source: 'manifest' }]);
  seedCard('queued', 'render', 'ready', { attempt: 0 });
  db.appendJournalSpan({
    runId: RUN, cardId: 'queued', station: 'render', attempt: 0, name: 'render.host-lock-wait', attributes: { host_lock: 'gpu', since: NOW - 60 },
  });
  seedCard(`entry-${RUN}`, 'scrap', 'scrapped');
  terminal(`entry-${RUN}`, 'review', 'rework cap');
  db.appendCardLog({
    runId: RUN, cardId: `entry-${RUN}`, station: 'draft', attempt: 0, kind: 'fallback', reason: 'used it',
    cause: cardStop('nonzero_exit', { exit_code: 1 }, 'crashed'),
  });
  db.upsertKeyedRun({ runId: RUN, flowId: 'pr-review', flowPath, runKey: ['acme/app', '7'], maxPasses: 5 });
  db.appendCardLog({
    runId: RUN, cardId: `entry-${RUN}`, station: 'review', attempt: 1, kind: 'gate_verdict',
    verdict: 'reject', findings: ['too long'], returnTo: 'draft',
  });
  db.appendCardLog({
    runId: RUN, cardId: `entry-${RUN}`, station: 'review', attempt: 1, kind: 'entered_lane',
    sourceLane: 'review', destLane: 'scrap', reasonClass: 'scrap',
  });
  span('review.harness', {
    adapter: 'agent-sdk', durationMs: 900, invocationId: 'inv-1', agent: 'reviewer', agentSha256: 'abc',
    bindingStamp: 'stamp', promptTemplateVersion: 'pv', attributes: { outcome: 'success' },
    usage: { model: 'm', inputTokens: 100, outputTokens: 20, costUsd: 0.5, cacheReadInputTokens: 300, cacheCreationInputTokens: 40 },
  });
  db.appendHarnessEvent({
    runId: RUN, cardId: `entry-${RUN}`, station: 'review', attempt: 0, invocationId: 'inv-1', seq: 0,
    kind: 'rate-limit', atMs: NOW * 1000 + 5, rateLimitStatus: 'allowed',
    rateLimitWindows: [
      { name: 'five_hour', utilization: 0.4, resetsAtMs: (NOW + 60) * 1000 },
      { name: 'no_reset', utilization: 0.1, resetsAtMs: Number.NaN },
    ],
  });
}

describe('contract: exact keys and value types', () => {
  it('docs/run-json.md names every field', () => {
    const doc = readFileSync(join(import.meta.dir, '..', '..', 'docs', 'run-json.md'), 'utf8');
    const names = (shape: Shape): string[] => {
      if (typeof shape === 'string') return [];
      if (Array.isArray(shape)) return names(shape[0]);
      return Object.entries(shape).flatMap(([key, value]) => [key, ...names(value)]);
    };
    const documented = (name: string) => new RegExp(`\\b${name}(\\[\\])?\`|\`${name}\\[\\]`).test(doc);
    const all = [STATUS_SHAPE, USAGE_SHAPE, EXPORT_SHAPE, HARNESS_EVENT_SHAPE].flatMap(names);
    expect([...new Set(all)].filter((name) => !documented(name))).toEqual([]);
  });

  it('conduit.run-status/v1', () => {
    seedFullRun();
    const value = status();
    expect(value.schema).toBe('conduit.run-status/v1');
    expectShape(value, STATUS_SHAPE);
  });

  it('conduit.run-usage/v1', () => {
    seedFullRun();
    const value = buildRunUsage(db, RUN);
    expect(value.schema).toBe('conduit.run-usage/v1');
    expectShape(value, USAGE_SHAPE);
  });

  it('conduit.run-export/v1, with harness_events only when asked for', () => {
    seedFullRun();
    const value = buildRunExport(db, RUN, NOW);
    expect(value.schema).toBe('conduit.run-export/v1');
    expectShape(value, EXPORT_SHAPE);
    const withEvents = buildRunExport(db, RUN, NOW, { harnessEvents: true });
    expectShape(withEvents, { ...EXPORT_SHAPE, harness_events: [HARNESS_EVENT_SHAPE] });
    expect(withEvents.harness_events![0]!.rate_limit_windows).toEqual([
      { name: 'five_hour', utilization: 0.4, resets_at: iso(NOW + 60) },
      { name: 'no_reset', utilization: 0.1, resets_at: null },
    ]);
  });

  it('conduit.error/v1', () => {
    expect(buildErrorJson('usage', 'no run named')).toEqual({
      schema: 'conduit.error/v1', code: 'usage', message: 'no run named',
    });
  });

  it('expectShape itself rejects an extra key, a missing key and a wrong type', () => {
    expect(() => expectShape({ a: 1, b: 2 }, { a: 'number' })).toThrow();
    expect(() => expectShape({}, { a: 'number' })).toThrow();
    expect(() => expectShape({ a: '1' }, { a: 'number|null' })).toThrow('$.a is string');
  });
});

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

describe('buildRunStatus', () => {
  it('complete', () => {
    seedRun('done', 'complete');
    seedCard(`entry-${RUN}`, 'done', 'complete');
    expect(status()).toEqual({
      schema: 'conduit.run-status/v1', run_id: RUN, flow_path: flowPath,
      state: 'terminal', outcome: 'complete', created_at: iso(CREATED), driven: false, files_removal_started_at: null, files_removed_at: null, release_at: null, cause: null,
      cards: { total: 1, done: 1, scrapped: 0, held: 0, unfinished: 0 },
      stopped_cards: [], fallbacks: [], host_lock_waits: [],
      passes: { last: 1, can_append: true, blocked_by: null, detail: null },
      settings: [], ingress: null,
    });
  });

  it('scrapped card: the state is terminal, the outcome is halted, and the card says why', () => {
    seedRun('halted', 'halted');
    seedCard(`entry-${RUN}`, 'scrap', 'scrapped');
    terminal(`entry-${RUN}`, 'execute', "deterministic station 'execute' failed (exit 1)");
    const value = status();
    expect(value).toMatchObject({ state: 'terminal', outcome: 'halted', cards: { scrapped: 1, unfinished: 0 } });
    expect(value.stopped_cards).toEqual([{
      card_id: `entry-${RUN}`, lane: 'scrap', status: 'scrapped', station: 'execute', attempt: 1,
      reason: "deterministic station 'execute' failed (exit 1)",
      cause: { code: 'kernel_error', detail: {}, message: "deterministic station 'execute' failed (exit 1)" },
    }]);
  });

  it("a card a gate rejected to scrap counts as scrapped, though its status is 'complete'", () => {
    seedRun('halted', 'halted');
    seedCard(`entry-${RUN}`, 'scrap', 'complete');
    expect(status().cards).toEqual({ total: 1, done: 0, scrapped: 1, held: 0, unfinished: 0 });
    // No cause was recorded, as on a card stopped before schema version 15.
    expect(status().stopped_cards).toMatchObject([{ reason: null, cause: null }]);
  });

  it('a card held before causes were recorded and stopped again after: the reason is the newer stop’s', () => {
    seedRun('halted', 'halted');
    seedCard(`entry-${RUN}`, 'scrap', 'scrapped');
    terminal(`entry-${RUN}`, 'pick', 'hitl:correlation-1');
    (db as unknown as { journalDb: Database }).journalDb.query('UPDATE card_log SET cause_json = NULL').run();
    db.getStateDb().query('UPDATE cards SET stop_cause_json = ?').run(JSON.stringify(cardStop('hold_timed_out', { applied: 'scrap' }, 'nobody answered')));
    expect(status().stopped_cards).toMatchObject([{ reason: 'nobody answered', cause: { code: 'hold_timed_out' } }]);
  });

  it('held', () => {
    seedRun('halted', 'halted');
    seedCard(`entry-${RUN}`, 'hold', 'held');
    terminal(`entry-${RUN}`, 'publish', 'needs a human');
    expect(status()).toMatchObject({
      state: 'held', outcome: 'halted', cards: { held: 1 },
      stopped_cards: [{ station: 'publish', reason: 'needs a human' }],
      passes: { can_append: false, blocked_by: 'held' },
    });
  });

  it('parked, with the time the provider lets it go on', () => {
    seedRun('halted', 'parked');
    seedCard(`entry-${RUN}`, 'draft', 'ready');
    db.getStateDb().prepare('UPDATE cards SET release_at = ? WHERE run_id = ?').run(NOW + 600, RUN);
    db.appendCardLog({
      runId: RUN, cardId: `entry-${RUN}`, station: 'draft', attempt: 1, kind: 'entered_lane',
      sourceLane: 'draft', destLane: 'draft', reasonClass: 'rate_limited',
    });
    expect(status()).toMatchObject({
      state: 'parked', outcome: 'parked', release_at: iso(NOW + 600), stopped_cards: [],
      passes: { can_append: false, blocked_by: 'parked' },
    });
  });

  it('halted with work left, as a spent budget leaves it', () => {
    seedRun('halted', 'halted');
    seedCard(`entry-${RUN}`, 'draft', 'ready');
    seedCard('c1', 'done', 'complete', { parent_id: `entry-${RUN}` });
    expect(status()).toMatchObject({
      state: 'halted', outcome: 'halted', driven: false, files_removal_started_at: null, files_removed_at: null, release_at: null,
      cards: { total: 2, done: 1, unfinished: 1 },
      passes: { last: 1, can_append: false, blocked_by: 'unfinished' },
    });
  });

  it('failed launch', () => {
    seedRun('halted', 'halted');
    expect(status()).toMatchObject({
      state: 'launch_failed', outcome: 'halted', cards: { total: 0 },
      passes: { last: 0, can_append: false, blocked_by: 'launch_failed' },
    });
  });

  it('host_lock_waits lists the waiting cards while a process drives the run, and none after it died', () => {
    const wait = { hostLock: { host_lock: 'gpu', since: NOW - 60 }, taken: { host_lock: 'gpu', waited_seconds: 60 } };
    seedRun('running', null, { holder: 'live' });
    seedCard('waits', 'render', 'ready', { attempt: 0 });
    seedCard('moved', 'other', 'ready', { attempt: 0 });
    seedCard('again', 'render', 'ready', { attempt: 1 });
    for (const cardId of ['waits', 'moved', 'again']) span('render.host-lock-wait', { cardId, attributes: wait.hostLock });
    expect(status().host_lock_waits).toEqual([{ card_id: 'waits', station: 'render', lock: 'gpu', since: iso(NOW - 60) }]);
    span('render.host-lock', { cardId: 'waits', attributes: wait.taken });
    expect(status().host_lock_waits).toEqual([]);
    span('render.host-lock-wait', { cardId: 'waits', attributes: wait.hostLock });
    // A resume took the lease after this wait began, so it is the former driver's.
    db.getStateDb().prepare('UPDATE runs SET lease_acquired_at = ?').run(NOW);
    expect(status().host_lock_waits).toEqual([]);
    db.getStateDb().prepare('UPDATE runs SET lease_acquired_at = ?').run(NOW - 600);
    expect(status().host_lock_waits).toHaveLength(1);
    db.getStateDb().prepare('UPDATE runs SET holder_pid = ?, holder_start_time = 1').run(DEAD_PID);
    expect(status().host_lock_waits).toEqual([]);
  });

  it('crashed driver: halted, not driven, no outcome', () => {
    seedRun('running', null, { holder: 'dead' });
    seedCard(`entry-${RUN}`, 'draft', 'working');
    expect(status()).toMatchObject({ state: 'halted', outcome: null, driven: false, passes: { blocked_by: 'running' } });
  });

  it('live driver: no outcome, though the row still holds the previous exit', () => {
    seedRun('halted', 'halted', { holder: 'live' });
    seedCard(`entry-${RUN}`, 'draft', 'working');
    expect(status()).toMatchObject({
      state: 'running', outcome: null, driven: true, passes: { can_append: false, blocked_by: 'running' },
    });
  });

  it('a live driver blocks a pass on a run whose cards have all concluded', () => {
    seedRun('done', 'complete', { holder: 'live' });
    seedCard(`entry-${RUN}`, 'done', 'complete');
    expect(status()).toMatchObject({ outcome: null, passes: { can_append: false, blocked_by: 'running' } });
  });

  it('unknown run', () => {
    expect(status()).toMatchObject({
      run_id: RUN, state: 'not_found', flow_path: null, outcome: null, created_at: null, driven: false,
      files_removal_started_at: null,
      files_removed_at: null,
      cards: { total: 0 }, passes: { last: 0, can_append: false, blocked_by: 'not_found' }, ingress: null,
    });
  });

  it('counts passes from the entry cards', () => {
    seedRun('done', 'complete');
    seedCard(`entry-${RUN}`, 'scrap', 'scrapped');
    seedCard(`entry-${RUN}-p2`, 'done', 'complete');
    expect(status().passes).toEqual({ last: 2, can_append: true, blocked_by: null, detail: null });
  });

  it('does not offer a pass that --append-pass refuses: a stopped recovery, or the default run', () => {
    seedRun('halted', 'halted');
    seedCard(`entry-${RUN}`, 'done', 'complete');
    db.getStateDb().prepare('UPDATE runs SET resume_stopped = 1 WHERE run_id = ?').run(RUN);
    expect(status().passes).toMatchObject({ can_append: false, blocked_by: 'recovery_stopped' });

    seedRun('done', 'complete', { runId: DEFAULT_RUN_ID });
    seedCard('conduit-run-entry', 'done', 'complete', { run_id: DEFAULT_RUN_ID });
    expect(buildRunStatus(db, DEFAULT_RUN_ID, NOW).passes).toMatchObject({ can_append: false, blocked_by: 'default_run' });
  });
});

describe('describeStoppedCard', () => {
  it('takes the station from the move when the scrap has no recorded reason', () => {
    seedRun('halted', 'halted');
    seedCard(`entry-${RUN}`, 'scrap', 'scrapped');
    db.appendCardLog({
      runId: RUN, cardId: `entry-${RUN}`, station: 'review', attempt: 1, kind: 'entered_lane',
      sourceLane: 'review', destLane: 'scrap', reasonClass: 'scrap',
    });
    expect(status().stopped_cards).toEqual([expect.objectContaining({ lane: 'scrap', station: 'review', reason: null })]);
  });
});

describe('ingress and lookup by run key', () => {
  const KEY = ['acme/app', '7'];
  const accept = (eventId: string, runId: string) =>
    db.acceptIngressEvent(eventId, NOW, { flowId: 'pr-review', flowPath, runId, substrateJson: '{}' });

  it('finds the run by flow id and ordered parts', () => {
    db.upsertKeyedRun({ runId: RUN, flowId: 'pr-review', flowPath, runKey: KEY, maxPasses: 5 });
    expect(resolveKeyedRunId(db, 'pr-review', KEY)).toBe(RUN);
    expect(resolveKeyedRunId(db, 'pr-review', KEY.toReversed())).not.toBe(RUN);
    expect(resolveKeyedRunId(db, 'other-flow', KEY)).not.toBe(RUN);
  });

  it('a key the listener has not seen resolves to the id it would get', () => {
    expect(resolveKeyedRunId(db, 'pr-review', KEY)).toBe(deriveKeyedIngressRunId('pr-review', KEY));
  });

  it('a keyed run whose first event is queued reads not_found, with ingress filled in', () => {
    db.upsertKeyedRun({ runId: RUN, flowId: 'pr-review', flowPath, runKey: KEY, maxPasses: 5 });
    accept('ev-1', RUN);
    db.setKeyedRunPending(RUN, 'ev-1');
    expect(status()).toMatchObject({
      state: 'not_found',
      ingress: {
        flow_id: 'pr-review', run_key: KEY, max_passes: 5, pending_event_id: 'ev-1',
        events: { accepted: 1, failed: 0, spawned: 0 },
      },
    });
  });

  it('an unkeyed ingress run has no key, and counts its events by state', () => {
    seedRun('done', 'complete');
    for (const [id, mark] of [['a', 'markIngressSpawned'], ['b', 'markIngressFailed'], ['c', 'markIngressSpawned']] as const) {
      accept(id, RUN);
      db[mark](id);
    }
    accept('elsewhere', 'other-run');
    expect(status().ingress).toEqual({
      flow_id: 'pr-review', run_key: null, max_passes: null, pending_event_id: null,
      events: { accepted: 0, failed: 1, spawned: 2 },
    });
  });
});

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

describe('buildRunUsage', () => {
  beforeEach(() => seedRun('done', 'complete'));

  it('sums a cache split, and counts a call that reported no usage without inventing figures for it', () => {
    const usage = { model: 'sonnet', inputTokens: 500, outputTokens: 400, costUsd: 0.06, cacheReadInputTokens: 6000, cacheCreationInputTokens: 500 };
    span('review.harness', { adapter: 'agent-sdk', durationMs: 100, usage });
    span('review.harness', { adapter: 'agent-sdk', durationMs: 50, attempt: 1, usage });
    span('review.harness', { adapter: 'agent-sdk', durationMs: 7, attempt: 2, usageUnknown: true });
    const { rows, totals, budget } = buildRunUsage(db, RUN);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      run_id: RUN, station: 'review', span: 'harness', adapter: 'agent-sdk', model: 'sonnet',
      calls: 2, calls_without_usage: 0, calls_without_cache_split: 0, calls_without_cost: 0,
      input_tokens_total: 14000, uncached_input_tokens: 1000, cache_read_input_tokens: 12000, cache_creation_input_tokens: 1000,
      output_tokens: 800, cost_usd: 0.12, duration_ms: 150,
    });
    // The journal records no model for a call that reported nothing.
    expect(rows[1]).toMatchObject({
      model: null, calls: 1, calls_without_usage: 1, calls_without_cache_split: 0, calls_without_cost: 0,
      input_tokens_total: 0, uncached_input_tokens: null, cost_usd: null, duration_ms: 7,
    });
    expect(totals).toMatchObject({ calls: 3, calls_without_usage: 1, input_tokens_total: 14000, cost_usd: 0.12, duration_ms: 157 });
    // 1000 + 12000 x 0.1 + 1000 x 2 + 800
    expect(budget).toEqual({ used: 5000, max: 6000, raw: 14800, max_cost_usd: null });
  });

  it('a call without a split adds to the total and is counted as missing from the classes', () => {
    span('draft.transform', { usage: { model: 'm', inputTokens: 400, outputTokens: 20, costUsd: 0.01, cacheReadInputTokens: 600 } });
    span('draft.transform', { attempt: 1, usage: { model: 'm', inputTokens: 1000, outputTokens: 20, costUsd: 0.01 } });
    expect(buildRunUsage(db, RUN).rows).toEqual([expect.objectContaining({
      span: 'transform', adapter: null, calls: 2, calls_without_cache_split: 1,
      input_tokens_total: 2000, uncached_input_tokens: 400, cache_read_input_tokens: 600,
      // A transform reports cache reads and never cache creation.
      cache_creation_input_tokens: null, duration_ms: null,
    })]);
  });

  it.each(['codex-exec', 'codex-app-server'])('%s reports no cost, so the cost is null and the call is counted', (adapter) => {
    span('build.harness', { adapter, usage: { model: 'gpt', inputTokens: 10, outputTokens: 5, costUsd: null, cacheReadInputTokens: 90, cacheCreationInputTokens: 0 } });
    expect(buildRunUsage(db, RUN).rows[0]).toMatchObject({ calls_without_cost: 1, cost_usd: null, cache_creation_input_tokens: 0 });
  });

  it('a stored cost of 0 is a reported 0', () => {
    span('draft.transform', { usage: { model: 'm', inputTokens: 5, outputTokens: 1, costUsd: 0 } });
    expect(buildRunUsage(db, RUN).totals).toMatchObject({ calls: 1, calls_without_cost: 0, cost_usd: 0 });
  });

  it('rows are split by span kind, and a maker and a transform critic on one model share one', () => {
    const usage = { model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.1 };
    span('review.harness', { adapter: 'agent-sdk', usage });
    span('review.harness-critic', { adapter: 'agent-sdk', usage });
    span('draft.transform', { usage });
    span('draft.transform', { usage });
    span('delivery.sent', { attributes: { file: 'x' } });
    expect(buildRunUsage(db, RUN).rows.map((r) => [r.station, r.span, r.calls])).toEqual([
      ['review', 'harness', 1], ['review', 'harness-critic', 1], ['draft', 'transform', 2],
    ]);
  });

  describe('subflows', () => {
    const child = 'job-1-sub';
    const rollUp = (tokens: number, costUsd: number | null) =>
      span('sub.subflow', {
        adapter: 'subflow:/flows/child.yaml', durationMs: 900, attributes: { child_run_id: child },
        usage: { model: '', inputTokens: tokens, outputTokens: 0, costUsd },
      });
    const childSpan = () =>
      span('write.transform', { runId: child, usage: { model: 'm', inputTokens: 90, outputTokens: 10, costUsd: 0.2 } });

    it("counts the child's spans once, under the child's run id, and not the roll-up", () => {
      childSpan();
      rollUp(100, 0.2);
      const { rows, totals, budget } = buildRunUsage(db, RUN);
      expect(rows.map((r) => [r.run_id, r.station, r.span, r.calls])).toEqual([[child, 'write', 'transform', 1]]);
      expect(totals).toMatchObject({ calls: 1, input_tokens_total: 90, output_tokens: 10, cost_usd: 0.2 });
      expect(budget).toMatchObject({ used: 100, raw: 100 });
    });

    it("reports what the child's spans do not account for against the subflow station", () => {
      childSpan();
      rollUp(150, 0.3);
      const { rows, totals } = buildRunUsage(db, RUN);
      expect(rows[1]).toMatchObject({ run_id: RUN, station: 'sub', span: 'subflow', input_tokens_total: 50, calls_without_cache_split: 1 });
      expect(rows[1]!.cost_usd).toBeCloseTo(0.1, 9);
      expect(totals.input_tokens_total + totals.output_tokens).toBe(150);
    });

    it("keeps cost the child's spans do not hold when their tokens cover the roll-up", () => {
      childSpan();
      rollUp(100, 0.3);
      const { rows, totals, budget } = buildRunUsage(db, RUN);
      expect(rows[1]).toMatchObject({ run_id: RUN, span: 'subflow', input_tokens_total: 0 });
      expect(totals.cost_usd).toBeCloseTo(0.3, 9);
      expect(budget.used).toBe(100);
    });

    it('keeps the roll-up when the child left no spans, unless it spent nothing', () => {
      rollUp(150, 0.3);
      expect(buildRunUsage(db, RUN).rows).toEqual([
        expect.objectContaining({ run_id: RUN, span: 'subflow', adapter: 'subflow:/flows/child.yaml', input_tokens_total: 150 }),
      ]);
      rollUp(0, null);
      expect(buildRunUsage(db, RUN).rows).toEqual([]);
    });
  });

  it('used and max are null when the flow file cannot be read; raw does not need it', () => {
    span('draft.transform', { usage: { model: 'm', inputTokens: 5, outputTokens: 1, costUsd: 0 } });
    rmSync(flowPath);
    expect(buildRunUsage(db, RUN).budget).toEqual({ used: null, max: null, raw: 6, max_cost_usd: null });
  });

  it('the text form has a line per row, a total, and says what is missing', () => {
    span('draft.transform', { usage: { model: 'm', inputTokens: 5, outputTokens: 1, costUsd: null } });
    const lines = formatRunUsage(buildRunUsage(db, RUN));
    expect(lines[0]).toBe('run job-1: 1 call(s), 6 raw tokens, 6 budget tokens of run max_tokens 6000');
    expect(lines[2]!.split(/\s+/)).toEqual([RUN, 'draft', 'transform', '-', 'm', '1', '5', '-', '1', '-']);
    expect(lines[3]).toStartWith('total');
    expect(lines[4]).toBe('not in the figures above: 1 call(s) reported no cost');
  });

  it('a run with no calls has zero totals and no rows', () => {
    const { rows, totals } = buildRunUsage(db, RUN);
    expect(rows).toEqual([]);
    expect(totals).toMatchObject({ calls: 0, input_tokens_total: 0, cost_usd: null });
    expect(formatRunUsage(buildRunUsage(db, RUN))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

describe('buildRunExport', () => {
  it('holds every card, log row and span of the run in order, and nothing of another run', () => {
    seedFullRun();
    seedCard('b-child', 'done', 'complete', { parent_id: `entry-${RUN}`, rework_count: 2 });
    span('sub.subflow', { adapter: 'subflow:/x', cardId: 'b-child', attributes: { child_run_id: 'kid', note: 1 } });
    seedRun('done', 'complete', { runId: 'other' });
    span('review.harness', { runId: 'other' });
    const value = buildRunExport(db, RUN, NOW);
    expect(value.status).toEqual(status());
    expect(value.cards).toContainEqual({
      card_id: 'b-child', parent_id: `entry-${RUN}`, lane: 'done', status: 'complete', attempt: 1, rework_count: 2,
    });
    expect(value.card_log.map((r) => r.kind)).toEqual(['terminal', 'fallback', 'gate_verdict', 'entered_lane']);
    expect(value.card_log[1]).toMatchObject({ kind: 'fallback', reason: 'used it', cause: { code: 'nonzero_exit' } });
    expect(value.card_log[2]).toMatchObject({ verdict: 'reject', findings: ['too long'], return_to: 'draft', reason: null });
    expect(value.spans.map((s) => s.name)).toEqual(['render.host-lock-wait', 'review.harness', 'sub.subflow']);
    expect(value.spans[1]).toMatchObject({
      span: 'harness', input_tokens_total: 440, uncached_input_tokens: 100, cache_read_input_tokens: 300,
      cache_creation_input_tokens: 40, output_tokens: 20, cost_usd: 0.5, prompt_version: 'pv', agent: 'reviewer',
      agent_sha256: 'abc', binding_stamp: 'stamp', invocation_id: 'inv-1', child_run_id: null,
    });
    expect(value.spans[2]).toMatchObject({
      child_run_id: 'kid', input_tokens_total: null, cost_usd: null, attributes: { child_run_id: 'kid', note: 1 },
    });
  });

  it('exports a stored cost of 0 as 0 and a missing one as null, on spans and events', () => {
    seedRun('done', 'complete');
    ([0, null] as const).forEach((costUsd, seq) => {
      span('draft.transform', { attempt: seq, usage: { model: 'm', inputTokens: 5, outputTokens: 1, costUsd } });
      db.appendHarnessEvent({
        runId: RUN, cardId: 'c', station: 'draft', attempt: 0, invocationId: 'inv', seq, kind: 'usage', atMs: NOW * 1000, tokens: 6,
        ...(costUsd !== null && { costUsd }),
      });
    });
    const value = buildRunExport(db, RUN, NOW, { harnessEvents: true });
    expect(value.spans.map((s) => s.cost_usd)).toEqual([0, null]);
    expect(value.harness_events!.map((e) => e.cost_usd)).toEqual([0, null]);
  });

  it('does not call the input of a span without a cache split uncached', () => {
    seedRun('done', 'complete');
    span('draft.transform', { usage: { model: 'm', inputTokens: 70, outputTokens: 1, costUsd: null } });
    expect(buildRunExport(db, RUN, NOW).spans[0]).toMatchObject({
      input_tokens_total: 70, uncached_input_tokens: null, cache_read_input_tokens: null, cost_usd: null,
    });
  });
});

import { describe, expect, test } from 'bun:test';
import type { JournalSpanEvent } from './events';
import { emptyContext } from './context';
import { deriveView, emptyFold, foldEvents, formatDuration, replay, type DeriveInput } from './projection';
import {
  SCENARIO_NOW,
  SCENARIO_RUN,
  STALE_NOW,
  idleSnapshot,
  scenarioContext,
  scenarioEvents,
  scenarioSnapshot,
} from './scenario';
import { formatGapReport, JOURNAL_SCHEMA_GAPS } from './schema-gaps';

const live: DeriveInput = {
  runId: SCENARIO_RUN,
  mode: 'live',
  context: scenarioContext,
  snapshot: scenarioSnapshot,
  nowSec: SCENARIO_NOW,
};
const fold = foldEvents(emptyFold(), scenarioEvents);

describe('deriveView, live', () => {
  const view = deriveView(fold, live);
  const row = (id: string) => view.rows.find((r) => r.id === id)!;

  test('state comes from the state DB', () => {
    expect(view.rows.map((r) => [r.id, r.state])).toEqual([
      ['PRD-014', 'awaiting'],
      ['WI-201', 'done'],
      ['WI-204', 'working'],
      ['WI-207', 'scrap'],
      ['WI-209', 'held'],
    ]);
    expect(view.tallies).toEqual({ working: 1, waiting: 0, held: 1, done: 1, scrap: 1 });
  });

  test('cards with cyclic parent links still appear once', () => {
    const [first, second, third] = scenarioSnapshot.cards;
    const snapshot = {
      ...scenarioSnapshot,
      cards: [
        { ...first!, parentId: second!.id },
        { ...second!, parentId: first!.id },
        { ...third!, parentId: second!.id },
      ],
    };
    const view = deriveView(emptyFold(), { ...live, snapshot });
    expect(view.rows.map(({ id, depth }) => [id, depth])).toEqual([
      [first!.id, 0],
      [second!.id, 1],
      [third!.id, 2],
    ]);
  });

  test('rework is counted per gate and read against that gate\'s cap', () => {
    expect(row('WI-204')).toMatchObject({ reworks: 2, reworkCap: 3, attempt: 3, maxAttempts: 4 });
    expect(row('WI-204').visits.map((v) => v.rework)).toEqual([false, false, true, false, true]);
  });

  test('a ready card behind a future release_at reads parked', () => {
    const snapshot = {
      ...scenarioSnapshot,
      cards: [{ ...scenarioSnapshot.cards[2]!, status: 'ready', releaseAt: SCENARIO_NOW + 60 }],
    };
    expect(deriveView(fold, { ...live, snapshot }).rows.find((r) => r.id === 'WI-204')!.state).toBe('parked');
  });

  test('a ready card whose release_at is now reads ready, as planTick dispatches it this tick', () => {
    // planTick gates a card only while release_at > now (controller/tick.ts).
    const snapshot = {
      ...scenarioSnapshot,
      cards: [{ ...scenarioSnapshot.cards[2]!, status: 'ready', releaseAt: SCENARIO_NOW }],
    };
    expect(deriveView(fold, { ...live, snapshot, nowSec: SCENARIO_NOW }).rows.find((r) => r.id === 'WI-204')!.state).toBe('ready');
  });

  test('a stopped run reports elapsed as a lower bound and logs the gap', () => {
    const snapshot = { ...scenarioSnapshot, run: { ...scenarioSnapshot.run!, status: 'halted' } };
    const v = deriveView(fold, { ...live, snapshot });
    expect(v.elapsedIsLowerBound).toBe(true);
    expect(v.elapsedSec).toBe(2810);
    expect(v.gaps).toContain('run-end-time');
  });

  test('no budget in the flow renders the spend without a fraction', () => {
    const v = deriveView(fold, { ...live, context: { ...scenarioContext, maxTokens: null } });
    expect(v.tokens).toEqual({ fraction: null, text: '861.8k no budget' });
  });
});

describe('watchdog meter follows the kernel liveness rule', () => {
  test('a working card keeps it calm however old the newest span is', () => {
    const v = deriveView(fold, { ...live, nowSec: STALE_NOW });
    expect(v.watchdog).toEqual({ fraction: null, text: 'worker active', inactive: true });
  });

  test('an idle run with an old span fills past the window', () => {
    const v = deriveView(fold, { ...live, snapshot: idleSnapshot(), nowSec: STALE_NOW });
    expect(v.watchdog).toEqual({ fraction: 1.5, text: '15:00' });
  });

  test('a card gated behind release_at keeps it calm, including on the tick the gate opens', () => {
    for (const releaseAt of [STALE_NOW + 60, STALE_NOW]) {
      const v = deriveView(fold, { ...live, snapshot: idleSnapshot(releaseAt), nowSec: STALE_NOW });
      expect(v.watchdog).toEqual({ fraction: null, text: 'waiting', inactive: true });
    }
    const opened = deriveView(fold, { ...live, snapshot: idleSnapshot(STALE_NOW - 1), nowSec: STALE_NOW });
    expect(opened.watchdog.fraction).toBe(1.5);
  });

  test('a run that is not running has no watchdog', () => {
    const snapshot = { ...idleSnapshot(), run: { ...scenarioSnapshot.run!, status: 'complete' } };
    expect(deriveView(fold, { ...live, snapshot, nowSec: STALE_NOW }).watchdog).toEqual({
      fraction: null,
      text: 'run complete',
      inactive: true,
    });
  });

  test('replay renders it not recorded and logs the gap', () => {
    const v = replay(scenarioEvents, scenarioEvents.length, live);
    expect(v.watchdog).toEqual({ fraction: null, text: 'not recorded' });
    expect(v.gaps).toContain('worker-activity-history');
  });
});

describe('deriveView, replay', () => {
  test('state is lane-derived and the clock is the newest folded timestamp', () => {
    const view = replay(scenarioEvents, scenarioEvents.length, { ...live });
    expect(view.mode).toBe('replay');
    expect(view.rows.find((r) => r.id === 'WI-204')!.state).toBe('lane');
    expect(view.rows.find((r) => r.id === 'WI-201')!.state).toBe('done');
    // Newest timestamp folded is the tool call at 1_002_810 s.
    expect(view.elapsedSec).toBe(2810);
    expect(view.gaps).toEqual(expect.arrayContaining(['cross-table-order', 'status-history']));
  });

  test('position 0 is an empty run, and positions beyond the end clamp', () => {
    expect(replay(scenarioEvents, 0, live).eventCount).toBe(0);
    expect(replay(scenarioEvents, 10_000, live)).toEqual(replay(scenarioEvents, scenarioEvents.length, live));
  });

  test('a run with no flow and no state DB still renders', () => {
    const view = replay(scenarioEvents, scenarioEvents.length, { runId: 'r', context: emptyContext(), snapshot: null, nowSec: 0 });
    expect(view.stations).toEqual(['decompose', 'implement', 'review', 'deliver']);
    expect(view.wall.text).toBe('not recorded');
    expect(view.gaps).toContain('flow-at-run');
  });
});

describe('schema gaps', () => {
  test('every gap a view can name is catalogued', () => {
    const ids = new Set(JOURNAL_SCHEMA_GAPS.map((g) => g.id));
    for (const gap of deriveView(fold, live).gaps) expect(ids.has(gap)).toBe(true);
  });

  test('the exit report lists the gaps hit, once each', () => {
    const lines = formatGapReport('run-x', ['plan-quota', 'kernel-heartbeat', 'plan-quota']);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('run-x');
    expect(formatGapReport('run-x', [])).toEqual([]);
  });
});

test('formatDuration', () => {
  expect(formatDuration(0)).toBe('00:00');
  expect(formatDuration(2820)).toBe('47:00');
  expect(formatDuration(6740)).toBe('1:52:20');
});

test('issue #235: costs add up per card and per run, with the calls that reported none', () => {
  let id = 0;
  const span = (cardId: string, name: string, tokens: number | null, costUsd: number | null, extra: Partial<JournalSpanEvent> = {}): JournalSpanEvent => ({
    source: 'journal', id: ++id, cardId, station: 's', attempt: 0, name, createdAt: 1, tokens, costUsd,
    usageUnknown: false, durationMs: null, attributes: {}, ...extra,
  });
  const state = foldEvents(emptyFold(), [
    span('a', 's.harness', 100, 0.5),
    span('a', 's.harness', 100, null),
    span('a', 's.harness', null, null, { usageUnknown: true }),
    span('a', 'hitl.ask', null, null),
    // Its child's total: 0.25 from the calls that reported one, and two that did not.
    span('b', 's.subflow', 60, 0.25, { attributes: { calls_without_cost: 2 } }),
    // A child that made no call.
    span('b', 's.subflow', 0, null),
  ]);
  const view = deriveView(state, { ...live, snapshot: { ...scenarioSnapshot, cards: [] } });
  const cost = (card: string) => view.rows.find((r) => r.id === card)?.cost;
  expect(cost('a')).toEqual({ usd: 0.5, callsWithoutCost: 2 });
  expect(cost('b')).toEqual({ usd: 0.25, callsWithoutCost: 2 });
  expect(state.runCost).toEqual({ usd: 0.75, callsWithoutCost: 4 });
});

test('a newer span for the same subflow child replaces the earlier one; another child adds', () => {
  let id = 0;
  const sub = (child: string, tokens: number, costUsd: number, missing: number): JournalSpanEvent => ({
    source: 'journal', id: ++id, cardId: 'a', station: 's', attempt: 0, name: 's.subflow', createdAt: 1, tokens, costUsd,
    usageUnknown: false, durationMs: null, attributes: { child_run_id: child, calls_without_cost: missing },
  });
  const events = [sub('one', 100, 0.5, 2), sub('two', 10, 0.25, 0), sub('one', 160, 0.75, 3)];
  const first = foldEvents(emptyFold(), events.slice(0, 2));
  const state = foldEvents(first, events.slice(2));
  for (const fold of [state, foldEvents(emptyFold(), events)]) {
    expect(fold.runTokens).toBe(170);
    expect(fold.runCost).toEqual({ usd: 1, callsWithoutCost: 3 });
    const row = deriveView(fold, { ...live, snapshot: { ...scenarioSnapshot, cards: [] } }).rows.find((r) => r.id === 'a');
    expect(row).toMatchObject({ tokens: 170, cost: { usd: 1, callsWithoutCost: 3 } });
  }
  // The input fold is untouched.
  expect(first.runTokens).toBe(110);
  expect(first.runCost).toEqual({ usd: 0.75, callsWithoutCost: 2 });
});

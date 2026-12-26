/** Totals over calls with and without a reported cost (issue #235). */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { formatCost, formatRunCost, runCost } from './run-cost';

let db: ConduitDB;
beforeEach(() => {
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
});
afterEach(() => db.close());

let attempt = 0;
/** One transform call. `unknown` is a call that reported no usage at all. */
function call(runId: string, costUsd: number | null | 'unknown'): void {
  db.appendJournalSpan({
    runId, cardId: 'c', station: 'draft', attempt: attempt++, name: 'draft.transform',
    ...(costUsd === 'unknown' ? { usageUnknown: true } : { usage: { model: 'm', inputTokens: 8, outputTokens: 2, costUsd } }),
  });
}

/** The span a parent journals for a child run, with the child's totals as the CLI computes them. */
function subflow(runId: string, child: string, tokens: number): void {
  const { usd, callsWithoutCost } = runCost(db, child);
  db.appendJournalSpan({
    runId, cardId: 'c', station: 'sub', attempt: attempt++, name: 'sub.subflow', adapter: 'subflow:/child.yaml',
    usage: { model: '', inputTokens: tokens, outputTokens: 0, costUsd: usd },
    attributes: { child_run_id: child, ...(callsWithoutCost > 0 && { calls_without_cost: callsWithoutCost }) },
  });
}

describe('a subflow span with no tokens', () => {
  it.each([
    ['a reported 0 is a figure', 0, 0, { usd: 0, callsWithoutCost: 0 }],
    ['no cost and no call: the child made none', null, 0, { usd: null, callsWithoutCost: 0 }],
    ['no cost and two calls missing one', null, 2, { usd: null, callsWithoutCost: 2 }],
  ] as const)('%s', (_label, costUsd, missing, total) => {
    db.appendJournalSpan({
      runId: 'p', cardId: 'c', station: 'sub', attempt: 0, name: 'sub.subflow', adapter: 'subflow:/child.yaml',
      usage: { model: '', inputTokens: 0, outputTokens: 0, costUsd },
      attributes: { child_run_id: 'gone', ...(missing > 0 && { calls_without_cost: missing }) },
    });
    expect(runCost(db, 'p')).toEqual(total);
  });
});

describe('getStationUsage counts the calls a subflow span carries', () => {
  it.each([[0.01, 2, 2], [null, 3, 3], [null, 0, 1], [0.01, 0, 0]] as const)('cost %p with %p carried is %p', (costUsd, carried, want) => {
    db.appendJournalSpan({
      runId: 'default', cardId: 'c', station: 'sub', attempt: 0, name: 'sub.subflow', adapter: 'subflow:/child.yaml',
      usage: { model: '', inputTokens: 5, outputTokens: 0, costUsd },
      attributes: { child_run_id: 'gone', ...(carried > 0 && { calls_without_cost: carried }) },
    });
    expect(db.getStationUsage('c', 'sub', 0)).toMatchObject({ cost_usd: costUsd, calls_without_cost: want });
  });
});

describe('runCost and its text', () => {
  it.each([
    ['all known', [1, 0.25], { usd: 1.25, callsWithoutCost: 0 }, 'cost: $1.25'],
    ['some unknown', [1.24, null, null, 'unknown'], { usd: 1.24, callsWithoutCost: 3 }, 'cost: $1.24 + 3 calls with no reported cost'],
    ['all unknown', [null, null], { usd: null, callsWithoutCost: 2 }, 'cost: unknown (2 calls with no reported cost)'],
    ['a reported 0 and an unknown', [0, null], { usd: 0, callsWithoutCost: 1 }, 'cost: $0.00 + 1 call with no reported cost'],
    ['free', [0], { usd: 0, callsWithoutCost: 0 }, 'cost: $0.00'],
    ['no calls', [], { usd: null, callsWithoutCost: 0 }, null],
  ] as const)('%s', (_label, costs, total, text) => {
    for (const cost of costs) call('r', cost);
    expect(runCost(db, 'r')).toEqual(total);
    expect(formatRunCost(db, 'r')).toBe(text);
  });

  it('spans that are not model calls add nothing', () => {
    db.appendJournalSpan({ runId: 'r', cardId: 'c', station: 'sub', attempt: 0, name: 'delivery.sent' });
    expect(formatRunCost(db, 'r')).toBeNull();
  });
});

describe('through a subflow and a grandchild', () => {
  it('counts every call once and carries the missing ones up', () => {
    call('grand', 0.5);
    call('grand', null);
    call('child', 0.25);
    subflow('child', 'grand', 20);
    call('r', 1);
    call('r', null);
    subflow('r', 'child', 30);
    expect(runCost(db, 'child')).toEqual({ usd: 0.75, callsWithoutCost: 1 });
    expect(runCost(db, 'r')).toEqual({ usd: 1.75, callsWithoutCost: 2 });
  });

  it('is unknown when no call at any depth reported a cost', () => {
    call('grand', null);
    subflow('child', 'grand', 10);
    subflow('r', 'child', 10);
    expect(formatRunCost(db, 'r')).toBe('cost: unknown (1 call with no reported cost)');
  });

  it("counts the part of a subflow span its child's calls do not hold", () => {
    const parent = (id: string, tokens: number, costUsd: number) => {
      call(`${id}-child`, 0.5);
      db.appendJournalSpan({
        runId: id, cardId: 'c', station: 'sub', attempt: 0, name: 'sub.subflow', adapter: 'subflow:/child.yaml',
        usage: { model: '', inputTokens: tokens, outputTokens: 0, costUsd }, attributes: { child_run_id: `${id}-child` },
      });
      return runCost(db, id);
    };
    expect(parent('covered', 10, 0.5)).toEqual({ usd: 0.5, callsWithoutCost: 0 });
    // Tokens nobody accounts for, with no cost left over: a call with no figure.
    expect(parent('tokens', 25, 0.5)).toEqual({ usd: 0.5, callsWithoutCost: 1 });
    expect(parent('cost', 25, 0.75)).toEqual({ usd: 0.75, callsWithoutCost: 0 });
    expect(parent('rounding', 10, 0.5 + 1e-12)).toEqual({ usd: 0.5, callsWithoutCost: 0 });
  });

  it("uses the subflow span's own count when the child's spans are gone", () => {
    const rollUp = (id: string, costUsd: number | null, tokens: number, missing?: number) =>
      db.appendJournalSpan({
        runId: id, cardId: 'c', station: 'sub', attempt: 0, name: 'sub.subflow', adapter: 'subflow:/child.yaml',
        usage: { model: '', inputTokens: tokens, outputTokens: 0, costUsd },
        attributes: { child_run_id: `${id}-gone`, ...(missing !== undefined && { calls_without_cost: missing }) },
      });
    rollUp('a', 0.4, 100, 3);
    expect(runCost(db, 'a')).toEqual({ usd: 0.4, callsWithoutCost: 3 });
    rollUp('b', null, 100, 3);
    expect(runCost(db, 'b')).toEqual({ usd: null, callsWithoutCost: 3 });
    rollUp('c', null, 0);
    expect(formatRunCost(db, 'c')).toBeNull();
  });
});

it('formatCost shows the spend against a cap', () => {
  expect(formatCost({ usd: 1.24, callsWithoutCost: 0 }, 20)).toBe('$1.24 of run max_cost_usd $20.00');
  expect(formatCost({ usd: 1.24, callsWithoutCost: 3 }, 20)).toBe('$1.24 of run max_cost_usd $20.00 + 3 calls with no reported cost');
  expect(formatCost({ usd: null, callsWithoutCost: 1 }, 20)).toBe('unknown of run max_cost_usd $20.00 (1 call with no reported cost)');
  expect(formatCost({ usd: null, callsWithoutCost: 0 }, 20)).toBeNull();
});

it('formatCost keeps small amounts readable', () => {
  const text = (usd: number) => formatCost({ usd, callsWithoutCost: 0 });
  expect([0, 0.00001, 0.0123, 1, 12.345].map(text)).toEqual(['$0.00', '<$0.0001', '$0.0123', '$1.00', '$12.35']);
});

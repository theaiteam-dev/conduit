/** Direct tests for the station-visit trail of a card row (issue #89). */

import { describe, expect, test } from 'bun:test';
import { layoutScreen, lineWidth, trailSegments } from './layout';
import { deriveView, emptyFold, foldEvents, type RowView } from './projection';
import { SCENARIO_NOW, SCENARIO_RUN, scenarioContext, scenarioEvents, scenarioSnapshot } from './scenario';

test('journal text stays on one screen line', () => {
  const view = deriveView(foldEvents(emptyFold(), scenarioEvents), {
    runId: SCENARIO_RUN,
    mode: 'live',
    context: scenarioContext,
    snapshot: scenarioSnapshot,
    nowSec: SCENARIO_NOW,
  });
  view.rows[0]!.lastVerdict = { verdict: 'reject', findings: ['line one\nline\ttwo'] };
  const lines = layoutScreen({ view, selected: 0, width: 180, height: 30 });
  const status = lines[27]!;
  expect(status.map((segment) => segment.text).join('')).toContain('line one line two');
  expect(lineWidth(status)).toBe(180);
});

test('a header wider than the screen cuts the left block and keeps the elapsed clock', () => {
  const view = deriveView(foldEvents(emptyFold(), scenarioEvents), {
    runId: SCENARIO_RUN,
    mode: 'live',
    context: scenarioContext,
    snapshot: scenarioSnapshot,
    nowSec: SCENARIO_NOW,
  });
  expect(view.elapsedSec).not.toBeNull();
  // Long meter texts push the left block past the screen width.
  view.watchdog = { fraction: null, text: 'x'.repeat(200) };
  const width = 160;
  const header = layoutScreen({ view, selected: 0, width, height: 30 })[1]!;
  const text = header.map((segment) => segment.text).join('');
  expect(lineWidth(header)).toBe(width);
  expect(text).toMatch(/T\+47:00 │$/);
  expect(text).toContain('WATCHDOG x');
  expect(text).not.toContain('x'.repeat(200));
});

function row(visits: { rework: boolean }[], state: RowView['state'] = 'working'): RowView {
  return {
    state,
    terminalReason: null,
    visits: visits.map((v, i) => ({ stationIndex: i % 3, station: `s${i % 3}`, rework: v.rework })),
  } as unknown as RowView;
}

const text = (r: RowView, width: number): string =>
  trailSegments(r, width)
    .map((s) => s.text)
    .join('');

const REWORK3 = [{ rework: true }, { rework: true }, { rework: true }];

describe('trailSegments trimming', () => {
  test('a rework marker is never shown without its block', () => {
    const r = row([{ rework: false }, { rework: true }, { rework: false }]);
    for (let w = 2; w <= 8; w++) {
      expect(text(r, w)).not.toMatch(/«(?!█)/);
    }
  });

  test('a surviving rework visit keeps its marker rather than showing as a plain visit', () => {
    // Width 4 leaves 3 columns after the ellipsis slot. Cell-wise trimming gave '…█«█',
    // where the oldest kept visit lost its marker.
    expect(text(row(REWORK3), 4)).toBe('…«█');
  });

  test('visits are trimmed whole', () => {
    // «█«█«█ is 6 columns. Width 5 leaves 4 columns: two whole visits plus the ellipsis.
    expect(text(row(REWORK3), 5)).toBe('…«█«█');
  });

  test('the ellipsis appears when a visit was dropped even though markers inflate the cell count', () => {
    // 6 cells, one visit dropped leaves 4 cells, which is not fewer than the 3 visits.
    expect(text(row(REWORK3), 6)).toBe('…«█«█');
  });

  test('no ellipsis when everything fits', () => {
    expect(text(row([{ rework: true }, { rework: false }]), 10)).toBe('«██');
  });
});

test.each([
  [{ usd: 1.24, callsWithoutCost: 0 }, '$1.24', '$1.24 · '],
  [{ usd: 1.24, callsWithoutCost: 3 }, '$1.24+3?', '$1.24 + 3 calls with no reported cost · '],
  [{ usd: 0.0042, callsWithoutCost: 0 }, '$0.0042', '$0.0042 · '],
  [{ usd: 0.00001, callsWithoutCost: 1 }, '<$0.0001+1?', '<$0.0001 + 1 call with no reported cost · '],
  [{ usd: null, callsWithoutCost: 3 }, '3?', 'unknown (3 calls with no reported cost) · '],
  [{ usd: null, callsWithoutCost: 0 }, '·', 'no model calls · '],
])('issue #235: a card with cost %j shows %s in its row', (cost, cell, status) => {
  const view = deriveView(foldEvents(emptyFold(), scenarioEvents), {
    runId: SCENARIO_RUN, mode: 'live', context: scenarioContext, snapshot: scenarioSnapshot, nowSec: SCENARIO_NOW,
  });
  view.rows[0]!.cost = cost;
  const lines = layoutScreen({ view, selected: 0, width: 200, height: 30 });
  expect(lines.some((line) => line.some((s) => s.text === cell.padStart(13)))).toBe(true);
  expect(lines.map((line) => line.map((s) => s.text).join('')).join('\n')).toContain(status);
});

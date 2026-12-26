/**
 * Adding up what model calls cost (issue #235). This is the one place that
 * does it, for `run status`, the halted-run summary, `journal inspect`, the
 * subflow roll-up, `run usage` and the watcher.
 *
 * A cost is what the provider reported, or null. A total therefore has two
 * parts, the sum of the reported figures and the number of calls it is
 * missing, and `formatCost` never prints one without the other.
 *
 * Rows written before issue #235 hold 0 both for a free call and for a call
 * with no reported cost. They cannot be told apart and count as 0.
 */
import type { ConduitDB, SpanBudgetRow } from '../persistence/db';
import { leafRows, rawTokens } from './run-passes';

export interface CostTotal {
  /** The reported costs added up. Null when no call reported one. */
  usd: number | null;
  /** Model calls whose cost is not in `usd`. */
  callsWithoutCost: number;
}

export const NO_COST: Readonly<CostTotal> = { usd: null, callsWithoutCost: 0 };

/** The fields of a journal span that decide what it adds to a total. */
export interface CostSpan {
  costUsd: number | null;
  /** The span records token usage. */
  hasUsage: boolean;
  /** The call ran and reported no usage. */
  usageUnknown: boolean;
  /** Every token class together. */
  tokens: number;
  /** A `<station>.subflow` span, which holds its child run's total. */
  subflow: boolean;
  /** On a subflow span: the child's calls with no cost (`attributes.calls_without_cost`). */
  carried: number;
}

/**
 * Is this span a model call? One with neither usage nor the unknown-usage mark
 * is not (a delivery, a HITL ask), and neither is a subflow span with no
 * tokens, no cost and no call missing one: its child made no call.
 */
export function isModelCall(span: CostSpan): boolean {
  if (span.subflow && span.hasUsage) return span.tokens > 0 || span.costUsd !== null || span.carried > 0;
  return span.hasUsage || span.usageUnknown;
}

/** What one span adds to a total. */
export function spanCost(span: CostSpan): CostTotal {
  if (!isModelCall(span)) return NO_COST;
  return { usd: span.costUsd, callsWithoutCost: Math.max(span.carried, span.costUsd === null ? 1 : 0) };
}

export function addCost(a: CostTotal, b: CostTotal): CostTotal {
  return {
    usd: a.usd === null ? b.usd : a.usd + (b.usd ?? 0),
    callsWithoutCost: a.callsWithoutCost + b.callsWithoutCost,
  };
}

/**
 * `total` without `part`, which was added to it before. For a subflow span
 * whose child reported again: its figures are running totals, so the newer
 * span replaces the earlier one.
 */
export function subtractCost(total: CostTotal, part: CostTotal): CostTotal {
  return {
    usd: total.usd === null ? null : total.usd - (part.usd ?? 0),
    callsWithoutCost: total.callsWithoutCost - part.callsWithoutCost,
  };
}

export function costSpanOf(row: SpanBudgetRow): CostSpan {
  return {
    costUsd: row.costUsd, hasUsage: row.hasUsage, usageUnknown: row.usageUnknown, tokens: rawTokens(row),
    subflow: row.adapter?.startsWith('subflow:') === true, carried: row.callsWithoutCost,
  };
}

/** The part of a subflow span's cost that its child's rows do not hold, or null when they hold all of it. */
export function costNotIn(row: SpanBudgetRow, childRows: readonly SpanBudgetRow[]): number | null {
  const gap = (row.costUsd ?? 0) - childRows.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  // Below a nano-dollar is rounding left by the subtraction.
  return gap > 1e-9 ? gap : null;
}

/**
 * A run's cost, with every subflow child's calls counted once, at any depth.
 * `reportedByChild` receives each direct child's part of it, in dollars: the
 * amount a resume deducts, so 0 for a child whose calls reported none.
 */
export function runCost(db: ConduitDB, runId: string, reportedByChild?: Map<string, number>): CostTotal {
  const sum = (rows: SpanBudgetRow[]) => rows.reduce((total, row) => addCost(total, spanCost(costSpanOf(row))), NO_COST as CostTotal);
  return sum(leafRows(db, runId, new Set([runId]), (child, rows) => {
    reportedByChild?.set(child, sum(rows).usd ?? 0);
  }));
}

/** `$1.24`, or four decimals below a dollar, where most single calls are. */
export function dollars(usd: number): string {
  if (usd > 0 && usd < 0.0001) return '<$0.0001';
  return `$${usd.toFixed(usd > 0 && usd < 1 ? 4 : 2)}`;
}

/**
 * `$1.24`, `$1.24 + 3 calls with no reported cost`, or `unknown (3 calls with
 * no reported cost)`. Null when there was no model call. With a cap,
 * `$1.24 of run max_cost_usd $20.00 + 3 calls with no reported cost`.
 */
export function formatCost({ usd, callsWithoutCost: n }: CostTotal, capUsd?: number): string | null {
  const cap = capUsd === undefined ? '' : ` of run max_cost_usd ${dollars(capUsd)}`;
  const missing = `${n} call${n === 1 ? '' : 's'} with no reported cost`;
  if (usd === null) return n === 0 ? null : `unknown${cap} (${missing})`;
  return `${dollars(usd)}${cap}${n === 0 ? '' : ` + ${missing}`}`;
}

/** The `run status` and halted-run line, or null when the run made no model call. */
export function formatRunCost(db: ConduitDB, runId: string, capUsd?: number): string | null {
  const text = formatCost(runCost(db, runId), capUsd);
  return text === null ? null : `cost: ${text}`;
}

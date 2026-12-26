/**
 * Issue #125: the `conduit run status` line that shows a run's spend in
 * budget tokens next to its raw tokens, when cache weighting makes them
 * differ (ADR-0014).
 *
 * Weights are resolved per span for the adapter that billed it, so a mixed
 * run has no single weight to print. The line says so, and names any class
 * the flow's `budgets.token_weights` sets for every adapter. The override and
 * `run.max_tokens` come from the run's flow file (`runs.flow` holds its
 * resolved path), read fresh: run status has no loaded flow. A flow that
 * cannot be read or parsed, or whose `budgets.token_weights` fails
 * validation, prints no line rather than a figure computed with weights the
 * run may not have used.
 *
 * The figure is journal-derived (run-passes.ts `runBudgetTokens`), like the
 * remaining budget of a run that takes passes, so it matches what
 * `--append-pass` and `conduit resume` subtract, and the executor's count.
 */
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { ConduitDB } from '../persistence/db';
import { formatWeight, validateTokenWeights, type FlowTokenWeights } from '../control/token-weights';
import { formatRunCost } from './run-cost';
import { runBudgetTokens } from './run-passes';
import { resolveSettings, substituteSettings, type SettingError } from '../flow/settings';
import { readRunSettings } from './run-settings';
import type { ResolvedSetting } from '../types/kernel';

interface FlowBudgetView {
  override: FlowTokenWeights | undefined;
  maxTokens?: number;
  /** `budgets.run.max_cost_usd` (issue #236). */
  maxCostUsd?: number;
}

/**
 * Read the weight override and the run's token and cost limits from a flow file, or null.
 * `saved` holds the run's own setting values (issue #220).
 */
export function readFlowBudgetView(flowPath: string, saved: readonly ResolvedSetting[] | null): FlowBudgetView | null {
  let doc: unknown;
  try {
    doc = parse(readFileSync(flowPath, 'utf8'));
  } catch {
    return null;
  }
  if (typeof doc === 'object' && doc !== null && !Array.isArray(doc)) {
    const raw = doc as Record<string, unknown>;
    const settings = resolveSettings(raw.settings, { mode: 'declared', saved: saved ?? [] });
    const errors: SettingError[] = settings.errors;
    doc = substituteSettings(raw, settings, errors);
    if (errors.length > 0) return null;
  }
  const budgets = (doc as { budgets?: unknown } | null)?.budgets;
  const block = typeof budgets === 'object' && budgets !== null ? (budgets as Record<string, unknown>) : {};
  if (validateTokenWeights(block['token_weights']).length > 0) return null;
  const run = block['run'];
  const limit = (key: 'max_tokens' | 'max_cost_usd'): number | undefined => {
    const value = typeof run === 'object' && run !== null ? (run as Record<string, unknown>)[key] : undefined;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const maxTokens = limit('max_tokens');
  const maxCostUsd = limit('max_cost_usd');
  return {
    override: block['token_weights'] as FlowTokenWeights | undefined,
    ...(maxTokens !== undefined && { maxTokens }),
    ...(maxCostUsd !== undefined && { maxCostUsd }),
  };
}

/** The `cost:` line of `run status` and of a halted run, with the run's cap when its flow file sets one. */
export function formatCostLine(db: ConduitDB, runId: string): string | null {
  const flow = db.getRun(runId)?.flow;
  const view = flow === undefined ? null : readFlowBudgetView(flow, readRunSettings(db.getStateDb(), runId));
  return formatRunCost(db, runId, view?.maxCostUsd);
}

/** "cache weights per adapter" plus the classes the flow sets for all of them. */
function weightsText(override: FlowTokenWeights | undefined): string {
  const set: string[] = [];
  if (override?.cache_read !== undefined) set.push(`cache read x${formatWeight(override.cache_read)}`);
  if (override?.cache_creation !== undefined) set.push(`cache creation x${formatWeight(override.cache_creation)}`);
  if (set.length === 2) return `flow sets ${set.join(', ')}`;
  if (set.length === 1) return `cache weights per adapter, flow sets ${set[0]}`;
  return 'cache weights per adapter';
}

/**
 * "budget tokens: B[ of run max_tokens M] (raw R; cache weights per
 * adapter[, flow sets ...])", or null when the run has no usage, its flow is
 * unreadable, or the budget figure equals the raw one. The weights come from
 * the flow file as it is now, which is also what `--append-pass` and
 * `conduit resume` load, so the figure is what they would subtract; a run
 * whose flow was edited since may have been counted with other weights.
 */
export function formatBudgetTokens(db: ConduitDB, runId: string): string | null {
  const run = db.getRun(runId);
  if (run === null) return null;
  const view = readFlowBudgetView(run.flow, readRunSettings(db.getStateDb(), runId));
  if (view === null) return null;
  const raw = db.getRunUsageTotals(runId).tokens;
  if (raw === 0) return null;
  const budget = Math.ceil(runBudgetTokens(db, runId, view.override));
  if (budget === raw) return null;
  const max = view.maxTokens === undefined ? '' : ` of run max_tokens ${view.maxTokens}`;
  return `budget tokens: ${budget}${max} (raw ${raw}; ${weightsText(view.override)})`;
}

/**
 * Billing a resumed keyed session (issue #180).
 *
 * A Claude `result` message reports `modelUsage` and `total_cost_usd` as the
 * session's running totals (issue #108), and on `--resume` the CLI restores
 * the totals of every earlier invocation of the session. Billed as reported,
 * each resumed call would charge the whole session again. So the adapter keeps
 * a baseline with each stored session: the totals the kernel has already
 * billed for it. A resumed call bills the reported totals minus the baseline,
 * per model entry and token class, floored at zero; cost the same way.
 *
 * A fresh session starts from a zero baseline. A call that ends without a
 * result message reported no totals and billed nothing, so it leaves the
 * baseline as it was, and the next resumed call's difference includes the
 * part of the interrupted turn nobody billed.
 *
 * A resumed call whose baseline is missing or unreadable bills its own
 * requests instead: the usage of each assistant message it received,
 * deduplicated by message id. That leaves out the side-task requests that
 * only `modelUsage` reports, so it is a fallback, journaled as
 * `session-baseline-missing`. The result carries no per-request cost, so the
 * fallback's cost is the reported total scaled by the call's share of the
 * reported tokens: an estimate.
 *
 * The CLI restores the session's totals on `--resume` from a cost entry it
 * writes into the transcript, and the transcript is the child's to write. A
 * child that rewrites or truncates it between calls lowers the totals the next
 * resumed call reports, and a difference floored at zero would bill that call
 * less than it spent. So a reported total below the baseline (the cost, any
 * class of any model, or a model the baseline holds and the result leaves out)
 * means the baseline does not describe this session: the call is billed its
 * own requests, as when the baseline is missing, and journals
 * `session-totals-backwards`. Its result's totals become the next baseline.
 *
 * The baseline file is written by the kernel, but it lives on disk beside a
 * transcript the child wrote, so its contents are parsed as untrusted: any
 * value that is not a finite, non-negative number makes the whole baseline
 * absent.
 */

import { claudeResultBreakdown } from './harness-events-claude';

const CLASSES = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'] as const;
type TokenClass = (typeof CLASSES)[number];

/** One model's billed totals. */
export type ModelTotals = Record<TokenClass, number> & { costUSD: number };

/** What the kernel has billed so far for one stored session. */
export interface SessionBaseline {
  sessionId: string;
  totalCostUsd: number;
  modelUsage: Record<string, ModelTotals>;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * A map keyed by a model name. The name comes from the child's stream or from
 * a baseline file on disk, so `__proto__` must be an ordinary key: a plain
 * `{}` would take it as the prototype setter and let a write through it reach
 * `Object.prototype`.
 */
const modelMap = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const own = <T>(map: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(map, key) ? map[key] : undefined;

/** Whether a result message carries a `modelUsage` object, the cumulative per-model totals a baseline is made of. */
export function hasModelUsage(result: unknown): boolean {
  return isObject(result) && isObject(result.modelUsage);
}

/** The baseline of a session nothing has been billed for yet. */
export function zeroBaseline(sessionId: string): SessionBaseline {
  return { sessionId, totalCostUsd: 0, modelUsage: modelMap() };
}

/**
 * The baseline a result message sets: its reported totals. A result with no
 * `modelUsage` is billed from its per-turn `usage`, which is not cumulative,
 * so its baseline has no model entries. Undefined when `total_cost_usd` is not
 * a count or `modelUsage` is present and malformed; a class or cost an entry
 * leaves out counts as 0.
 */
export function baselineFromResult(sessionId: string, result: unknown): SessionBaseline | undefined {
  if (!isObject(result) || !isCount(result.total_cost_usd)) return undefined;
  if (result.modelUsage !== undefined && !isObject(result.modelUsage)) return undefined;
  const modelUsage = modelMap<ModelTotals>();
  for (const [model, entry] of Object.entries(result.modelUsage ?? {})) {
    if (!isObject(entry)) return undefined;
    const totals = { costUSD: 0 } as ModelTotals;
    for (const key of [...CLASSES, 'costUSD'] as const) {
      const v = entry[key];
      if (v === undefined) totals[key] = 0;
      else if (isCount(v)) totals[key] = v;
      else return undefined;
    }
    modelUsage[model] = totals;
  }
  return { sessionId, totalCostUsd: result.total_cost_usd, modelUsage };
}

/**
 * Parse a stored baseline for `sessionId`. Undefined for anything malformed:
 * not JSON, another session's id, or any value that is not a finite,
 * non-negative number.
 */
export function parseSessionBaseline(text: string | undefined, sessionId: string): SessionBaseline | undefined {
  if (text === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || raw.sessionId !== sessionId) return undefined;
  return baselineFromResult(sessionId, { total_cost_usd: raw.totalCostUsd, modelUsage: raw.modelUsage });
}

export function serializeSessionBaseline(baseline: SessionBaseline): string {
  return `${JSON.stringify(baseline)}\n`;
}

/**
 * The result message with `modelUsage` and `total_cost_usd` replaced by what
 * this call adds over `baseline`: per model entry and class, current minus
 * baseline, floored at 0. An entry absent from the baseline bills in full; an
 * entry only in the baseline bills nothing. Other fields are left as they are.
 */
export function billSinceBaseline(result: Json, baseline: SessionBaseline): Json {
  const out: Json = { ...result };
  if (typeof result.total_cost_usd === 'number') {
    out.total_cost_usd = Math.max(0, result.total_cost_usd - baseline.totalCostUsd);
  }
  if (isObject(result.modelUsage)) {
    const modelUsage = modelMap<unknown>();
    for (const [model, entry] of Object.entries(result.modelUsage)) {
      if (!isObject(entry)) continue;
      const base = own(baseline.modelUsage, model);
      const billed: Json = { ...entry };
      for (const key of [...CLASSES, 'costUSD'] as const) {
        if (typeof entry[key] === 'number') billed[key] = Math.max(0, entry[key] - (base?.[key] ?? 0));
      }
      modelUsage[model] = billed;
    }
    out.modelUsage = modelUsage;
  }
  return out;
}

/**
 * Whether `result` reports less than `baseline` holds: a lower `total_cost_usd`,
 * a model entry of the baseline that is absent or not an object, or any class
 * or cost of such an entry below the baseline's. A value that is not a number
 * counts as 0. Totals from an untampered session never decrease, so this means
 * the totals were restored from a transcript that no longer matches what was
 * billed.
 */
export function totalsWentBackwards(result: Json, baseline: SessionBaseline): boolean {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  if (num(result.total_cost_usd) < baseline.totalCostUsd) return true;
  const reported = isObject(result.modelUsage) ? result.modelUsage : {};
  for (const [model, base] of Object.entries(baseline.modelUsage)) {
    const entry = Object.hasOwn(reported, model) ? reported[model] : undefined;
    if (!isObject(entry)) return true;
    for (const key of [...CLASSES, 'costUSD'] as const) if (num(entry[key]) < base[key]) return true;
  }
  return false;
}

/** Per-request usage of the assistant messages one call received, deduplicated by message id. */
export class OwnRequestUsage {
  private readonly byId = new Map<string, { model: string; totals: Record<TokenClass, number> }>();
  /** Ids of the requests seen since the last result: the span a result's `usage` covers. */
  private segmentIds = new Set<string>();
  /** Output the results reported beyond what the messages carried, over every result so far. */
  private extraOutput = 0;

  /** Record an assistant message. The SDK repeats a request's usage on each of its messages, so the last wins. */
  add(message: Json): void {
    if (message.type !== 'assistant' || !isObject(message.message)) return;
    const inner = message.message;
    if (typeof inner.id !== 'string' || !isObject(inner.usage)) return;
    const u = inner.usage;
    const n = (v: unknown): number => (isCount(v) ? v : 0);
    this.segmentIds.add(inner.id);
    this.byId.set(inner.id, {
      model: typeof inner.model === 'string' ? inner.model : 'unknown',
      totals: {
        inputTokens: n(u.input_tokens),
        outputTokens: n(u.output_tokens),
        cacheReadInputTokens: n(u.cache_read_input_tokens),
        cacheCreationInputTokens: n(u.cache_creation_input_tokens),
      },
    });
  }

  /**
   * The result message billed at these requests only. `modelUsage` holds one
   * entry per model summed over the requests; the cost is the reported total
   * scaled by these requests' share of the reported tokens.
   */
  bill(result: Json): Json {
    const byModel = modelMap<Record<TokenClass, number>>();
    let ownTokens = 0;
    for (const { model, totals } of this.byId.values()) {
      const sum = (byModel[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
      for (const c of CLASSES) {
        sum[c] += totals[c];
        ownTokens += totals[c];
      }
    }
    // The `usage` an assistant message carries is the request's usage as it started streaming, so its output
    // count can be a fraction of what the request produced. A result's own `usage` covers the turns since the
    // previous result (issue #108), so for the requests of that span the difference is output the messages
    // missed. It is kept across results and billed on the model with the most tokens. `modelUsage` is not
    // used for this: on a resumed call it holds the whole session.
    const resultUsage = isObject(result.usage) ? result.usage : undefined;
    const resultOutput = resultUsage !== undefined && isCount(resultUsage.output_tokens) ? resultUsage.output_tokens : 0;
    let segmentOutput = 0;
    for (const id of this.segmentIds) segmentOutput += this.byId.get(id)?.totals.outputTokens ?? 0;
    this.segmentIds = new Set();
    this.extraOutput += Math.max(0, resultOutput - segmentOutput);
    if (this.extraOutput > 0) {
      // A call that received no assistant message with an id and usage still reports its output.
      if (Object.keys(byModel).length === 0) {
        byModel.unknown = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
      }
      let largest: string | undefined;
      let largestTokens = -1;
      for (const [model, m] of Object.entries(byModel)) {
        const t = CLASSES.reduce((acc, c) => acc + m[c], 0);
        if (t > largestTokens) {
          largest = model;
          largestTokens = t;
        }
      }
      if (largest !== undefined) {
        byModel[largest]!.outputTokens += this.extraOutput;
        ownTokens += this.extraOutput;
      }
    }
    const reported = claudeResultBreakdown(result);
    const reportedTokens =
      reported === undefined ? 0 : CLASSES.reduce((acc, c) => acc + reported[c], 0);
    const reportedCost = isCount(result.total_cost_usd) ? result.total_cost_usd : null;
    // With no usable token breakdown there is no share to scale by, so the cost is unknown (issue #235). Billing the whole
    // reported total instead would charge the earlier calls of the session again, which is the defect the
    // baseline exists to prevent; the estimate is already journaled as `session-baseline-missing`.
    // A total of 0 needs no share.
    const cost =
      reportedCost === 0 ? 0
      : reportedTokens > 0 && reportedCost !== null ? reportedCost * Math.min(1, ownTokens / reportedTokens)
      : null;
    const modelUsage = modelMap<Record<TokenClass, number> & { costUSD: number | null }>();
    for (const [model, sum] of Object.entries(byModel)) {
      const tokens = CLASSES.reduce((acc, c) => acc + sum[c], 0);
      modelUsage[model] = { ...sum, costUSD: cost === null ? null : cost * (tokens / Math.max(1, ownTokens)) };
    }
    return { ...result, modelUsage, total_cost_usd: cost };
  }
}

/**
 * Unit tests for the session billing helpers (issue #180): model names come
 * from the child's stream and from a baseline file on disk, so they are keys,
 * not property names.
 */
import { describe, it, expect } from 'bun:test';
import {
  baselineFromResult, billSinceBaseline, OwnRequestUsage, parseSessionBaseline, serializeSessionBaseline,
} from './harness-session-billing';

const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 };
const assistant = (id: string, model: string) => ({ type: 'assistant', message: { id, model, usage } });
const polluted = (): boolean => ({} as Record<string, unknown>).inputTokens !== undefined;

describe('model names are keys, not property names', () => {
  it('OwnRequestUsage.bill keeps a "__proto__" model as an entry and leaves Object.prototype alone', () => {
    const own = new OwnRequestUsage();
    own.add(assistant('m1', '__proto__'));
    own.add(assistant('m2', 'constructor'));
    const billed = own.bill({ total_cost_usd: 1, usage }) as { modelUsage: Record<string, Record<string, number>> };
    expect(polluted()).toBe(false);
    expect(Object.keys(billed.modelUsage).sort()).toEqual(['__proto__', 'constructor']);
    expect(billed.modelUsage['__proto__']!.inputTokens).toBe(1);
    expect(billed.modelUsage['constructor']!.cacheReadInputTokens).toBe(3);
  });

  it('a baseline file naming "__proto__" parses to an entry and bills the call by difference', () => {
    const text = '{"sessionId":"s1","totalCostUsd":1,"modelUsage":{"__proto__":{"inputTokens":10,"outputTokens":0,"cacheReadInputTokens":0,"cacheCreationInputTokens":0,"costUSD":1}}}';
    const baseline = parseSessionBaseline(text, 's1')!;
    expect(polluted()).toBe(false);
    expect(Object.keys(baseline.modelUsage)).toEqual(['__proto__']);
    const billed = billSinceBaseline(
      JSON.parse('{"total_cost_usd":3,"modelUsage":{"__proto__":{"inputTokens":25,"costUSD":3}}}') as Record<string, unknown>,
      baseline,
    ) as { modelUsage: Record<string, Record<string, number>> };
    expect(polluted()).toBe(false);
    expect(billed.modelUsage['__proto__']!.inputTokens).toBe(15);
    // And it survives a round trip through the file.
    expect(parseSessionBaseline(serializeSessionBaseline(baseline), 's1')).toEqual(baseline);
  });

  it('baselineFromResult keeps a "constructor" model without reading an inherited entry for it', () => {
    const baseline = baselineFromResult('s1', { total_cost_usd: 0, modelUsage: { other: { inputTokens: 1 } } })!;
    const billed = billSinceBaseline({ total_cost_usd: 0, modelUsage: { constructor: { inputTokens: 7 } } }, baseline) as {
      modelUsage: Record<string, Record<string, number>>;
    };
    expect(billed.modelUsage['constructor']!.inputTokens).toBe(7);
  });
});

describe('OwnRequestUsage.bill per-model cost', () => {
  it('gives each model entry a costUSD that is its share of the estimated cost', () => {
    const own = new OwnRequestUsage();
    own.add(assistant('m1', 'a'));
    own.add({ type: 'assistant', message: { id: 'm2', model: 'b', usage: { ...usage, input_tokens: 31 } } });
    const reported = { total_cost_usd: 8, usage: { input_tokens: 40, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } };
    const billed = own.bill(reported) as { total_cost_usd: number; modelUsage: Record<string, { costUSD: number }> };
    const a = billed.modelUsage['a']!.costUSD;
    const b = billed.modelUsage['b']!.costUSD;
    expect(a + b).toBeCloseTo(billed.total_cost_usd, 12);
    expect(b).toBeGreaterThan(a);
  });
});

describe('OwnRequestUsage.bill when assistant messages carry partial output counts', () => {
  it('bills the output the result reports for this call, not the fraction the messages carried', () => {
    const own = new OwnRequestUsage();
    own.add({ type: 'assistant', message: { id: 'm1', model: 'a', usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    own.add({ type: 'assistant', message: { id: 'm2', model: 'a', usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    // The session's modelUsage holds earlier calls too; only `usage` is this call's.
    const result = {
      total_cost_usd: 1,
      usage: { input_tokens: 20, output_tokens: 720, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { a: { inputTokens: 500, outputTokens: 9000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
    };
    const billed = own.bill(result) as { modelUsage: Record<string, Record<string, number>> };
    expect(billed.modelUsage['a']!.inputTokens).toBe(30);
    expect(billed.modelUsage['a']!.outputTokens).toBe(720);
  });

  it('keeps the messages\' own output when it is already the larger', () => {
    const own = new OwnRequestUsage();
    own.add(assistant('m1', 'a'));
    const billed = own.bill({ total_cost_usd: 1, usage: { ...usage, output_tokens: 1 } }) as { modelUsage: Record<string, Record<string, number>> };
    expect(billed.modelUsage['a']!.outputTokens).toBe(2);
  });
});

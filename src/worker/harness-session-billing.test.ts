/**
 * Unit tests for the session billing helpers (issue #180): model names come
 * from the child's stream and from a baseline file on disk, so they are keys,
 * not property names.
 */
import { describe, it, expect } from 'bun:test';
import {
  baselineFromResult, billSinceBaseline, OwnRequestUsage, parseSessionBaseline, serializeSessionBaseline, totalsWentBackwards,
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

describe('OwnRequestUsage.bill with no assistant messages', () => {
  it('still bills the output the result reports, on an unknown model', () => {
    const billed = new OwnRequestUsage().bill({
      total_cost_usd: 1,
      usage: { input_tokens: 0, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }) as { total_cost_usd: number; modelUsage: Record<string, Record<string, number>> };
    expect(billed.modelUsage['unknown']!.outputTokens).toBe(40);
    expect(billed.total_cost_usd).toBeCloseTo(1, 12);
  });
});

describe('parseSessionBaseline rejects what it cannot trust', () => {
  const good = { sessionId: 's1', totalCostUsd: 1, modelUsage: { a: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 1 } } };
  const parse = (v: unknown, id = 's1') => parseSessionBaseline(typeof v === 'string' ? v : JSON.stringify(v), id);

  it('accepts a well-formed baseline for the session', () => {
    expect(parse(good)).toBeDefined();
  });

  it.each([
    ['no text', undefined],
    ['text that is not JSON', 'not json {'],
    ['JSON that is not an object', '[1,2]'],
    ['another session\'s id', { ...good, sessionId: 's2' }],
    ['a negative cost', { ...good, totalCostUsd: -1 }],
    ['a non-numeric cost', { ...good, totalCostUsd: '1' }],
    ['a missing cost', { ...good, totalCostUsd: undefined }],
    ['a non-numeric model cost', { ...good, modelUsage: { a: { ...good.modelUsage.a, costUSD: 'x' } } }],
    ['a non-finite token count', { ...good, modelUsage: { a: { ...good.modelUsage.a, inputTokens: 'x' } } }],
    ['a negative token count', { ...good, modelUsage: { a: { ...good.modelUsage.a, outputTokens: -5 } } }],
    ['a model entry that is not an object', { ...good, modelUsage: { a: 7 } }],
    ['a modelUsage that is not an object', { ...good, modelUsage: [] }],
  ])('treats %s as no baseline', (_name, input) => {
    expect(input === undefined ? parseSessionBaseline(undefined, 's1') : parse(input)).toBeUndefined();
  });
});

describe('billSinceBaseline floors and full billing', () => {
  const baseline = baselineFromResult('s1', {
    total_cost_usd: 5,
    modelUsage: { a: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 5 } },
  })!;

  it('bills zero, never a negative, when the reported totals are below the baseline', () => {
    const billed = billSinceBaseline(
      { total_cost_usd: 2, modelUsage: { a: { inputTokens: 10, outputTokens: 60, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 2 } } },
      baseline,
    ) as { total_cost_usd: number; modelUsage: Record<string, Record<string, number>> };
    expect(billed.total_cost_usd).toBe(0);
    expect(billed.modelUsage['a']!.inputTokens).toBe(0);
    expect(billed.modelUsage['a']!.outputTokens).toBe(10);
    expect(billed.modelUsage['a']!.costUSD).toBe(0);
  });

  it('bills a model the baseline does not know in full, and a model only in the baseline not at all', () => {
    const billed = billSinceBaseline(
      { total_cost_usd: 6, modelUsage: { b: { inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 1 } } },
      baseline,
    ) as { total_cost_usd: number; modelUsage: Record<string, Record<string, number>> };
    expect(billed.modelUsage['b']).toMatchObject({ inputTokens: 7, outputTokens: 3, costUSD: 1 });
    expect(Object.keys(billed.modelUsage)).toEqual(['b']);
    expect(billed.total_cost_usd).toBe(1);
  });
});

describe('OwnRequestUsage.bill across several result messages', () => {
  it('keeps the output each result reported beyond its span\'s messages', () => {
    const own = new OwnRequestUsage();
    const msg = (id: string, out: number) => ({ type: 'assistant', message: { id, model: 'a', usage: { input_tokens: 1, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    const resultWith = (out: number) => ({ total_cost_usd: 1, usage: { input_tokens: 1, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    own.add(msg('m1', 2));
    const first = own.bill(resultWith(100)) as { modelUsage: Record<string, Record<string, number>> };
    expect(first.modelUsage['a']!.outputTokens).toBe(100);
    own.add(msg('m2', 1));
    const second = own.bill(resultWith(20)) as { modelUsage: Record<string, Record<string, number>> };
    expect(second.modelUsage['a']!.outputTokens).toBe(120);
  });
});

describe('OwnRequestUsage.bill cost scaling', () => {
  const msgUsage = { input_tokens: 50, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  it('reports the cost as unknown when the result has no usable token breakdown, rather than the whole reported total', () => {
    const own = new OwnRequestUsage();
    own.add({ type: 'assistant', message: { id: 'm1', model: 'a', usage: msgUsage } });
    for (const result of [{ total_cost_usd: 9 }, { total_cost_usd: 9, usage: 'bad' }]) {
      const billed = own.bill(result) as { total_cost_usd: number | null; modelUsage: Record<string, Record<string, number | null>> };
      expect(billed.total_cost_usd).toBeNull();
      expect(billed.modelUsage['a']!.costUSD).toBeNull();
    }
  });

  it('keeps a reported 0 as 0 when there is no token breakdown to share it by', () => {
    const own = new OwnRequestUsage();
    own.add(assistant('r1', 'a'));
    const billed = own.bill({ total_cost_usd: 0 }) as { total_cost_usd: unknown; modelUsage: Record<string, { costUSD: unknown }> };
    expect(billed.total_cost_usd).toBe(0);
    expect(billed.modelUsage['a']!.costUSD).toBe(0);
  });

  it.each([undefined, 'free', NaN, -1])('a cost of %p with a usable breakdown is unknown, for the call and for each model', (cost) => {
    const own = new OwnRequestUsage();
    own.add(assistant('r1', 'a'));
    own.add(assistant('r2', 'b'));
    const billed = own.bill({ total_cost_usd: cost, usage }) as { total_cost_usd: unknown; modelUsage: Record<string, { costUSD: unknown }> };
    expect(billed.total_cost_usd).toBeNull();
    expect(Object.values(billed.modelUsage).map((m) => m.costUSD)).toEqual([null, null]);
  });

  it('never bills more than the reported total when the messages sum to more tokens than the result reports', () => {
    const own = new OwnRequestUsage();
    own.add({ type: 'assistant', message: { id: 'm1', model: 'a', usage: msgUsage } });
    const reported = { total_cost_usd: 3, usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    const billed = own.bill(reported) as { total_cost_usd: number };
    expect(billed.total_cost_usd).toBe(3);
  });
});

describe('totalsWentBackwards (issue #182)', () => {
  const cls = { inputTokens: 10, outputTokens: 10, cacheReadInputTokens: 10, cacheCreationInputTokens: 10, costUSD: 1 };
  const baseline = { sessionId: 's1', totalCostUsd: 1, modelUsage: { m: cls } };
  const result = (over: Record<string, unknown> = {}, entry: unknown = cls) => ({ total_cost_usd: 1, modelUsage: { m: entry }, ...over });

  it('is false for equal and for higher totals', () => {
    expect(totalsWentBackwards(result(), baseline)).toBe(false);
    expect(totalsWentBackwards(result({ total_cost_usd: 2 }, { ...cls, inputTokens: 11 }), baseline)).toBe(false);
  });
  it('is true when the cost is below the baseline', () => {
    expect(totalsWentBackwards(result({ total_cost_usd: 0.5 }), baseline)).toBe(true);
  });
  it('is true when any class of a baseline model is below it', () => {
    for (const key of Object.keys(cls)) {
      expect(totalsWentBackwards(result({}, { ...cls, [key]: 0 }), baseline)).toBe(true);
    }
  });
  it('is true when a baseline model is absent or not an object', () => {
    expect(totalsWentBackwards({ total_cost_usd: 1, modelUsage: {} }, baseline)).toBe(true);
    expect(totalsWentBackwards({ total_cost_usd: 1 }, baseline)).toBe(true);
    expect(totalsWentBackwards(result({}, 'x'), baseline)).toBe(true);
  });
  it('does not compare a cost that either side does not have (issue #235)', () => {
    expect(totalsWentBackwards(result({ total_cost_usd: undefined }, { ...cls, costUSD: undefined }), baseline)).toBe(false);
    const costless = { ...baseline, totalCostUsd: null, modelUsage: { m: { ...cls, costUSD: null } } };
    expect(totalsWentBackwards(result(), costless)).toBe(false);
    expect(totalsWentBackwards(result({}, { ...cls, inputTokens: 1 }), costless)).toBe(true);
  });
  it('counts a token class that is not a number as 0', () => {
    expect(totalsWentBackwards(result({}, { ...cls, outputTokens: NaN }), baseline)).toBe(true);
  });
});

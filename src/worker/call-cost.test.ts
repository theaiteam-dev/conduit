/** Tests for reading one call's reported cost and the free-model list (issue #235). */
import { describe, expect, it } from 'bun:test';
import { callCost, parseCost, parseCostHeader, parseFreeModels } from './call-cost';
import { usageFromThrow } from './harness-adapter';

it.each([
  [0.5, 0.5], [0, 0], [-1, null], [NaN, null], [Infinity, null], ['0.5', null], [null, null], [undefined, null],
] as const)('parseCost(%p) is %p', (value, expected) => {
  expect(parseCost(value)).toBe(expected);
});

it.each([
  ['0.5', 0.5], [' 0 ', 0], ['1e-5', 0.00001], ['', null], ['  ', null], ['free', null], ['NaN', null], ['-0.5', null], [null, null],
] as const)('parseCostHeader(%p) is %p', (value, expected) => {
  expect(parseCostHeader(value)).toBe(expected);
});

describe('callCost', () => {
  const free = parseFreeModels({ CONDUIT_FREE_MODELS: 'ollama/llama, qwen' });

  it('fills in 0 for a free model with no figure, and changes nothing else', () => {
    expect(callCost(null, 'qwen', free)).toBe(0);
    expect(callCost(0.2, 'qwen', free)).toBe(0.2);
    expect(callCost(null, 'qwen-2', free)).toBeNull();
    expect(callCost(null, undefined, free)).toBeNull();
    expect(callCost(null, 'qwen')).toBeNull();
  });
});

it('a thrown usage without a cost keeps its tokens, so they still reach the budget', () => {
  const thrown = (usage: unknown) => usageFromThrow(Object.assign(new Error('x'), { usage }));
  expect(thrown({ tokens: 9 })).toEqual({ tokens: 9, cost: null });
  expect(thrown({ tokens: 9, cost: null })).toEqual({ tokens: 9, cost: null });
  expect(thrown({ tokens: 9, cost: 0 })).toEqual({ tokens: 9, cost: 0 });
  expect(thrown({ tokens: 9, cost: NaN })).toEqual({ tokens: 9, cost: null });
  expect(thrown({ cost: 1 })).toBeUndefined();
});

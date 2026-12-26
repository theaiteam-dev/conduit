import { describe, expect, it } from 'bun:test';
import { buildOutputSchema } from '../flow/schema';
import { structuredOutputSchema, validateStructuredOutput } from './structured-output';

describe('StructuredOutput schema contract', () => {
  const fields = [
    { name: 'text', type: 'string', required: true },
    { name: 'count', type: 'number', required: true },
    { name: 'flag', type: 'boolean', required: true },
    { name: 'detail', type: 'object', required: false },
  ];
  it('accepts falsy values and optional fields while rejecting invalid objects and nonfinite numbers', () => {
    expect(validateStructuredOutput({ text: '', count: 0, flag: false }, fields)).toBeUndefined();
    expect(validateStructuredOutput({ text: '', count: 0, flag: false, detail: { nested: [1] } }, fields)).toBeUndefined();
    for (const detail of [null, []]) {
      expect(validateStructuredOutput({ text: '', count: 0, flag: false, detail }, fields)).toBeDefined();
    }
    for (const count of [NaN, Infinity, '1']) {
      expect(validateStructuredOutput({ text: '', count, flag: false }, fields)).toBeDefined();
    }
    expect(structuredOutputSchema(fields).required).toEqual(['text', 'count', 'flag']);
  });
  it('rejects empty, duplicate, or unsupported field definitions', () => {
    for (const schema of [[], [...fields, fields[0]!], [{ name: 'x', type: 'list', required: true }]]) {
      expect(() => structuredOutputSchema(schema)).toThrow();
    }
  });

  const lists = [
    { name: 'summary', type: 'string', required: true, min_length: 2 },
    { name: 'names', type: 'array', required: true, items: 'string', item_min_length: 1, min_items: 1, max_items: 3, unique: true },
    { name: 'rows', type: 'array', required: false },
  ];
  it('gives the SDK the matching JSON Schema keywords', () => {
    expect(structuredOutputSchema(lists)).toEqual({
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 2, description: 'At least 2 characters, not counting whitespace at the start and end' },
        names: { type: 'array', items: { type: 'string', minLength: 1, description: 'At least 1 character, not counting whitespace at the start and end' }, minItems: 1, maxItems: 3, uniqueItems: true },
        rows: { type: 'array' },
      },
      required: ['summary', 'names'],
      additionalProperties: false,
    });
  });
  it('reports the error the station validator reports, and refuses undeclared fields', () => {
    for (const value of [
      { summary: 'ok', names: [] }, { summary: 'ok', names: ['a', 'a'] }, { summary: ' x ', names: ['a'] },
      { summary: 'ok', names: 'a' }, { summary: 'ok' }, null, [],
    ]) {
      const station = buildOutputSchema(lists).validate(value);
      if (station.ok) throw new Error('expected a refusal');
      expect(validateStructuredOutput(value, lists)).toBe(`StructuredOutput: ${station.error}`);
    }
    expect(validateStructuredOutput({ summary: 'ok', names: ['a'] }, lists)).toBeUndefined();
    expect(validateStructuredOutput({ summary: 'ok', names: ['a'], extra: 1 }, lists)).toContain('undeclared');
  });
});

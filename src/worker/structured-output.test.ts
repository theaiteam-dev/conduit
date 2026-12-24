import { describe, expect, it } from 'bun:test';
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
    for (const schema of [[], [...fields, fields[0]!], [{ name: 'x', type: 'array', required: true }]]) {
      expect(() => structuredOutputSchema(schema)).toThrow();
    }
  });
});

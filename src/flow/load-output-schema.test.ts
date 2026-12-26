/** Issue #228: the loader's check of `worker.output_schema`, and that its rules reach the station. */
import { describe, it, expect } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadFlow } from './load';

function load(fields: string, next = 'next: done') {
  const dir = mkdtempSync(join(tmpdir(), 'conduit-output-schema-'));
  try {
    writeFileSync(join(dir, 'p.md'), 'Do the task.');
    writeFileSync(join(dir, 'flow.yaml'), `
flow: output-schema
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
  - id: list
    worker:
      kind: transform
      model: m
      prompt_file: p.md
      prompt_version: "1"
      output_schema: { fields: ${fields} }
    outputs: [o.json]
    ${next}
`);
    return loadFlow(join(dir, 'flow.yaml'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const problems = (fields: string, next?: string): string[] => {
  const result = load(fields, next);
  return result.ok ? [] : result.errors.map((e) => `${e.code} ${e.message}`);
};

describe('output_schema at load (issue #228)', () => {
  it('carries every declared rule to the station, and adds no key for an undeclared one', () => {
    const result = load(`[{ name: names, type: array, required: true, items: string, min_items: 0, max_items: 8, unique: true, item_min_length: 1 }, { name: summary, type: string, min_length: 2 }, { name: n, type: number }]`);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations['list']!.output_schema!.fields).toEqual([
      { name: 'names', type: 'array', required: true, items: 'string', min_items: 0, max_items: 8, unique: true, item_min_length: 1 },
      { name: 'summary', type: 'string', required: false, min_length: 2 },
      { name: 'n', type: 'number', required: false },
    ]);
  });

  const TYPES = 'string, number, boolean, object, array';
  const ITEMS = 'string, number, boolean, object';
  it.each([
    ['type: strng', `has unknown type "strng". Use ${TYPES}`],
    ['required: true', `needs a type: ${TYPES}`],
    ['type: string, items: string', 'sets items, which needs type: array'],
    ['type: object, min_items: 1', 'sets min_items, which needs type: array'],
    ['type: string, max_items: 1', 'sets max_items, which needs type: array'],
    ['type: string, unique: true', 'sets unique, which needs type: array'],
    ['type: number, min_length: 1', 'sets min_length, which needs type: string'],
    ['type: array, items: string, min_length: 1', 'sets min_length, which needs type: string. Use item_min_length for the items'],
    ['type: array, items: number, min_length: 1', 'sets min_length, which needs type: string'],
    ['type: string, item_min_length: 1', 'sets item_min_length, which needs type: array and items: string'],
    ['type: array, items: number, item_min_length: 1', 'sets item_min_length, which needs type: array and items: string'],
    ['type: array, items: array', `has unknown items type "array". Use ${ITEMS}`],
    ['type: array, items: [string]', `has unknown items type ["string"]. Use ${ITEMS}`],
    ['type: array, unique: true', 'sets unique, which needs items: string or items: number'],
    ['type: array, items: object, unique: true', 'sets unique, which needs items: string or items: number'],
    ['type: array, items: string, unique: "yes"', 'unique must be true or false'],
    ['type: array, min_items: -1', 'min_items must be a whole number of 0 or more, got -1'],
    ['type: array, max_items: 1.5', 'max_items must be a whole number of 0 or more, got 1.5'],
    ['type: string, min_length: "3"', 'min_length must be a whole number of 0 or more, got "3"'],
    ['type: array, items: string, item_min_length: .inf', 'item_min_length must be a whole number of 0 or more, got Infinity'],
    ['type: array, min_items: 4, max_items: 3', 'min_items 4 is above max_items 3'],
  ])('refuses { %s }', (rule, message) => {
    expect(problems(`[{ name: f, ${rule} }]`)).toEqual([`INVALID_OUTPUT_SCHEMA station 'list' output_schema field 'f' ${message}`]);
  });

  it('accepts equal min_items and max_items', () => {
    expect(problems('[{ name: f, type: array, min_items: 3, max_items: 3 }]')).toEqual([]);
  });

  it('reports every field, and a station without next', () => {
    expect(problems('[{ name: a, type: x }, { type: string }, 5]', 'inputs: [i.json]')).toEqual([
      `INVALID_OUTPUT_SCHEMA station 'list' output_schema field 'a' has unknown type "x". Use ${TYPES}`,
      "INVALID_OUTPUT_SCHEMA station 'list' output_schema fields[1] needs a name",
      "INVALID_OUTPUT_SCHEMA station 'list' output_schema fields[2] must be a mapping",
    ]);
    expect(problems('string')).toEqual(["INVALID_OUTPUT_SCHEMA station 'list' output_schema fields must be a list of mappings"]);
  });
});

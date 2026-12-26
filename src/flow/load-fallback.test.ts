/** Issue #234: worker.fallback in flow.yaml. One test per loader rule. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderFlow } from '../cli/explain-renderer';
import { loadFlow } from './load';

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'conduit-fallback-load-'));
  dir = join(root, 'flow');
  mkdirSync(join(dir, 'fallbacks'), { recursive: true });
  writeFileSync(join(dir, 'p.md'), 'Do it.');
  file('empty.json', '{"summary":"none","items":[]}');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (name: string, text: string) => writeFileSync(join(dir, 'fallbacks', name), text);
const HARNESS = 'kind: harness, harness: claude-headless, prompt_file: p.md, prompt_version: "1", tools: [Read]';
const SCHEMA = `output_schema: { fields: [
        { name: summary, type: string, required: true },
        { name: items, type: array, required: true, max_items: 2, items: string } ] }`;
const GOOD = '{ file: fallbacks/empty.json, after_attempts: 2 }';

interface Options { worker?: string; schema?: string; outputs?: string; rest?: string; head?: string }

function load(fallback = GOOD, options: Options = {}, loadOptions?: Parameters<typeof loadFlow>[1]) {
  writeFileSync(join(dir, 'flow.yaml'), `
flow: fallback-fixture
flow_version: 1
${options.head ?? 'budgets: { per_card: { max_execution_attempts: 3 } }'}
terminal_lanes: [done, scrap, hold]
stations:
  - id: reviewer
    worker: { ${options.worker ?? HARNESS}, ${options.schema ?? SCHEMA}, fallback: ${fallback} }
    outputs: ${options.outputs ?? '[review.json]'}
    ${options.rest ?? ''}
    next: done
`);
  return loadFlow(join(dir, 'flow.yaml'), loadOptions);
}
function errors(fallback?: string, options?: Options) {
  const result = load(fallback, options);
  if (result.ok) throw new Error('expected load errors');
  return result.errors;
}
const rejected = (code: string, text: string) => ({ code, message: expect.stringMatching(new RegExp(`^Station 'reviewer' sets worker\\.fallback but .*${text}`, 's')) });

describe('worker.fallback (issue #234)', () => {
  it('is copied onto the station and shown by explain', () => {
    const result = load();
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations.reviewer!.fallback).toEqual({ file: 'fallbacks/empty.json', flow_dir: dir, after_attempts: 2 });
    for (const rich of [false, true]) expect(renderFlow(result.flow, { rich })).toContain('fallback=fallbacks/empty.json');
    expect(renderFlow(result.flow, { rich: false })).toMatch(/after 2 failed/);
  });

  it.each([
    ['transform', 'kind: transform, model: m, prompt_file: p.md, prompt_version: "1"'],
    ['deterministic', 'kind: deterministic, command: "true"'],
    ['subflow', 'kind: subflow, flow: other.yaml'],
  ])('is rejected on a %s station', (kind, worker) => {
    expect(errors(GOOD, { worker })).toContainEqual(rejected('FALLBACK_REQUIRES_HARNESS', `is kind=${kind}`));
  });

  it.each([
    ['no output', { outputs: '[]' }, 'exactly one output'],
    ['two outputs', { outputs: '[a.json, b.json]' }, 'exactly one output'],
    ['a check', { rest: 'check: { kind: gate, on_reject: reviewer, rework_cap: 1, critic: { model: m, prompt_file: p.md, prompt_version: "1" } }' }, 'declares a check'],
    ['effectful', { rest: 'effectful: true' }, 'is effectful'],
    ['deliver', { rest: 'deliver: { sink: s, message: m }' }, 'declares a deliver'],
    ['fan_out', { rest: 'fan_out: { child_entry: reviewer }' }, 'is a fan-out station'],
    ['child_entry', { rest: 'child_entry: reviewer' }, 'is a fan-out station'],
  ])('is rejected on a station with %s', (_name, options, text) => {
    expect(errors(GOOD, options)).toContainEqual(rejected('INVALID_FALLBACK', text));
  });

  it.each([
    ['null', 'not a mapping'], ['fallbacks/empty.json', 'not a mapping'], ['[a]', 'not a mapping'],
    ['{ file: fallbacks/empty.json }', "after_attempts 'undefined'"],
    ...['0', '-1', '1.5', '"2"', 'null'].map((n) => [`{ file: fallbacks/empty.json, after_attempts: ${n} }`, 'not a whole number of 1 or more']),
    ['{ file: fallbacks/empty.json, after_attempts: 4 }', 'after_attempts 4 is above max_execution_attempts 3'],
    ['{ after_attempts: 2 }', 'file must name'], ['{ file: "", after_attempts: 2 }', 'file must name'], ['{ file: 7, after_attempts: 2 }', 'file must name'],
  ])('rejects %s', (value, text) => {
    expect(errors(value)).toContainEqual(rejected('INVALID_FALLBACK', text!));
  });

  it('accepts as many attempts as the card gets, the default limit included', () => {
    const three = '{ file: fallbacks/empty.json, after_attempts: 3 }';
    expect(load(three).ok).toBe(true);
    expect(load('{ file: fallbacks/empty.json, after_attempts: 4 }', { head: '' }).ok).toBe(true);
    expect(errors('{ file: fallbacks/empty.json, after_attempts: 5 }', { head: '' })).toContainEqual(rejected('INVALID_FALLBACK', 'above max_execution_attempts 4'));
  });

  it('rejects an unknown key inside it', () => {
    expect(JSON.stringify(errors('{ file: fallbacks/empty.json, after_attempts: 2, model: m }'))).toContain('model');
  });

  it('rejects a file that is missing, a folder, or outside the flow folder', () => {
    writeFileSync(join(root, 'outside.json'), '{"summary":"none","items":[]}');
    symlinkSync(join(root, 'outside.json'), join(dir, 'fallbacks', 'link.json'));
    const cases: Array<[string, string]> = [
      ['fallbacks/nope.json', 'does not exist'], ['fallbacks', 'not a regular file'], ['../outside.json', "outside the flow's folder"],
      ['fallbacks/link.json', "resolves outside the flow's folder"], [join(dir, 'fallbacks', 'empty.json'), 'must be a path relative'],
    ];
    for (const [path, text] of cases) {
      expect(errors(`{ file: ${path}, after_attempts: 2 }`)).toContainEqual(rejected('INVALID_FALLBACK_FILE', text));
    }
  });

  it.each([
    ['not JSON', '{summary: none}', 'is not valid JSON'],
    ['not an object', '[]', 'output_schema'],
    ['a missing required field', '{"items":[]}', 'summary'],
    ['a wrong type', '{"summary":1,"items":[]}', 'summary'],
    ['a list over its limit', '{"summary":"","items":["a","b","c"]}', 'items'],
    ['a list item of the wrong type', '{"summary":"","items":[1]}', 'items'],
  ])('rejects a file that is %s', (_name, text, reason) => {
    file('empty.json', text);
    expect(errors()).toContainEqual(rejected('INVALID_FALLBACK_FILE', reason));
  });

  it("rejects a file that is the station's own output", () => {
    expect(errors(GOOD, { outputs: '[fallbacks/empty.json]' })).toContainEqual(rejected('INVALID_FALLBACK', "also the station's output"));
  });

  it('checks a limit taken from a run setting when the value is known', () => {
    const head = 'settings: { tries: { type: integer, min: 1 } }\nbudgets: { per_card: { max_execution_attempts: "${settings.tries}" } }';
    const declared = load(GOOD, { head }, { settings: { mode: 'declared' } });
    if (!declared.ok) throw new Error(JSON.stringify(declared.errors));
    expect(load(GOOD, { head }, { settings: { set: new Map([['tries', '2']]) } }).ok).toBe(true);
    const low = load(GOOD, { head }, { settings: { set: new Map([['tries', '1']]) } });
    expect(low.ok ? [] : low.errors).toContainEqual(rejected('INVALID_FALLBACK', 'above max_execution_attempts 1'));
  });

  // The check read an absolute project_root as it stands, and the run then joined it to the flow's folder.
  it('compares its file with the output under the project root the run uses, an absolute one included', () => {
    const head = (path: string) => `project_root: ${path}\nbudgets: { per_card: { max_execution_attempts: 3 } }`;
    expect(errors(GOOD, { head: head('/fallbacks'), outputs: '[empty.json]' })).toContainEqual(rejected('INVALID_FALLBACK', "is also the station's output"));
    const elsewhere = load(GOOD, { head: head(join(dir, 'fallbacks')), outputs: '[empty.json]' });
    if (!elsewhere.ok) throw new Error(JSON.stringify(elsewhere.errors));
    expect(elsewhere.flow.project_root).toBe(join(dir, dir, 'fallbacks'));
  });
});

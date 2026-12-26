/** Issue #230: worker.host_lock in flow.yaml. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderFlow } from '../cli/explain-renderer';
import { loadFlow } from './load';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'conduit-host-lock-load-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function load(worker: string, rest = '') {
  writeFileSync(join(dir, 'p.md'), 'Do it.');
  writeFileSync(join(dir, 'flow.yaml'), `
flow: host-lock-fixture
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
  - id: render
    worker: { ${worker} }
    ${rest}
    next: done
`);
  return loadFlow(join(dir, 'flow.yaml'));
}
const errors = (worker: string, rest?: string) => {
  const result = load(worker, rest);
  if (result.ok) throw new Error('expected load errors');
  return result.errors;
};
const command = 'kind: deterministic, command: "true"';

describe('worker.host_lock (issue #230)', () => {
  it('is copied onto the station and shown by explain', () => {
    const result = load(`${command}, host_lock: { name: heavy-render, wait_seconds: 14400 }`);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations.render!.host_lock).toEqual({ name: 'heavy-render', wait_seconds: 14400 });
    for (const rich of [false, true]) expect(renderFlow(result.flow, { rich })).toContain('host_lock=heavy-render');
  });

  it('needs no wait_seconds', () => {
    const result = load(`${command}, host_lock: { name: gpu-0 }`);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations.render!.host_lock).toEqual({ name: 'gpu-0' });
  });

  it.each([
    '{ wait_seconds: 5 }', '{ name: Heavy }', '{ name: ../x }', '{ name: a.b }', '{ name: "" }', '{ name: 7 }', `{ name: ${'a'.repeat(65)} }`,
    '{ name: a, wait_seconds: 0 }', '{ name: a, wait_seconds: 1.5 }', '{ name: a, wait_seconds: "5" }', '{ name: a, wait_seconds: null }',
    'gpu', '[gpu]', 'null',
  ])('rejects %s, naming the station', (value) => {
    expect(errors(`${command}, host_lock: ${value}`)).toContainEqual(
      { code: 'INVALID_HOST_LOCK', message: expect.stringContaining("Station 'render' has invalid worker.host_lock") },
    );
  });

  it('rejects an unknown key inside it', () => {
    expect(JSON.stringify(errors(`${command}, host_lock: { name: a, wait: 5 }`))).toContain('wait');
  });

  it.each([
    ['transform', 'kind: transform, model: m, prompt_file: p.md, prompt_version: "1"', ''],
    ['harness', 'kind: harness, harness: claude-headless, prompt_file: p.md, prompt_version: "1", tools: [Read]', ''],
    ['subflow', 'kind: subflow, flow: other.yaml', ''],
    ['rank', command, 'check: { kind: rank, critic: { model: m, prompt_file: p.md, prompt_version: "1" } }'],
  ])('rejects it on a %s station', (kind, worker, rest) => {
    expect(errors(`${worker}, host_lock: { name: a }`, rest)).toContainEqual(
      { code: 'HOST_LOCK_REQUIRES_DETERMINISTIC', message: expect.stringContaining(`is a ${kind} station`) },
    );
  });
});

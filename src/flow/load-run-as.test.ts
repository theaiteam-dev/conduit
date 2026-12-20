/**
 * Issue #181: worker.run_as in flow.yaml. The loader checks the syntax, that
 * the station is a harness station, and, with a registry, that its adapter can
 * run its child as another user. The login itself is looked up at dispatch and
 * by `conduit doctor`, so a flow loads on a host without that user.
 */
import { describe, it, expect } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadFlow, type LoadFlowResult } from './load';
import { bindHarnessDefinitionsForIntrospection, buildHarnessDefinitionRegistry, createHarnessRegistry, makeFakeHarnessAdapter, type HarnessRegistry } from '../worker/harness-adapter';

function load(yaml: string, registry?: HarnessRegistry): LoadFlowResult {
  const dir = mkdtempSync(join(tmpdir(), 'conduit-run-as-load-'));
  try {
    mkdirSync(join(dir, 'prompts'));
    writeFileSync(join(dir, 'prompts', 'coder.md'), 'Implement the task described in the inputs.');
    writeFileSync(join(dir, 'flow.yaml'), yaml);
    return loadFlow(join(dir, 'flow.yaml'), { harnessRegistry: registry });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function harnessFlow(runAsLine: string): string {
  return `
flow: run-as-fixture
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
  - id: coder
    worker:
      kind: harness
      model: sonnet
      harness: claude-headless
      prompt_file: prompts/coder.md
      prompt_version: "1"
      tools: [Read, Write, Bash]
      ${runAsLine}
      output_schema:
        fields:
          - { name: result, type: string, required: true }
    inputs: [task.md]
    outputs: [result.md]
    next: done
`;
}

const registry = (canRunAs: boolean | undefined): HarnessRegistry =>
  createHarnessRegistry([makeFakeHarnessAdapter({ name: 'claude-headless', ...(canRunAs !== undefined ? { canRunAs } : {}) }).adapter]);

function errors(result: LoadFlowResult): Array<{ code: string; message: string }> {
  if (result.ok) throw new Error('expected validation errors, but load succeeded');
  return result.errors;
}

describe('worker.run_as (issue #181)', () => {
  it('copies a valid run_as onto the station config', () => {
    const result = load(harnessFlow('run_as: conduit-agent'), registry(true));
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations['coder']!.run_as).toBe('conduit-agent');
  });

  it('leaves the key absent when run_as is not set', () => {
    const result = load(harnessFlow(''), registry(true));
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect('run_as' in result.flow.stations['coder']!).toBe(false);
  });

  it.each(['Root', '"a b"', '"../x"', '1', 'true', '[a]', '""'])('rejects run_as: %s with INVALID_RUN_AS', (value) => {
    const found = errors(load(harnessFlow(`run_as: ${value}`), registry(true)));
    expect(found.map((e) => e.code)).toContain('INVALID_RUN_AS');
    expect(found.find((e) => e.code === 'INVALID_RUN_AS')!.message).toContain("Station 'coder' has invalid worker.run_as");
  });

  it('rejects run_as on a deterministic station with RUN_AS_REQUIRES_HARNESS', () => {
    const yaml = `
flow: run-as-fixture
flow_version: 1
terminal_lanes: [done, scrap, hold]
security:
  bash:
    allow: [echo]
stations:
  - id: a
    worker: { kind: deterministic, command: echo, run_as: conduit-agent }
    next: done
`;
    const found = errors(load(yaml));
    expect(found).toContainEqual({
      code: 'RUN_AS_REQUIRES_HARNESS',
      message:
        "Station 'a' sets worker.run_as but is not a harness station. Only a harness adapter runs its child " +
        'as another user; remove it or set worker.kind: harness',
    });
  });

  it('rejects run_as on an adapter that cannot switch users, naming it', () => {
    const found = errors(load(harnessFlow('run_as: conduit-agent'), registry(undefined)));
    expect(found).toContainEqual({
      code: 'HARNESS_ADAPTER_CANNOT_RUN_AS',
      message: "Station 'coder' sets worker.run_as, and adapter 'claude-headless' cannot run its child as another user",
    });
  });
});

describe('worker.service (issue #211)', () => {
  const configured = bindHarnessDefinitionsForIntrospection(buildHarnessDefinitionRegistry([{
    name: 'agent-sdk', envAllowlist: [], runAs: 'agent',
    services: { pg: { command: '/opt/provider', run_as: 'agent', env: ['PGPORT'] } },
  }]));
  function flow(line: string) {
    return load(harnessFlow(line).replace('claude-headless', 'agent-sdk'), configured);
  }
  it('uses the registered service and engine default login', () => {
    const result = flow('service: pg');
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations.coder!.service).toBe('pg');
  });
  it('rejects a service on a different harness adapter', () => {
    const result = load(harnessFlow('service: pg'), registry(true));
    expect(errors(result).map(e => e.code)).toContain('INVALID_HARNESS_SERVICE');
  });

  it('rejects a service on a deterministic station', () => {
    const result = load(`
flow: service-fixture
flow_version: 1
terminal_lanes: [done, scrap, hold]
security:
  bash:
    allow: [echo]
stations:
  - id: a
    worker: { kind: deterministic, command: echo, service: pg }
    next: done
`, configured);
    expect(errors(result).map(e => e.code)).toContain('INVALID_HARNESS_SERVICE');
  });

  it.each(['service: missing', 'service: {command: /bin/sh}', 'service: pg\n      run_as: other',
    'service: pg\n      session: {key: [subject]}'])('rejects %s', line => {
    expect(errors(flow(line)).map(e => e.code)).toContain('INVALID_HARNESS_SERVICE');
  });
});

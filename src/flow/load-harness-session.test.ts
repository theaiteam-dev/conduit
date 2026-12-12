/**
 * Load-time handling of a harness station's `worker.session` (issue #180).
 *
 * A session key is accepted only where it can be honoured: a `kind: harness`
 * station on the `agent-sdk` adapter, with an input to read the key from, no
 * `overlap: true`, and a flow `flow:` name. Every other adapter is rejected
 * by name (HARNESS_SESSION_UNSUPPORTED), and every malformed shape as
 * INVALID_HARNESS_SESSION. A station whose child runs as another user
 * (`worker.run_as`, or the adapter's `CONDUIT_HARNESS_USER` default) is
 * rejected as HARNESS_SESSION_RUN_AS_UNSUPPORTED until issue #182.
 */
import { describe, it, expect } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadFlow, type LoadFlowResult } from './load';
import { createHarnessRegistry, makeFakeHarnessAdapter, type HarnessRegistry } from '../worker/harness-adapter';

function load(yaml: string, harnessRegistry?: HarnessRegistry): LoadFlowResult {
  const dir = mkdtempSync(join(tmpdir(), 'conduit-harness-session-'));
  try {
    mkdirSync(join(dir, 'prompts'));
    writeFileSync(join(dir, 'prompts', 'wake.md'), 'Continue the work. {{event.json}}');
    writeFileSync(join(dir, 'flow.yaml'), yaml);
    return loadFlow(join(dir, 'flow.yaml'), harnessRegistry !== undefined ? { harnessRegistry } : undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function errorsOf(result: LoadFlowResult): Array<{ code: string; message: string }> {
  if (result.ok) throw new Error('expected validation errors, but load succeeded');
  return result.errors;
}

function flow(parts: {
  harness?: string;
  kind?: string;
  session?: string;
  inputs?: string;
  overlap?: boolean;
  name?: string | null;
  runAs?: string;
} = {}): string {
  const kind = parts.kind ?? 'harness';
  const harnessLines =
    kind === 'harness'
      ? `harness: ${parts.harness ?? 'agent-sdk'}\n      tools: [Read, Write]${parts.runAs !== undefined ? `\n      run_as: ${parts.runAs}` : ''}`
      : '';
  const name = parts.name === null ? '' : `flow: ${parts.name ?? 'orchestrator'}`;
  return `
${name}
flow_version: 1
terminal_lanes: [done, scrap, hold]
${parts.overlap === true ? 'defaults:\n  enforce_owned_paths: true' : ''}
stations:
  - id: wake
    ${parts.overlap === true ? 'overlap: true' : ''}
    worker:
      kind: ${kind}
      model: sonnet
      ${harnessLines}
      prompt_file: prompts/wake.md
      prompt_version: "1"
      output_schema:
        fields:
          - { name: result, type: string, required: true }
      session:
        ${parts.session ?? 'key: ["$.repo", "$.number"]'}
    inputs: ${parts.inputs ?? '[event.json]'}
    outputs: [result.json]
    next: done
`;
}

describe('worker.session on an agent-sdk harness station (issue #180)', () => {
  it('lifts the key onto StationConfig.session, every part as a list of alternatives', () => {
    const result = load(flow({ session: 'key: ["$.repo", ["$.pull_request.number", "$.issue.number"]]' }));
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations.wake!.session).toEqual({
      key: [{ json_path: ['$.repo'] }, { json_path: ['$.pull_request.number', '$.issue.number'] }],
    });
  });

  it('leaves StationConfig.session absent when undeclared', () => {
    const yaml = flow().replace(/\n      session:\n.*\n/, '\n');
    const result = load(yaml);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect('session' in result.flow.stations.wake!).toBe(false);
  });
});

describe('worker.session is rejected where it cannot be honoured (issue #180)', () => {
  for (const adapter of ['claude-headless', 'codex-app-server', 'opencode', 'codex-exec']) {
    it(`rejects it on the ${adapter} adapter, naming the adapter`, () => {
      const errors = errorsOf(load(flow({ harness: adapter })));
      const err = errors.find((e) => e.code === 'HARNESS_SESSION_UNSUPPORTED');
      expect(err).toBeDefined();
      expect(err!.message).toContain(`'${adapter}'`);
      expect(err!.message).toContain('agent-sdk');
    });
  }

  it('rejects it on a station that is not kind: harness', () => {
    const errors = errorsOf(load(flow({ kind: 'transform' })));
    expect(errors.some((e) => e.code === 'INVALID_HARNESS_SESSION' && e.message.includes('kind=transform'))).toBe(true);
  });

  const shapes: Array<[string, string]> = [
    ['an empty key', 'key: []'],
    ['a key part not rooted at $.', 'key: ["repo"]'],
    ['an empty alternatives list', 'key: [[]]'],
    ['a non-string part', 'key: [7]'],
    ['an unknown field', 'key: ["$.repo"]\n        ttl: 3'],
  ];
  for (const [label, session] of shapes) {
    it(`rejects ${label}`, () => {
      expect(errorsOf(load(flow({ session }))).some((e) => e.code === 'INVALID_HARNESS_SESSION')).toBe(true);
    });
  }

  it('rejects a station with no input to read the key from', () => {
    const errors = errorsOf(load(flow({ inputs: '[]' })));
    expect(errors.some((e) => e.code === 'INVALID_HARNESS_SESSION' && e.message.includes('first declared input'))).toBe(true);
  });

  it('rejects overlap: true, since a key is used by one invocation at a time', () => {
    const errors = errorsOf(load(flow({ overlap: true })));
    expect(errors.some((e) => e.code === 'INVALID_HARNESS_SESSION' && e.message.includes('overlap'))).toBe(true);
  });

  it('rejects a flow with no flow: name', () => {
    const errors = errorsOf(load(flow({ name: null })));
    expect(errors.some((e) => e.code === 'INVALID_HARNESS_SESSION' && e.message.includes("'flow:' name"))).toBe(true);
  });
});

describe('worker.session with run_as is refused until issue #182', () => {
  const registry = (runAs?: string): HarnessRegistry =>
    createHarnessRegistry([
      makeFakeHarnessAdapter({ name: 'agent-sdk', canRunAs: true, ...(runAs !== undefined ? { runAs } : {}) }).adapter,
    ]);
  const refusal = (result: LoadFlowResult) =>
    errorsOf(result).find((e) => e.code === 'HARNESS_SESSION_RUN_AS_UNSUPPORTED');

  it("rejects a session on a station that sets worker.run_as, naming both settings", () => {
    const error = refusal(load(flow({ runAs: 'conduit-agent' })));
    expect(error?.message).toBe(
      "Station 'wake' sets worker.session but its child runs as another user (worker.run_as 'conduit-agent'); " +
        'worker.session.key and run_as together are not supported yet',
    );
  });

  it("rejects a session when the adapter's CONDUIT_HARNESS_USER default applies", () => {
    const error = refusal(load(flow(), registry('conduit-agent')));
    expect(error?.message).toContain("(CONDUIT_HARNESS_USER 'conduit-agent')");
    expect(error?.message).toContain('worker.session.key and run_as together are not supported yet');
  });

  it('loads a session when the adapter has no run_as default', () => {
    const result = load(flow(), registry());
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations.wake!.session).toBeDefined();
  });
});

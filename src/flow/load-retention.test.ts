/** The `retention` block of flow.yaml (issue #222). */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFlow } from './load';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'conduit-load-retention-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function load(retention: string, workspace = 'per_run') {
  const path = join(dir, 'flow.yaml');
  writeFileSync(path, `flow: f
flow_version: 1
defaults: { workspace: ${workspace} }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [bun] } }
stations:
  - { id: a, next: done, worker: { kind: deterministic, command: bun, args: [-v] } }
${retention === '' ? '' : `retention: ${retention}\n`}`);
  return loadFlow(path);
}
const codes = (retention: string, workspace?: string) => {
  const loaded = load(retention, workspace);
  return loaded.ok ? [] : loaded.errors.map((e) => `${e.code}: ${e.message}`);
};
const rules = (retention: string) => {
  const loaded = load(retention);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return loaded.flow.retention;
};

describe('a valid block', () => {
  it('is absent when the flow has none', () => expect(rules('')).toBeUndefined());
  it('leaves out each limit that is not set', () => {
    expect(rules('{ failed_days: 0 }')).toEqual({ failedDays: 0, keep: [] });
  });
  it('reads every field', () => {
    expect(rules('{ completed_days: 14, failed_days: 0.5, max_size_gb: 20, keep: ["**/*.json", "out/**"], confirm: { command: bun, args: [../../../ask.ts], timeout_seconds: 5 } }')).toEqual({
      completedDays: 14, failedDays: 0.5, maxSizeBytes: 20e9, keep: ['**/*.json', 'out/**'],
      confirm: { command: 'bun', args: ['../../../ask.ts'], timeoutSeconds: 5 },
    });
  });
  it('gives confirm 30 seconds by default', () => {
    expect(rules('{ failed_days: 1, confirm: { command: bun } }')!.confirm).toEqual({ command: 'bun', args: [], timeoutSeconds: 30 });
  });
});

describe('a refused block', () => {
  it.each([
    ['{}', 'at least one of'],
    ['{ keep: ["*.md"] }', 'at least one of'],
    ['[1]', 'must be a mapping'],
    ['null', 'must be a mapping'],
    ['{ completed_days: -1 }', '.completed_days'],
    ['{ completed_days: "14" }', '.completed_days'],
    ['{ completed_days: null }', '.completed_days'],
    ['{ failed_days: .nan }', '.failed_days'],
    ['{ max_size_gb: 0 }', '.max_size_gb'],
    ['{ max_size_gb: .inf }', '.max_size_gb'],
    ['{ failed_days: 1, keep: "*.md" }', '.keep must be a list'],
    ['{ failed_days: 1, keep: [3] }', '.keep[0] must be a string'],
    ['{ failed_days: 1, keep: ["ok", ""] }', '.keep[1]'],
    ['{ failed_days: 1, keep: ["/etc/*"] }', 'relative to the run folder'],
    ['{ failed_days: 1, keep: ["../*"] }', 'stay inside'],
    ['{ failed_days: 1, keep: ["a/../../b"] }', 'stay inside'],
    ['{ failed_days: 1, keep: ["{a,..}/b"] }', 'stay inside'],
    ['{ failed_days: 1, keep: ["!*.md"] }', "'!'"],
    ['{ failed_days: 1, keep: ["./!*.md"] }', "'!'"],
    ['{ failed_days: 1, confirm: bun }', '.confirm must be a mapping'],
    ['{ failed_days: 1, confirm: { args: [x] } }', '.confirm needs a command'],
    ['{ failed_days: 1, confirm: { command: bun, timeout_seconds: 0 } }', '.confirm.timeout_seconds'],
  ])('%s', (block, message) => {
    const found = codes(block);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((e) => e.startsWith('INVALID_RETENTION: retention'))).toBe(true);
    expect(found.join('\n')).toContain(message);
  });

  it('needs a folder per run', () => {
    expect(codes('{ failed_days: 1 }', 'shared').join()).toContain('needs defaults.workspace: per_run');
  });
  it('refuses unknown keys', () => {
    expect(codes('{ failed_days: 1, complete_days: 3 }').join()).toContain('complete_days');
    expect(codes('{ failed_days: 1, confirm: { command: bun, timeout: 3 } }').join()).toContain('timeout');
  });
  it('an allowlist that is not a list allows no confirm command', () => {
    const path = join(dir, 'flow.yaml');
    writeFileSync(path, `flow: f
flow_version: 1
defaults: { workspace: per_run }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: null } }
stations:
  - { id: a, next: done, worker: { kind: deterministic, command: bun, args: [-v] } }
retention: { failed_days: 1, confirm: { command: bun } }
`);
    const loaded = loadFlow(path);
    expect(loaded.ok ? [] : loaded.errors.map((e) => e.message)).toContainEqual(expect.stringContaining("retention.confirm command 'bun' is not in"));
  });
  it('holds confirm to the rules of a deterministic command', () => {
    expect(codes('{ failed_days: 1, confirm: { command: curl } }')).toEqual([expect.stringMatching(/^COMMAND_NOT_ALLOWLISTED: retention.confirm/)]);
    expect(codes('{ failed_days: 1, confirm: { command: bun, args: ["a; rm -rf b"] } }')).toEqual([expect.stringMatching(/^UNSAFE_COMMAND_ARG: .*retention.confirm/)]);
  });
});

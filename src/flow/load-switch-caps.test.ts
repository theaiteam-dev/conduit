/**
 * Issue #191: worker.switch_caps in flow.yaml. Only `keep`, only on a
 * deterministic station that runs its command, and only on Linux. Every other
 * use is a load error naming the station.
 */
import { describe, it, expect } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadFlow, type LoadFlowResult } from './load';

function load(yaml: string, platform: NodeJS.Platform = 'linux'): LoadFlowResult {
  const dir = mkdtempSync(join(tmpdir(), 'conduit-switch-caps-load-'));
  try {
    mkdirSync(join(dir, 'prompts'));
    writeFileSync(join(dir, 'prompts', 'p.md'), 'Do the task.');
    writeFileSync(join(dir, 'flow.yaml'), yaml);
    return loadFlow(join(dir, 'flow.yaml'), { platform });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function deterministicFlow(line: string): string {
  return `
flow: switch-caps-fixture
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
  - id: switcher
    worker:
      kind: deterministic
      command: setpriv
      ${line}
    next: done
`;
}

function errors(result: LoadFlowResult): Array<{ code: string; message: string }> {
  if (result.ok) throw new Error('expected validation errors, but load succeeded');
  return result.errors;
}

describe('worker.switch_caps (issue #191)', () => {
  it('copies switch_caps: keep onto a deterministic station on Linux', () => {
    const result = load(deterministicFlow('switch_caps: keep'));
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.flow.stations['switcher']!.switch_caps).toBe('keep');
  });

  it('leaves the key absent when it is not set', () => {
    const result = load(deterministicFlow(''));
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect('switch_caps' in result.flow.stations['switcher']!).toBe(false);
  });

  it.each(['true', 'false', 'drop', 'Keep', '[keep]', '""'])('rejects switch_caps: %s with INVALID_SWITCH_CAPS', (value) => {
    const found = errors(load(deterministicFlow(`switch_caps: ${value}`)));
    const error = found.find((e) => e.code === 'INVALID_SWITCH_CAPS');
    expect(error?.message).toContain("Station 'switcher' has invalid worker.switch_caps");
  });

  it.each([
    ['harness', 'kind: harness\n      harness: claude-headless\n      model: sonnet\n      prompt_file: prompts/p.md\n      prompt_version: "1"\n      tools: [Read]'],
    ['transform', 'kind: transform\n      model: m\n      prompt_file: prompts/p.md\n      prompt_version: "1"'],
  ])('rejects switch_caps on a %s station, naming it', (kind, worker) => {
    const yaml = `
flow: switch-caps-fixture
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
  - id: other
    worker:
      ${worker}
      switch_caps: keep
    outputs: [out.md]
    next: done
`;
    const found = errors(load(yaml));
    const error = found.find((e) => e.code === 'SWITCH_CAPS_REQUIRES_DETERMINISTIC');
    expect(error?.message).toContain("Station 'other' sets worker.switch_caps");
    expect(error?.message).toContain(kind);
  });

  it('rejects switch_caps on a rank station, whose command never runs', () => {
    const yaml = `
flow: switch-caps-fixture
flow_version: 1
terminal_lanes: [done, scrap, hold]
stations:
  - id: pick
    worker: { kind: deterministic, command: echo, switch_caps: keep }
    check:
      kind: rank
      candidates_from: candidates.json
      critic: { model: m, prompt_file: prompts/p.md }
    next: done
`;
    const found = errors(load(yaml));
    expect(found.find((e) => e.code === 'SWITCH_CAPS_REQUIRES_DETERMINISTIC')?.message).toContain("Station 'pick'");
  });

  it.each(['darwin', 'win32', 'freebsd'] as const)('rejects switch_caps on %s, naming the station', (platform) => {
    const found = errors(load(deterministicFlow('switch_caps: keep'), platform));
    const error = found.find((e) => e.code === 'SWITCH_CAPS_REQUIRES_LINUX');
    expect(error?.message).toContain("Station 'switcher'");
    expect(error?.message).toContain(platform);
  });
});

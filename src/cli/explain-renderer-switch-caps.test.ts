/**
 * Issue #191: `conduit explain` shows a deterministic station's
 * `worker.switch_caps: keep`, so a reader of a flow sees which station can
 * become any user. A flow without the key renders as before.
 */
import { describe, it, expect } from 'bun:test';
import { renderFlow, type RenderOptions } from './explain-renderer';
import type { FlowConfig, StationConfig } from '../types/kernel';

function deterministic(overrides: Partial<StationConfig> = {}): StationConfig {
  return { kind: 'deterministic', effectful: false, wip: 1, inputs: [], outputs: [], command: 'setpriv', ...overrides };
}

function makeFlow(stations: Record<string, StationConfig>): FlowConfig {
  return Object.freeze({
    version: 1,
    name: 'switch-caps-fixture',
    stations,
    terminal_lanes: ['done', 'scrap', 'hold'],
  }) as FlowConfig;
}

const MODES: Array<[string, RenderOptions]> = [
  ['plain', {}],
  ['rich', { rich: true }],
];

describe('explain shows worker.switch_caps (issue #191)', () => {
  it.each(MODES)('%s: names the keyed station and what it holds', (_mode, opts) => {
    const out = renderFlow(makeFlow({ switcher: deterministic({ switch_caps: 'keep' }), other: deterministic() }), opts);
    const lines = out.split('\n');
    const keyed = lines.filter((line) => line.includes('switch_caps=keep'));
    expect(keyed.length).toBeGreaterThan(0);
    expect(out).toContain('CAP_SETUID');
    expect(lines.filter((line) => /\bother\b/.test(line) && line.includes('switch_caps')).length).toBe(0);
  });

  it.each(MODES)('%s: shows the key on a keyed station that has no command', (_mode, opts) => {
    const bare: StationConfig = { kind: 'deterministic', effectful: false, wip: 1, inputs: [], outputs: [], switch_caps: 'keep' };
    expect(renderFlow(makeFlow({ bare }), opts)).toContain('switch_caps=keep');
  });

  it('rich: the stations table notes cell of the keyed row carries the key, and no other row does', () => {
    const out = renderFlow(makeFlow({ switcher: deterministic({ switch_caps: 'keep' }), other: deterministic() }), { rich: true });
    const rows = out.split('\n').filter((line) => line.startsWith('║'));
    expect(rows.find((line) => /\bswitcher\b/.test(line))).toContain('switch_caps=keep');
    expect(rows.find((line) => /\bother\b/.test(line))).not.toContain('switch_caps');
  });

  it.each(MODES)('%s: a flow without the key does not mention it', (_mode, opts) => {
    expect(renderFlow(makeFlow({ a: deterministic() }), opts)).not.toContain('switch_caps');
  });
});

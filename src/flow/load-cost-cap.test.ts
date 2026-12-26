/**
 * Loading `budgets.run.max_cost_usd` (issue #236): its value, and the refusal of
 * a station whose adapter never reports a cost. The adapters are the shipped
 * ones, configured from environment variables as the CLI does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindHarnessDefinitionsForIntrospection, buildHarnessDefinitionRegistry } from '../worker/harness-adapter';
import { parseHarnessConfig } from '../worker/harness-config';
import { loadFlow } from './load';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-load-cost-cap-'));
  mkdirSync(join(dir, 'p'));
  writeFileSync(join(dir, 'p', 'p.md'), 'Do {{in.json}}');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const registry = (env: Record<string, string> = {}) => {
  const parsed = parseHarnessConfig({
    CONDUIT_HARNESS_ADAPTERS: 'claude-headless,codex-exec,codex-app-server',
    CONDUIT_HARNESS_CLAUDE_HEADLESS_ENV: 'PATH',
    CONDUIT_HARNESS_CODEX_EXEC_ENV: 'PATH',
    CONDUIT_HARNESS_CODEX_APP_SERVER_ENV: 'PATH',
    ...env,
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return bindHarnessDefinitionsForIntrospection(buildHarnessDefinitionRegistry(parsed.defs));
};

const PROMPT = 'prompt_file: p/p.md, prompt_version: "1"';
const harness = (adapter: string, extra = '') => `
  - id: build
    worker: { kind: harness, harness: ${adapter}, tools: [Read, Write, Bash], ${PROMPT}${extra}, output_schema: { fields: [{ name: a, type: string, required: true }] } }
    inputs: [in.json]
    outputs: [out.json]
    next: done`;
const critic = (adapter: string, extra = '') => `${harness('claude-headless')}
    check: { kind: gate, on_reject: build, rework_cap: 1, critic: { harness: ${adapter}, tools: [Read, Write, Bash], ${PROMPT}${extra} } }`;
const subflow = `
  - { id: call, worker: { kind: subflow, flow: ./child.yaml }, inputs: [in.json], outputs: [out.json], next: done }`;

function write(name: string, stations: string, cap?: string, settings = ''): string {
  const path = join(dir, name);
  writeFileSync(path, `
flow: f
flow_version: 1
terminal_lanes: [done, scrap, hold]
${settings}
budgets: { run: { max_tokens: 1000${cap === undefined ? '' : `, max_cost_usd: ${cap}`} } }
stations:${stations}
`);
  return path;
}

type Options = Parameters<typeof loadFlow>[1];
const errors = (path: string, options: Options = {}): string[] => {
  const result = loadFlow(path, { harnessRegistry: registry(), ...options });
  return result.ok ? [] : result.errors.map((e) => `[${e.code}] ${e.message}`);
};

describe('the value', () => {
  it.each(['-1', '0', '"lots"', '.inf', '.nan', 'null'])('refuses %s', (cap) => {
    const found = errors(write('flow.yaml', harness('claude-headless'), cap));
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith('[INVALID_BUDGET] budgets.run.max_cost_usd');
  });

  it('takes a fraction of a dollar', () => {
    const result = loadFlow(write('flow.yaml', harness('claude-headless'), '0.25'), { harnessRegistry: registry() });
    expect(result.ok && result.flow.budgets?.run).toEqual({ max_tokens: 1000, max_cost_usd: 0.25 });
  });

  it('can come from a run setting, whose value goes through the same check', () => {
    const path = write('flow.yaml', harness('claude-headless'), '"${settings.usd}"', 'settings: { usd: { type: number, default: 2.5 } }');
    const load = (usd?: string) => loadFlow(path, { harnessRegistry: registry(), settings: usd === undefined ? {} : { set: new Map([['usd', usd]]) } });
    const cap = (result: ReturnType<typeof load>) => (result.ok ? result.flow.budgets?.run?.max_cost_usd : result.errors.map((e) => e.code));
    expect(cap(load())).toBe(2.5);
    expect(cap(load('7'))).toBe(7);
    expect(cap(load('0'))).toEqual(['INVALID_BUDGET']);
  });
});

describe('an adapter that never reports a cost', () => {
  const CODEX = ['codex-exec', 'codex-app-server'];

  it.each(CODEX)('refuses a %s worker, naming the station and max_tokens', (adapter) => {
    const found = errors(write('flow.yaml', harness(adapter), '20'));
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(`[COST_CAP_WITHOUT_COST] Station 'build' worker uses adapter '${adapter}', which never reports a cost`);
    expect(found[0]).toContain('Use budgets.run.max_tokens');
  });

  it.each(CODEX)('refuses a %s gate critic', (adapter) => {
    expect(errors(write('flow.yaml', critic(adapter), '20')).join()).toContain(`Station 'build' check.critic uses adapter '${adapter}'`);
  });

  it('is fine without a cost cap, and other adapters are fine with one', () => {
    expect(errors(write('flow.yaml', critic('codex-exec')))).toEqual([]);
    expect(errors(write('flow.yaml', critic('claude-headless'), '20'))).toEqual([]);
  });

  it('refuses a subflow child under a capped parent, and under a caller’s cap', () => {
    write('child.yaml', harness('codex-exec'));
    const parent = errors(write('flow.yaml', subflow, '20'));
    expect(parent).toHaveLength(1);
    expect(parent[0]).toStartWith('[SUBFLOW_INVALID]');
    expect(parent[0]).toContain("[COST_CAP_WITHOUT_COST] Station 'build' worker uses adapter 'codex-exec'");
    expect(errors(write('flow.yaml', subflow))).toEqual([]);
    // The child process learns of its caller's cap from --budget-cost-usd.
    expect(errors(join(dir, 'child.yaml'), { callerCostCap: true }).join()).toContain('(here or in a flow that calls this one)');
  });

  it('skips the check when the caller has no adapter registry', () => {
    expect(loadFlow(write('flow.yaml', harness('codex-exec'), '20')).ok).toBe(true);
  });
});

describe('a free model has a known cost', () => {
  const FREE = { CONDUIT_FREE_MODELS: 'local' };

  it.each([
    ['the station names it', ', model: local', {}, true],
    ['the adapter defaults to it', '', { CONDUIT_HARNESS_CODEX_EXEC_MODEL: 'local' }, true],
    ['the station names another over a free default', ', model: paid', { CONDUIT_HARNESS_CODEX_EXEC_MODEL: 'local' }, false],
    ['no model is set', '', {}, false],
  ] as const)('when %s', (_, model, env, accepted) => {
    const harnessRegistry = registry({ ...FREE, ...env });
    for (const stations of [harness('codex-exec', model), critic('codex-exec', model)]) {
      expect(errors(write('flow.yaml', stations, '20'), { harnessRegistry })).toHaveLength(accepted ? 0 : 1);
    }
  });

  it('a model from a setting is judged when a run starts, not by a command that starts nothing', () => {
    const path = write('flow.yaml', harness('codex-exec', ', model: "${settings.m}"'), '20', 'settings: { m: { type: string, default: paid } }');
    const harnessRegistry = registry(FREE);
    expect(errors(path, { harnessRegistry, settings: { mode: 'declared' } })).toEqual([]);
    expect(errors(path, { harnessRegistry })).toHaveLength(1);
    expect(errors(path, { harnessRegistry, settings: { set: new Map([['m', 'local']]) } })).toEqual([]);
  });
});

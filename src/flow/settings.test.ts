/**
 * Declared run settings (issue #220): declarations, sources, conversion and
 * replacement, through the real loadFlow() on an inline flow.yaml.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FlowConfig } from '../types/kernel';
import { loadFlow, type LoadFlowResult } from './load';
import { formatSetting, parseSetFlag, settingsEnv, type SettingsInput } from './settings';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-settings-'));
  writeFileSync(join(dir, 'p.md'), 'Read {{in.json}}');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SCHEMA = 'output_schema: { fields: [{ name: idea, type: string, required: true }] }';

interface Parts { settings?: string; worker?: string; check?: string; budgets?: string; skip?: string; top?: string; args?: string }

/** One model station and one command. Each part is the YAML of that place. */
function yaml({ settings = '{}', worker = 'model: m', check = '', budgets = '{}', skip = '', top = '', args = '[]' }: Parts): string {
  return `
flow: settings
flow_version: 1
settings: ${settings}
budgets: ${budgets}
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [echo] } }
${top}
stations:
  - id: review
    worker:
      kind: transform
      prompt_file: p.md
      prompt_version: "1"
      ${SCHEMA}
      ${worker}
    inputs: [in.json]
    outputs: [idea.json]
    next: after
    ${check}
  - id: after
    worker: { kind: deterministic, command: echo, args: ${args} }
    next: done
    ${skip}
`;
}

const load = (parts: Parts, settings: SettingsInput = {}): LoadFlowResult => {
  const path = join(dir, 'flow.yaml');
  writeFileSync(path, yaml(parts));
  return loadFlow(path, { settings: { env: {}, ...settings } });
};
const ok = (result: LoadFlowResult): FlowConfig => {
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.flow;
};
const errors = (result: LoadFlowResult): string[] => {
  if (result.ok) throw new Error('expected the load to fail');
  return result.errors.map(e => `${e.code}: ${e.message}`);
};
const set = (values: Record<string, string>) => new Map(Object.entries(values));

const MODEL = 'model: ${settings.model}';
const DECLARED = '{ model: { type: string, default: base, env: MODEL } }';

describe('sources', () => {
  const all = { set: set({ model: 'flag' }), env: { MODEL: 'variable' }, manifest: { model: 'manifest' } };
  it.each<[string, string, SettingsInput]>([
    ['set', 'flag', all],
    ['env', 'variable', { ...all, set: undefined }],
    ['manifest', 'manifest', { manifest: all.manifest }],
    ['manifest', 'manifest', { manifest: all.manifest, env: { MODEL: '' } }],
    ['default', 'base', {}],
  ])('%s gives %s, in priority order', (source, value, input) => {
    const flow = ok(load({ settings: DECLARED, worker: MODEL }, input));
    expect(flow.stations.review!.model).toBe(value);
    expect(flow.settings).toEqual([{ name: 'model', value, source } as never]);
  });

  it('a value a stronger source replaces is not checked, and --set can give an empty string', () => {
    const settings = '{ n: { type: integer, default: 1, env: N }, s: { type: string, default: x } }';
    expect(ok(load({ settings }, { set: set({ n: '2', s: '' }), env: { N: 'junk' }, manifest: { n: 'junk' } })).settings)
      .toMatchObject([{ value: 2 }, { value: '' }]);
  });

  it('without an env input, the process environment is read', () => {
    process.env.CONDUIT_TEST_SETTING_MODEL = 'ambient';
    try {
      const path = join(dir, 'flow.yaml');
      writeFileSync(path, yaml({ settings: '{ model: { type: string, env: CONDUIT_TEST_SETTING_MODEL } }', worker: MODEL }));
      expect(ok(loadFlow(path)).stations.review!.model).toBe('ambient');
    } finally {
      delete process.env.CONDUIT_TEST_SETTING_MODEL;
    }
  });
});

describe('text is converted strictly', () => {
  it.each([
    ['integer', '-5', -5], ['integer', '007', 7], ['number', '1.5', 1.5], ['number', '-2e3', -2000], ['number', '.5', 0.5],
    ['boolean', 'true', true], ['boolean', 'false', false], ['string', ' true ', ' true '],
  ])('%s %p', (type, text, value) => {
    for (const input of [{ set: set({ v: text }) }, { env: { V: text } }]) {
      expect(ok(load({ settings: `{ v: { type: ${type}, env: V } }` }, input)).settings![0]!.value).toBe(value);
    }
  });

  it.each([
    ['integer', '5x'], ['integer', '1.0'], ['integer', ' 5'], ['integer', '0x10'], ['integer', '+5'], ['integer', '1e3'],
    ['integer', '9007199254740993'], ['integer', ''],
    ['number', '1.5kg'], ['number', 'NaN'], ['number', 'Infinity'], ['number', '1e999'], ['number', '1,5'],
    ['boolean', 'True'], ['boolean', 'yes'], ['boolean', '1'],
  ])('%s refuses %p', (type, text) => {
    const [error, ...rest] = errors(load({ settings: `{ v: { type: ${type} } }` }, { set: set({ v: text }) }));
    expect(rest).toEqual([]);
    expect(error).toContain("INVALID_SETTING_VALUE: setting 'v': --set gives");
  });
});

describe('a value outside its declaration', () => {
  it.each<[string, string, SettingsInput, string]>([
    ['min', '{ type: integer, min: 60 }', { set: set({ v: '59' }) }, "setting 'v': --set gives 59 is below min 60"],
    ['hidden', '{ type: integer, env: MAX_TOKENS }', { env: { MAX_TOKENS: 'abc' } }, "setting 'v': environment variable MAX_TOKENS gives [hidden] is not an integer"],
    ['max', '{ type: number, max: 1.5, env: V }', { env: { V: '1.6' } }, "setting 'v': environment variable V gives 1.6 is above max 1.5"],
    ['enum', '{ type: string, enum: [a, b] }', { manifest: { v: 'c' } }, `setting 'v': the engine manifest gives "c" is not one of: a, b`],
    ['type', '{ type: integer }', { manifest: { v: '5' } }, `setting 'v': the engine manifest gives "5" is not an integer`],
    ['type', '{ type: string }', { manifest: { v: 5 } }, "setting 'v': the engine manifest gives 5 is not a string"],
    ['list', '{ type: string }', { manifest: { v: ['a'] } }, `setting 'v': the engine manifest gives ["a"] is not a string`],
    ['NUL', '{ type: string }', { manifest: { v: 'a\0b' } }, String.raw`setting 'v': the engine manifest gives "a\u0000b" contains a NUL character`],
  ])('%s', (_, declaration, input, message) => {
    expect(errors(load({ settings: `{ v: ${declaration} }` }, input))).toEqual([`INVALID_SETTING_VALUE: ${message}`]);
  });

  it('a required setting with no value names every way to give one', () => {
    expect(errors(load({ settings: '{ v: { type: string, env: V } }' }))).toEqual([
      "MISSING_SETTING: setting 'v' has no value and no default. Pass --set v=<value>, set the environment variable V " +
        'or give it a value in the engine manifest',
    ]);
  });

  it('a name the flow does not declare is refused from every source and at every use', () => {
    const found = errors(load(
      { settings: '{ v: { type: string, default: x } }', worker: 'model: ${settings.modle}', skip: 'skip_when: { source: setting, field: nope, equals: x }' },
      { set: set({ a: '1' }), manifest: { constructor: 1 } },
    ));
    expect(found).toEqual([
      "UNKNOWN_SETTING: setting 'a' is not declared (--set names it; declared settings: v)",
      "UNKNOWN_SETTING: setting 'constructor' is not declared (the engine manifest names it; declared settings: v)",
      "UNKNOWN_SETTING: setting 'modle' is not declared (used in station 'review' worker.model; declared settings: v)",
      "UNKNOWN_SETTING: setting 'nope' is not declared (used in station 'after' skip_when; declared settings: v)",
    ]);
  });
});

describe('INVALID_SETTING', () => {
  it.each([
    ['[a]', 'settings must be a mapping'],
    ['{ Depth: { type: string } }', 'settings.Depth has an invalid name'],
    ['{ 1a: { type: string } }', 'has an invalid name'],
    ['{ v: string }', 'must be a mapping with a type'],
    ['{ v: { default: 1 } }', 'has type undefined'],
    ['{ v: { type: text } }', 'Use one of: string, integer, number, boolean'],
    ['{ v: { type: string, min: 1 } }', 'declares min, which only an integer or a number can have'],
    ['{ v: { type: integer, max: "5" } }', 'has max "5", which is not a number'],
    ['{ v: { type: integer, min: 5, max: 4 } }', 'has min 5 above max 4'],
    ['{ v: { type: integer, enum: [1] } }', 'declares enum, which only a string can have'],
    ['{ v: { type: string, enum: [] } }', 'non-empty list of strings'],
    ['{ v: { type: string, enum: [yes, 1] } }', 'non-empty list of strings'],
    ['{ v: { type: string, env: "A-B" } }', 'is not an environment variable name'],
    ['{ v: { type: string, env: SERVICE_API_KEY } }', 'has env SERVICE_API_KEY, which looks like the name of a credential'],
    ['{ v: { type: integer, default: 1.5 } }', 'has an invalid default: 1.5 is not an integer'],
    ['{ v: { type: string, default: c, enum: [a] } }', 'has an invalid default: "c" is not one of: a'],
    ['{ v: { type: boolean, default: null } }', 'has an invalid default: null is not a boolean'],
  ])('%s', (settings, message) => {
    const found = errors(load({ settings }));
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith('INVALID_SETTING: ');
    expect(found[0]).toContain(message);
  });

  it('a misspelled key in a declaration is an unknown key', () => {
    expect(errors(load({ settings: '{ v: { type: string, defualt: x } }' })).join()).toContain("UNKNOWN_KEY: settings.v.defualt is not a flow.yaml key. Did you mean 'default'?");
  });

  it('reports every problem in one load', () => {
    const found = errors(load(
      { settings: '{ a: { type: nope }, b: { type: integer, default: 1 }, c: { type: string } }', args: '["${settings.b}"]', worker: 'model: m\n      timeout_seconds: 0' },
      { set: set({ b: 'x' }) },
    )).map(e => e.split(':')[0]!);
    expect(found).toEqual(['INVALID_SETTING', 'INVALID_SETTING_VALUE', 'MISSING_SETTING', 'SETTING_NOT_ALLOWED_HERE', 'INVALID_TIMEOUT_SECONDS', 'UNSAFE_COMMAND_ARG']);
  });
});

describe('references', () => {
  it('stand in every allowed field, with the typed value', () => {
    const flow = ok(load({
      settings: '{ m: { type: string, default: glm }, n: { type: integer, default: 3 }, w: { type: number, default: 0.5 }, b: { type: boolean, default: true } }',
      worker: 'model: ${settings.m}\n      timeout_seconds: ${settings.n}\n      params: { temperature: "${settings.w}", nested: { list: ["${settings.b}", "$${other}"] } }',
      budgets: '{ run: { max_tokens: "${settings.n}", wall_clock_minutes: "${settings.w}" }, per_card: { max_execution_attempts: "${settings.n}" }, token_weights: { cache_read: "${settings.w}" } }',
      check: `check:
      kind: gate
      class: judgment
      on_reject: review
      rework_cap: \${settings.n}
      critic: { model: "\${settings.m}", prompt_file: p.md, prompt_version: "1", params: { top_p: "\${settings.w}" } }`,
    }));
    expect(flow.stations.review).toMatchObject({
      model: 'glm', timeout_seconds: 3, params: { temperature: 0.5, nested: { list: [true, '$${other}'] } },
      gateCheck: { reworkCap: 3, criticModel: 'glm' },
    });
    expect(flow.budgets).toEqual({
      run: { max_tokens: 3, wall_clock_minutes: 0.5 }, per_card: { max_execution_attempts: 3 }, token_weights: { cache_read: 0.5 },
    });
  });

  it('a value goes through the same check as a written one', () => {
    const settings = '{ n: { type: integer } }';
    expect(errors(load({ settings, worker: 'model: m\n      timeout_seconds: ${settings.n}' }, { set: set({ n: '0' }) })).join()).toContain('INVALID_TIMEOUT_SECONDS');
    expect(errors(load({ settings, budgets: '{ run: { max_tokens: "${settings.n}" } }' }, { set: set({ n: '-1' }) })).join()).toContain('INVALID_BUDGET');
  });

  it.each([
    'say "hi"', "it's\n- id: evil\n  worker: { kind: deterministic, command: rm }", '- id: x', '${settings.other}', '{{in.json}}', '# not a comment', '',
  ])('the value %p stays one string', value => {
    const flow = ok(load({ settings: '{ model: { type: string }, other: { type: string, default: o } }', worker: 'params: { v: "${settings.model}" }\n      model: m' }, { set: set({ model: value }) }));
    expect(flow.stations.review!.params).toEqual({ v: value });
    expect(Object.keys(flow.stations)).toEqual(['review', 'after']);
  });

  const refusedAt = (parts: Parts, where: string) => {
    const found = errors(load({ settings: '{ v: { type: string, default: echo } }', ...parts }));
    expect(found.filter(e => e.startsWith('SETTING_NOT_ALLOWED_HERE'))).toHaveLength(1);
    expect(found.join()).toContain(`SETTING_NOT_ALLOWED_HERE: ${where}: `);
  };
  it.each<[string, Parts]>([
    ["station 'after' worker.args[1]", { args: '[a, "${settings.v}"]' }],
    ["station 'review' worker.command", { worker: 'command: ${settings.v}' }],
    ["station 'review' worker.tools[0]", { worker: 'tools: ["${settings.v}"]' }],
    ["station 'review' worker.run_as", { worker: 'run_as: ${settings.v}' }],
    ["station 'review' worker.host_lock.name", { worker: 'host_lock: { name: "${settings.v}" }' }],
    ["station 'review' worker.kind", { worker: 'model: m', check: 'worker: { kind: "${settings.v}" }' }],
    ["station 'review' check.critic.timeout_ms", { check: 'check: { critic: { timeout_ms: "${settings.v}" } }' }],
    ["station 'after' next", { skip: 'next: ${settings.v}' }],
    ["station 'after' skip_when.equals", { skip: 'skip_when: { source: seed, field: f, equals: "${settings.v}" }' }],
    ['defaults.enforce_owned_paths', { top: 'defaults: { enforce_owned_paths: "${settings.v}" }' }],
    ['channels.egress[0].target', { top: 'channels: { egress: [{ type: slack, target: "${settings.v}" }] }' }],
    ['settings.w.default', { settings: '{ v: { type: string, default: echo }, w: { type: string, default: "${settings.v}" } }' }],
  ].map(([where, parts]) => [where as string, parts as Parts]))('are refused at %s', (where, parts) => {
    // Two keys of one name are a YAML error, so replace the line the part repeats.
    const path = join(dir, 'flow.yaml');
    let text = yaml({ settings: '{ v: { type: string, default: echo } }', ...parts });
    if (parts.check?.startsWith('worker')) text = text.replace(/ {4}worker:\n(?: {6}.*\n)+/, '');
    if (parts.skip?.startsWith('next')) text = text.replace('    next: done\n', '');
    writeFileSync(path, text);
    const found = errors(loadFlow(path, { settings: { env: {} } }));
    expect(found.filter(e => e.startsWith('SETTING_NOT_ALLOWED_HERE')).map(e => e.split(': ')[1])).toEqual([where]);
  });

  it('are refused in security, inside a longer text and as a key', () => {
    refusedAt({ top: '' , worker: 'model: x-${settings.v}' }, "station 'review' worker.model");
    refusedAt({ worker: 'model: ${settings.v} ' + '${settings.v}' }, "station 'review' worker.model");
    refusedAt({ worker: 'model: m\n      params: { "${settings.v}": 1 }' }, "station 'review' worker.params");
    const path = join(dir, 'flow.yaml');
    writeFileSync(path, yaml({ settings: '{ v: { type: string, default: echo } }' }).replace('allow: [echo]', 'allow: ["${settings.v}"]'));
    expect(errors(loadFlow(path)).join()).toContain('SETTING_NOT_ALLOWED_HERE: security.bash.allow[0]');
  });

  it('a setting whose type the field cannot take is refused', () => {
    expect(errors(load({ settings: '{ v: { type: integer, default: 5 } }', worker: 'model: ${settings.v}' })).join())
      .toContain("SETTING_NOT_ALLOWED_HERE: station 'review' worker.model: setting 'v' is an integer, and this field takes a string");
    expect(errors(load({ settings: '{ v: { type: string, default: "5" } }', budgets: '{ run: { max_tokens: "${settings.v}" } }' })).join())
      .toContain('budgets.run.max_tokens: setting \'v\' is a string, and this field takes a number');
  });

  it('an alias shared by an allowed and a refused field is refused, and the allowed one is not needed for that', () => {
    expect(errors(load({
      settings: '{ v: { type: string, default: echo } }',
      worker: 'model: m\n      params: &shared { list: ["${settings.v}"] }',
      top: '', args: '[a]', skip: 'inputs: *shared',
    })).join()).toContain("SETTING_NOT_ALLOWED_HERE: station 'after' inputs.list[0]");
  });

  it('a reference is refused in a flow that declares no settings, and other ${...} text is left alone', () => {
    const path = join(dir, 'flow.yaml');
    const text = yaml({ worker: 'model: ${MODEL}' }).replace('settings: {}\n', '');
    writeFileSync(path, text);
    const flow = ok(loadFlow(path));
    expect(flow.stations.review!.model).toBe('${MODEL}');
    expect('settings' in flow).toBe(false);
    writeFileSync(path, text.replace('${MODEL}', '${settings.v}'));
    expect(errors(loadFlow(path)).join()).toContain("setting 'v' is not declared (used in station 'review' worker.model; the flow declares no settings)");
  });

  it('an unquoted reference inside { } gets a hint with the YAML error', () => {
    expect(errors(load({ settings: DECLARED, budgets: '{ run: { max_tokens: ${settings.model} } }' })).join()).toContain('write a setting in quotes');
  });
});

describe('skip_when source: setting', () => {
  const settings = '{ fixed: { type: boolean, default: false }, n: { type: integer, default: 1 } }';
  it('keeps the predicate', () => {
    expect(ok(load({ settings, skip: 'skip_when: { source: setting, field: fixed, equals: true }' })).stations.after!.skip_when)
      .toEqual({ source: 'setting', field: 'fixed', equals: true });
  });
  it.each([
    ['{ source: setting, field: fixed, equals: "true" }', "compares setting 'fixed', which is a boolean, to \"true\""],
    ['{ source: setting, field: n, equals: 1.5 }', "compares setting 'n', which is an integer, to 1.5"],
    ['{ source: setting, station: review, field: fixed, equals: true }', "can name a station only for source 'output'"],
    ['{ source: setting, equals: true }', 'must declare a non-empty string field'],
  ])('%s', (skip, message) => {
    const found = errors(load({ settings, skip: `skip_when: ${skip}` }));
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith('INVALID_SKIP_WHEN');
    expect(found[0]).toContain(message);
  });
});

describe('saved values', () => {
  const settings = '{ v: { type: integer, default: 1, max: 9, env: V } }';
  const saved = [{ name: 'v', value: 5, source: 'set' as const }];

  it('win over every current source, and a removed setting is ignored', () => {
    expect(ok(load({ settings }, { saved: [...saved, { name: 'gone', value: 1, source: 'env' }], env: { V: '7' }, manifest: { v: 8 } })).settings).toEqual(saved);
  });
  it('a setting with no saved value takes its current one', () => {
    expect(ok(load({ settings }, { saved: [], env: { V: '7' } })).settings).toEqual([{ name: 'v', value: 7, source: 'env' }]);
  });
  it('one that no longer fits the declaration is an error', () => {
    expect(errors(load({ settings: settings.replace('max: 9', 'max: 4') }, { saved })).join())
      .toContain("INVALID_SETTING_VALUE: setting 'v': the value saved with the run no longer fits the flow file: 5 is above max 4");
  });
  it('--set may repeat a saved value and not change it', () => {
    expect(ok(load({ settings }, { saved, set: set({ v: '5' }) })).settings).toEqual(saved);
    expect(errors(load({ settings }, { saved, set: set({ v: '6' }) })).join()).toContain('--set gives "6", but the run already exists with 5');
    expect(errors(load({ settings }, { saved: [], set: set({ v: '6' }) })).join()).toContain('but the run already exists with no saved value');
  });
});

describe('declared mode', () => {
  it('uses defaults only, and a required setting is no error wherever it stands', () => {
    const flow = ok(load({
      settings: '{ m: { type: string }, d: { type: string, default: x, env: D }, n: { type: integer } }',
      worker: 'model: ${settings.m}\n      timeout_seconds: ${settings.n}\n      params: { d: "${settings.d}" }',
      budgets: '{ run: { max_tokens: "${settings.n}" } }',
    }, { mode: 'declared', env: { D: 'env' } }));
    expect(flow.settings).toEqual([{ name: 'd', value: 'x', source: 'default' }]);
    expect(flow.setting_declarations!.map(d => d.name)).toEqual(['m', 'd', 'n']);
    expect(flow.stations.review).toMatchObject({ model: '${settings.m}', params: { d: 'x' } });
    expect(flow.budgets).toEqual({ run: {} });
  });

  it('an idle timeout above the default timeout is not reported while timeout_seconds has no value', () => {
    const path = join(dir, 'flow.yaml');
    writeFileSync(path, `
flow: f
flow_version: 1
terminal_lanes: [done]
settings: { t: { type: integer } }
stations:
  - id: a
    worker: { kind: harness, harness: h, tools: [Read], prompt_file: p.md, prompt_version: "1", ${SCHEMA}, timeout_seconds: "\${settings.t}", idle_timeout_seconds: 5000 }
    inputs: [in.json]
    outputs: [o.json]
    next: done
`);
    ok(loadFlow(path, { settings: { mode: 'declared' } }));
    expect(errors(loadFlow(path, { settings: { set: set({ t: '10' }) } })).join()).toContain('IDLE_TIMEOUT_NOT_LESS_THAN_TIMEOUT');
  });
});

it('a subflow child resolves its own settings from the environment and its defaults, never from the parent', () => {
  writeFileSync(join(dir, 'child.yaml'), yaml({ settings: '{ v: { type: string, env: CHILD } }' }));
  const parent = join(dir, 'parent.yaml');
  writeFileSync(parent, `
flow: parent
flow_version: 1
terminal_lanes: [done]
settings: { v: { type: string } }
stations:
  - { id: call, worker: { kind: subflow, flow: ./child.yaml }, next: done }
`);
  const input = { set: set({ v: 'parent' }), env: {} };
  expect(errors(loadFlow(parent, { settings: input })).join()).toContain("[MISSING_SETTING] setting 'v'");
  ok(loadFlow(parent, { settings: { ...input, env: { CHILD: 'x' } } }));
  // A resume must not depend on the environment the child started in.
  ok(loadFlow(parent, { settings: { saved: [{ name: 'v', value: 'a', source: 'set' }], env: {} } }));
  ok(loadFlow(parent, { settings: { mode: 'declared' } }));
});

it('parseSetFlag splits at the first =', () => {
  expect(parseSetFlag('a=b=c')).toEqual({ name: 'a', value: 'b=c' });
  expect(parseSetFlag('a=')).toEqual({ name: 'a', value: '' });
  expect(parseSetFlag('=b')).toBeNull();
  expect(parseSetFlag('a')).toBeNull();
});

it('settingsEnv and formatSetting', () => {
  const settings = [{ name: 'fixed_plan', value: true, source: 'env' }, { name: 'text', value: 'a\nb', source: 'set' }] as const;
  expect(settingsEnv(settings)).toEqual({ CONDUIT_SETTING_FIXED_PLAN: 'true', CONDUIT_SETTING_TEXT: 'a\nb' });
  expect(settings.map(formatSetting)).toEqual(['setting fixed_plan = true (env)', String.raw`setting text = "a\nb" (set)`]);
});

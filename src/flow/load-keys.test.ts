import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadFlow } from './load';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-keys-'));
  writeFileSync(join(dir, 'review.md'), 'Review the work.');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function load(source: string) {
  const path = join(dir, 'flow.yaml');
  writeFileSync(path, source);
  return loadFlow(path);
}

function errors(source: string) {
  const result = load(source);
  if (result.ok) throw new Error(`Expected invalid flow:\n${source}`);
  return result.errors;
}

function maker(settings: string) {
  return `terminal_lanes: [done, scrap, hold]
stations:
  - id: make
    worker: { kind: deterministic, command: echo }
    next: done
    ${settings}
`;
}

describe('malformed station lists', () => {
  it('requires a flow mapping before inspecting stations', () => {
    expect(errors('null')).toEqual([{ code: 'INVALID_FLOW', message: 'flow.yaml must be a mapping.' }]);
  });

  it.each(['null', '3', 'make', '{ id: make }'])('rejects stations: %s without throwing', value => {
    expect(errors(`stations: ${value}`)).toContainEqual({
      code: 'INVALID_STATIONS', message: 'stations must be a list of mappings.',
    });
  });

  it('reports malformed entries by index alongside other station and subflow errors', () => {
    const result = errors(`stations:
  - null
  - make
  - []
  - id: parent
    worker: { kind: subflow, flow: missing.yaml }
    timeout_seconds: 2
    effectful: "yes"`);
    expect(result.filter(e => e.code === 'INVALID_STATION').map(e => e.message)).toEqual([
      'stations[0] must be a mapping.',
      'stations[1] must be a mapping.',
      'stations[2] must be a mapping.',
    ]);
    expect(result.map(e => e.code)).toEqual(expect.arrayContaining(['UNKNOWN_KEY', 'INVALID_BOOLEAN', 'SUBFLOW_INVALID']));
  });
});

describe('unknown flow keys', () => {
  it('collects typos, misplaced settings and independent validation errors together', () => {
    const result = errors(`
defaults: { enforce_owned_path: true }
budgets: { run: { max_token: 5 } }
${maker('check: { kind: gate, critc: { model: m }, on_reject: make }')}`);
    expect(result.filter(e => e.code === 'UNKNOWN_KEY').map(e => e.message)).toEqual([
      "defaults.enforce_owned_path is not a flow.yaml key. Did you mean 'enforce_owned_paths'?",
      "budgets.run.max_token is not a flow.yaml key. Did you mean 'max_tokens'?",
      "station 'make' check.critc is not a flow.yaml key. Did you mean 'critic'?",
    ]);
    expect(result.map(e => e.code)).toContain('GATE_WITHOUT_CRITIC');
  });

  it('directs the author to the maker timeout even though a harness critic has the same key', () => {
    expect(errors(maker('timeout_seconds: 2'))).toEqual([{
      code: 'UNKNOWN_KEY',
      message: "station 'make' timeout_seconds is not a station key. It belongs under 'worker'.",
    }]);
  });

  it('names the nested station block when listing its allowed keys', () => {
    const result = errors(`stations:
  - id: make
    worker: { kind: deterministic, foo: 1 }
    check:
      critic: { prompt_file: review.md, bar: 2 }
      on_reject: make`);
    expect(result.map(e => e.code)).toEqual(['UNKNOWN_KEY', 'UNKNOWN_KEY']);
    expect(result[0].message).toContain("station 'make' worker.foo");
    expect(result[0].message).toContain("Allowed keys in 'worker':");
    expect(result[1].message).toContain("station 'make' check.critic.bar");
    expect(result[1].message).toContain("Allowed keys in 'check.critic':");
  });

  it('refuses the unsupported settings from the old routing example', () => {
    const result = errors(`output: { tag_assets: true }
stations:
  - { id: generate, materialize: on_approval }
  - { id: assemble, adapter: csv }`);
    expect(result.filter(e => e.code === 'UNKNOWN_KEY').map(e => e.message.split(' is not')[0])).toEqual([
      'output', "station 'generate' materialize", "station 'assemble' adapter",
    ]);
  });

  it('suggests effectful, explains merge keys and lists valid keys when no fix is close', () => {
    const result = errors(`defaults: &defaults { cap_policy: scrap }
security: { bash: { constructor: 1 } }
${maker('efectful: true\n    <<: *defaults')}`);
    const messages = result.filter(e => e.code === 'UNKNOWN_KEY').map(e => e.message);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toContain('security.bash.constructor is not a flow.yaml key. Allowed keys: allow, deny_shell_metachars');
    expect(messages[1]).toContain("station 'make' efectful is not a station key. Did you mean 'effectful'?");
    expect(messages[2]).toContain('merge keys are not supported');
  });

  it('visits every mapping and indexes list entries, without interpreting author data', () => {
    const result = errors(`
oops: 1
defaults: { oops: 1 }
security: { oops: 1, bash: { oops: 1 } }
budgets:
  oops: 1
  run: { oops: 1 }
  per_wave: { oops: 1 }
  per_card: { oops: 1 }
  liveness: { oops: 1 }
  token_weights: { oops: 1 }
channels:
  oops: 1
  egress: [{ type: slack }, { oops: 1 }]
  ingress:
    oops: 1
    auth: { oops: 1 }
    event_id: { oops: 1 }
    substrate: { oops: $.data }
    run_key: [{ oops: 1 }]
    when: [{ oops: 1 }]
stations:
  - id: make
    oops: 1
    worker:
      oops: 1
      kind: transform
      params: { oops: 1 }
      output_schema: { oops: 1, fields: [{ oops: 1 }] }
      session: { oops: 1 }
    check:
      oops: 1
      critic: { oops: 1, params: { oops: 1 } }
    fan_in: { oops: 1 }
    input_scope: { oops: 1 }
    deliver: { oops: 1 }
    skip_when: { oops: 1, equals: { oops: 1 } }
    image_inputs: [{ oops: 1 }]
`);
    const paths = [
      'oops', 'defaults.oops', 'security.oops', 'security.bash.oops', 'budgets.oops',
      ...['run', 'per_wave', 'per_card', 'liveness', 'token_weights'].map(k => `budgets.${k}.oops`),
      'channels.oops', 'channels.egress[1].oops', 'channels.ingress.oops',
      ...['auth', 'event_id', 'run_key[0]', 'when[0]'].map(k => `channels.ingress.${k}.oops`),
      "station 'make' oops",
      ...['worker', 'worker.output_schema', 'worker.output_schema.fields[0]', 'worker.session',
        'check', 'check.critic', 'fan_in', 'input_scope', 'deliver', 'skip_when', 'image_inputs[0]']
        .map(k => `station 'make' ${k}.oops`),
    ];
    expect(result.filter(e => e.code === 'UNKNOWN_KEY').map(e => e.message.split(' is not')[0])).toEqual(paths);
  });

  it('leaves the choice of ingress transport and per-type rules to the listener', () => {
    expect(load(`channels:
  ingress:
    type: slack
    channel: C1
    transport: socket
    app_token_env: APP_TOKEN
    event_id: { from: json_path, path: $.id }
    auth: { type: hmac, secret_env: SECRET }
    substrate: { any_key: $.payload }
    route: /hooks
    run_key: [{ json_path: $.id }, { header: id }]
    when: [{ header: event, in: [open] }, { json_path: $.draft, present: false }]
    max_passes: 2`).ok).toBe(true);
  });

  it('reports the child path and child error on the parent', () => {
    writeFileSync(join(dir, 'child.yaml'), maker('timeout_seconds: 2'));
    const result = errors('stations: [{ id: parent, worker: { kind: subflow, flow: child.yaml } }]');
    expect(result[0]?.code).toBe('SUBFLOW_INVALID');
    expect(result[0]?.message).toContain('child.yaml');
    expect(result[0]?.message).toContain("[UNKNOWN_KEY] station 'make' timeout_seconds");
  });
});

describe('checks and protections', () => {
  it.each(['null', 'low', '3', '[{ reasoning_effort: low }]'])('requires params mappings, got %s', value => {
    const result = errors(`stations:
  - id: make
    worker: { kind: transform, params: ${value} }
    check:
      critic: { prompt_file: review.md, params: ${value} }
      on_reject: make`);
    expect(result).toEqual([
      { code: 'INVALID_WORKER_PARAMS', message: "Station 'make' worker.params must be a mapping." },
      { code: 'INVALID_CRITIC_PARAMS', message: "Station 'make' check.critic.params must be a mapping." },
    ]);
  });

  it.each(['', 'null', 'false', 'gate', '[]'])('rejects a non-mapping check: %s before defaulting its kind', value => {
    expect(errors(maker(`check: ${value}`))).toEqual([{
      code: 'INVALID_CHECK',
      message: "station 'make' check must be a mapping. Remove the key to run without a quality check.",
    }]);
  });

  it.each([
    ['rank', 'kind: rank, critic: { model: reviewer, prompt_file: review.md, params: { reasoning_effort: low } }'],
    ['harness gate', 'on_reject: make, critic: { harness: claude-headless, tools: [Read], prompt_file: review.md, params: { reasoning_effort: low } }'],
  ])('refuses params on a %s critic', (_kind, check) => {
    expect(errors(maker(`check: { ${check} }`))).toEqual([{
      code: 'INVALID_CRITIC_PARAMS',
      message: "Station 'make' check.critic.params applies to a model gate critic only.",
    }]);
  });

  it.each(['timeout_ms', 'timeout_seconds'])('explains why a rank critic cannot use %s', key => {
    const result = errors(maker(`check: { kind: rank, critic: { model: m, prompt_file: review.md, ${key}: 5 } }`));
    expect(result).toEqual([{
      code: 'UNSUPPORTED_RANK_CRITIC_TIMEOUT',
      message: `Station 'make' check.critic.${key} is unsupported for rank critics. Remove it. Rank critics use the gateway default.`,
    }]);
  });

  it('rejects both rank timeout keys even when the critic declares a harness', () => {
    const result = errors(maker('check: { kind: rank, critic: { harness: claude-headless, prompt_file: review.md, timeout_ms: 5, timeout_seconds: 2 } }'));
    expect(result.map(e => e.code)).toEqual(['UNSUPPORTED_RANK_CRITIC_TIMEOUT', 'UNSUPPORTED_RANK_CRITIC_TIMEOUT']);
    expect(result[0].message).toContain('check.critic.timeout_ms');
    expect(result[1].message).toContain('check.critic.timeout_seconds');
  });

  it.each([
    ['{ kind: gaet }', 'INVALID_CHECK_KIND', 'kind'],
    ['{ kind: market }', 'INVALID_CHECK_KIND', 'kind'],
    ['{ kind: gate, on_reject: make }', 'GATE_WITHOUT_CRITIC', 'critic'],
    ['{ critic: { prompt_file: review.md } }', 'GATE_WITHOUT_ON_REJECT', 'on_reject'],
    ['{ critic: { model: m }, on_reject: make }', 'MISSING_CRITIC_PROMPT', 'critic.prompt_file'],
    ['{ kind: rank, critic: { prompt_file: 3 } }', 'MISSING_CRITIC_PROMPT', 'critic.prompt_file'],
    ['{ kind: rank }', 'RANK_WITHOUT_SOURCE', 'critic'],
    ['{ progress_signal: artifact }', 'INVALID_PROGRESS_SIGNAL', 'progress_signal'],
  ])('refuses check %s', (check, code, path) => {
    const error = errors(maker(`check: ${check}`)).find(e => e.code === code);
    expect(error?.message).toContain(`station 'make' check.${path}`);
    if (code === 'INVALID_CHECK_KIND') expect(error?.message).toContain("'market' is not implemented");
  });

  it('loads an omitted kind as a gate with the same settings as an explicit gate', () => {
    const station = (fields: string) => {
      const result = load(maker(`check: { ${fields}, critic: { prompt_file: review.md }, on_reject: make }`));
      if (!result.ok) throw new Error(JSON.stringify(result.errors));
      return result.flow.stations.make;
    };
    // A free label and the only supported progress signal do not change execution.
    const implicit = station('class: editorial, progress_signal: findings_hash');
    expect(implicit.rankCheck).toBeUndefined();
    expect(implicit.gateCheck).toMatchObject({ onReject: 'make', criticPromptFile: join(dir, 'review.md') });
    expect(implicit.gateCheck).toEqual(station('kind: gate').gateCheck);
  });

  it('checks all budget caps and leaves cache weight zero valid', () => {
    const result = errors(`budgets:
  run: { max_tokens: "lots", wall_clock_minutes: .inf }
  per_wave: { max_tokens: 0, max_dispatches: -1 }
  per_card: { max_execution_attempts: .nan }
  liveness: { no_progress_minutes: null }
  token_weights: { cache_read: 0, cache_creation: 0 }`);
    expect(result).toHaveLength(6);
    expect(result.every(e => e.code === 'INVALID_BUDGET')).toBe(true);
    expect(result.map(e => e.message.split(' ')[0]).sort()).toEqual([
      'budgets.liveness.no_progress_minutes', 'budgets.per_card.max_execution_attempts',
      'budgets.per_wave.max_dispatches', 'budgets.per_wave.max_tokens',
      'budgets.run.max_tokens', 'budgets.run.wall_clock_minutes',
    ]);
  });

  it('requires booleans and refuses unsupported security settings', () => {
    const result = errors(`defaults: { enforce_owned_paths: "yes" }
security: { network_egress: maybe, bash: { deny_shell_metachars: false } }
${maker('effectful: "false"')}`);
    expect(result.map(e => e.code)).toEqual(['INVALID_BOOLEAN', 'INVALID_BOOLEAN', 'INVALID_NETWORK_EGRESS', 'INVALID_DENY_SHELL_METACHARS']);
    expect(result[0].message).toContain('defaults.enforce_owned_paths');
    expect(result[1].message).toContain("station 'make' effectful");
  });

  it('warns for network denial only', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(load('security: { network_egress: allow }').ok).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      expect(load('security: { network_egress: deny }').ok).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not enforced yet (#173)'));
    } finally {
      warn.mockRestore();
    }
  });
});

const root = resolve(import.meta.dir, '../..');
it('loads the shipped flows without unknown keys', () => {
  for (const folder of ['examples', 'triage', 'fixtures/flows']) {
    const paths = [...new Bun.Glob('**/*.{yaml,yml}').scanSync({ cwd: join(root, folder) })]
      .filter(path => !path.startsWith('invalid/') &&
        (/flow[^/]*$/i.test(path) || /^stations:/m.test(readFileSync(join(root, folder, path), 'utf8'))));
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      const result = loadFlow(join(root, folder, path));
      if (!result.ok) throw new Error(`${path}: ${JSON.stringify(result.errors)}`);
    }
  }
});

it('checks every documented YAML station example, including flow fragments', () => {
  // These excerpts deliberately omit pieces of their surrounding flows. All
  // other examples must load, and no fragment may omit a required check field.
  const omissions: Record<string, string[]> = {
    'README.md': ['UNKNOWN_NEXT_TARGET', 'PROMPT_FILE_NOT_FOUND', 'MISSING_OUTPUT_SCHEMA'],
    'docs/concurrency-demo.md': [
      'UNKNOWN_NEXT_TARGET', 'MISSING_PROMPT_TEMPLATE', 'MISSING_PROMPT_VERSION', 'MISSING_OUTPUT_SCHEMA',
    ],
  };
  const docs = ['SPEC.md', 'README.md', ...new Bun.Glob('docs/**/*.md').scanSync({ cwd: root })];
  let checked = 0;
  for (const file of docs) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const [fence, body] of text.matchAll(/^[ \t]*`{3}ya?ml[ \t]*\r?\n([\s\S]*?)^[ \t]*`{3}/gmi)) {
      if (!/^\s*stations:/m.test(body)) continue;
      checked++;
      const result = load(body);
      if (result.ok) continue;
      const invalid = result.errors.filter(e => !omissions[file]?.includes(e.code));
      expect(invalid, `${file}\n${fence}`).toEqual([]);
    }
  }
  expect(checked).toBeGreaterThanOrEqual(6);
});

/**
 * Declared run settings (issue #220) through the CLI and the real engine:
 * what is saved, what a resume, a repeated run and a new pass read, and that a
 * bad value starts nothing. The listener and the worker processes are in
 * blackbox/run-settings.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExecutor } from '../controller/executor';
import { newResumeClaim } from '../ingress/gated-resume';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { buildRunStatus, buildRunUsage } from '../run/run-json';
import { readRunSettings } from '../run/run-settings';
import { loadWatchContext } from '../watch/context';
import { openWatchReader } from '../watch/reader';
import { main, type CliDeps, type RunEngineArgs } from './main';

const RUN = 'job-1';
const TOKENS_PER_CALL = 40;

let dir: string;
let db: ConduitDB;
let paths: { stateDbPath: string; journalDbPath: string };
let models: string[];
let engineArgs: RunEngineArgs[];
let errors: string[];
let output: string[];
const ambient = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-run-settings-'));
  paths = { stateDbPath: join(dir, 'state.db'), journalDbPath: join(dir, 'journal.db') };
  db = openConduitDB(paths);
  writeFileSync(join(dir, 'p.md'), 'Idea from {{in.json}}');
  models = [];
  engineArgs = [];
  errors = [];
  output = [];
  writeFlow();
});
afterEach(() => {
  db.close();
  process.env = { ...ambient };
  rmSync(dir, { recursive: true, force: true });
});

const SETTINGS = {
  model: '{ type: string, default: base, env: TEST_MODEL }',
  max: '{ type: integer, default: 1000 }',
};
const flowPath = () => join(dir, 'flow.yaml');

/** Two model calls. `max` is the token budget, so a small one stops the run after the first. */
function writeFlow(settings: Record<string, string> = SETTINGS, { max = '${settings.max}' } = {}): void {
  const station = (id: string, next: string) => `
  - id: ${id}
    worker:
      kind: transform
      model: ${'model' in settings ? '${settings.model}' : 'm'}
      prompt_file: p.md
      prompt_version: "1"
      output_schema: { fields: [{ name: idea, type: string, required: true }] }
    inputs: [in.json]
    outputs: [${id}.json]
    next: ${next}`;
  writeFileSync(flowPath(), `
flow: settings
project_root: .
flow_version: 1
settings:
${Object.entries(settings).map(([name, declaration]) => `  ${name}: ${declaration}`).join('\n')}
budgets:
  run: { max_tokens: "${max}" }
  liveness: { no_progress_minutes: 100000 }
terminal_lanes: [done, scrap, hold]
stations:${station('s1', 's2')}${station('s2', 'done')}
`.replace(/"(\d+)" }\n/, '$1 }\n'));
}

const adapter: CliDeps['adapter'] = {
  call: async (req) => {
    models.push(req.model);
    return { text: '{"idea":"x"}', inputTokens: TOKENS_PER_CALL, outputTokens: 0, costUsd: 0 };
  },
};
const conduit = (...argv: string[]) => main(argv, {
  io: { out: l => output.push(l), err: l => errors.push(l) },
  now: () => Math.floor(Date.now() / 1000),
  db, adapter, prereqs: [],
  runEngine: args => { engineArgs.push(args); return runExecutor(args); },
});
const run = (...extra: string[]) => conduit('run', flowPath(), '--run-id', RUN, '--input-inline', '{"a":1}', ...extra);
const resume = (...extra: string[]) => conduit('resume', flowPath(), '--run', RUN, ...extra);
const pass = (...extra: string[]) => conduit('run', flowPath(), '--run-id', RUN, '--input-inline', '{"a":2}', '--append-pass', ...extra);
const saved = () => readRunSettings(db.getStateDb(), RUN);
const manifest = (values: object) => { process.env.CONDUIT_MANIFEST_SETTINGS = JSON.stringify(values); };
const runs = () => db.getStateDb().query('SELECT COUNT(*) AS n FROM runs').get();

describe('a new run', () => {
  it('takes --set over the variable, the variable over the manifest and the manifest over the default', async () => {
    process.env.TEST_MODEL = 'variable';
    manifest({ model: 'manifest', max: 500 });
    expect(await run('--set', 'model=first', '--set', 'model=flag')).toBe(0);
    expect(models).toEqual(['flag', 'flag']);
    expect(saved()).toEqual([{ name: 'model', value: 'flag', source: 'set' }, { name: 'max', value: 500, source: 'manifest' }]);
    // The listener's variable is consumed, so nothing the run starts inherits it.
    expect(process.env.CONDUIT_MANIFEST_SETTINGS).toBeUndefined();

    for (const [id, model] of [['b', 'variable'], ['c', 'manifest'], ['d', 'base']]) {
      if (id === 'c') delete process.env.TEST_MODEL;
      if (id !== 'd') manifest({ model: 'manifest' });
      models = [];
      expect(await conduit('run', flowPath(), '--run-id', id!, '--input-inline', '{"a":1}')).toBe(0);
      expect(models).toEqual([model!, model!]);
    }
  });

  it.each<[string, string[], Record<string, string>, string]>([
    ['a value outside the declaration', ['--set', 'max=no'], SETTINGS, 'INVALID_SETTING_VALUE'],
    ['an undeclared name', ['--set', 'modle=x'], SETTINGS, 'UNKNOWN_SETTING'],
    ['a required setting with no value', [], { ...SETTINGS, need: '{ type: string }' }, 'MISSING_SETTING'],
    ['a bad declaration', [], { ...SETTINGS, need: '{ type: text }' }, 'INVALID_SETTING'],
    ['a value the loader refuses', ['--set', 'max=0'], SETTINGS, 'INVALID_BUDGET'],
  ])('%s starts nothing', async (_: string, flags, settings, code) => {
    writeFlow(settings);
    expect(await run(...flags)).toBe(1);
    expect(errors.join()).toContain(`validation error [${code}]`);
    expect({ runs: runs(), engine: engineArgs.length, saved: saved() }).toEqual({ runs: { n: 0 }, engine: 0, saved: null });
  });

  it.each([[['--set']], [['--set', 'model']], [['--set', '=x']], [['--set=model=x']]])('refuses the malformed flag %p', async flags => {
    expect(await run(...flags)).toBe(1);
    expect(errors.join()).toContain('write a setting as --set name=value');
    expect(runs()).toEqual({ n: 0 });
  });

  it('a token budget from a setting stops the run at that number, and every report shows it', async () => {
    expect(await run('--set', `max=${TOKENS_PER_CALL}`, '--set', 'model=a\nb')).toBe(1);
    expect(models).toHaveLength(1);
    expect(buildRunStatus(db, RUN, 0)).toMatchObject({
      cause: { code: 'budget_exceeded', detail: { budget: 'tokens', limit: TOKENS_PER_CALL } },
      settings: [{ name: 'model', value: 'a\nb', source: 'set' }, { name: 'max', value: TOKENS_PER_CALL, source: 'set' }],
    });
    expect(buildRunUsage(db, RUN).budget.max).toBe(TOKENS_PER_CALL);
    output = [];
    await conduit('run', 'status', '--run', RUN);
    expect(output.slice(1, 3)).toEqual([String.raw`setting model = "a\nb" (set)`, `setting max = ${TOKENS_PER_CALL} (set)`]);

    const reader = openWatchReader(paths, RUN);
    try {
      const snapshot = reader.readStateOrBusy();
      if (snapshot.busy) throw new Error('busy');
      expect(loadWatchContext(flowPath(), snapshot.snapshot.run!.settings).maxTokens).toBe(TOKENS_PER_CALL);
    } finally {
      reader.close();
    }
  });
});

describe('a run that has started', () => {
  const halt = () => run('--set', `max=${TOKENS_PER_CALL}`, '--set', 'model=first');

  it('is resumed with its own values after the variable, the manifest and the default change', async () => {
    // Pays for one call. The second one trips the budget, so the resume makes it again.
    await run('--set', 'max=60', '--set', 'model=first');
    process.env.TEST_MODEL = 'changed';
    manifest({ model: 'changed', max: 999 });
    writeFlow({ model: '{ type: string, default: changed, env: TEST_MODEL }', max: '{ type: integer, default: 999 }' });
    expect(await resume()).toBe(0);
    expect(models).toEqual(['first', 'first', 'first']);
    expect(engineArgs.at(-1)!.flow.budgets!.run!.max_tokens).toBe(60);
    expect(db.getCard(RUN, `entry-${RUN}`)!.lane).toBe('done');
  });

  it('an automatic resume counts against the saved budget, not the current one', async () => {
    await halt();
    const claim = newResumeClaim();
    db.getStateDb().query('UPDATE runs SET resume_claim = ?').run(claim);
    process.env.CONDUIT_RESUME_CLAIM = claim;
    manifest({ max: 999 });
    expect(await resume()).toBe(6);
    expect(errors.join()).toContain(`earlier work has spent the run token budget (${TOKENS_PER_CALL})`);
  });

  it('resume takes no --set', async () => {
    await halt();
    expect(await resume('--set', 'model=x')).toBe(1);
    expect(errors.join()).toContain('conduit resume takes no --set');
    expect(engineArgs).toHaveLength(1);
  });

  it('a new setting gets its current value and keeps it, and a removed one is ignored', async () => {
    await halt();
    writeFlow({ max: SETTINGS.max, added: '{ type: string, env: TEST_ADDED }' });
    expect(await resume()).toBe(1);
    expect(errors.join()).toContain('MISSING_SETTING');
    expect(engineArgs).toHaveLength(1);
    process.env.TEST_ADDED = 'one';
    expect(await resume()).toBe(0);
    expect(saved()).toContainEqual({ name: 'added', value: 'one', source: 'env' });
    expect(saved()).toContainEqual({ name: 'model', value: 'first', source: 'set' });
  });

  it('a saved value that no longer fits stops the resume before any run is driven', async () => {
    await halt();
    await conduit('run', flowPath(), '--run-id', 'other', '--input-inline', '{"a":1}', '--set', 'max=39');
    writeFlow({ ...SETTINGS, max: '{ type: integer, default: 20, max: 39 }' });
    const driven = engineArgs.length;
    expect(await conduit('resume', flowPath())).toBe(1);
    expect(errors.join()).toContain("setting 'max': the value saved with the run no longer fits the flow file: 40 is above max 39");
    expect(engineArgs).toHaveLength(driven);
  });

  it('a bare resume drives each run with its own values', async () => {
    await halt();
    await conduit('run', flowPath(), '--run-id', 'other', '--input-inline', '{"a":1}', '--set', 'max=39', '--set', 'model=second');
    models = [];
    expect(await conduit('resume', flowPath())).toBe(0);
    expect(models.toSorted()).toEqual(['first', 'second']);
  });

  it('a run from before settings resolves them on its first resume and saves them', async () => {
    await halt();
    db.getStateDb().exec('DELETE FROM run_settings');
    process.env.TEST_MODEL = 'upgraded';
    expect(await resume()).toBe(0);
    expect(models.at(-1)).toBe('upgraded');
    expect(saved()).toEqual([{ name: 'model', value: 'upgraded', source: 'env' }, { name: 'max', value: 1000, source: 'default' }]);
  });

  it('conduit run on it reports it with its saved values, and refuses a different --set', async () => {
    await halt();
    process.env.TEST_MODEL = 'changed';
    writeFlow({ ...SETTINGS, need: '{ type: string, default: x }' });
    expect(await run()).toBe(0);
    expect(await run('--set', 'model=first')).toBe(0);
    expect(await run('--set', 'model=second')).toBe(1);
    expect(errors.join()).toContain(`setting 'model': --set gives "second", but the run already exists with "first"`);
    expect(engineArgs).toHaveLength(1);
  });

  it('a new pass resolves again and saves its own values, which its resume reads', async () => {
    expect(await run('--set', 'model=first')).toBe(0);
    process.env.TEST_MODEL = 'second';
    expect(await pass('--set', 'max=120')).toBe(1);
    expect(models.slice(2)).toEqual(['second']);
    process.env.TEST_MODEL = 'third';
    expect(saved()).toEqual([{ name: 'model', value: 'second', source: 'env' }, { name: 'max', value: 120, source: 'set' }]);
    expect(db.getStateDb().query('SELECT pass FROM run_settings ORDER BY pass').all()).toEqual([{ pass: 1 }, { pass: 2 }]);
    writeFlow({ ...SETTINGS, max: '{ type: integer, default: 5 }' });
    // The passes share one token budget, and 120 is spent.
    expect(await resume()).toBe(1);
    expect(errors.join()).toContain('earlier work has spent the run token budget (120)');
  });

  it('a pass of a flow that dropped its settings does not read the older pass', async () => {
    expect(await run('--set', 'model=first')).toBe(0);
    writeFlow({ other: '{ type: string, default: x }' }, { max: '1000' });
    expect(await pass()).toBe(0);
    expect(buildRunStatus(db, RUN, 0).settings).toEqual([{ name: 'other', value: 'x', source: 'default' }]);
  });
});

it('a launch that failed before seeding a card saves nothing, and its retry resolves again', async () => {
  db.getStateDb().exec("CREATE TRIGGER no_card BEFORE INSERT ON cards BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await expect(run('--set', 'model=first')).rejects.toThrow('disk full');
  expect(saved()).toBeNull();
  db.getStateDb().exec('DROP TRIGGER no_card');
  expect(await run('--set', 'model=second')).toBe(0);
  expect(models).toEqual(['second', 'second']);
});

it('run delete removes the saved values', async () => {
  await run();
  expect(saved()).not.toBeNull();
  expect(await conduit('run', 'delete', '--run', RUN)).toBe(0);
  expect(saved()).toBeNull();
});

it('explain and build work without a value for a required setting, and explain lists the declarations', async () => {
  writeFlow({ ...SETTINGS, depth: '{ type: string, enum: [quick, deep], env: DEPTH }', wait: '{ type: integer, default: 5, min: 1, max: 9 }' });
  process.env.DEPTH = 'not printed';
  expect(await conduit('build', flowPath())).toBe(0);
  output = [];
  expect(await conduit('explain', flowPath(), '--color', 'never')).toBe(0);
  const from = output.indexOf('settings:');
  expect(output.slice(from, from + 5)).toEqual([
    'settings:',
    '  model  string, default "base", env TEST_MODEL',
    '  max    integer, default 1000',
    '  depth  string, one of "quick", "deep", required, env DEPTH',
    '  wait   integer, min 1, max 9, default 5',
  ]);
  expect(output.join('\n')).toContain('model=base');
  output = [];
  await conduit('explain', flowPath(), '--color', 'always');
  expect(output.join('\n')).toContain('  wait   integer, min 1, max 9, default 5');
  expect(await conduit('doctor', flowPath())).toBe(1);
  expect(errors.join()).toContain(`setting 'depth': environment variable DEPTH gives "not printed"`);
});

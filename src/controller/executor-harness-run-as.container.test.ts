/**
 * Issue #181: the executor's collection of a declared output under run_as, with
 * a real switch preparation (the login, the capabilities, the grant). A child
 * can create a symlink where its output belongs; the kernel must treat it as
 * missing and never read the file it points at. Run in the engine image by
 * scripts/run-as-container-test.sh; elsewhere skipped with the reason, and
 * CONDUIT_REQUIRE_RUN_AS=1 makes it fail instead.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { RUN_AS_TEST_USER_ENV, runAsRequired } from '../worker/containment-fixture-files';
import { join } from 'node:path';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openConduitDB, type ConduitDB, DEFAULT_RUN_ID } from '../persistence/db';
import { ensureCheckpointSchema, readCheckpoint } from '../checkpoint/checkpoint';
import { loadFlow } from '../flow/load';
import type { FlowConfig } from '../types/kernel';
import { runExecutor } from './executor';
import type { RunEngineArgs } from '../cli/main';
import type { ModelAdapter } from '../worker/adapter';
import { createAgentSdkHarnessAdapter } from '../worker/harness-adapter-agent-sdk';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ChildProcess } from 'node:child_process';
import { createHarnessRegistry, type HarnessAdapter, type HarnessInvocation, type HarnessRegistry } from '../worker/harness-adapter';

const throwingModel: ModelAdapter = {
  async call() {
    throw new Error('ModelAdapter.call must not be used by a harness station');
  },
};

let originalCwd: string;
let dir: string;
let db: ConduitDB | null;

beforeEach(() => {
  originalCwd = process.cwd();
  dir = mkdtempSync(join(tmpdir(), 'conduit-run-as-exec-'));
  process.chdir(dir);
  db = null;
});

afterEach(() => {
  if (db) db.close();
  db = null;
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});

function writeFlow(registry: HarnessRegistry, runAs?: string, effectful = false, serviceOutputs?: string[]): FlowConfig {
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  writeFileSync(join(dir, 'prompts', 'coder.md'), 'TASK: {{task.json}}');
  writeFileSync(join(dir, 'task.json'), '{"task":"build"}');
  writeFileSync(
    join(dir, 'flow.yaml'),
    `
flow: run-as
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 10, max_tokens: 100000 }
  per_card: { max_execution_attempts: 2 }
  liveness: { no_progress_minutes: 3 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: coder${effectful ? '\n    effectful: true' : ''}
    worker:
      kind: harness
      harness: ${serviceOutputs ? 'agent-sdk\n      service: fixture' : 'fake-harness'}
      model: sonnet
      prompt_file: prompts/coder.md
      prompt_version: "1"
      tools: [Read, Write, Bash]${runAs !== undefined ? `\n      run_as: ${runAs}` : ''}
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    inputs: [task.json]
    outputs: ${JSON.stringify(serviceOutputs ?? ['result.json'])}
    next: done
`,
  );
  const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry: registry });
  if (!loaded.ok) throw new Error(`fixture flow invalid: ${JSON.stringify(loaded.errors)}`);
  return loaded.flow;
}

function openDb(outputs = ['result.json']): ConduitDB {
  const opened = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  ensureCheckpointSchema(opened.getStateDb());
  opened.insertCard({
    run_id: DEFAULT_RUN_ID, id: 'entry', parent_id: null, lane: 'coder', status: 'ready',
    attempt: 0, wave: 0, owned_paths: ['task.json', ...outputs], rework_count: 0,
  });
  return opened;
}

async function run(flow: FlowConfig, registry: HarnessRegistry): Promise<void> {
  await runExecutor({
    db: db!, flow, now: () => 1000, adapter: throwingModel, io: { out: () => {}, err: () => {} }, harnessRegistry: registry,
  } as RunEngineArgs);
}

function terminalReasons(target: ConduitDB): string[] {
  return target
    .getCardLog('entry')
    .filter((e): e is Extract<typeof e, { kind: 'terminal' }> => e.kind === 'terminal')
    .map((e) => e.reason);
}


const user = process.env[RUN_AS_TEST_USER_ENV];
const unavailable =
  process.platform !== 'linux'
    ? `run_as needs Linux (platform ${process.platform})`
    : user === undefined || user === ''
      ? `${RUN_AS_TEST_USER_ENV} is not set; scripts/run-as-container-test.sh runs this file in the engine image`
      : undefined;
const runIt = unavailable === undefined || runAsRequired();
if (!runIt) process.stderr.write(`executor-harness-run-as.container.test.ts: skipping: ${unavailable}\n`);
const describeRunAs = runIt ? describe : describe.skip;

/** A harness that writes its declared output the way `leave` says: as a file, or as a link to the kernel's own file. */
function writingHarness(leave: 'file' | 'link'): HarnessAdapter {
  return {
    name: 'fake-harness',
    reportsUsage: true,
    canRestrictTools: true,
    canRunAs: true,
    async probeBinary() {
      return { present: true };
    },
    async invoke() {
      const out = join(process.cwd(), 'result.json');
      rmSync(out, { force: true }); // a retry finds the previous attempt's output
      if (leave === 'link') symlinkSync(join(process.cwd(), 'kernel-state.json'), out);
      else writeFileSync(out, JSON.stringify({ summary: 'from the child' }), 'utf-8');
      return { outputs: [], usage: { tokens: 10, cost: 0.01 } };
    },
  };
}

describeRunAs(`issue #181: run_as output collection through the executor${unavailable !== undefined ? ` (${unavailable})` : ''}`, () => {
  it('collects an output the child wrote as a regular file', async () => {
    if (unavailable !== undefined) throw new Error(`run_as is required here but unavailable: ${unavailable}`);
    db = openDb();
    const registry = createHarnessRegistry([writingHarness('file')]);
    writeFileSync(join(dir, 'kernel-state.json'), JSON.stringify({ summary: 'kernel-secret' }), { mode: 0o600 });
    await run(writeFlow(registry, user), registry);
    expect(db.getCard(DEFAULT_RUN_ID, 'entry')?.lane).toBe('done');
    // What was collected is what the child wrote, not just some valid output.
    expect(readCheckpoint(db.getStateDb(), { run: 'default', flow: '1', card: 'entry', station: 'coder', attempt: 0 })?.output.payload).toEqual({ summary: 'from the child' });
  });

  it("does not follow an output the child left as a link to a kernel-readable file: the output is missing, the card scraps", async () => {
    if (unavailable !== undefined) throw new Error(`run_as is required here but unavailable: ${unavailable}`);
    db = openDb();
    const registry = createHarnessRegistry([writingHarness('link')]);
    // Valid for the output schema: a followed link would be parsed, hashed and delivered.
    writeFileSync(join(dir, 'kernel-state.json'), JSON.stringify({ summary: 'kernel-secret' }), { mode: 0o600 });
    await run(writeFlow(registry, user), registry);
    expect(db.getCard(DEFAULT_RUN_ID, 'entry')?.lane).toBe('scrap');
    expect(terminalReasons(db).join('\n')).toContain('harness-output-missing');
  });
});

describeRunAs('issue #234: a fallback under run_as', () => {
  it("replaces the child's half-written output as the station login, and the engine can still change it", async () => {
    if (unavailable !== undefined) throw new Error(`run_as is required here but unavailable: ${unavailable}`);
    db = openDb(['out']);
    chmodSync(dir, 0o755); // the login must reach the project root, as a real call's does
    mkdirSync(join(dir, 'out'));
    writeFileSync(join(dir, 'none.json'), '{"summary":"none"}');
    const harness = writingHarness('file');
    harness.invoke = async () => {
      writeFileSync(join(dir, 'out', 'result.json'), '{"summ');
      throw Object.assign(new Error('fake crash'), { code: 'harness-nonzero-exit', usage: { tokens: 10, cost: 0 } });
    };
    const registry = createHarnessRegistry([harness]);
    writeFlow(registry, user, false, undefined);
    const path = join(dir, 'flow.yaml');
    writeFileSync(path, readFileSync(path, 'utf8')
      .replace('      output_schema:', '      fallback: { file: none.json, after_attempts: 2 }\n      output_schema:')
      .replace('outputs: ["result.json"]', 'outputs: [out/result.json]'));
    const loaded = loadFlow(path, { harnessRegistry: registry });
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    await run(loaded.flow, registry);
    expect(terminalReasons(db)).toEqual([]);
    expect(db.getCard(DEFAULT_RUN_ID, 'entry')?.lane).toBe('done');
    expect(readFileSync(join(dir, 'out', 'result.json'), 'utf8')).toBe('{"summary":"none"}');
    expect(readdirSync(join(dir, 'out'))).toEqual(['result.json']);
    const uid = Number(Bun.spawnSync(['id', '-u', user!]).stdout.toString());
    expect(statSync(join(dir, 'out', 'result.json')).uid).toBe(uid);
    writeFileSync(join(dir, 'out', 'result.json'), 'changed');
  });
});

describeRunAs('issue #211: invocation services through the executor', () => {
  // The first attempt leaves an unparseable project-scoped file behind and fails.
  const retry = 'if [ ! -s result.json ]; then printf "%s" "$SERVICE_PASSWORD" > result.json; fi';
  // The binding only becomes visible after JSON decoding.
  const escaped = `printf '{"summary":"%s"}' '\\u0073'"\${SERVICE_PASSWORD#s}" > result.json`;
  const cases: [string, string[], string][] = [
    ['clean secondary', ['primary.json', 'result.json'], 'printf "plain text" > result.json'],
    ['retry buffer', ['result.json'], retry],
    ['base64 payload', ['result.json'], 'printf "%s" "$SERVICE_PASSWORD" | base64 > result.json'],
    ['percent-encoded payload', ['result.json'], 'printf "%s" "$SERVICE_PASSWORD" | sed "s|/|%2F|g" > result.json'],
    ['decoded payload', ['result.json'], escaped],
    ['decoded primary with missing sibling', ['result.json', 'missing.json'], escaped],
    ['decoded secondary with valid primary', ['primary.json', 'result.json'], escaped],
    ['decoded secondary with missing primary', ['missing.json', 'result.json'], escaped],
    ['raw secondary with missing primary', ['missing.json', 'result.json'], 'printf "%s" "$SERVICE_PASSWORD" > result.json'],
  ];
  it.each(cases)('checks service bindings in the %s and kills setsid descendants', async (source, outputs, write) => {
    if (unavailable !== undefined) throw new Error(unavailable);
    db = openDb(outputs);
    chmodSync(dir, 0o755);
    if (outputs.includes('primary.json')) writeFileSync(join(dir, 'primary.json'), '{"summary":"ok"}');
    writeFileSync(join(dir, 'result.json'), '');
    const provider = join(dir, 'provider');
    writeFileSync(provider, `#!/bin/sh
set -eu
test "$(id -un)" = "${user}"
setsid sleep 60 </dev/null >/dev/null 2>&1 &
printf '{"SERVICE_PID":"pid-%s","SERVICE_PASSWORD":"secret-/%s"}\\n' "$!" "$!"
cat >/dev/null
`, { mode: 0o755 });
    const attempts: string[] = [];
    const adapter = createAgentSdkHarnessAdapter({
      projectRoot: dir, command: '/bin/sh', envAllowlist: ['ANTHROPIC_API_KEY'], sourceEnv: { ANTHROPIC_API_KEY: 'test' },
      services: { fixture: { command: provider, run_as: user!, env: ['SERVICE_PID', 'SERVICE_PASSWORD'] } },
      query: ({ options }) => (async function* () {
        const child = options.spawnClaudeCodeProcess!({
          command: '/bin/sh', cwd: dir, env: options.env!, signal: options.abortController!.signal,
          args: ['-ec', `test "$(id -un)" = "${user}"
${write}
echo "\${SERVICE_PID#pid-}"`],
        }) as unknown as ChildProcess;
        let pid = '';
        for await (const data of child.stdout!) pid += data;
        attempts.push(pid.trim());
        if (source === 'retry buffer' && attempts.length === 1) throw new Error('retry after writing output');
        yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } } as SDKMessage;
      })(),
    });
    const registry = createHarnessRegistry([adapter]);
    await run(writeFlow(registry, user, false, outputs), registry);
    expect(attempts).toHaveLength(source === 'retry buffer' ? 2 : 1);
    expect(new Set(attempts).size).toBe(attempts.length);
    for (const pid of attempts) {
      expect(pid).toMatch(/^\d+$/);
      expect(existsSync(`/proc/${pid}`)).toBe(false);
    }
    const checkpoint = readCheckpoint(db.getStateDb(), { run: 'default', flow: '1', card: 'entry', station: 'coder', attempt: 0 });
    if (source === 'clean secondary') {
      expect(db.getCard(DEFAULT_RUN_ID, 'entry')?.lane).toBe('done');
      expect(checkpoint?.output.payload).toEqual({ summary: 'ok' });
      return;
    }
    expect(db.getCard(DEFAULT_RUN_ID, 'entry')).toMatchObject({ lane: 'hold', status: 'held' });
    expect(terminalReasons(db).join('\n')).toContain('service-binding-leaked');
    const { stop_cause_json } = db.getStateDb().query('SELECT stop_cause_json FROM cards').get() as { stop_cause_json: string };
    expect(JSON.parse(stop_cause_json)).toMatchObject({ code: 'service_binding_exposed', detail: { check: 'found' } });
    const spans = db.getJournalSpansForRun(DEFAULT_RUN_ID, 'entry').filter(sp => sp.name === 'coder.harness');
    expect(spans).toHaveLength(attempts.length);
    expect(spans.at(-1)?.attributes.outcome).toBe('service-binding-leaked');
    expect(checkpoint).toBeNull();
    const recorded = JSON.stringify([db.getCardLog('entry'), spans, db.getHarnessEventsForRun(DEFAULT_RUN_ID, 'entry')]);
    for (const pid of attempts) {
      const secret = `secret-/${pid}`;
      // JSON.stringify does not escape the leading 's' as the fixture does.
      const escapedSecret = '\\u0073' + secret.slice(1);
      for (const form of [secret, escapedSecret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')]) {
        expect(recorded).not.toContain(form);
        expect(recorded).not.toContain(JSON.stringify(form).slice(1, -1));
      }
    }
  });
});

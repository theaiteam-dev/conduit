/**
 * Issue #181: run_as through runExecutor. The station's `worker.run_as` wins
 * over the adapter's engine default; when neither is set the invocation
 * carries no `runAs` key at all; and a call that cannot run as the user holds
 * the card before the adapter is invoked, with a sentence naming the station,
 * the login and the reason.
 *
 * The success path (a real switch) needs Linux, the login and the
 * capabilities, and is covered in the engine image by the run_as conformance
 * cases and run-as.container.test.ts. Here the reason comes from the host:
 * off Linux, "run_as needs Linux"; on Linux, the missing login.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openConduitDB, type ConduitDB, DEFAULT_RUN_ID } from '../persistence/db';
import { ensureCheckpointSchema, getIntentStatus } from '../checkpoint/checkpoint';
import { loadFlow } from '../flow/load';
import type { FlowConfig } from '../types/kernel';
import { runExecutor } from './executor';
import type { RunEngineArgs } from '../cli/main';
import type { ModelAdapter } from '../worker/adapter';
import { createHarnessRegistry, type HarnessAdapter, type HarnessInvocation, type HarnessRegistry } from '../worker/harness-adapter';

const throwingModel: ModelAdapter = {
  async call() {
    throw new Error('ModelAdapter.call must not be used by a harness station');
  },
};

/** A login no host is expected to have, so the lookup fails wherever it runs. */
const ABSENT_LOGIN = 'conduit-run-as-test-absent';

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

function fakeHarness(opts: { canRunAs?: boolean; runAs?: string; name?: string }): { adapter: HarnessAdapter; calls: HarnessInvocation[] } {
  const calls: HarnessInvocation[] = [];
  const adapter: HarnessAdapter = {
    name: opts.name ?? 'fake-harness',
    reportsUsage: true,
    canRestrictTools: true,
    ...(opts.canRunAs !== undefined ? { canRunAs: opts.canRunAs } : {}),
    ...(opts.runAs !== undefined ? { runAs: opts.runAs } : {}),
    async probeBinary() {
      return { present: true };
    },
    async invoke(call: HarnessInvocation) {
      calls.push(call);
      writeFileSync(join(process.cwd(), 'result.json'), JSON.stringify({ summary: 'ok' }), 'utf-8');
      return { outputs: [], usage: { tokens: 10, cost: 0.01 } };
    },
  };
  return { adapter, calls };
}

function writeFlow(registry: HarnessRegistry, runAs?: string, effectful = false): FlowConfig {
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
      harness: fake-harness
      model: sonnet
      prompt_file: prompts/coder.md
      prompt_version: "1"
      tools: [Read, Write, Bash]${runAs !== undefined ? `\n      run_as: ${runAs}` : ''}
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    inputs: [task.json]
    outputs: [result.json]
    next: done
`,
  );
  const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry: registry });
  if (!loaded.ok) throw new Error(`fixture flow invalid: ${JSON.stringify(loaded.errors)}`);
  return loaded.flow;
}

function openDb(): ConduitDB {
  const opened = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  ensureCheckpointSchema(opened.getStateDb());
  opened.insertCard({
    run_id: DEFAULT_RUN_ID, id: 'entry', parent_id: null, lane: 'coder', status: 'ready',
    attempt: 0, wave: 0, owned_paths: ['task.json', 'result.json'], rework_count: 0,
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

/** What resolveRunAs says about ABSENT_LOGIN on this host. */
const hostReason =
  process.platform === 'linux'
    ? `no login named '${ABSENT_LOGIN}' exists on this host`
    : `run_as needs Linux, and this kernel runs on ${process.platform}`;

describe('issue #181: run_as through the executor', () => {
  it('passes no runAs key when neither the station nor the engine sets one', async () => {
    db = openDb();
    const { adapter, calls } = fakeHarness({ canRunAs: true });
    const registry = createHarnessRegistry([adapter]);
    await run(writeFlow(registry), registry);

    expect(db.getCard(DEFAULT_RUN_ID, 'entry')?.lane).toBe('done');
    expect(calls).toHaveLength(1);
    expect('runAs' in calls[0]!).toBe(false);
  });

  it("holds before invoking when the station's run_as cannot be prepared, naming station, login and reason", async () => {
    db = openDb();
    const { adapter, calls } = fakeHarness({ canRunAs: true });
    const registry = createHarnessRegistry([adapter]);
    await run(writeFlow(registry, ABSENT_LOGIN), registry);

    const card = db.getCard(DEFAULT_RUN_ID, 'entry');
    expect(card?.lane).toBe('hold');
    expect(calls).toHaveLength(0);
    const reason = terminalReasons(db).find((r) => r.includes('cannot run its child as'));
    expect(reason).toContain(`harness station 'coder' cannot run its child as '${ABSENT_LOGIN}': ${hostReason}`);
  });

  it("uses the station's run_as over the adapter's engine default", async () => {
    db = openDb();
    const { adapter, calls } = fakeHarness({ canRunAs: true, runAs: 'engine-default-user' });
    const registry = createHarnessRegistry([adapter]);
    await run(writeFlow(registry, ABSENT_LOGIN), registry);

    expect(calls).toHaveLength(0);
    const reason = terminalReasons(db).join('\n');
    expect(reason).toContain(`as '${ABSENT_LOGIN}'`);
    expect(reason).not.toContain('engine-default-user');
  });

  it("applies the adapter's engine default when the station sets none", async () => {
    db = openDb();
    const { adapter, calls } = fakeHarness({ canRunAs: true, runAs: ABSENT_LOGIN });
    const registry = createHarnessRegistry([adapter]);
    await run(writeFlow(registry), registry);

    expect(db.getCard(DEFAULT_RUN_ID, 'entry')?.lane).toBe('hold');
    expect(calls).toHaveLength(0);
    expect(terminalReasons(db).join('\n')).toContain(`cannot run its child as '${ABSENT_LOGIN}'`);
  });

  it('holds when an engine default reaches an adapter that cannot switch users', async () => {
    db = openDb();
    const { adapter, calls } = fakeHarness({ runAs: ABSENT_LOGIN });
    const registry = createHarnessRegistry([adapter]);
    await run(writeFlow(registry), registry);

    expect(calls).toHaveLength(0);
    expect(terminalReasons(db).join('\n')).toContain("adapter 'fake-harness' cannot run its child as another user");
  });

  it('discards the pending outbox intent of an effectful station it holds, so resume cannot re-dispatch it', async () => {
    db = openDb();
    const { adapter, calls } = fakeHarness({ canRunAs: true });
    const registry = createHarnessRegistry([adapter]);
    await run(writeFlow(registry, ABSENT_LOGIN, true), registry);

    expect(db.getCard(DEFAULT_RUN_ID, 'entry')?.lane).toBe('hold');
    expect(calls).toHaveLength(0);
    expect(getIntentStatus(db.getStateDb(), '1:entry:coder:0', 'default')).toBe('none');
  });
});

describe('issue #182: a keyed session under run_as', () => {
  // The pair was refused before #182. It now goes through the same run_as preparation as any station, so an
  // absent login holds on the run_as reason, before the session's lease is taken.
  it('prepares run_as for a keyed station and holds on the run_as reason, not a refusal of the pair', async () => {
    db = openDb();
    const { adapter, calls } = fakeHarness({ name: 'agent-sdk', canRunAs: true, runAs: ABSENT_LOGIN });
    const registry = createHarnessRegistry([adapter]);
    mkdirSync(join(dir, 'prompts'), { recursive: true });
    writeFileSync(join(dir, 'prompts', 'coder.md'), 'TASK: {{task.json}}');
    writeFileSync(join(dir, 'task.json'), '{"task":"build"}');
    writeFileSync(
      join(dir, 'flow.yaml'),
      `
flow: run-as-session
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 10, max_tokens: 100000 }
  per_card: { max_execution_attempts: 2 }
  liveness: { no_progress_minutes: 3 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: coder
    worker:
      kind: harness
      harness: agent-sdk
      model: sonnet
      prompt_file: prompts/coder.md
      prompt_version: "1"
      tools: [Read, Write, Bash]
      session:
        key: ["$.task"]
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    inputs: [task.json]
    outputs: [result.json]
    next: done
`,
    );
    const loaded = loadFlow(join(dir, 'flow.yaml'), { harnessRegistry: registry });
    if (!loaded.ok) throw new Error(`fixture flow invalid: ${JSON.stringify(loaded.errors)}`);
    await run(loaded.flow, registry);

    expect(db.getCard(DEFAULT_RUN_ID, 'entry')?.lane).toBe('hold');
    expect(calls).toHaveLength(0);
    const reasons = terminalReasons(db).join('\n');
    expect(reasons).toContain(`harness station 'coder' cannot run its child as '${ABSENT_LOGIN}': ${hostReason}`);
    expect(reasons).not.toContain('not supported');
    expect(reasons).not.toContain('could not take its session');
  });
});

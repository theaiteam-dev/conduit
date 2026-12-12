/**
 * Issue #180 — keyed agent-sdk sessions, driven through the REAL runExecutor
 * and the REAL agent-sdk adapter. Only `query()` is faked: a stand-in CLI that
 * keeps its transcript where Claude Code does (under CLAUDE_CONFIG_DIR),
 * resumes it on `options.resume`, and whose "model" can repeat a word only by
 * reading it from the stored transcript of an earlier invocation.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { ensureCheckpointSchema } from '../checkpoint/checkpoint';
import { loadFlow } from '../flow/load';
import type { FlowConfig } from '../types/kernel';
import { runExecutor } from './executor';
import type { RunEngineArgs } from '../cli/main';
import type { ModelAdapter } from '../worker/adapter';
import { createHarnessRegistry, type HarnessRegistry } from '../worker/harness-adapter';
import { createAgentSdkHarnessAdapter, type AgentSdkQueryFn } from '../worker/harness-adapter-agent-sdk';
import { harnessSessionDir, HARNESS_SESSIONS_DIRNAME, storedSessionPresent } from '../worker/harness-session-store';
import {
  acquireHarnessSessionLease, harnessSessionKeyJson, readHarnessSession, type HarnessSessionRef,
} from '../run/harness-sessions';

type Msg = Record<string, unknown>;

const io = { out: (_l: string) => {}, err: (_l: string) => {} };
const throwingModel: ModelAdapter = {
  async call() {
    throw new Error('ModelAdapter.call must not be used by a harness maker');
  },
};

interface Cli {
  query: AgentSdkQueryFn;
  seen: Options[];
  /** Ids of the sessions each call ran in, in call order. */
  sessions: string[];
}

/**
 * The stand-in CLI. A prompt containing "remember <word>" is answered "ok"; one
 * containing "repeat" is answered with the word from the earliest "remember"
 * turn in the RESUMED transcript, or "unknown" when there is none. Its answer
 * is written to result.json in its cwd, as the station's declared output.
 * `rateLimitCalls` lists the 0-based calls that end on a provider cap after
 * writing their turn to the transcript.
 */
function fakeCli(opts: { rateLimitCalls?: number[]; dropTranscriptCalls?: number[]; cumulativeInput?: number } = {}): Cli {
  const seen: Options[] = [];
  const sessions: string[] = [];
  const query: AgentSdkQueryFn = ({ prompt, options }) => {
    const callIndex = seen.length;
    seen.push(options);
    const configDir = options.env!.CLAUDE_CONFIG_DIR!;
    const slugDir = join(configDir, 'projects', options.cwd!.replace(/[^A-Za-z0-9]/g, '-'));
    async function* run(): AsyncGenerator<Msg, void> {
      let history = '';
      let id: string;
      mkdirSync(slugDir, { recursive: true });
      if (options.resume !== undefined) {
        const file = readdirSync(join(configDir, 'projects'))
          .map((slug) => join(configDir, 'projects', slug, `${options.resume}.jsonl`))
          .find((f) => existsSync(f));
        if (file === undefined) throw new Error(`No conversation found with session ID: ${options.resume}`);
        id = options.resume;
        history = readFileSync(file, 'utf-8');
      } else {
        id = randomUUID();
      }
      sessions.push(id);
      yield { type: 'system', subtype: 'init', session_id: id };
      const transcript = join(slugDir, `${id}.jsonl`);
      appendFileSync(transcript, `${JSON.stringify({ role: 'user', text: prompt })}\n`);
      const remembered = /remember (\w+)/.exec(history)?.[1];
      const answer = prompt.includes('repeat') ? (remembered ?? 'unknown') : 'ok';
      appendFileSync(transcript, `${JSON.stringify({ role: 'assistant', text: answer })}\n`);
      yield {
        type: 'assistant', session_id: id, parent_tool_use_id: null,
        message: { id: `m${callIndex}`, content: [{ type: 'text', text: answer }], usage: { input_tokens: 4, cache_read_input_tokens: history.length, cache_creation_input_tokens: 0 } },
      };
      if (opts.rateLimitCalls?.includes(callIndex) === true) {
        yield { type: 'rate_limit_event', session_id: id, rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1 } };
        yield { ...result(id), is_error: true, api_error_status: 429, result: 'session limit reached' };
        throw new Error('Claude Code returned an error result: session limit reached');
      }
      writeFileSync(join(options.cwd!, 'result.json'), JSON.stringify({ summary: answer }));
      if (opts.dropTranscriptCalls?.includes(callIndex) === true) rmSync(transcript);
      yield opts.cumulativeInput !== undefined ? cumulativeResult(slugDir, id, opts.cumulativeInput) : result(id);
    }
    const gen = run();
    return { async *[Symbol.asyncIterator]() { for await (const m of gen) yield m as unknown as SDKMessage; } };
  };
  return { query, seen, sessions };
}

/**
 * With `cumulativeInput`, each call makes one request of that many input tokens, and its result reports the
 * session's running totals as the real CLI does on resume: `modelUsage` and `total_cost_usd` over every call
 * of the session, kept in `<id>/totals.json` beside the transcript.
 */
function cumulativeResult(slugDir: string, id: string, input: number): Msg {
  const file = join(slugDir, id, 'totals.json');
  mkdirSync(join(slugDir, id), { recursive: true });
  const total = (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf-8')) as { input: number }).input : 0) + input;
  writeFileSync(file, JSON.stringify({ input: total }));
  return {
    ...result(id),
    total_cost_usd: total / 1_000_000,
    usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: {
      'claude-haiku': {
        inputTokens: total, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: total / 1_000_000,
      },
    },
  };
}

function result(id: string): Msg {
  return {
    type: 'result', subtype: 'success', is_error: false, session_id: id, result: 'done', total_cost_usd: 0.001,
    modelUsage: { m: { inputTokens: 4, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 } },
    usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    num_turns: 1, permission_denials: [],
  };
}

let originalCwd: string;
let dataDir: string;
let projectDir: string;
let db: ConduitDB | null;

beforeEach(() => {
  originalCwd = process.cwd();
  dataDir = mkdtempSync(join(tmpdir(), 'conduit-session-exec-'));
  projectDir = join(dataDir, 'project');
  mkdirSync(projectDir);
  process.chdir(projectDir);
  // The session store sits next to a file-backed state DB, as in production (/data/conduit.sqlite).
  db = openConduitDB({ stateDbPath: join(dataDir, 'conduit.sqlite'), journalDbPath: join(dataDir, 'journal.sqlite') });
  ensureCheckpointSchema(db.getStateDb());
});

afterEach(() => {
  db?.close();
  db = null;
  process.chdir(originalCwd);
  rmSync(dataDir, { recursive: true, force: true });
});

function registryFor(cli: Cli): HarnessRegistry {
  return createHarnessRegistry([
    createAgentSdkHarnessAdapter({
      projectRoot: projectDir,
      envAllowlist: ['ANTHROPIC_API_KEY'],
      command: '/bin/sh',
      sourceEnv: { ANTHROPIC_API_KEY: 'sk-test' },
      containment: { mechanism: 'process-group', reason: 'unit test' },
      query: cli.query,
    }),
  ]);
}

function writeFlow(registry: HarnessRegistry, opts: { maxAttempts?: number; maxTokens?: number } = {}): FlowConfig {
  mkdirSync(join(projectDir, 'prompts'), { recursive: true });
  writeFileSync(join(projectDir, 'prompts', 'wake.md'), 'EVENT: {{event.json}}');
  writeFileSync(
    join(projectDir, 'flow.yaml'),
    `
flow: orchestrator
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 600, max_tokens: ${opts.maxTokens ?? 100000} }
  per_card: { max_execution_attempts: ${opts.maxAttempts ?? 2} }
  liveness: { no_progress_minutes: 3 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: wake
    worker:
      kind: harness
      harness: agent-sdk
      model: haiku
      prompt_file: prompts/wake.md
      prompt_version: "1"
      tools: [Read, Write]
      session:
        key: ["$.repo", "$.number"]
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    inputs: [event.json]
    outputs: [result.json]
    next: done
`,
  );
  const loaded = loadFlow(join(projectDir, 'flow.yaml'), { harnessRegistry: registry });
  if (!loaded.ok) throw new Error(`fixture flow invalid: ${JSON.stringify(loaded.errors)}`);
  return loaded.flow;
}

function seedCard(runId: string, event: Record<string, unknown>): void {
  writeFileSync(join(projectDir, 'event.json'), JSON.stringify(event));
  db!.insertCard({
    run_id: runId, id: 'entry', parent_id: null, lane: 'wake', status: 'ready',
    attempt: 0, wave: 0, owned_paths: ['event.json', 'result.json'], rework_count: 0,
  });
}

function virtualClock(start = 1000) {
  let clock = start;
  return { now: () => clock, sleep: async (ms: number) => { clock += Math.max(1, Math.ceil(ms / 1000)); } };
}

async function runOnce(runId: string, flow: FlowConfig, registry: HarnessRegistry, clock = virtualClock()): Promise<void> {
  await runExecutor({
    db: db!, flow, runId, now: clock.now, sleep: clock.sleep, adapter: throwingModel, io, harnessRegistry: registry,
  } as unknown as RunEngineArgs);
}

const REF: HarnessSessionRef = { flow: 'orchestrator', station: 'wake', key: harnessSessionKeyJson(['acme/repo', '7']) };
const summary = (): string => (JSON.parse(readFileSync(join(projectDir, 'result.json'), 'utf-8')) as { summary: string }).summary;
const laneOf = (runId: string): string | undefined => db!.getCard(runId, 'entry')?.lane;

describe('issue #180 — two runs of a flow with the same session key', () => {
  it('the second run resumes the first run\'s session, and its model repeats the word told in the first', async () => {
    const cli = fakeCli();
    const registry = registryFor(cli);
    const flow = writeFlow(registry);

    seedCard('run-1', { repo: 'acme/repo', number: 7, ask: 'remember zebra' });
    await runOnce('run-1', flow, registry);
    expect(laneOf('run-1')).toBe('done');
    expect(cli.seen[0]!.resume).toBeUndefined();
    const firstId = cli.sessions[0]!;
    expect(readHarnessSession(db!, REF)!.sessionId).toBe(firstId);
    const store = harnessSessionDir(join(dataDir, HARNESS_SESSIONS_DIRNAME), REF.flow, REF.station, REF.key);
    expect(storedSessionPresent(store, firstId)).toBe(true);

    seedCard('run-2', { repo: 'acme/repo', number: 7, ask: 'repeat the word' });
    await runOnce('run-2', flow, registry);
    expect(laneOf('run-2')).toBe('done');
    expect(cli.seen[1]!.resume).toBe(firstId);
    expect(summary()).toBe('zebra');
    // The lease was released when the invocation ended.
    expect(readHarnessSession(db!, REF)!.holderPid).toBeNull();
  });

  it('a different key does not see the session', async () => {
    const cli = fakeCli();
    const registry = registryFor(cli);
    const flow = writeFlow(registry);
    seedCard('run-1', { repo: 'acme/repo', number: 7, ask: 'remember zebra' });
    await runOnce('run-1', flow, registry);
    seedCard('run-2', { repo: 'acme/repo', number: 8, ask: 'repeat the word' });
    await runOnce('run-2', flow, registry);
    expect(cli.seen[1]!.resume).toBeUndefined();
    expect(summary()).toBe('unknown');
  });
});

describe('issue #180 — a deleted session file', () => {
  it('gives a fresh session, a session-lost event and a successful call', async () => {
    const cli = fakeCli();
    const registry = registryFor(cli);
    const flow = writeFlow(registry);
    seedCard('run-1', { repo: 'acme/repo', number: 7, ask: 'remember zebra' });
    await runOnce('run-1', flow, registry);
    const firstId = cli.sessions[0]!;

    // Delete the stored transcript between runs.
    const store = harnessSessionDir(join(dataDir, HARNESS_SESSIONS_DIRNAME), REF.flow, REF.station, REF.key);
    rmSync(join(store, 'session'), { recursive: true, force: true });

    seedCard('run-2', { repo: 'acme/repo', number: 7, ask: 'repeat the word' });
    await runOnce('run-2', flow, registry);
    expect(laneOf('run-2')).toBe('done');
    expect(cli.seen[1]!.resume).toBeUndefined();
    expect(summary()).toBe('unknown');
    const phases = db!.getHarnessEventsForRun('run-2', 'entry').filter((e) => e.kind === 'lifecycle').map((e) => e.phase);
    expect(phases).toContain('session-lost');
    const newId = readHarnessSession(db!, REF)!.sessionId;
    expect(newId).not.toBe(firstId);
    expect(newId).toBe(cli.sessions[1]!);
  });
});

describe('issue #180 — a rate limit in the middle of a keyed invocation', () => {
  it('parks the card, and the re-invocation resumes the same session id', async () => {
    const cli = fakeCli({ rateLimitCalls: [0] });
    const registry = registryFor(cli);
    const flow = writeFlow(registry);
    seedCard('run-1', { repo: 'acme/repo', number: 7, ask: 'remember zebra' });
    await runOnce('run-1', flow, registry);

    expect(cli.seen).toHaveLength(2);
    const parkedId = cli.sessions[0]!;
    expect(cli.seen[1]!.resume).toBe(parkedId);
    expect(cli.sessions[1]).toBe(parkedId);
    expect(laneOf('run-1')).toBe('done');
    // The park is on record, as the rate-limit park path journals it.
    const spans = db!.getJournalSpansForRun('run-1', 'entry').filter((s) => s.name === 'wake.harness');
    expect(spans.map((s) => s.attributes.outcome)).toContain('harness-rate-limited');
    expect(readHarnessSession(db!, REF)!.sessionId).toBe(parkedId);
  });
});

describe('issue #180 — a key that cannot be used holds the card', () => {
  it('holds when the input does not resolve the key, without invoking', async () => {
    const cli = fakeCli();
    const registry = registryFor(cli);
    const flow = writeFlow(registry);
    seedCard('run-1', { repo: 'acme/repo', ask: 'remember zebra' });
    await runOnce('run-1', flow, registry);
    expect(laneOf('run-1')).toBe('hold');
    expect(cli.seen).toHaveLength(0);
  });

  it('waits for, then holds on, a key another live process keeps holding', async () => {
    const cli = fakeCli();
    const registry = registryFor(cli);
    const flow = writeFlow(registry);
    // The test runner's parent is alive for the whole test and is not this process.
    expect(acquireHarnessSessionLease(db!, REF, process.ppid, 1).acquired).toBe(true);
    seedCard('run-1', { repo: 'acme/repo', number: 7, ask: 'remember zebra' });
    await runOnce('run-1', flow, registry);
    expect(laneOf('run-1')).toBe('hold');
    expect(cli.seen).toHaveLength(0);
    const reasons = db!.getCardLog('entry').filter((e) => e.kind === 'terminal').map((e) => (e as { reason: string }).reason);
    expect(reasons.join('\n')).toContain('in use by process');
  });
});

describe('issue #180 — a session that could not be kept', () => {
  it('journals session-not-kept, completes the card, and the next run resumes the session stored before', async () => {
    const cli = fakeCli({ dropTranscriptCalls: [1] });
    const registry = registryFor(cli);
    const flow = writeFlow(registry);
    seedCard('run-1', { repo: 'acme/repo', number: 7, ask: 'remember zebra' });
    await runOnce('run-1', flow, registry);
    const firstId = cli.sessions[0]!;

    seedCard('run-2', { repo: 'acme/repo', number: 7, ask: 'repeat the word' });
    await runOnce('run-2', flow, registry);
    expect(laneOf('run-2')).toBe('done');
    const phases = db!.getHarnessEventsForRun('run-2', 'entry').filter((e) => e.kind === 'lifecycle').map((e) => e.phase);
    expect(phases).toEqual(['start', 'end', 'session-not-kept']);
    expect(readHarnessSession(db!, REF)!.sessionId).toBe(firstId);

    seedCard('run-3', { repo: 'acme/repo', number: 7, ask: 'repeat the word' });
    await runOnce('run-3', flow, registry);
    expect(cli.seen[2]!.resume).toBe(firstId);
  });
});

describe('issue #180 — a resumed run is billed only its own share', () => {
  it('folds, journals and budgets run 2 at its own tokens, not the session total the CLI reports', async () => {
    // Each run spends 600 tokens; the CLI reports 600 after run 1 and 1,200 after run 2. A 1,000-token run
    // budget passes run 2 only when it is billed its share.
    const cli = fakeCli({ cumulativeInput: 600 });
    const registry = registryFor(cli);
    const flow = writeFlow(registry, { maxTokens: 1000 });
    seedCard('run-1', { repo: 'acme/repo', number: 7, ask: 'remember zebra' });
    await runOnce('run-1', flow, registry);
    seedCard('run-2', { repo: 'acme/repo', number: 7, ask: 'repeat the word' });
    await runOnce('run-2', flow, registry);

    expect(cli.seen[1]!.resume).toBe(cli.sessions[0]);
    expect(laneOf('run-2')).toBe('done');
    const span = db!.getJournalSpansForRun('run-2', 'entry').find((sp) => sp.name === 'wake.harness')!;
    expect(span.inputTokens).toBe(600);
    const usage = db!.getHarnessEventsForRun('run-2', 'entry').filter((e) => e.kind === 'usage');
    expect(usage.map((e) => e.tokens)).toEqual([600]);
    expect(usage[0]!.costUsd).toBeCloseTo(0.0006, 12);
  });
});

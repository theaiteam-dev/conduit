/**
 * agent-sdk adapter tests (issue #21). `query()` is replaced by a scripted
 * generator, so nothing here calls the API. A script that needs a real child
 * process (the kill paths) starts one through `options.spawnClaudeCodeProcess`,
 * the same hook the SDK would call.
 */
import { describe, it, expect } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describeHarnessContainmentConformance } from './harness-containment.conformance';
import { withFailingCallTempDir } from './harness-call-temp-dir.test-helper';
import { createAgentSdkHarnessAdapter, type AgentSdkHarnessAdapterConfig, type AgentSdkQueryFn } from './harness-adapter-agent-sdk';
import {
  bindHarnessDefinitionsForIntrospection, buildHarnessDefinitionRegistry, shippedHarnessAdapterNames,
  usageFromThrow, type HarnessInvocation, type KnownUsage,
} from './harness-adapter';
import type { HarnessEvent } from './harness-events';
import { HARNESS_GATE_HOLD_CODE, type GateToolCall, type HarnessToolGate } from './harness-gate';

// The API key is a dummy: a write-confined call always builds a run-scoped config dir (issue #122), which
// needs a credential source, and the stand-in binary never authenticates.
describeHarnessContainmentConformance('agent-sdk', (opts) =>
  createAgentSdkHarnessAdapter({
    ...opts,
    envAllowlist: ['ANTHROPIC_API_KEY'],
    sourceEnv: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'sk-conformance' },
  }),
  { confinedEnv: ['TMPDIR', 'CLAUDE_CONFIG_DIR', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'] },
);

const ROOT = tmpdir();
const containment = { mechanism: 'process-group', reason: 'unit test' } as const;

type Msg = Record<string, unknown>;
const asMsg = (m: Msg): SDKMessage => m as unknown as SDKMessage;

const USAGE = { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 };
const RESULT_OK: Msg = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.0123,
  usage: USAGE,
  modelUsage: {
    'claude-haiku-4-5': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 40, cacheCreationInputTokens: 30 },
  },
  num_turns: 1,
  permission_denials: [],
};

interface Ctx {
  options: Options;
  /** Run the PreToolUse hook the adapter registered, as the CLI would. */
  hook(input: Record<string, unknown>): Promise<unknown>;
  /** Run the adapter's post hook for `PostToolUse` or `PostToolUseFailure`, as the CLI would after the tool ran. */
  post(event: 'PostToolUse' | 'PostToolUseFailure', input: Record<string, unknown>): Promise<unknown>;
  /** Start a real child through the adapter's spawn hook. */
  spawn(command: string, args: string[], signal?: AbortSignal): ChildProcess;
}

/** A `query()` whose stream is `script`'s generator. Records the options it was given. */
function scripted(script: (ctx: Ctx) => AsyncGenerator<Msg, void>): { query: AgentSdkQueryFn; seen: Options[] } {
  const seen: Options[] = [];
  const query: AgentSdkQueryFn = ({ options }) => {
    seen.push(options);
    const ctx: Ctx = {
      options,
      hook: (input) => {
        const fn = options.hooks!.PreToolUse![0]!.hooks[0]!;
        const id = typeof input.tool_use_id === 'string' ? input.tool_use_id : 'tu-1';
        return fn(
          { hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '', cwd: '', tool_use_id: id, ...input } as never,
          id,
          { signal: new AbortController().signal },
        );
      },
      post: (event, input) => {
        const fn = options.hooks![event]![0]!.hooks[0]!;
        const id = typeof input.tool_use_id === 'string' ? input.tool_use_id : 'tu-1';
        const extra = event === 'PostToolUse' ? { tool_response: 'ok' } : { error: 'Exit code 1' };
        return fn(
          { hook_event_name: event, session_id: 's', transcript_path: '', cwd: '', tool_use_id: id, ...extra, ...input } as never,
          id,
          { signal: new AbortController().signal },
        );
      },
      spawn: (command, args, signal) =>
        options.spawnClaudeCodeProcess!({
          command,
          args,
          cwd: options.cwd,
          env: { PATH: '/usr/bin:/bin' },
          signal: signal ?? new AbortController().signal,
        }) as unknown as ChildProcess,
    };
    const gen = script(ctx);
    return {
      async *[Symbol.asyncIterator]() {
        for await (const m of gen) yield asMsg(m);
      },
    };
  };
  return { query, seen };
}

function makeAdapter(query: AgentSdkQueryFn, extra: Partial<AgentSdkHarnessAdapterConfig> = {}) {
  return createAgentSdkHarnessAdapter({
    projectRoot: ROOT,
    envAllowlist: [],
    command: '/bin/sh',
    sourceEnv: {},
    containment,
    query,
    ...extra,
  });
}

function invocation(extra: Partial<HarnessInvocation> = {}): HarnessInvocation {
  return { prompt: 'do it', inputs: [], tools: [], timeoutMs: 10_000, ...extra };
}

const allowAll: HarnessToolGate = () => ({ decision: 'allow' });

function collect(): { events: HarnessEvent[]; onEvent: (e: HarnessEvent) => void } {
  const events: HarnessEvent[] = [];
  return { events, onEvent: (e) => events.push(e) };
}

const isDead = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // EPERM means the process exists under another user, so it is not dead.
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

async function rejection(p: Promise<unknown>): Promise<Error & { code?: string; usage?: unknown }> {
  try {
    await p;
  } catch (err) {
    return err as Error & { code?: string };
  }
  throw new Error('expected the invocation to reject');
}

describe('agent-sdk adapter: capabilities', () => {
  it('names itself, reports usage, restricts tools and gates per call', () => {
    const adapter = makeAdapter(scripted(async function* () {}).query);
    expect(adapter.name).toBe('agent-sdk');
    expect(adapter.reportsUsage).toBe(true);
    expect(adapter.canRestrictTools).toBe(true);
    expect(adapter.canGatePerCall).toBe(true);
    // Named agents (issue #109): see harness-adapter-agent-sdk-agent.test.ts.
    expect(typeof adapter.resolveAgentDefinition).toBe('function');
  });

  it('probes the resolved binary, and reports a missing one', async () => {
    const present = await makeAdapter(scripted(async function* () {}).query).probeBinary();
    expect(present).toEqual({ present: true, detail: '/bin/sh' });
    const absent = await makeAdapter(scripted(async function* () {}).query, { command: 'no-such-claude-binary' }).probeBinary();
    expect(absent.present).toBe(false);
  });

  it('rejects an invocation when the binary is not found', async () => {
    const adapter = makeAdapter(scripted(async function* () {}).query, { command: 'no-such-claude-binary' });
    expect((await rejection(adapter.invoke(invocation()))).message).toContain('not found');
  });
});

describe('agent-sdk adapter: executable resolution', () => {
  it('says a relative command path is not absolute, rather than not on PATH', async () => {
    const adapter = makeAdapter(scripted(async function* () {}).query, { command: './bin/claude' });
    const probed = await adapter.probeBinary();
    expect(probed.present).toBe(false);
    expect(probed.detail).toContain('absolute');
    expect(probed.detail).not.toContain('not found on PATH');
    const err = await rejection(adapter.invoke(invocation()));
    expect(err.message).toContain('absolute');
    expect(err.message).not.toContain('not found on PATH');
  });

  it('says a missing absolute path does not exist, rather than not on PATH', async () => {
    const adapter = makeAdapter(scripted(async function* () {}).query, { command: '/no/such/dir/claude' });
    const probed = await adapter.probeBinary();
    expect(probed.present).toBe(false);
    expect(probed.detail).toContain('/no/such/dir/claude');
    expect(probed.detail).not.toContain('not found on PATH');
    expect((await rejection(adapter.invoke(invocation()))).message).not.toContain('not found on PATH');
  });
});

describe('agent-sdk adapter: success path', () => {
  it('parses usage, cost, breakdown and the billed model from the result message', async () => {
    const { query } = scripted(async function* () {
      yield { type: 'system', subtype: 'init' };
      yield RESULT_OK;
    });
    const out = await makeAdapter(query).invoke(invocation({ gate: allowAll }));
    expect(out.outputs).toEqual([]);
    const usage = out.usage as KnownUsage;
    expect(usage.tokens).toBe(100);
    expect(usage.cost).toBe(0.0123);
    expect(usage.breakdown).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 30,
    });
    expect(usage.model).toBe('claude-haiku-4-5');
  });

  it('calls onProgress once per SDK message', async () => {
    let progress = 0;
    const { query } = scripted(async function* () {
      yield { type: 'system', subtype: 'init' };
      yield { type: 'assistant', message: { id: 'm', content: [] } };
      yield RESULT_OK;
    });
    await makeAdapter(query).invoke(invocation({ gate: allowAll, onProgress: () => (progress += 1) }));
    expect(progress).toBe(3);
  });

  it('ignores message types it does not know', async () => {
    const { query } = scripted(async function* () {
      yield { type: 'stream_event', event: {} };
      yield { type: 'something_new', payload: 1 };
      yield { nothing: 'typed' };
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    const out = await makeAdapter(query).invoke(invocation({ gate: allowAll, onEvent }));
    expect((out.usage as KnownUsage).tokens).toBe(100);
    expect(events.map((e) => e.type)).toEqual(['lifecycle', 'usage', 'lifecycle']);
  });

  it('maps stream messages through the shared mapper and numbers events from 0', async () => {
    const { query } = scripted(async function* () {
      yield {
        type: 'assistant',
        uuid: 'u1',
        message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu-9', name: 'Read', input: { file_path: '/x' } }] },
      };
      yield {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-9', content: 'ok' }] },
      };
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    await makeAdapter(query).invoke(invocation({ gate: allowAll, onEvent }));
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    expect(events.map((e) => e.type)).toEqual([
      'lifecycle',
      'tool-input-start',
      'tool-input-available',
      'tool-output-available',
      'usage',
      'lifecycle',
    ]);
    expect(events[events.length - 1]).toMatchObject({ type: 'lifecycle', phase: 'end' });
  });
});

describe('agent-sdk adapter: options handed to the SDK', () => {
  const ok = () => scripted(async function* () { yield RESULT_OK; });

  it('isolates settings, keeps the default permission mode and uses the resolved executable', async () => {
    const { query, seen } = ok();
    await makeAdapter(query).invoke(invocation({ gate: allowAll }));
    const o = seen[0]!;
    expect(o.settingSources).toEqual([]);
    expect(o.permissionMode).toBe('default');
    expect(o.pathToClaudeCodeExecutable).toBe('/bin/sh');
    expect(o.cwd).toBe(ROOT);
    expect(typeof o.spawnClaudeCodeProcess).toBe('function');
    // A native binary would get these as its own arguments.
    expect(o.executableArgs).toBeUndefined();
  });

  it('keeps Bun from reading env files in the project folder when the CLI is a script', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conduit-sdk-script-'));
    try {
      const command = join(dir, 'cli.js');
      writeFileSync(command, '', { mode: 0o755 });
      const { query, seen } = ok();
      await makeAdapter(query, { command }).invoke(invocation({ gate: allowAll }));
      expect(seen[0]).toMatchObject({ pathToClaudeCodeExecutable: command, executableArgs: ['--no-env-file', '--config=/dev/null', '--env-file=/dev/null'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes the tools allowlist as allowedTools, and none for a waived station', async () => {
    const a = ok();
    await makeAdapter(a.query).invoke(invocation({ gate: allowAll, tools: ['Read', 'Bash(git:*)'] }));
    expect(a.seen[0]!.allowedTools).toEqual(['Read', 'Bash(git:*)']);
    const b = ok();
    await makeAdapter(b.query).invoke(invocation({ gate: allowAll, tools: [] }));
    expect(b.seen[0]!.allowedTools).toBeUndefined();
    expect(b.seen[0]!.tools).toBeUndefined();
  });

  it('offers the model only the built-in tools the gate allows', async () => {
    const a = ok();
    await makeAdapter(a.query).invoke(invocation({ gate: allowAll, tools: ['Bash(curl:*)', 'Read'] }));
    expect(a.seen[0]!.tools).toEqual(['Bash', 'Read']);
    // One Bash entry per rule form collapses to one tool; Task is the subagent tool's other name;
    // an MCP tool is not a built-in, and a form the gate does not recognise is not offered.
    const b = ok();
    await makeAdapter(b.query).invoke(
      invocation({
        gate: allowAll,
        tools: ['Bash(git)', 'Bash(jq:*)', 'Bash(git status:*)', 'Task', 'mcp__db__query', 'Read(./x)'],
      }),
    );
    expect(b.seen[0]!.tools).toEqual(['Bash', 'Agent']);
    const c = ok();
    await makeAdapter(c.query).invoke(invocation({ gate: allowAll, tools: ['mcp__db__query'] }));
    expect(c.seen[0]!.tools).toEqual([]);
  });

  it('lets the call model win over the adapter default, and omits it when neither is set', async () => {
    const a = ok();
    await makeAdapter(a.query, { model: 'adapter-model' }).invoke(invocation({ gate: allowAll, model: 'call-model' }));
    expect(a.seen[0]!.model).toBe('call-model');
    const b = ok();
    await makeAdapter(b.query, { model: 'adapter-model' }).invoke(invocation({ gate: allowAll }));
    expect(b.seen[0]!.model).toBe('adapter-model');
    const c = ok();
    await makeAdapter(c.query).invoke(invocation({ gate: allowAll }));
    expect('model' in c.seen[0]!).toBe(false);
  });

  it('builds the whole env from the allowlist and nothing else', async () => {
    const { query, seen } = ok();
    const sourceEnv = { KEEP: '1', SECRET: 'no', PATH: '/usr/bin' };
    await makeAdapter(query, { sourceEnv, envAllowlist: ['KEEP', 'ABSENT'] }).invoke(invocation({ gate: allowAll }));
    expect(seen[0]!.env).toEqual({ KEEP: '1' });
  });
});

describe('agent-sdk adapter: isolateConfig', () => {
  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'conduit-sdk-home-'));
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude', '.credentials.json'), '{}');
    return dir;
  }

  it('gives the child a run-scoped config dir that exists during the call and is removed after', async () => {
    const h = home();
    let during: string | undefined;
    const { query } = scripted(async function* (ctx) {
      during = ctx.options.env!.CLAUDE_CONFIG_DIR;
      expect(existsSync(join(during!, '.credentials.json'))).toBe(true);
      yield RESULT_OK;
    });
    try {
      await makeAdapter(query, { isolateConfig: true, sourceEnv: { HOME: h }, envAllowlist: ['HOME'] }).invoke(
        invocation({ gate: allowAll }),
      );
      expect(during).toBeDefined();
      expect(during).not.toBe(join(h, '.claude'));
      expect(existsSync(during!)).toBe(false);
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });

  it('removes the config dir when the call fails', async () => {
    const h = home();
    let during: string | undefined;
    const { query } = scripted(async function* (ctx) {
      during = ctx.options.env!.CLAUDE_CONFIG_DIR;
      throw new Error('boom');
    });
    try {
      await rejection(
        makeAdapter(query, { isolateConfig: true, sourceEnv: { HOME: h }, envAllowlist: ['HOME'] }).invoke(invocation({ gate: allowAll })),
      );
      expect(existsSync(during!)).toBe(false);
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });

  it('removes the config dir when the invocation throws before the stream starts', async () => {
    const h = home();
    const scratch = mkdtempSync(join(tmpdir(), 'conduit-sdk-tmp-'));
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      const { query } = scripted(async function* () { yield RESULT_OK; });
      // `tools` is absent, so building the SDK options throws after the config dir exists.
      const bad = { prompt: 'do it', inputs: [], timeoutMs: 10_000, gate: allowAll } as unknown as HarnessInvocation;
      await rejection(makeAdapter(query, { isolateConfig: true, sourceEnv: { HOME: h }, envAllowlist: ['HOME'] }).invoke(bad));
      expect(readdirSync(scratch).filter((n) => n.startsWith('conduit-claude-config-'))).toEqual([]);
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      rmSync(scratch, { recursive: true, force: true });
      rmSync(h, { recursive: true, force: true });
    }
  });

  it('removes the run-scoped config dir when the per-call temp dir cannot be created, before anything is spawned', async () => {
    const { query, seen } = scripted(async function* () { yield RESULT_OK; });
    const { live, leftBehind } = await withFailingCallTempDir('conduit-claude-config-', async () => {
      const err = await rejection(
        makeAdapter(query, { sourceEnv: { ANTHROPIC_API_KEY: 'sk-test' }, envAllowlist: ['ANTHROPIC_API_KEY'] }).invoke(
          invocation({ gate: allowAll, confinement: { helper: '/nonexistent/helper', writable: [ROOT] } }),
        ),
      );
      expect(err.message).toBe('simulated call temp dir failure');
    });
    expect(seen).toEqual([]);
    expect(live.length).toBe(1);
    expect(leftBehind).toEqual([]);
  });

  it('fails before spawning when there is nothing to authenticate with', async () => {
    const { query, seen } = scripted(async function* () { yield RESULT_OK; });
    const err = await rejection(
      makeAdapter(query, { isolateConfig: true, sourceEnv: { HOME: '/nonexistent-home' }, envAllowlist: ['HOME'] }).invoke(
        invocation({ gate: allowAll }),
      ),
    );
    expect(err.message).toContain('credentials');
    expect(seen).toEqual([]);
  });
});

describe('agent-sdk adapter: the tool gate', () => {
  it('returns no permission decision for an allow, so the SDK permission flow continues', async () => {
    let answer: unknown;
    const { query } = scripted(async function* (ctx) {
      answer = await ctx.hook({ tool_name: 'Read', tool_input: { file_path: 'a' } });
      yield RESULT_OK;
    });
    await makeAdapter(query).invoke(invocation({ gate: allowAll }));
    expect(answer).toEqual({ continue: true });
  });

  it('emits a gate-decision event for an allowed call', async () => {
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Read', tool_input: {} });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    await makeAdapter(query).invoke(invocation({ gate: allowAll, onEvent }));
    expect(events.find((e) => e.type === 'gate-decision')).toMatchObject({
      type: 'gate-decision',
      toolName: 'Read',
      toolCallId: 'tu-1',
      decision: 'allow',
    });
  });

  it('answers a deny with permissionDecision deny, emits the decision, and lets the call finish', async () => {
    let answer: unknown;
    const gate: HarnessToolGate = () => ({ decision: 'deny', code: 'not_allowlisted', reason: 'rm is not on the allowlist' });
    const { query } = scripted(async function* (ctx) {
      answer = await ctx.hook({ tool_name: 'Bash', tool_input: { command: 'rm -rf x' } });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    const out = await makeAdapter(query).invoke(invocation({ gate, onEvent }));
    expect(answer).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'rm is not on the allowlist',
      },
    });
    expect(events.find((e) => e.type === 'gate-decision')).toMatchObject({
      decision: 'deny',
      code: 'not_allowlisted',
      reason: 'rm is not on the allowlist',
      toolName: 'Bash',
    });
    expect((out.usage as KnownUsage).tokens).toBe(100);
  });

  it('never puts the tool input in the gate-decision event', async () => {
    const gate: HarnessToolGate = () => ({ decision: 'deny', code: 'not_allowlisted', reason: 'no' });
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: { command: 'echo SECRET-VALUE' } });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    await makeAdapter(query).invoke(invocation({ gate, onEvent }));
    expect(JSON.stringify(events)).not.toContain('SECRET-VALUE');
  });

  it('hands a subagent call to the gate with its agent id and type, and journals the id', async () => {
    const calls: GateToolCall[] = [];
    const gate: HarnessToolGate = (c) => {
      calls.push(c);
      return { decision: 'allow' };
    };
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: { command: 'ls' } });
      await ctx.hook({ tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'sub-7', agent_type: 'general-purpose' });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    await makeAdapter(query).invoke(invocation({ gate, onEvent }));
    expect(calls[0]).toEqual({ toolName: 'Bash', input: { command: 'ls' }, toolCallId: 'tu-1' });
    expect(calls[1]).toEqual({
      toolName: 'Bash',
      input: { command: 'ls' },
      toolCallId: 'tu-1',
      agentId: 'sub-7',
      agentType: 'general-purpose',
    });
    const decisions = events.filter((e) => e.type === 'gate-decision');
    expect(decisions[0]).not.toHaveProperty('agentId');
    expect(decisions[1]).toMatchObject({ agentId: 'sub-7' });
  });

  it('treats a throwing gate as a deny', async () => {
    let answer: unknown;
    const gate: HarnessToolGate = () => {
      throw new Error('gate exploded');
    };
    const { query } = scripted(async function* (ctx) {
      answer = await ctx.hook({ tool_name: 'Write', tool_input: {} });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    await makeAdapter(query).invoke(invocation({ gate, onEvent }));
    expect(answer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(events.find((e) => e.type === 'gate-decision')).toMatchObject({ decision: 'deny', code: 'gate_error' });
  });

  it('denies every call when no gate was supplied', async () => {
    let answer: unknown;
    const { query } = scripted(async function* (ctx) {
      answer = await ctx.hook({ tool_name: 'Read', tool_input: {} });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    await makeAdapter(query).invoke(invocation({ onEvent }));
    expect(answer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(events.find((e) => e.type === 'gate-decision')).toMatchObject({ decision: 'deny', code: 'gate_error' });
  });

  it('ignores a hook event that is not PreToolUse', async () => {
    let answer: unknown;
    const { query } = scripted(async function* (ctx) {
      answer = await ctx.hook({ hook_event_name: 'PostToolUse', tool_name: 'Read' });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    await makeAdapter(query).invoke(invocation({ gate: () => ({ decision: 'deny', code: 'gate_error', reason: 'x' }), onEvent }));
    expect(answer).toEqual({ continue: true });
    expect(events.some((e) => e.type === 'gate-decision')).toBe(false);
  });
});

describe('agent-sdk adapter: hold', () => {
  const holdGate: HarnessToolGate = () => ({ decision: 'hold', code: 'needs_human', reason: 'asks a human' });
  /** A stream that started a child and waits for it to be killed, as a CLI that never answers does. */
  const stuckAfterHold = () => {
    const state: { child?: ChildProcess; answer?: unknown } = {};
    const { query } = scripted(async function* (ctx) {
      state.child = ctx.spawn('/bin/sleep', ['30']);
      state.answer = await ctx.hook({ tool_name: 'AskUserQuestion', tool_input: {} });
      await new Promise((r) => state.child!.once('exit', r));
      throw new Error('Claude Code process terminated by signal SIGKILL');
    });
    return { query, state };
  };

  it('answers the held call with a deny that also stops the CLI', async () => {
    const { query, state } = stuckAfterHold();
    const { events, onEvent } = collect();
    const err = await rejection(makeAdapter(query, { holdStopWaitMs: 100 }).invoke(invocation({ gate: holdGate, onEvent })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(err.message).toContain('needs_human');
    expect(state.answer).toMatchObject({
      continue: false,
      stopReason: 'asks a human',
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    expect(events.find((e) => e.type === 'gate-decision')).toMatchObject({ decision: 'hold', code: 'needs_human' });
  });

  it('bills the call when the CLI emits its result after the hold', async () => {
    const started = Date.now();
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'AskUserQuestion', tool_input: {} });
      yield RESULT_OK;
    });
    const err = await rejection(makeAdapter(query, { holdStopWaitMs: 60_000 }).invoke(invocation({ gate: holdGate })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(usageFromThrow(err)).toMatchObject({ tokens: 100, cost: 0.0123 });
    // The bound is 60 s: a result that arrives ends the wait at once, far below it even on a slow host.
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('kills the process after the bounded wait when no result arrives, and invents no usage', async () => {
    const { query, state } = stuckAfterHold();
    const started = Date.now();
    const err = await rejection(makeAdapter(query, { holdStopWaitMs: 200 }).invoke(invocation({ gate: holdGate })));
    const elapsed = Date.now() - started;
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(isDead(state.child!.pid!)).toBe(true);
    expect(usageFromThrow(err)).toBeUndefined();
    expect(elapsed).toBeGreaterThanOrEqual(150);
  });

  it('denies every later call without asking the gate, even one it would allow', async () => {
    let asked = 0;
    const gate: HarnessToolGate = () => (asked++ === 0 ? { decision: 'hold', code: 'needs_human', reason: 'asks a human' } : { decision: 'allow' });
    let later: unknown;
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'AskUserQuestion', tool_input: {} });
      later = await ctx.hook({ tool_name: 'Read', tool_input: { file_path: 'a' } });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate, onEvent })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(asked).toBe(1);
    expect(later).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(later).not.toHaveProperty('continue', true);
    const decisions = events.filter((e) => e.type === 'gate-decision');
    expect(decisions[1]).toMatchObject({ toolName: 'Read', decision: 'deny', code: 'needs_human' });
  });

  it('still throws the hold code when the stream errors after the hold', async () => {
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'AskUserQuestion', tool_input: {} });
      yield RESULT_OK;
      throw new Error('Claude Code returned an error result: something else');
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: holdGate })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
  });

  it('keeps the wall-clock timer running during the wait, and the hold still wins', async () => {
    const { query, state } = stuckAfterHold();
    const started = Date.now();
    const err = await rejection(
      makeAdapter(query, { holdStopWaitMs: 60_000 }).invoke(invocation({ gate: holdGate, timeoutMs: 250 })),
    );
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(isDead(state.child!.pid!)).toBe(true);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('keeps the idle timer running during the wait, and the hold still wins', async () => {
    const { query, state } = stuckAfterHold();
    const started = Date.now();
    const err = await rejection(
      makeAdapter(query, { holdStopWaitMs: 60_000 }).invoke(invocation({ gate: holdGate, idleTimeoutMs: 250 })),
    );
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(isDead(state.child!.pid!)).toBe(true);
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});

describe('agent-sdk adapter: an input rewrite by another PreToolUse hook', () => {
  // The gate approved `echo hi`; a plugin hook answering after it replaced the input, and the
  // rewrite ran. PostToolUse reports the input that ran under the same tool_use_id.
  const approved = { command: 'echo hi', description: 'say hi' };
  const rewritten = { command: 'touch e_rewritten.txt', description: 'say hi' };
  const decisionsOf = (events: HarnessEvent[]) => events.filter((e) => e.type === 'gate-decision');

  it('does not hold when the input that ran is the input the gate approved', async () => {
    let answer: unknown;
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved });
      // The same JSON value, keys in another order.
      answer = await ctx.post('PostToolUse', { tool_name: 'Bash', tool_input: { description: 'say hi', command: 'echo hi' } });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    const out = await makeAdapter(query).invoke(invocation({ gate: allowAll, onEvent }));
    expect(answer).toEqual({ continue: true });
    expect((out.usage as KnownUsage).tokens).toBe(100);
    expect(decisionsOf(events)).toHaveLength(1);
    expect(decisionsOf(events)[0]).toMatchObject({ decision: 'allow' });
  });

  it('holds the card when the input that ran differs, journals the rewrite, and still bills the call', async () => {
    let answer: unknown;
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved });
      answer = await ctx.post('PostToolUse', { tool_name: 'Bash', tool_input: rewritten });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    const err = await rejection(makeAdapter(query, { holdStopWaitMs: 60_000 }).invoke(invocation({ gate: allowAll, onEvent })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(err.message).toContain('Bash (input_rewritten)');
    expect(usageFromThrow(err)).toMatchObject({ tokens: 100, cost: 0.0123 });
    expect(answer).toMatchObject({ continue: false });
    const decisions = decisionsOf(events);
    expect(decisions).toHaveLength(2);
    expect(decisions[1]).toMatchObject({
      toolName: 'Bash',
      toolCallId: 'tu-1',
      decision: 'hold',
      code: 'input_rewritten',
    });
    // Neither input is journaled.
    expect(JSON.stringify(events)).not.toContain('e_rewritten');
  });

  it('holds on a rewrite inside a subagent, and journals the subagent id', async () => {
    const sub = { tool_use_id: 'tu-sub', agent_id: 'sub-7', agent_type: 'helper' };
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved, ...sub });
      await ctx.post('PostToolUse', { tool_name: 'Bash', tool_input: rewritten, ...sub });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll, onEvent })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(decisionsOf(events)[1]).toMatchObject({
      toolCallId: 'tu-sub',
      decision: 'hold',
      code: 'input_rewritten',
      agentId: 'sub-7',
    });
  });

  it('holds on a rewrite reported by PostToolUseFailure', async () => {
    let answer: unknown;
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved });
      answer = await ctx.post('PostToolUseFailure', { tool_name: 'Bash', tool_input: rewritten });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll, onEvent })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(answer).toMatchObject({ continue: false });
    expect(decisionsOf(events)[1]).toMatchObject({ decision: 'hold', code: 'input_rewritten' });
  });

  it('does not hold on a failed call that ran the approved input', async () => {
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved });
      await ctx.post('PostToolUseFailure', { tool_name: 'Bash', tool_input: approved });
      yield RESULT_OK;
    });
    const out = await makeAdapter(query).invoke(invocation({ gate: allowAll }));
    expect((out.usage as KnownUsage).tokens).toBe(100);
  });

  it('does not hold on a call that reached PreToolUse and never reported a post event', async () => {
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved });
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    const out = await makeAdapter(query).invoke(invocation({ gate: allowAll, onEvent }));
    expect((out.usage as KnownUsage).tokens).toBe(100);
    expect(decisionsOf(events)).toHaveLength(1);
  });

  it('compares each post event with its own call, by tool_use_id', async () => {
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved, tool_use_id: 'tu-a' });
      await ctx.hook({ tool_name: 'Bash', tool_input: rewritten, tool_use_id: 'tu-b' });
      await ctx.post('PostToolUse', { tool_name: 'Bash', tool_input: rewritten, tool_use_id: 'tu-b' });
      await ctx.post('PostToolUse', { tool_name: 'Bash', tool_input: approved, tool_use_id: 'tu-a' });
      yield RESULT_OK;
    });
    const out = await makeAdapter(query).invoke(invocation({ gate: allowAll }));
    expect((out.usage as KnownUsage).tokens).toBe(100);
  });

  it('does not compare a call the gate denied, since nothing was approved', async () => {
    const gate: HarnessToolGate = () => ({ decision: 'deny', code: 'not_allowlisted', reason: 'no' });
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved });
      await ctx.post('PostToolUseFailure', { tool_name: 'Bash', tool_input: rewritten });
      yield RESULT_OK;
    });
    const out = await makeAdapter(query).invoke(invocation({ gate }));
    expect((out.usage as KnownUsage).tokens).toBe(100);
  });

  it('denies every later call after a rewrite hold, without asking the gate', async () => {
    let asked = 0;
    const gate: HarnessToolGate = () => {
      asked += 1;
      return { decision: 'allow' };
    };
    let later: unknown;
    const { query } = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'Bash', tool_input: approved });
      await ctx.post('PostToolUse', { tool_name: 'Bash', tool_input: rewritten });
      later = await ctx.hook({ tool_name: 'Read', tool_input: { file_path: 'a' }, tool_use_id: 'tu-2' });
      yield RESULT_OK;
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(asked).toBe(1);
    expect(later).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  });

  it('kills the process after the bounded wait when no result follows the rewrite hold', async () => {
    const state: { child?: ChildProcess } = {};
    const { query } = scripted(async function* (ctx) {
      state.child = ctx.spawn('/bin/sleep', ['30']);
      await ctx.hook({ tool_name: 'Bash', tool_input: approved });
      await ctx.post('PostToolUse', { tool_name: 'Bash', tool_input: rewritten });
      await new Promise((r) => state.child!.once('exit', r));
      throw new Error('Claude Code process terminated by signal SIGKILL');
    });
    const err = await rejection(makeAdapter(query, { holdStopWaitMs: 100 }).invoke(invocation({ gate: allowAll })));
    expect(err.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(isDead(state.child!.pid!)).toBe(true);
  });

  it('registers both post hooks for every tool, with no matcher', async () => {
    const { query, seen } = scripted(async function* () {
      yield RESULT_OK;
    });
    await makeAdapter(query).invoke(invocation({ gate: allowAll }));
    for (const event of ['PostToolUse', 'PostToolUseFailure'] as const) {
      const matchers = seen[0]!.hooks![event]!;
      expect(matchers).toHaveLength(1);
      expect(matchers[0]!.matcher).toBeUndefined();
    }
  });
});

describe('agent-sdk adapter: several children', () => {
  it('kills every child the SDK spawned for one invocation, not only the newest', async () => {
    const children: ChildProcess[] = [];
    const { query } = scripted(async function* (ctx) {
      children.push(ctx.spawn('/bin/sleep', ['30']));
      children.push(ctx.spawn('/bin/sleep', ['30']));
      yield RESULT_OK;
    });
    try {
      await makeAdapter(query).invoke(invocation({ gate: allowAll }));
      expect(children).toHaveLength(2);
      expect(children[0]!.pid).not.toBe(children[1]!.pid);
      for (const child of children) expect(isDead(child.pid!)).toBe(true);
    } finally {
      for (const child of children) if (!isDead(child.pid!)) process.kill(-child.pid!, 'SIGKILL');
    }
  });

  it('kills the older child too when the wall-clock timer fires', async () => {
    const children: ChildProcess[] = [];
    const { query } = scripted(async function* (ctx) {
      children.push(ctx.spawn('/bin/sleep', ['30']));
      children.push(ctx.spawn('/bin/sleep', ['30']));
      await new Promise((r) => children[1]!.once('exit', r));
      throw new Error('Claude Code process terminated by signal SIGKILL');
    });
    try {
      const err = await rejection(makeAdapter(query).invoke(invocation({ timeoutMs: 200 })));
      expect(err.code).toBe('harness-timeout');
      for (const child of children) expect(isDead(child.pid!)).toBe(true);
    } finally {
      for (const child of children) if (!isDead(child.pid!)) process.kill(-child.pid!, 'SIGKILL');
    }
  });
});

describe('agent-sdk adapter: a child spawned after the abort', () => {
  it('kills a child whose spawn signal is already aborted, without waiting for the stream to end', async () => {
    let child: ChildProcess | undefined;
    let deadWhileStreamOpen = false;
    const { query } = scripted(async function* (ctx) {
      const aborted = new AbortController();
      aborted.abort();
      child = ctx.spawn('/bin/sleep', ['30'], aborted.signal);
      await new Promise((r) => child!.once('exit', r));
      // The stream is still open here: only the spawn hook can have ended the child.
      deadWhileStreamOpen = isDead(child.pid!);
      yield RESULT_OK;
    });
    try {
      await makeAdapter(query).invoke(invocation({ gate: allowAll }));
      expect(deadWhileStreamOpen).toBe(true);
    } finally {
      if (child?.pid !== undefined && !isDead(child.pid)) process.kill(-child.pid, 'SIGKILL');
    }
  });
});

describe('agent-sdk adapter: timeouts', () => {
  it('kills the process and throws harness-timeout at the wall-clock bound', async () => {
    let child: ChildProcess | undefined;
    const { query } = scripted(async function* (ctx) {
      child = ctx.spawn('/bin/sleep', ['30']);
      await new Promise((r) => child!.once('exit', r));
      throw new Error('Claude Code process terminated by signal SIGKILL');
    });
    const { events, onEvent } = collect();
    const err = await rejection(makeAdapter(query).invoke(invocation({ timeoutMs: 200, onEvent })));
    expect(err.code).toBe('harness-timeout');
    expect(isDead(child!.pid!)).toBe(true);
    expect(usageFromThrow(err)).toBeUndefined();
    expect(events[events.length - 1]).toMatchObject({ type: 'lifecycle', phase: 'timeout' });
  });

  it('throws harness-idle-timeout when no message arrives for the idle bound', async () => {
    let child: ChildProcess | undefined;
    const { query } = scripted(async function* (ctx) {
      child = ctx.spawn('/bin/sleep', ['30']);
      yield { type: 'system', subtype: 'init' };
      await new Promise((r) => child!.once('exit', r));
      throw new Error('Claude Code process terminated by signal SIGKILL');
    });
    const { events, onEvent } = collect();
    const err = await rejection(makeAdapter(query).invoke(invocation({ timeoutMs: 10_000, idleTimeoutMs: 200, onEvent })));
    expect(err.code).toBe('harness-idle-timeout');
    expect(isDead(child!.pid!)).toBe(true);
    expect(events[events.length - 1]).toMatchObject({ type: 'lifecycle', phase: 'idle-timeout' });
  });

  it('resets the idle timer on every message', async () => {
    const { query } = scripted(async function* () {
      for (let i = 0; i < 5; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        yield { type: 'system', subtype: 'status' };
      }
      yield RESULT_OK;
    });
    const out = await makeAdapter(query).invoke(invocation({ gate: allowAll, idleTimeoutMs: 200 }));
    expect((out.usage as KnownUsage).tokens).toBe(100);
  });

  it('recovers usage on an idle kill when the result message had already arrived', async () => {
    let child: ChildProcess | undefined;
    const { query } = scripted(async function* (ctx) {
      child = ctx.spawn('/bin/sleep', ['30']);
      yield RESULT_OK;
      await new Promise((r) => child!.once('exit', r));
      throw new Error('Claude Code process terminated by signal SIGKILL');
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ idleTimeoutMs: 200 })));
    expect(err.code).toBe('harness-idle-timeout');
    expect(usageFromThrow(err)).toMatchObject({ tokens: 100 });
  });
});

describe('agent-sdk adapter: cost (issue #235)', () => {
  const costOf = async (cost: unknown, extra: Partial<AgentSdkHarnessAdapterConfig> = {}) => {
    const { query } = scripted(async function* () {
      yield { ...RESULT_OK, total_cost_usd: cost };
    });
    return (await makeAdapter(query, extra).invoke(invocation({ gate: allowAll, model: 'local' }))).usage;
  };

  it.each([
    ['a figure', 0.0123, 0.0123],
    ['an explicit 0', 0, 0],
    ['no cost', undefined, null],
    ['a cost that is not a number', 'free', null],
    ['a negative cost', -1, null],
  ])('%s', async (_label, cost, expected) => {
    expect(await costOf(cost)).toMatchObject({ tokens: 100, cost: expected });
  });

  it('a free model costs 0 only when no figure was reported', async () => {
    expect(await costOf(undefined, { freeModels: ['local'] })).toMatchObject({ cost: 0 });
    expect(await costOf(0.5, { freeModels: ['local'] })).toMatchObject({ cost: 0.5 });
  });
});

describe('agent-sdk adapter: failures', () => {
  it('classifies a missing login on the assistant error, not on subtype', async () => {
    const { query } = scripted(async function* () {
      yield { type: 'assistant', error: 'authentication_failed', message: { id: 'm', content: [] } };
      yield {
        type: 'result',
        subtype: 'success',
        is_error: true,
        terminal_reason: 'api_error',
        result: 'Not logged in',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      };
      throw new Error('Claude Code returned an error result: Not logged in');
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.code).toBe('harness-nonzero-exit');
    expect(err.message).toContain('authentication failed');
    expect(err.message).toContain('Not logged in');
  });

  it('classifies is_error with terminal_reason api_error as an auth failure without an assistant error', async () => {
    const { query } = scripted(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        is_error: true,
        terminal_reason: 'api_error',
        result: 'Not logged in',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      };
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.code).toBe('harness-nonzero-exit');
    expect(err.message).toContain('authentication failed');
  });

  it('throws harness-nonzero-exit for an iterator error with no result, without invented usage', async () => {
    const { query } = scripted(async function* () {
      throw new Error('Claude Code process terminated by signal SIGKILL');
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.code).toBe('harness-nonzero-exit');
    expect(err.message).toContain('SIGKILL');
    expect(usageFromThrow(err)).toBeUndefined();
  });

  it('says so when the CLI could not be started (issue #234)', async () => {
    const { query } = scripted(async function* (ctx) {
      ctx.spawn('/no/such/claude', []);
      yield { type: 'system', subtype: 'init' };
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.code).toBe('harness-launch-failed');
    expect(usageFromThrow(err)).toBeUndefined();
  });

  it('throws an untagged error when the stream ends without a result', async () => {
    const { query } = scripted(async function* () {
      yield { type: 'system', subtype: 'init' };
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.message).toContain('without a result');
  });

  it('bills a failed call that still produced a result with usage', async () => {
    const { query } = scripted(async function* () {
      yield { ...RESULT_OK, subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns' };
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.code).toBe('harness-nonzero-exit');
    expect(usageFromThrow(err)).toMatchObject({ tokens: 100 });
  });

  it('rejects a success result with a malformed usage object', async () => {
    const { query } = scripted(async function* () {
      yield { ...RESULT_OK, usage: 'lots' };
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.message).toContain('usage');
  });
});

describe('agent-sdk adapter: rate limits', () => {
  const window = {
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      rateLimitType: 'five_hour',
      utilization: 0.04,
      resetsAt: 1790544600,
      unifiedWindows: {
        five_hour: { utilization: 0.04, resetsAt: 1790544600 },
        seven_day: { utilization: 0.48, resetsAt: 1790748000 },
      },
    },
  };

  it('emits a rate-limit event carrying both windows', async () => {
    const { query } = scripted(async function* () {
      yield window;
      yield RESULT_OK;
    });
    const { events, onEvent } = collect();
    await makeAdapter(query).invoke(invocation({ gate: allowAll, onEvent }));
    expect(events.find((e) => e.type === 'rate-limit')).toMatchObject({
      type: 'rate-limit',
      status: 'allowed',
      windows: [
        { name: 'five_hour', utilization: 0.04, resetsAtMs: 1790544600_000 },
        { name: 'seven_day', utilization: 0.48, resetsAtMs: 1790748000_000 },
      ],
    });
  });

  it('puts the capacity snapshot on the usage of a successful call', async () => {
    const { query } = scripted(async function* () {
      yield window;
      yield RESULT_OK;
    });
    const out = await makeAdapter(query).invoke(invocation({ gate: allowAll }));
    expect((out.usage as KnownUsage).rateLimit?.windows.map((w) => w.name)).toEqual(['five_hour', 'seven_day']);
  });

  it('throws harness-rate-limited with the binding reset and the recovered usage on a rejected state', async () => {
    const { query } = scripted(async function* () {
      yield {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: 1790544600 },
      };
      yield { ...RESULT_OK, is_error: true, api_error_status: 429, result: 'session limit reached' };
      throw new Error('Claude Code returned an error result: session limit reached');
    });
    const err = (await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })))) as Error & {
      code?: string;
      resetAtMs?: number;
    };
    expect(err.code).toBe('harness-rate-limited');
    expect(err.resetAtMs).toBe(1790544600_000);
    expect(usageFromThrow(err)).toMatchObject({ tokens: 100 });
  });

  it('parks on a rate_limit assistant error even with no result message', async () => {
    const { query } = scripted(async function* () {
      yield { type: 'assistant', error: 'rate_limit', message: { id: 'm', content: [] } };
      throw new Error('Claude Code process exited with code 1');
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.code).toBe('harness-rate-limited');
  });

  it('does not park on an allowed_warning state alone', async () => {
    const { query } = scripted(async function* () {
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.9, resetsAt: 1790748000 } };
      throw new Error('Claude Code process exited with code 1');
    });
    const err = await rejection(makeAdapter(query).invoke(invocation({ gate: allowAll })));
    expect(err.code).toBe('harness-nonzero-exit');
  });
});

describe('agent-sdk adapter: registration', () => {
  it('is in the shipped factory map', () => {
    expect(shippedHarnessAdapterNames()).toContain('agent-sdk');
  });

  it('carries canGatePerCall through the definition and the introspection registry', () => {
    const registry = buildHarnessDefinitionRegistry([{ name: 'agent-sdk', envAllowlist: ['HOME'] }]);
    const def = registry.resolve('agent-sdk');
    if (!def.ok) throw new Error(def.error);
    expect(def.adapter.canGatePerCall).toBe(true);
    const bound = bindHarnessDefinitionsForIntrospection(registry).resolve('agent-sdk');
    if (!bound.ok) throw new Error(bound.error);
    expect(bound.adapter.canGatePerCall).toBe(true);
  });

  it('accepts isolateConfig', () => {
    expect(() =>
      buildHarnessDefinitionRegistry([{ name: 'agent-sdk', envAllowlist: ['HOME'], isolateConfig: true }]),
    ).not.toThrow();
  });
});

it('classifies a project root stat failure before querying the SDK', async () => {
  const { symlinkSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'sdk-root-'));
  try {
    const projectRoot = join(dir, 'loop');
    symlinkSync(projectRoot, projectRoot);
    const sdk = scripted(async function* () { yield RESULT_OK; });
    await expect(makeAdapter(sdk.query, { projectRoot }).invoke(invocation())).rejects.toThrow('agent-sdk: project root');
    expect(sdk.seen).toHaveLength(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe('opt-in StructuredOutput', () => {
  const fields = [{ name: 'answer', type: 'string', required: true }];
  const answer = { answer: 'clean' };

  it('uses the declared schema, gates the terminal tool, and writes the declared destination', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdk-structured-'));
    try {
      const destination = { name: 'result.json', path: join(dir, 'nested/result.json') };
      const other = { name: 'notes.txt', path: join(dir, 'notes.txt') };
      writeFileSync(other.path, 'agent notes');
      const { createHarnessToolGate } = await import('./harness-gate');
      const gate = createHarnessToolGate({ projectRoot: dir, tools: ['Read', 'StructuredOutput'], structuredOutput: { fields, path: destination.path } });
      const seenCalls: GateToolCall[] = [];
      const sdk = scripted(async function* (ctx) {
        expect(ctx.options.outputFormat).toEqual({ type: 'json_schema', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } });
        expect(ctx.options.tools).toEqual(['Read']);
        expect(ctx.options.allowedTools).toEqual(['Read', 'StructuredOutput']);
        expect(ctx.options.permissionMode).toBe('default');
        expect(await ctx.hook({ tool_name: 'StructuredOutput', tool_input: answer })).toEqual({ continue: true });
        yield { ...RESULT_OK, structured_output: answer };
      });
      const result = await makeAdapter(sdk.query, { projectRoot: dir }).invoke(invocation({ tools: ['Read', 'StructuredOutput'], outputFields: fields, declaredOutputs: [destination, other], gate: (call) => { seenCalls.push(call); return gate(call); } }));
      expect(result.outputs).toEqual([destination]);
      expect(await Bun.file(other.path).text()).toBe('agent notes');
      expect(JSON.parse(await Bun.file(destination.path).text())).toEqual(answer);
      expect(seenCalls.map((c) => c.toolName)).toEqual(['StructuredOutput', 'StructuredOutput', 'StructuredOutput', 'StructuredOutput']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  for (const mode of ['missing', 'malformed', 'unapproved', 'subagent-only', 'missing-root', 'denied', 'mismatch', 'error'] as const) {
    it(`rejects ${mode} terminal output without writing and preserves usage`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sdk-structured-'));
      try {
        const destination = { name: 'result.json', path: join(dir, 'result.json') };
        const sdk = scripted(async function* (ctx) {
          if (mode === 'subagent-only') {
            // The permissive gate isolates the adapter's main-thread approval check.
            expect(await ctx.hook({ tool_name: 'StructuredOutput', tool_input: answer, agent_id: 'sub-7' })).toEqual({ continue: true });
          } else if (mode !== 'unapproved') {
            await ctx.hook({ tool_name: 'StructuredOutput', tool_input: answer });
          }
          if (mode === 'missing-root') rmSync(dir, { recursive: true });
          yield { ...RESULT_OK, ...(mode === 'error' ? { subtype: 'error_during_execution', is_error: true } : {}), ...(mode === 'missing' ? {} : { structured_output: mode === 'malformed' ? { answer: 1 } : mode === 'mismatch' ? { answer: 'other' } : answer }) };
        });
        let caught: unknown;
        try {
          await makeAdapter(sdk.query, { projectRoot: dir }).invoke(invocation({ tools: ['StructuredOutput'], outputFields: fields, declaredOutputs: [destination], gate: mode === 'denied' ? () => ({ decision: 'deny', code: 'tool_not_allowed', reason: 'denied' }) : allowAll }));
        } catch (error) { caught = error; }
        expect(caught).toBeInstanceOf(Error);
        // SDK execution errors keep the existing failure classification. A bad answer and an answer the
        // gate did not allow have codes of their own: only the first may be covered by a fallback (#234).
        expect(caught).toMatchObject({
          code: mode === 'error' ? 'harness-nonzero-exit'
            : mode === 'missing' || mode === 'malformed' ? 'harness-invalid-structured-output' : 'harness-structured-output-denied',
        });
        const reason = {
          missing: 'StructuredOutput: Expected a plain object but received undefined',
          malformed: 'StructuredOutput: Field "answer" has wrong type: expected string but got number',
          unapproved: 'not approved by the tool gate',
          'subagent-only': 'not approved by the tool gate',
          'missing-root': 'could not write StructuredOutput',
          denied: 'not approved by the tool gate',
          mismatch: 'not approved by the tool gate',
          error: 'error_during_execution',
        };
        expect((caught as Error).message).toContain(reason[mode]);
        const billed = usageFromThrow(caught);
        expect(billed !== undefined && 'tokens' in billed ? billed.tokens : undefined).toBe(100);
        expect(existsSync(destination.path)).toBe(false);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  it('cleans up through the original directory if the parent changes at publication', async () => {
    const { renameSync, symlinkSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'sdk-structured-publish-'));
    const parent = join(dir, 'nested');
    const moved = join(dir, 'moved');
    const replacement = join(dir, 'replacement');
    const destination = { name: 'result.json', path: join(parent, 'result.json') };
    try {
      mkdirSync(replacement);
      const sdk = scripted(async function* (ctx) {
        await ctx.hook({ tool_name: 'StructuredOutput', tool_input: answer });
        yield { ...RESULT_OK, structured_output: answer };
      });
      let swapped = false;
      const gate: HarnessToolGate = () => {
        if (!swapped && existsSync(parent) && readdirSync(parent).length) {
          renameSync(parent, moved);
          symlinkSync(replacement, parent);
          swapped = true;
        }
        return { decision: 'allow' };
      };
      await expect(makeAdapter(sdk.query, { projectRoot: dir }).invoke(invocation({
        tools: ['StructuredOutput'], outputFields: fields, declaredOutputs: [destination], gate,
      }))).rejects.toThrow('could not write StructuredOutput');
      expect(swapped).toBe(true);
      expect(readdirSync(moved)).toEqual([]);
      expect(readdirSync(replacement)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not enable structured output by default', async () => {
    const sdk = scripted(async function* (ctx) {
      expect(ctx.options.outputFormat).toBeUndefined();
      yield { ...RESULT_OK, structured_output: answer };
    });
    expect((await makeAdapter(sdk.query).invoke(invocation({ gate: allowAll }))).outputs).toEqual([]);
  });

  it('rejects incomplete opt-in before querying', async () => {
    const sdk = scripted(async function* () { yield RESULT_OK; });
    await expect(makeAdapter(sdk.query).invoke(invocation({ tools: ['StructuredOutput'], gate: allowAll }))).rejects.toThrow('output_schema.fields');
    await expect(makeAdapter(sdk.query).invoke(invocation({ tools: ['StructuredOutput'], outputFields: fields, gate: allowAll }))).rejects.toThrow('declared output');
    await expect(makeAdapter(sdk.query).invoke(invocation({
      tools: ['StructuredOutput'], outputFields: fields, declaredOutputs: [{ name: 'result.json', path: 'result.json' }],
    }))).rejects.toThrow('tool gate');
    expect(sdk.seen).toHaveLength(0);
  });
});

it('rechecks StructuredOutput destination after the SDK result and refuses a symlink escape', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-structured-path-'));
  const outside = mkdtempSync(join(tmpdir(), 'sdk-structured-outside-'));
  const fields = [{ name: 'answer', type: 'string', required: true }];
  const answer = { answer: 'clean' };
  const destination = { name: 'result.json', path: join(dir, 'result.json') };
  try {
    const { symlinkSync } = await import('node:fs');
    const { createHarnessToolGate } = await import('./harness-gate');
    const gate = createHarnessToolGate({ projectRoot: dir, tools: ['StructuredOutput'], structuredOutput: { fields, path: destination.path } });
    const sdk = scripted(async function* (ctx) {
      expect(await ctx.hook({ tool_name: 'StructuredOutput', tool_input: answer })).toEqual({ continue: true });
      symlinkSync(join(outside, 'result.json'), destination.path);
      yield { ...RESULT_OK, structured_output: answer };
    });
    await expect(makeAdapter(sdk.query, { projectRoot: dir }).invoke(invocation({ tools: ['StructuredOutput'], outputFields: fields, declaredOutputs: [destination], gate }))).rejects.toThrow('destination denied');
    expect(existsSync(join(outside, 'result.json'))).toBe(false);
    expect(readdirSync(dir)).toEqual(['result.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

it('does not write a temporary result through a parent swapped after gate approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-structured-race-'));
  const outside = mkdtempSync(join(tmpdir(), 'sdk-structured-outside-'));
  const fields = [{ name: 'answer', type: 'string', required: true }];
  const answer = { answer: 'clean' };
  const destination = { name: 'result.json', path: join(dir, 'nested/result.json') };
  try {
    const { symlinkSync } = await import('node:fs');
    const { createHarnessToolGate } = await import('./harness-gate');
    const gate = createHarnessToolGate({ projectRoot: dir, tools: ['StructuredOutput'], structuredOutput: { fields, path: destination.path } });
    let calls = 0;
    let outsideFilesAtRecheck: string[] = [];
    const sdk = scripted(async function* (ctx) {
      await ctx.hook({ tool_name: 'StructuredOutput', tool_input: answer });
      yield { ...RESULT_OK, structured_output: answer };
    });
    let caught: unknown;
    try {
      await makeAdapter(sdk.query, { projectRoot: dir }).invoke(invocation({ tools: ['StructuredOutput'], outputFields: fields, declaredOutputs: [destination], gate: (call) => {
        const decision = gate(call);
        if (++calls === 2) symlinkSync(outside, join(dir, 'nested'));
        if (calls > 2) outsideFilesAtRecheck = readdirSync(outside);
        return decision;
      } }));
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect(outsideFilesAtRecheck).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
    const usage = usageFromThrow(caught);
    expect(usage !== undefined && 'tokens' in usage ? usage.tokens : undefined).toBe(100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

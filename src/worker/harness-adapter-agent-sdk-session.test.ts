/**
 * agent-sdk keyed sessions (issue #180). `query()` is replaced by a fake CLI
 * that keeps its transcript where the real one does, at
 * `<CLAUDE_CONFIG_DIR>/projects/<cwd slug>/<session id>.jsonl`, reads it back on
 * `resume`, and refuses an id whose file is not there with the real CLI's
 * message. Its "model" answers a recall question from the transcript alone, so
 * a word it repeats in a later invocation can only have come from the earlier
 * one's stored history.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createAgentSdkHarnessAdapter, type AgentSdkQueryFn } from './harness-adapter-agent-sdk';
import type { HarnessInvocation, HarnessSessionBinding } from './harness-adapter';
import type { HarnessEvent } from './harness-events';
import { harnessSessionDir, ensureHarnessSessionDir, storedSessionPresent } from './harness-session-store';

const containment = { mechanism: 'process-group', reason: 'unit test' } as const;
const allowAll = () => ({ decision: 'allow' as const });

type Msg = Record<string, unknown>;

interface FakeCliOptions {
  /** Refuse every resume with the real CLI's message, whatever is on disk. */
  refuseResume?: boolean;
  /** Fail the call with an error result whose agent text quotes the CLI's refusal phrase. */
  quotesRefusal?: boolean;
  /** Fail every call that carries no resume id, as a fresh session that cannot start would. */
  failFresh?: boolean;
  /** After writing the transcript, end the call on a provider rate limit. */
  rateLimit?: boolean;
  /** Remove the transcript before the result, so the config dir holds none for the reported id. */
  dropTranscript?: boolean;
  /** Never send the `system/init` message: the session id appears only on later messages. */
  noInit?: boolean;
}

/** One fake CLI process per `query()` call. Records the options of each. */
function fakeCli(opts: FakeCliOptions = {}): {
  query: AgentSdkQueryFn;
  seen: Options[];
  configDirs: string[];
  /** Every file and directory under each call's config dir `projects/`, as the call found it. */
  stagedAtStart: string[][];
} {
  const seen: Options[] = [];
  const configDirs: string[] = [];
  const stagedAtStart: string[][] = [];
  const query: AgentSdkQueryFn = ({ prompt, options }) => {
    seen.push(options);
    const configDir = options.env!.CLAUDE_CONFIG_DIR!;
    configDirs.push(configDir);
    stagedAtStart.push(
      existsSync(join(configDir, 'projects'))
        ? (readdirSync(join(configDir, 'projects'), { recursive: true }) as string[]).map(String)
        : [],
    );
    const slugDir = join(configDir, 'projects', options.cwd!.replace(/[^A-Za-z0-9]/g, '-'));
    async function* run(): AsyncGenerator<Msg, void> {
      if (opts.failFresh === true && options.resume === undefined) throw new Error('Claude Code process exited with code 1: fresh start failed');
      let id: string;
      let history = '';
      if (options.resume !== undefined) {
        const found = existsSync(join(configDir, 'projects'))
          ? readdirSync(join(configDir, 'projects'))
              .map((slug) => join(configDir, 'projects', slug, `${options.resume}.jsonl`))
              .find((f) => existsSync(f))
          : undefined;
        if (opts.refuseResume === true || found === undefined) {
          throw new Error(`Claude Code process exited with code 1: No conversation found with session ID: ${options.resume}`);
        }
        id = options.resume;
        history = readFileSync(found, 'utf-8');
        mkdirSync(slugDir, { recursive: true });
        if (found !== join(slugDir, `${id}.jsonl`)) writeFileSync(join(slugDir, `${id}.jsonl`), history);
      } else {
        id = randomUUID();
        mkdirSync(slugDir, { recursive: true });
      }
      if (opts.noInit !== true) yield { type: 'system', subtype: 'init', session_id: id, agents: [] };
      const transcript = join(slugDir, `${id}.jsonl`);
      appendFileSync(transcript, `${JSON.stringify({ role: 'user', text: prompt })}\n`);
      // The "model": asked to recall, it answers with the word from the earliest "remember" turn.
      const remembered = history
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as { role: string; text: string })
        .find((t) => t.role === 'user' && t.text.startsWith('remember '));
      const answer = prompt.startsWith('repeat') ? (remembered?.text.slice('remember '.length) ?? 'I do not know') : 'ok';
      appendFileSync(transcript, `${JSON.stringify({ role: 'assistant', text: answer })}\n`);
      const contextTokens = history.length;
      yield {
        type: 'assistant',
        session_id: id,
        parent_tool_use_id: null,
        message: {
          id: 'm1',
          content: [{ type: 'text', text: answer }],
          usage: { input_tokens: 3, cache_read_input_tokens: contextTokens, cache_creation_input_tokens: 7, output_tokens: 2 },
        },
      };
      if (opts.quotesRefusal === true) {
        yield {
          ...resultFor(id, answer), is_error: true, subtype: 'error_during_execution',
          result: 'The CLI said: No conversation found with session ID: abc',
        };
        throw new Error('Claude Code returned an error result: the agent failed');
      }
      if (opts.rateLimit === true) {
        yield {
          type: 'rate_limit_event',
          session_id: id,
          rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: 1790544600 },
        };
        yield { ...resultFor(id, answer), is_error: true, api_error_status: 429, result: 'session limit reached' };
        throw new Error('Claude Code returned an error result: session limit reached');
      }
      if (opts.dropTranscript === true) rmSync(transcript);
      yield resultFor(id, answer);
    }
    const gen = run();
    return {
      async *[Symbol.asyncIterator]() {
        for await (const m of gen) yield m as unknown as SDKMessage;
      },
    };
  };
  return { query, seen, configDirs, stagedAtStart };
}

function resultFor(sessionId: string, answer: string): Msg {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    result: answer,
    total_cost_usd: 0.001,
    modelUsage: { m: { inputTokens: 4, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 } },
    usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 7 },
    num_turns: 1,
    permission_denials: [],
  };
}

let scratch: string;
let projectRoot: string;
let storeDir: string;
let home: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'conduit-sdk-session-'));
  projectRoot = join(scratch, 'project');
  mkdirSync(projectRoot);
  storeDir = harnessSessionDir(join(scratch, 'harness-sessions'), 'orchestrator', 'wake', '["acme/repo","7"]');
  ensureHarnessSessionDir(storeDir, { flow: 'orchestrator', station: 'wake', key: '["acme/repo","7"]' });
  // An operator config dir full of things a keyed invocation must not load.
  home = join(scratch, 'home');
  const operator = join(home, '.claude');
  mkdirSync(join(operator, 'plugins', 'op-plugin'), { recursive: true });
  mkdirSync(join(operator, 'agents'), { recursive: true });
  writeFileSync(join(operator, '.credentials.json'), '{}');
  writeFileSync(join(operator, 'settings.json'), '{"hooks":{}}');
  writeFileSync(join(operator, 'CLAUDE.md'), 'operator instructions');
  writeFileSync(join(operator, 'agents', 'mine.md'), '---\nname: mine\n---\n');
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function adapterFor(query: AgentSdkQueryFn) {
  return createAgentSdkHarnessAdapter({
    projectRoot,
    envAllowlist: ['HOME'],
    command: '/bin/sh',
    sourceEnv: { HOME: home },
    containment,
    query,
  });
}

/** A session binding that records every id the adapter reports. */
function binding(resumeId?: string): { session: HarnessSessionBinding; reported: string[] } {
  const reported: string[] = [];
  return {
    session: { storeDir, ...(resumeId !== undefined ? { resumeId } : {}), onSessionId: (id) => reported.push(id) },
    reported,
  };
}

function call(prompt: string, session: HarnessSessionBinding, events?: HarnessEvent[]): HarnessInvocation {
  return {
    prompt,
    inputs: [],
    tools: [],
    timeoutMs: 10_000,
    gate: allowAll,
    session,
    ...(events !== undefined ? { onEvent: (e: HarnessEvent) => events.push(e) } : {}),
  };
}

function lastAnswer(events: HarnessEvent[]): string | undefined {
  const texts = events.filter((e): e is Extract<HarnessEvent, { type: 'text-delta' }> => e.type === 'text-delta');
  return texts.length > 0 ? texts[texts.length - 1]!.delta : undefined;
}

describe('agent-sdk keyed session: two invocations with one key (issue #180)', () => {
  it('resumes the first invocation\'s session in the second, which recalls a word from the first', async () => {
    const cli = fakeCli();
    const first = binding();
    await adapterFor(cli.query).invoke(call('remember zebra', first.session));
    expect(cli.seen[0]!.resume).toBeUndefined();
    expect(first.reported).toHaveLength(1);
    const id = first.reported[0]!;
    expect(storedSessionPresent(storeDir, id)).toBe(true);

    const events: HarnessEvent[] = [];
    const second = binding(id);
    await adapterFor(cli.query).invoke(call('repeat the word', second.session, events));
    expect(cli.seen[1]!.resume).toBe(id);
    expect(lastAnswer(events)).toBe('zebra');
    expect(second.reported).toEqual([id]);
    // Each invocation had its own config dir, and both are gone.
    expect(cli.configDirs[0]).not.toBe(cli.configDirs[1]);
    expect(cli.configDirs.every((d) => !existsSync(d))).toBe(true);
    expect(events.some((e) => e.type === 'lifecycle' && e.phase === 'session-lost')).toBe(false);
  });

  it('keeps only the stored session\'s files in the key\'s directory', async () => {
    const cli = fakeCli();
    const first = binding();
    await adapterFor(cli.query).invoke(call('remember zebra', first.session));
    // The complement, exactly: nothing else from the config dir (plugins, settings, credentials) is kept.
    expect(readdirSync(storeDir).sort()).toEqual(['key.json', 'session']);
    expect(readdirSync(join(storeDir, 'session')).sort()).toEqual(['baseline.json', 'projects']);
    const files = (readdirSync(join(storeDir, 'session', 'projects'), { recursive: true }) as string[]).map(String);
    expect(files).toHaveLength(2);
    expect(files.filter((f) => f.endsWith('.jsonl'))).toEqual([expect.stringContaining(`${first.reported[0]}.jsonl`)]);
  });
});

describe('agent-sdk keyed session: a session that cannot be resumed (issue #180)', () => {
  it('starts fresh, emits session-lost and succeeds when the stored transcript was deleted', async () => {
    const cli = fakeCli();
    const first = binding();
    await adapterFor(cli.query).invoke(call('remember zebra', first.session));
    const oldId = first.reported[0]!;
    rmSync(join(storeDir, 'session'), { recursive: true, force: true });

    const events: HarnessEvent[] = [];
    const second = binding(oldId);
    const out = await adapterFor(cli.query).invoke(call('repeat the word', second.session, events));
    expect('tokens' in out.usage).toBe(true);
    expect(cli.seen[1]!.resume).toBeUndefined();
    expect(events.filter((e) => e.type === 'lifecycle').map((e) => (e as { phase: string }).phase)).toEqual([
      'session-lost', 'start', 'end',
    ]);
    expect(lastAnswer(events)).toBe('I do not know');
    expect(second.reported).toHaveLength(1);
    expect(second.reported[0]).not.toBe(oldId);
    expect(storedSessionPresent(storeDir, second.reported[0]!)).toBe(true);
  });

  it('starts fresh, emits session-lost and succeeds when the stored session entry is a file, not a directory', async () => {
    // The presence lookup throws ENOTDIR on such a store. It must take the fresh-session path, not fail the call.
    const cli = fakeCli();
    const oldId = randomUUID();
    writeFileSync(join(storeDir, 'session'), 'not a directory');

    const events: HarnessEvent[] = [];
    const second = binding(oldId);
    const out = await adapterFor(cli.query).invoke(call('repeat the word', second.session, events));
    expect('tokens' in out.usage).toBe(true);
    expect(cli.seen[0]!.resume).toBeUndefined();
    expect(events.filter((e) => e.type === 'lifecycle').map((e) => (e as { phase: string }).phase)).toEqual([
      'session-lost', 'start', 'end',
    ]);
    expect(second.reported).toHaveLength(1);
    expect(storedSessionPresent(storeDir, second.reported[0]!)).toBe(true);
  });

  // chmod 0o000 does not stop root from reading a directory, so as root the copy would not fail.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  it.skipIf(isRoot)(
    'starts fresh with nothing partly staged when copying the stored session in fails',
    async () => {
      const cli = fakeCli();
      const first = binding();
      await adapterFor(cli.query).invoke(call('remember zebra', first.session));
      const oldId = first.reported[0]!;
      // An unreadable directory beside the transcript: the copy creates part of the tree, then throws on it.
      const projects = join(storeDir, 'session', 'projects');
      const slugName = readdirSync(projects)[0]!;
      const locked = join(projects, slugName, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'note.txt'), 'x');
      chmodSync(locked, 0o000);
      try {
        const events: HarnessEvent[] = [];
        const second = binding(oldId);
        const out = await adapterFor(cli.query).invoke(call('repeat the word', second.session, events));
        expect('tokens' in out.usage).toBe(true);
        expect(cli.seen[1]!.resume).toBeUndefined();
        // The CLI found an empty projects/ tree: no transcript or directory from the failed copy was left.
        expect(cli.stagedAtStart[1]).toEqual([]);
        expect(events.filter((e) => e.type === 'lifecycle').map((e) => (e as { phase: string }).phase)).toEqual([
          'session-lost', 'start', 'end',
        ]);
        expect(lastAnswer(events)).toBe('I do not know');
        expect(second.reported).toHaveLength(1);
        expect(second.reported[0]).not.toBe(oldId);
      } finally {
        // The next copy-back moves the old session aside, so the locked directory may now be under session.old-*.
        for (const entry of readdirSync(storeDir)) {
          const moved = join(storeDir, entry, 'projects', slugName, 'locked');
          if (existsSync(moved)) chmodSync(moved, 0o700);
        }
      }
    },
  );

  it('retries once in a fresh session when the CLI refuses the stored id, keeping the event numbering', async () => {
    const setup = fakeCli();
    const first = binding();
    await adapterFor(setup.query).invoke(call('remember zebra', first.session));
    const oldId = first.reported[0]!;

    const cli = fakeCli({ refuseResume: true });
    const events: HarnessEvent[] = [];
    const second = binding(oldId);
    // The refusing fake only refuses a resume; the retry carries none, so it succeeds.
    const out = await adapterFor(cli.query).invoke(call('repeat the word', second.session, events));
    expect('tokens' in out.usage).toBe(true);
    expect(cli.seen.map((o) => o.resume)).toEqual([oldId, undefined]);
    expect(events.filter((e) => e.type === 'lifecycle').map((e) => (e as { phase: string }).phase)).toEqual([
      'start', 'end', 'session-lost', 'start', 'end',
    ]);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    expect(second.reported).toHaveLength(1);
    expect(second.reported[0]).not.toBe(oldId);
    expect(storedSessionPresent(storeDir, second.reported[0]!)).toBe(true);
    expect(storedSessionPresent(storeDir, oldId)).toBe(false);
    expect(cli.configDirs.every((d) => !existsSync(d))).toBe(true);
  });
});

describe('agent-sdk keyed session: a retry that fails too (issue #180)', () => {
  it('stops after one fresh retry, surfaces its failure and keeps the stored session', async () => {
    const first = binding();
    await adapterFor(fakeCli().query).invoke(call('remember zebra', first.session));
    const oldId = first.reported[0]!;
    const cli = fakeCli({ refuseResume: true, failFresh: true });
    const events: HarnessEvent[] = [];
    const second = binding(oldId);
    const failure = await adapterFor(cli.query)
      .invoke(call('repeat the word', second.session, events))
      .then(() => undefined, (err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(cli.seen.map((o) => o.resume)).toEqual([oldId, undefined]);
    expect(second.reported).toEqual([]);
    // The session stored before is still there for the next call.
    expect(storedSessionPresent(storeDir, oldId)).toBe(true);
  });
});

describe('agent-sdk keyed session: the refusal phrase in the agent\'s own text (issue #180)', () => {
  it('does not retry in a fresh session when only the result text quotes the refusal', async () => {
    const first = binding();
    await adapterFor(fakeCli().query).invoke(call('remember zebra', first.session));
    const oldId = first.reported[0]!;
    const cli = fakeCli({ quotesRefusal: true });
    const events: HarnessEvent[] = [];
    const failure = await adapterFor(cli.query)
      .invoke(call('repeat the word', binding(oldId).session, events))
      .then(() => undefined, (err: unknown) => err);
    // The call failed, once, and was not started over.
    expect(failure).toBeInstanceOf(Error);
    expect(cli.seen).toHaveLength(1);
    expect(events.some((e) => e.type === 'lifecycle' && e.phase === 'session-lost')).toBe(false);
  });
});

describe('agent-sdk keyed session: a rate limit mid-call (issue #180)', () => {
  it('still stores the session and reports its id, so the re-invocation resumes it', async () => {
    const cli = fakeCli({ rateLimit: true });
    const first = binding();
    let code: string | undefined;
    try {
      await adapterFor(cli.query).invoke(call('remember zebra', first.session));
    } catch (err) {
      code = (err as { code?: string }).code;
    }
    expect(code).toBe('harness-rate-limited');
    expect(first.reported).toHaveLength(1);
    const id = first.reported[0]!;
    expect(storedSessionPresent(storeDir, id)).toBe(true);

    const after = fakeCli();
    const events: HarnessEvent[] = [];
    await adapterFor(after.query).invoke(call('repeat the word', binding(id).session, events));
    expect(after.seen[0]!.resume).toBe(id);
    expect(lastAnswer(events)).toBe('zebra');
  });
});

describe('agent-sdk keyed session: no system/init message (issue #180)', () => {
  it('adopts the session id from a later message, stores the session and reports the id', async () => {
    const cli = fakeCli({ noInit: true });
    const first = binding();
    await adapterFor(cli.query).invoke(call('remember zebra', first.session));
    expect(first.reported).toHaveLength(1);
    const id = first.reported[0]!;
    expect(storedSessionPresent(storeDir, id)).toBe(true);

    const after = fakeCli();
    const events: HarnessEvent[] = [];
    await adapterFor(after.query).invoke(call('repeat the word', binding(id).session, events));
    expect(after.seen[0]!.resume).toBe(id);
    expect(lastAnswer(events)).toBe('zebra');
  });
});

describe('agent-sdk keyed session: isolation (issue #180)', () => {
  it('runs in a run-scoped config dir holding only the credentials link and the staged session', async () => {
    const cli = fakeCli();
    const first = binding();
    await adapterFor(cli.query).invoke(call('remember zebra', first.session));
    const id = first.reported[0]!;

    let contents: string[] = [];
    const inspect: AgentSdkQueryFn = (params) => {
      const dir = params.options.env!.CLAUDE_CONFIG_DIR!;
      contents = (readdirSync(dir, { recursive: true }) as string[]).sort();
      return cli.query(params);
    };
    await adapterFor(inspect).invoke(call('repeat the word', binding(id).session));
    const opts = cli.seen[1]!;
    expect(opts.env!.CLAUDE_CONFIG_DIR).not.toBe(join(home, '.claude'));
    expect(opts.settingSources).toEqual([]);
    expect(opts.plugins).toBeUndefined();
    // No plugin, agent, settings or CLAUDE.md came across: the credentials link and the session, nothing else.
    expect(contents.filter((p) => !p.startsWith('projects'))).toEqual(['.credentials.json']);
    expect(contents.filter((p) => p.endsWith('.jsonl'))).toEqual([expect.stringContaining(`${id}.jsonl`)]);
  });

  it('builds the run-scoped dir for a keyed call even with isolateConfig off', async () => {
    const cli = fakeCli();
    const adapter = createAgentSdkHarnessAdapter({
      projectRoot, envAllowlist: ['HOME'], command: '/bin/sh', sourceEnv: { HOME: home }, containment, query: cli.query,
      isolateConfig: false,
    });
    await adapter.invoke(call('remember zebra', binding().session));
    expect(cli.configDirs[0]).not.toBe(join(home, '.claude'));
    expect(cli.configDirs[0]!.includes('conduit-claude-config-')).toBe(true);
  });
});

describe('agent-sdk usage events carry the last request\'s context size (issue #180)', () => {
  it('stamps the last main-thread request\'s input + cache reads + cache writes, ignoring subagent requests', async () => {
    const query: AgentSdkQueryFn = () => {
      async function* run(): AsyncGenerator<Msg, void> {
        yield { type: 'system', subtype: 'init', session_id: 's1' };
        yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'a', content: [], usage: { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 9 } } };
        yield { type: 'assistant', parent_tool_use_id: 'tu-sub', message: { id: 'b', content: [], usage: { input_tokens: 1, cache_read_input_tokens: 99999, cache_creation_input_tokens: 0 } } };
        yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'c', content: [], usage: { input_tokens: 2, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, output_tokens: 1 } } };
        yield resultFor('s1', 'ok');
      }
      const gen = run();
      return { async *[Symbol.asyncIterator]() { for await (const m of gen) yield m as unknown as SDKMessage; } };
    };
    const events: HarnessEvent[] = [];
    await createAgentSdkHarnessAdapter({ projectRoot, envAllowlist: [], command: '/bin/sh', sourceEnv: {}, containment, query }).invoke({
      prompt: 'p', inputs: [], tools: [], timeoutMs: 10_000, gate: allowAll, onEvent: (e) => events.push(e),
    });
    const usage = events.filter((e) => e.type === 'usage');
    expect(usage).toHaveLength(1);
    expect((usage[0] as { contextTokens?: number }).contextTokens).toBe(2 + 300 + 40);
  });
});

describe('agent-sdk keyed session: a session that could not be kept (issue #180)', () => {
  const phases = (events: HarnessEvent[]): string[] =>
    events.filter((e) => e.type === 'lifecycle').map((e) => (e as { phase: string }).phase);

  it('emits session-not-kept after end when the config dir holds no transcript for the id, and the call still succeeds', async () => {
    const setup = fakeCli();
    const first = binding();
    await adapterFor(setup.query).invoke(call('remember zebra', first.session));
    const keptId = first.reported[0]!;

    const events: HarnessEvent[] = [];
    const second = binding(keptId);
    const out = await adapterFor(fakeCli({ dropTranscript: true }).query).invoke(call('repeat the word', second.session, events));
    expect('tokens' in out.usage).toBe(true);
    expect(phases(events)).toEqual(['start', 'end', 'session-not-kept']);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    // No id is reported, and the store keeps the session from before.
    expect(second.reported).toEqual([]);
    expect(storedSessionPresent(storeDir, keptId)).toBe(true);
  });

  it('emits session-not-kept when copying the session out fails, and the call still succeeds', async () => {
    // A store path that is a file: every copy into it fails.
    const blocked = join(scratch, 'blocked-store');
    writeFileSync(blocked, 'not a directory');
    const events: HarnessEvent[] = [];
    const reported: string[] = [];
    const out = await adapterFor(fakeCli().query).invoke(
      call('remember zebra', { storeDir: blocked, onSessionId: (id) => reported.push(id) }, events),
    );
    expect('tokens' in out.usage).toBe(true);
    expect(phases(events)).toEqual(['start', 'end', 'session-not-kept']);
    expect(reported).toEqual([]);
  });

  it('keeps the call\'s outcome when the onSessionId callback throws', async () => {
    const out = await adapterFor(fakeCli().query).invoke(
      call('remember zebra', {
        storeDir,
        onSessionId: () => {
          throw new Error('callback failed');
        },
      }),
    );
    expect('tokens' in out.usage).toBe(true);
  });

  it('does not emit it when the session was kept', async () => {
    const events: HarnessEvent[] = [];
    await adapterFor(fakeCli().query).invoke(call('remember zebra', binding().session, events));
    expect(phases(events)).toEqual(['start', 'end']);
  });
});

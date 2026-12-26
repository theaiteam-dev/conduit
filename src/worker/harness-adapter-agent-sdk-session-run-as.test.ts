/**
 * Issue #182: keyed agent-sdk sessions under run_as, through the real adapter
 * and the real session helper (run-as-session-helper.ts, started by its own
 * bun process), with the run_as helper replaced by one that runs its argv as
 * the test's own user. That stands in for the switch only; every path, mode,
 * working directory and exit status is the production one. The real switch is
 * proven in the engine image (executor-harness-session-run-as.container.test.ts).
 *
 * `query()` is a fake CLI that keeps its transcript where Claude Code does and
 * reports the session's running totals on resume, as the real CLI does.
 *
 * Linux only (the helper needs /proc/self/fd, the parent's mode needs libc
 * fchmod); skipped elsewhere with the reason.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createAgentSdkHarnessAdapter, type AgentSdkQueryFn } from './harness-adapter-agent-sdk';
import type { HarnessInvocation, HarnessSessionBinding, KnownUsage } from './harness-adapter';
import type { HarnessEvent } from './harness-events';
import {
  ensureHarnessSessionDir, ensureRunAsSessionSlot, harnessSessionDir, persistRunAsSession, persistSession, runAsSessionParent,
  runAsSessionSlot, stageRunAsSession, storedSessionPresent,
} from './harness-session-store';
import { setRunAsHelperForTesting, type RunAsHelper, type RunAsSpec } from './run-as';

const unavailable = process.platform !== 'linux' ? `run_as sessions need Linux, and this is ${process.platform}` : undefined;
if (unavailable !== undefined) process.stderr.write(`harness-adapter-agent-sdk-session-run-as.test.ts: skipping: ${unavailable}\n`);
const isRoot = (process.getuid?.() ?? 0) === 0;
const itNotRoot = isRoot ? it.skip : it;
const describeLinux = unavailable === undefined ? describe : describe.skip;

const containment = { mechanism: 'process-group', reason: 'unit test' } as const;
const allowAll = () => ({ decision: 'allow' as const });
type Msg = Record<string, unknown>;

/** What a command asks of the session helper, or undefined for another command. */
function sessionHelperOp(argv: readonly string[]): string | undefined {
  const script = argv.findIndex((arg) => arg.endsWith('run-as-session-helper.ts'));
  return script < 0 ? undefined : argv[script + 1];
}

/** The run_as helper, as the test's own user: same argv, working directory, env and input. Records each argv. */
function helperAsMe(log: string[][], fail?: (argv: readonly string[]) => boolean): RunAsHelper {
  return (_spec, argv, input, options) => {
    log.push([...argv]);
    if (fail?.(argv) === true) return { status: 1, stderr: 'injected helper failure', stdout: '' };
    const r = spawnSync(argv[0]!, argv.slice(1), {
      cwd: options?.cwd ?? '/',
      env: { ...options?.env, PATH: '/usr/bin:/bin', HOME: tmpdir() },
      ...(input !== undefined ? { input } : {}),
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    return { status: r.status, stdout: r.stdout?.toString() ?? '', stderr: r.stderr?.toString().trim() ?? '' };
  };
}

/**
 * The fake CLI. "remember <word>" is answered "ok"; "repeat" with the word from
 * the resumed transcript, or "unknown". Each call makes one request of 100
 * input tokens, and the result reports the session's running totals, kept in
 * `<id>/totals.json` beside the transcript.
 */
function fakeCli(): { query: AgentSdkQueryFn; seen: Options[]; stagedAtStart: string[][]; answers: string[] } {
  const seen: Options[] = [];
  const stagedAtStart: string[][] = [];
  const answers: string[] = [];
  const query: AgentSdkQueryFn = ({ prompt, options }) => {
    seen.push(options);
    const configDir = options.env!.CLAUDE_CONFIG_DIR!;
    const projects = join(configDir, 'projects');
    stagedAtStart.push(existsSync(projects) ? (readdirSync(projects, { recursive: true }) as string[]).map(String).sort() : []);
    const slugDir = join(projects, options.cwd!.replace(/[^A-Za-z0-9]/g, '-'));
    async function* run(): AsyncGenerator<Msg, void> {
      let history = '';
      let id: string;
      if (options.resume !== undefined) {
        const file = existsSync(join(slugDir, `${options.resume}.jsonl`)) ? join(slugDir, `${options.resume}.jsonl`) : undefined;
        if (file === undefined) throw new Error(`Claude Code process exited with code 1: No conversation found with session ID: ${options.resume}`);
        id = options.resume;
        history = readFileSync(file, 'utf-8');
      } else {
        id = randomUUID();
      }
      mkdirSync(join(slugDir, id), { recursive: true });
      yield { type: 'system', subtype: 'init', session_id: id, agents: [] };
      appendFileSync(join(slugDir, `${id}.jsonl`), `${JSON.stringify({ role: 'user', text: prompt })}\n`);
      const remembered = /remember (\w+)/.exec(history)?.[1];
      const answer = prompt.startsWith('repeat') ? (remembered ?? 'unknown') : 'ok';
      answers.push(answer);
      const totalsFile = join(slugDir, id, 'totals.json');
      const total = (existsSync(totalsFile) ? (JSON.parse(readFileSync(totalsFile, 'utf-8')) as { input: number }).input : 0) + 100;
      writeFileSync(totalsFile, JSON.stringify({ input: total }));
      yield {
        type: 'assistant', session_id: id, parent_tool_use_id: null,
        message: { id: `m${seen.length}`, content: [{ type: 'text', text: answer }], usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      };
      yield {
        type: 'result', subtype: 'success', is_error: false, session_id: id, result: answer, num_turns: 1, permission_denials: [],
        total_cost_usd: total / 1_000_000,
        usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: { m: { inputTokens: total, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: total / 1_000_000 } },
      };
    }
    const gen = run();
    return { async *[Symbol.asyncIterator]() { for await (const m of gen) yield m as unknown as SDKMessage; } };
  };
  return { query, seen, stagedAtStart, answers };
}

let scratch: string;
let projectRoot: string;
let storeDir: string;
let spec: RunAsSpec;
let helperCalls: string[][];

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'conduit-sdk-session-run-as-'));
  projectRoot = join(scratch, 'project');
  mkdirSync(projectRoot);
  storeDir = harnessSessionDir(join(scratch, 'harness-sessions'), 'orchestrator', 'wake', '["acme/repo","7"]');
  ensureHarnessSessionDir(storeDir, { flow: 'orchestrator', station: 'wake', key: '["acme/repo","7"]' });
  spec = {
    user: { name: 'login', uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1, home: tmpdir() },
    setpriv: '/bin/false',
  };
  helperCalls = [];
  setRunAsHelperForTesting(helperAsMe(helperCalls));
});

afterEach(() => {
  setRunAsHelperForTesting();
  rmSync(scratch, { recursive: true, force: true });
});

function adapterFor(query: AgentSdkQueryFn) {
  return createAgentSdkHarnessAdapter({
    projectRoot,
    envAllowlist: ['ANTHROPIC_API_KEY'],
    command: '/bin/sh',
    sourceEnv: { ANTHROPIC_API_KEY: 'sk-test' },
    containment,
    query,
  });
}

function binding(resumeId?: string): { session: HarnessSessionBinding; reported: string[] } {
  const reported: string[] = [];
  return { session: { storeDir, ...(resumeId !== undefined ? { resumeId } : {}), onSessionId: (id) => reported.push(id) }, reported };
}

function call(prompt: string, session: HarnessSessionBinding, events: HarnessEvent[], runAs: RunAsSpec | null = spec): HarnessInvocation {
  return {
    prompt, inputs: [], tools: [], timeoutMs: 10_000, gate: allowAll, session, onEvent: (e) => events.push(e),
    ...(runAs !== null ? { runAs } : {}),
  };
}

const phases = (events: HarnessEvent[]): string[] =>
  events.filter((e): e is Extract<HarnessEvent, { type: 'lifecycle' }> => e.type === 'lifecycle').map((e) => e.phase);

describeLinux(`issue #182: keyed agent-sdk sessions under run_as${unavailable !== undefined ? ` (${unavailable})` : ''}`, () => {
  it('resumes across two calls through the login\'s directory, and the kernel keeps no copy and no transcript of its own', async () => {
    ensureRunAsSessionSlot(storeDir, spec);
    const cli = fakeCli();
    const adapter = adapterFor(cli.query);

    const first = binding();
    const events1: HarnessEvent[] = [];
    await adapter.invoke(call('remember zebra', first.session, events1));
    const id = first.reported[0]!;
    expect(id).toBeDefined();
    expect(phases(events1)).not.toContain('session-not-kept');
    // The transcript is in the login's directory, not where the kernel keeps sessions without run_as.
    const slot = runAsSessionSlot(storeDir, spec.user.uid);
    expect(storedSessionPresent(slot, id)).toBe(true);
    expect(existsSync(join(storeDir, 'session'))).toBe(false);
    expect(statSync(slot).mode & 0o777).toBe(0o700);
    expect(statSync(runAsSessionParent(storeDir)).mode & 0o7777).toBe(0o710);

    const second = binding(id);
    const events2: HarnessEvent[] = [];
    await adapter.invoke(call('repeat the word', second.session, events2));
    expect(cli.seen[1]!.resume).toBe(id);
    expect(cli.answers[1]).toBe('zebra');
    expect(phases(events2)).not.toContain('session-lost');
    // Both copies went through the session helper, in the kernel's run-as/ directory.
    const helperOps = helperCalls.map(sessionHelperOp).filter((op) => op !== undefined);
    expect(helperOps).toEqual(['persist', 'stage', 'persist']);
  });

  it('bills a resumed call only what it added, from a baseline the kernel keeps in its own directory', async () => {
    ensureRunAsSessionSlot(storeDir, spec);
    const cli = fakeCli();
    const adapter = adapterFor(cli.query);
    const first = binding();
    const r1 = await adapter.invoke(call('remember zebra', first.session, []));
    expect((r1.usage as KnownUsage).tokens).toBe(100);
    const baseline = join(storeDir, 'run-as-baseline.json');
    expect(lstatSync(baseline).isFile()).toBe(true);
    expect(statSync(baseline).uid).toBe(process.getuid?.() ?? -1);
    expect(statSync(baseline).mode & 0o777).toBe(0o600);
    // Nothing of the billing record is in the login's directory.
    expect((readdirSync(runAsSessionSlot(storeDir, spec.user.uid), { recursive: true }) as string[]).some((e) => String(e).includes('baseline'))).toBe(false);

    const second = binding(first.reported[0]!);
    const events: HarnessEvent[] = [];
    const r2 = await adapter.invoke(call('repeat the word', second.session, events));
    // The CLI reported 200 (the session's total); the call added 100.
    expect((r2.usage as KnownUsage).tokens).toBe(100);
    expect(phases(events)).not.toContain('session-baseline-missing');
  });

  it('starts fresh with session-lost when the login\'s directory holds no transcript for the stored id', async () => {
    ensureRunAsSessionSlot(storeDir, spec);
    const cli = fakeCli();
    const events: HarnessEvent[] = [];
    const b = binding(randomUUID());
    await adapterFor(cli.query).invoke(call('repeat the word', b.session, events));
    expect(cli.seen[0]!.resume).toBeUndefined();
    expect(cli.answers[0]).toBe('unknown');
    expect(phases(events)).toContain('session-lost');
  });

  // Root reads a mode-000 directory, so the stage would not fail: skipped there, with the runner and the image not being root.
  itNotRoot('starts fresh with session-lost, with nothing half-staged, when the stage fails partway', async () => {
    ensureRunAsSessionSlot(storeDir, spec);
    const cli = fakeCli();
    const adapter = adapterFor(cli.query);
    const first = binding();
    await adapter.invoke(call('remember zebra', first.session, []));
    const id = first.reported[0]!;
    // A directory the copy cannot read, after the transcript: the stage fails partway.
    const slug = readdirSync(join(runAsSessionSlot(storeDir, spec.user.uid), 'session', 'projects'))[0]!;
    const sub = join(runAsSessionSlot(storeDir, spec.user.uid), 'session', 'projects', slug, id, 'unreadable');
    mkdirSync(sub);
    writeFileSync(join(sub, 'f'), 'x');
    chmodSync(sub, 0o000);
    try {
      const events: HarnessEvent[] = [];
      await adapter.invoke(call('repeat the word', binding(id).session, events));
      expect(cli.seen[1]!.resume).toBeUndefined();
      expect(cli.stagedAtStart[1]).toEqual([]);
      expect(phases(events)).toContain('session-lost');
      expect(cli.answers[1]).toBe('unknown');
    } finally {
      // The fresh session's keep moved the old one, unreadable directory included, aside: open every directory again.
      spawnSync('find', [scratch, '-type', 'd', '-exec', 'chmod', '700', '{}', '+']);
    }
  });

  it('journals session-not-kept and removes the baseline when the keep fails, so the next resumed call is billed its own requests', async () => {
    ensureRunAsSessionSlot(storeDir, spec);
    const cli = fakeCli();
    const adapter = adapterFor(cli.query);
    const first = binding();
    await adapter.invoke(call('remember zebra', first.session, []));
    const id = first.reported[0]!;
    expect(existsSync(join(storeDir, 'run-as-baseline.json'))).toBe(true);

    setRunAsHelperForTesting(helperAsMe(helperCalls, (argv) => sessionHelperOp(argv) === 'persist'));
    const second = binding(id);
    const events: HarnessEvent[] = [];
    await adapter.invoke(call('repeat the word', second.session, events));
    expect(phases(events)).toContain('session-not-kept');
    expect(second.reported).toEqual([]);
    // Whether the helper installed the new session is unknown, so no baseline is left to describe it.
    expect(existsSync(join(storeDir, 'run-as-baseline.json'))).toBe(false);
    expect(readdirSync(storeDir).filter((n) => n.startsWith('run-as-baseline.json.new-'))).toEqual([]);
    // The stored transcript is the first call's, unchanged.
    const slot = runAsSessionSlot(storeDir, spec.user.uid);
    const slug = readdirSync(join(slot, 'session', 'projects'))[0]!;
    expect(readFileSync(join(slot, 'session', 'projects', slug, `${id}.jsonl`), 'utf8')).not.toContain('repeat');

    // The next resumed call journals the missing baseline and is billed its own requests.
    setRunAsHelperForTesting(helperAsMe(helperCalls));
    const third = binding(id);
    const thirdEvents: HarnessEvent[] = [];
    const r3 = await adapter.invoke(call('repeat the word', third.session, thirdEvents));
    expect(phases(thirdEvents)).toContain('session-baseline-missing');
    expect((r3.usage as KnownUsage).tokens).toBe(100);
  });

  describe('sessions kept in one mode and resumed in the other', () => {
    it('a session the kernel kept without run_as is not resumed under run_as: fresh, with session-lost', async () => {
      const cli = fakeCli();
      const adapter = adapterFor(cli.query);
      const first = binding();
      await adapter.invoke(call('remember zebra', first.session, [], null));
      const id = first.reported[0]!;
      expect(storedSessionPresent(storeDir, id)).toBe(true);

      ensureRunAsSessionSlot(storeDir, spec);
      const events: HarnessEvent[] = [];
      const second = binding(id);
      await adapter.invoke(call('repeat the word', second.session, events));
      expect(cli.seen[1]!.resume).toBeUndefined();
      expect(cli.answers[1]).toBe('unknown');
      expect(phases(events)).toContain('session-lost');
      // The new session is kept in the login's directory and reported.
      expect(storedSessionPresent(runAsSessionSlot(storeDir, spec.user.uid), second.reported[0]!)).toBe(true);
    });

    it('a session kept under run_as is not resumed without it: fresh, with session-lost, and no throw', async () => {
      ensureRunAsSessionSlot(storeDir, spec);
      const cli = fakeCli();
      const adapter = adapterFor(cli.query);
      const first = binding();
      await adapter.invoke(call('remember zebra', first.session, []));
      const events: HarnessEvent[] = [];
      const second = binding(first.reported[0]!);
      await adapter.invoke(call('repeat the word', second.session, events, null));
      expect(cli.seen[1]!.resume).toBeUndefined();
      expect(phases(events)).toContain('session-lost');
      expect(storedSessionPresent(storeDir, second.reported[0]!)).toBe(true);
    });

    it('a kernel-kept session from before stays the kernel\'s: persistSession still writes only there', () => {
      // Guards the no-run_as path: its store layout is unchanged by the run_as directory beside it.
      ensureRunAsSessionSlot(storeDir, spec);
      const config = join(scratch, 'config');
      const id = randomUUID();
      mkdirSync(join(config, 'projects', 'p'), { recursive: true });
      writeFileSync(join(config, 'projects', 'p', `${id}.jsonl`), 'x\n');
      expect(persistSession(config, storeDir, id)).toBe(true);
      expect(readdirSync(storeDir).sort()).toEqual(['key.json', 'run-as', 'session']);
    });
  });
});

describeLinux('the run_as store functions (issue #182)', () => {
  const SID = '0b6f2a4e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
  let config: string;
  beforeEach(() => {
    config = join(scratch, 'config');
    mkdirSync(join(config, 'projects', '-work'), { recursive: true, mode: 0o700 });
    writeFileSync(join(config, 'projects', '-work', `${SID}.jsonl`), '{"role":"user"}\n');
    ensureRunAsSessionSlot(storeDir, spec);
  });

  /** The helper as the test's own user, then `after()` runs once the copy is in place. */
  function helperThen(after: () => void): RunAsHelper {
    const real = helperAsMe(helperCalls);
    return (s, argv, input, options) => {
      const r = real(s, argv, input, options);
      if (sessionHelperOp(argv) === 'persist') after();
      return r;
    };
  }
  const baselinePath = () => join(storeDir, 'run-as-baseline.json');
  const pendingFiles = () => readdirSync(storeDir).filter((n) => n.startsWith('run-as-baseline.json.new-'));

  it('refuses a session id that names a path, with no helper started', () => {
    helperCalls.length = 0; // the slot's own set-up started helpers
    for (const bad of ['../x', 'a/b', '..', '']) {
      expect(stageRunAsSession(storeDir, spec, bad, config)).toBe('absent');
      expect(persistRunAsSession(config, storeDir, spec, bad, '{}')).toBe(false);
    }
    expect(helperCalls).toEqual([]);
  });

  it('removes the baseline and the pending file, and throws, when the helper dies or cannot be started', () => {
    for (const helper of [
      (): ReturnType<RunAsHelper> => ({ status: null, stdout: '', stderr: 'killed' }),
      (): ReturnType<RunAsHelper> => { throw new Error('spawn failed'); },
    ]) {
      writeFileSync(baselinePath(), 'old baseline', { mode: 0o600 });
      setRunAsHelperForTesting(helper);
      expect(() => persistRunAsSession(config, storeDir, spec, SID, 'new baseline')).toThrow();
      expect(existsSync(baselinePath())).toBe(false);
      expect(pendingFiles()).toEqual([]);
    }
  });

  it('keeps the baseline when the helper reports no session', () => {
    writeFileSync(baselinePath(), 'old baseline', { mode: 0o600 });
    setRunAsHelperForTesting(() => ({ status: 3, stdout: '', stderr: '' }));
    expect(persistRunAsSession(config, storeDir, spec, SID, 'new baseline')).toBe(false);
    expect(readFileSync(baselinePath(), 'utf8')).toBe('old baseline');
    expect(pendingFiles()).toEqual([]);
  });

  it('removes the old baseline, and throws, when the new one cannot be moved into place after the copy', () => {
    writeFileSync(baselinePath(), 'old baseline', { mode: 0o600 });
    setRunAsHelperForTesting(helperThen(() => { for (const n of pendingFiles()) rmSync(join(storeDir, n)); }));
    expect(() => persistRunAsSession(config, storeDir, spec, SID, 'new baseline')).toThrow();
    expect(existsSync(baselinePath())).toBe(false);
    expect(pendingFiles()).toEqual([]);
  });

  it('says so when the old baseline cannot be removed either, instead of dropping the first failure', () => {
    setRunAsHelperForTesting(helperThen(() => {
      // A non-empty directory in the baseline's place: the rename fails and so does removing a file.
      mkdirSync(baselinePath());
      writeFileSync(join(baselinePath(), 'x'), 'x');
    }));
    expect(() => persistRunAsSession(config, storeDir, spec, SID, 'new baseline')).toThrow('old baseline could not be removed');
  });
});

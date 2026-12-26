/**
 * Billing a resumed agent-sdk session (issue #180).
 *
 * The real CLI reports `modelUsage` and `total_cost_usd` as the session's
 * running totals and restores them on `--resume`, earlier invocations
 * included. The fake CLI here does the same: it keeps the session's totals in
 * `<id>/totals.json` beside the transcript (so they travel with the stored
 * session), adds each call's requests to them, and reports the sum. A call can
 * also bill a side-task model that only `modelUsage` shows, or end without a
 * result message after spending (the totals still grow, as the CLI's do).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createAgentSdkHarnessAdapter, type AgentSdkQueryFn } from './harness-adapter-agent-sdk';
import type { HarnessInvocation, HarnessResult, HarnessSessionBinding, KnownUsage } from './harness-adapter';
import type { HarnessEvent } from './harness-events';
import { ensureHarnessSessionDir, harnessSessionDir } from './harness-session-store';

type Msg = Record<string, unknown>;
type Tokens = { input: number; output: number; read: number; create: number };

/** One API request the fake's "model" makes, with a dollar price per token. */
interface Request {
  model: string;
  tokens: Tokens;
}

interface FakeCall {
  requests: Request[];
  /** A side-task request on another model, reported only in `modelUsage` (as Claude Code's are). */
  side?: Request;
  /** End without a result message, after spending (the session's totals still grow). */
  noResult?: boolean;
  /** Report the result without a `modelUsage` object. */
  noModelUsage?: boolean;
  /** Report the result with no cost, in total or per model (issue #235). */
  noCost?: boolean;
}

const PRICE = 0.000001;
const sum = (t: Tokens): number => t.input + t.output + t.read + t.create;

function fakeCli(calls: FakeCall[]): { query: AgentSdkQueryFn; seen: Options[]; configFiles: string[][] } {
  const seen: Options[] = [];
  const configFiles: string[][] = [];
  const query: AgentSdkQueryFn = ({ prompt, options }) => {
    const index = seen.length;
    seen.push(options);
    const spec = calls[index]!;
    const configDir = options.env!.CLAUDE_CONFIG_DIR!;
    const slugDir = join(configDir, 'projects', options.cwd!.replace(/[^A-Za-z0-9]/g, '-'));
    configFiles.push((readdirSync(configDir, { recursive: true }) as string[]).map(String));
    async function* run(): AsyncGenerator<Msg, void> {
      const id = options.resume ?? randomUUID();
      mkdirSync(join(slugDir, id), { recursive: true });
      appendFileSync(join(slugDir, `${id}.jsonl`), `${JSON.stringify({ role: 'user', text: prompt })}\n`);
      const totalsFile = join(slugDir, id, 'totals.json');
      const totals: Record<string, Tokens> = existsSync(totalsFile) ? JSON.parse(readFileSync(totalsFile, 'utf-8')) : {};
      const add = (r: Request): void => {
        const t = (totals[r.model] ??= { input: 0, output: 0, read: 0, create: 0 });
        t.input += r.tokens.input;
        t.output += r.tokens.output;
        t.read += r.tokens.read;
        t.create += r.tokens.create;
      };
      yield { type: 'system', subtype: 'init', session_id: id, agents: [] };
      for (const [i, r] of spec.requests.entries()) {
        add(r);
        const usage = {
          input_tokens: r.tokens.input, output_tokens: r.tokens.output,
          cache_read_input_tokens: r.tokens.read, cache_creation_input_tokens: r.tokens.create,
        };
        const message = { id: `msg-${index}-${i}`, model: r.model, content: [{ type: 'text', text: 'ok' }], usage };
        // The SDK repeats a request's usage on every message of that request.
        yield { type: 'assistant', session_id: id, parent_tool_use_id: null, message };
        yield { type: 'assistant', session_id: id, parent_tool_use_id: null, message };
      }
      if (spec.side !== undefined) add(spec.side);
      writeFileSync(totalsFile, JSON.stringify(totals));
      if (spec.noResult === true) throw new Error('Claude Code process exited with code 143');
      const modelUsage: Record<string, Msg> = {};
      let cost = 0;
      for (const [model, t] of Object.entries(totals)) {
        modelUsage[model] = {
          inputTokens: t.input, outputTokens: t.output, cacheReadInputTokens: t.read, cacheCreationInputTokens: t.create,
          ...(spec.noCost === true ? {} : { costUSD: sum(t) * PRICE }), contextWindow: 200000,
        };
        cost += sum(t) * PRICE;
      }
      const last = spec.requests[spec.requests.length - 1]!.tokens;
      yield {
        type: 'result', subtype: 'success', is_error: false, session_id: id, result: 'ok', num_turns: 1,
        permission_denials: [], ...(spec.noCost === true ? {} : { total_cost_usd: cost }), ...(spec.noModelUsage === true ? {} : { modelUsage }),
        usage: { input_tokens: last.input, output_tokens: last.output, cache_read_input_tokens: last.read, cache_creation_input_tokens: last.create },
      };
    }
    const gen = run();
    return { async *[Symbol.asyncIterator]() { for await (const m of gen) yield m as unknown as SDKMessage; } };
  };
  return { query, seen, configFiles };
}

let scratch: string;
let projectRoot: string;
let storeDir: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'conduit-sdk-billing-'));
  projectRoot = join(scratch, 'project');
  mkdirSync(projectRoot);
  storeDir = harnessSessionDir(join(scratch, 'harness-sessions'), 'f', 's', '["k"]');
  ensureHarnessSessionDir(storeDir, { flow: 'f', station: 's', key: '["k"]' });
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Invoke with a session binding; resolves to the usage, from the result or the throw. */
async function invoke(
  cli: ReturnType<typeof fakeCli>,
  resumeId: string | undefined,
): Promise<{ usage: KnownUsage | undefined; events: HarnessEvent[]; reported: string[]; threw: boolean }> {
  const events: HarnessEvent[] = [];
  const reported: string[] = [];
  const session: HarnessSessionBinding = {
    storeDir, ...(resumeId !== undefined ? { resumeId } : {}), onSessionId: (id) => reported.push(id),
  };
  const call: HarnessInvocation = {
    prompt: 'go', inputs: [], tools: [], timeoutMs: 10_000, gate: () => ({ decision: 'allow' as const }), session,
    onEvent: (e) => events.push(e),
  };
  const adapter = createAgentSdkHarnessAdapter({
    projectRoot, envAllowlist: ['ANTHROPIC_API_KEY'], command: '/bin/sh', sourceEnv: { ANTHROPIC_API_KEY: 'sk-test' },
    containment: { mechanism: 'process-group', reason: 'unit test' }, query: cli.query,
  });
  try {
    const out: HarnessResult = await adapter.invoke(call);
    return { usage: 'tokens' in out.usage ? (out.usage as KnownUsage) : undefined, events, reported, threw: false };
  } catch (err) {
    return { usage: (err as { usage?: KnownUsage }).usage, events, reported, threw: true };
  }
}

const usageEvents = (events: HarnessEvent[]) =>
  events.filter((e): e is Extract<HarnessEvent, { type: 'usage' }> => e.type === 'usage');
const phases = (events: HarnessEvent[]): string[] =>
  events.filter((e) => e.type === 'lifecycle').map((e) => (e as { phase: string }).phase);

const H = 'claude-haiku';
const req = (input: number, output: number, read = 0, create = 0, model = H): Request => ({
  model, tokens: { input, output, read, create },
});

describe('a resumed session is billed for what the call added (issue #180)', () => {
  it('bills the second call its own share, in the returned usage and the journaled usage event', async () => {
    const cli = fakeCli([
      { requests: [req(100, 10, 0, 500)] },
      { requests: [req(5, 20, 500, 40), req(6, 30, 540, 50)] },
      { requests: [req(1, 1)] },
    ]);
    const first = await invoke(cli, undefined);
    expect(first.usage!.tokens).toBe(610);
    const id = first.reported[0]!;

    const second = await invoke(cli, id);
    expect(cli.seen[1]!.resume).toBe(id);
    // Its own requests: 11 in, 50 out, 1040 read, 90 created = 1191, not the session's 1801.
    expect(second.usage!.tokens).toBe(1191);
    expect(second.usage!.breakdown).toEqual({
      inputTokens: 11, outputTokens: 50, cacheReadInputTokens: 1040, cacheCreationInputTokens: 90,
    });
    expect(second.usage!.cost).toBeCloseTo(1191 * PRICE, 12);
    const ev = usageEvents(second.events);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.tokens).toBe(1191);
    expect(ev[0]!.costUsd).toBeCloseTo(1191 * PRICE, 12);
    expect(phases(second.events)).toEqual(['start', 'end']);

    // A third call, on the same CLI whose session totals keep growing, is billed against the second's totals.
    const third = await invoke(cli, id);
    expect(cli.seen[2]!.resume).toBe(id);
    expect(third.usage!.tokens).toBe(2);
  });

  it('bills in full a model entry that appears only in the resumed call', async () => {
    const cli = fakeCli([
      { requests: [req(100, 10)] },
      { requests: [req(5, 5)], side: req(300, 7, 0, 0, 'claude-side') },
    ]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    const second = await invoke(cli, id);
    expect(second.usage!.tokens).toBe(10 + 307);
    expect(second.usage!.breakdown!.inputTokens).toBe(305);
  });

  it('bills a fresh session from zero, and the fresh session after a lost one from zero too', async () => {
    const cli = fakeCli([{ requests: [req(100, 10)] }, { requests: [req(7, 3)] }]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    rmSync(join(storeDir, 'session'), { recursive: true, force: true });
    const second = await invoke(cli, id);
    expect(phases(second.events)).toEqual(['session-lost', 'start', 'end']);
    expect(cli.seen[1]!.resume).toBeUndefined();
    expect(second.usage!.tokens).toBe(10);
  });

  it('keeps the baseline across a call that ended without a result, so the next call bills the interrupted spend', async () => {
    const cli = fakeCli([
      { requests: [req(100, 10)] },
      { requests: [req(40, 4)], noResult: true },
      { requests: [req(2, 1)] },
    ]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    const interrupted = await invoke(cli, id);
    expect(interrupted.threw).toBe(true);
    // The interrupted call reported nothing, so it billed nothing; its session was still kept.
    expect(interrupted.usage).toBeUndefined();
    expect(interrupted.reported).toEqual([id]);
    const third = await invoke(cli, id);
    expect(third.usage!.tokens).toBe(44 + 3);
  });

  it('stores no baseline from a result without modelUsage, so the next call bills its own requests and says so', async () => {
    const cli = fakeCli([{ requests: [req(100, 10)], noModelUsage: true }, { requests: [req(5, 5)] }]);
    const first = await invoke(cli, undefined);
    const id = first.reported[0]!;
    const second = await invoke(cli, id);
    // A zero or cost-only baseline would bill the first call's spend again; with none, the call's own requests
    // are billed (10 tokens), not the session's 120.
    expect(phases(second.events)).toEqual(['session-baseline-missing', 'start', 'end']);
    expect(second.usage!.tokens).toBe(10);
  });

  it('a call that reported no cost still sets the token baseline, and the next cost is unknown (issue #235)', async () => {
    const cli = fakeCli([
      { requests: [req(100, 10)], noCost: true },
      { requests: [req(5, 5)], side: req(300, 7, 0, 0, 'claude-side') },
      { requests: [req(2, 1)] },
      { requests: [req(3, 1)], noCost: true },
    ]);
    const first = await invoke(cli, undefined);
    expect(first.usage).toMatchObject({ tokens: 110, cost: null });
    const id = first.reported[0]!;
    // The side model's tokens are only in modelUsage, so the call was billed by difference.
    const second = await invoke(cli, id);
    expect(phases(second.events)).toEqual(['start', 'end']);
    expect(second.usage).toMatchObject({ tokens: 317, cost: null });
    // The second result reported a cost, so the third call's is known again.
    const third = await invoke(cli, id);
    expect(third.usage!.tokens).toBe(3);
    expect(third.usage!.cost).toBeCloseTo(3 * PRICE, 12);
    const fourth = await invoke(cli, id);
    expect(phases(fourth.events)).toEqual(['start', 'end']);
    expect(fourth.usage).toMatchObject({ tokens: 4, cost: null });
  });

  it('bills a resumed call its own requests, deduplicated, when the baseline is missing, and says so', async () => {
    const cli = fakeCli([
      { requests: [req(100, 10)] },
      { requests: [req(5, 20, 500, 40), req(6, 30, 540, 50)], side: req(300, 0, 0, 0, 'claude-side') },
    ]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    rmSync(join(storeDir, 'session', 'baseline.json'));
    const second = await invoke(cli, id);
    expect(phases(second.events)).toEqual(['session-baseline-missing', 'start', 'end']);
    // Each request counted once although every message repeated its usage; the side model is not in the stream.
    expect(second.usage!.tokens).toBe(1191);
    // Cost: the reported total scaled by the call's share of the reported tokens.
    const reportedTokens = 110 + 1191 + 300;
    expect(second.usage!.cost).toBeCloseTo(reportedTokens * PRICE * (1191 / reportedTokens), 12);
    // The call's result set a new baseline, so the next call is billed by difference again.
    const third = await invoke(fakeCli([{ requests: [req(1, 1)] }]), id);
    expect(phases(third.events)).toEqual(['start', 'end']);
    expect(third.usage!.tokens).toBe(2);
  });

  it('treats a malformed, negative, foreign or linked baseline as missing', async () => {
    const cases: Array<(file: string, id: string) => void> = [
      (f) => writeFileSync(f, 'not json'),
      (f, id) => writeFileSync(f, JSON.stringify({ sessionId: id, totalCostUsd: -1, modelUsage: {} })),
      (f, id) => writeFileSync(f, JSON.stringify({ sessionId: id, totalCostUsd: 0, modelUsage: { m: { inputTokens: 'x' } } })),
      (f) => writeFileSync(f, JSON.stringify({ sessionId: 'another', totalCostUsd: 0, modelUsage: {} })),
      (f, id) => {
        const real = join(scratch, `real-${randomUUID()}.json`);
        writeFileSync(real, JSON.stringify({ sessionId: id, totalCostUsd: 0, modelUsage: {} }));
        symlinkSync(real, f);
      },
    ];
    for (const plant of cases) {
      const cli = fakeCli([{ requests: [req(100, 10)] }, { requests: [req(1, 1)] }]);
      const id = (await invoke(cli, undefined)).reported[0]!;
      const file = join(storeDir, 'session', 'baseline.json');
      rmSync(file);
      plant(file, id);
      const second = await invoke(cli, id);
      expect(phases(second.events)[0]).toBe('session-baseline-missing');
      expect(second.usage!.tokens).toBe(2);
      rmSync(join(storeDir, 'session'), { recursive: true, force: true });
    }
  });

  it('stores the baseline owner-only, beside the transcript and never in the child\'s config dir', async () => {
    const cli = fakeCli([{ requests: [req(100, 10)] }, { requests: [req(1, 1)] }]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    const file = join(storeDir, 'session', 'baseline.json');
    const { statSync } = await import('node:fs');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf-8')).sessionId).toBe(id);
    await invoke(cli, id);
    // The resumed call's config dir held the staged transcript, and no baseline.
    expect(cli.configFiles[1]!.some((p) => p.endsWith(`${id}.jsonl`))).toBe(true);
    expect(cli.configFiles[1]!.some((p) => p.includes('baseline'))).toBe(false);
  });
});

/** The stored session's totals file, which the fake CLI restores its reported totals from, as the CLI does from the transcript. */
function storedTotalsFile(id: string): string {
  const projects = join(storeDir, 'session', 'projects');
  const [slug] = readdirSync(projects);
  return join(projects, slug!, id, 'totals.json');
}

describe('a resumed call whose reported totals went below the baseline (issue #182)', () => {
  it('bills its own requests when the stored totals were truncated, journals it, and stores a fresh baseline', async () => {
    const cli = fakeCli([{ requests: [req(100, 10)] }, { requests: [req(5, 20)] }]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    // The child of a later call (or the login, between calls) empties the totals the next resume restores.
    writeFileSync(storedTotalsFile(id), '{}');
    const second = await invoke(cli, id);
    expect(phases(second.events)).toEqual(['start', 'session-totals-backwards', 'end']);
    // Billed by difference this would be 0: the reported 25 tokens are below the baseline's 110.
    expect(second.usage!.tokens).toBe(25);
    expect(usageEvents(second.events).at(-1)!.tokens).toBe(25);
    expect(second.usage!.cost).toBeCloseTo(25 * PRICE, 12);
    // The result's totals are the new baseline: the next call is billed by difference again.
    const third = await invoke(fakeCli([{ requests: [req(1, 1)] }]), id);
    expect(phases(third.events)).toEqual(['start', 'end']);
    expect(third.usage!.tokens).toBe(2);
  });

  it('bills its own requests when one class went backwards while the total cost rose', async () => {
    const cli = fakeCli([{ requests: [req(100, 50)] }, { requests: [req(5, 20)] }]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    // Input raised past what was spent, output cleared: the cost and input totals still rise.
    writeFileSync(storedTotalsFile(id), JSON.stringify({ [H]: { input: 1000, output: 0, read: 0, create: 0 } }));
    const second = await invoke(cli, id);
    expect(phases(second.events)).toEqual(['start', 'session-totals-backwards', 'end']);
    expect(second.usage!.tokens).toBe(25);
  });

  it('bills its own requests when a model the baseline holds is gone from the totals', async () => {
    const cli = fakeCli([{ requests: [req(100, 10)], side: req(5, 0, 0, 0, 'claude-side') }, { requests: [req(5, 20)] }]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    const file = storedTotalsFile(id);
    const totals = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, Tokens>;
    delete totals['claude-side'];
    // The remaining model is raised by more than the removed one held, so the reported cost still rises.
    totals[H]!.input += 1000;
    writeFileSync(file, JSON.stringify(totals));
    const second = await invoke(cli, id);
    expect(phases(second.events)).toEqual(['start', 'session-totals-backwards', 'end']);
    expect(second.usage!.tokens).toBe(25);
  });

  it('bills by difference, with no event, when the totals only grew', async () => {
    const cli = fakeCli([{ requests: [req(100, 10)] }, { requests: [req(5, 20)] }]);
    const id = (await invoke(cli, undefined)).reported[0]!;
    const second = await invoke(cli, id);
    expect(phases(second.events)).toEqual(['start', 'end']);
    expect(second.usage!.tokens).toBe(25);
  });
});

/**
 * Issue #181: what the runner-based adapters (claude-headless, codex-exec)
 * hand the process runner under run_as, and that nothing changes without it.
 * The ownership helper runs as this user here (setRunAsHelperForTesting), so
 * the dirs are real but the switch itself is not under test: the run_as
 * conformance cases cover that in the engine image.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeHarnessAdapter } from './harness-adapter-claude';
import { createCodexHarnessAdapter } from './harness-adapter-codex';
import type { HarnessCommand, HarnessRunnerConfig, HarnessSpawnResult } from './harness-runner';
import { setRunAsHelperForTesting, type RunAsHelper, type RunAsSpec } from './run-as';

const CLAUDE_SUCCESS = JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01,
  usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
});
const CODEX_SUCCESS = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });

const meSpec: RunAsSpec = {
  user: { name: 'me', uid: process.getuid!(), gid: process.getgid!(), home: '/home/run-as-test' },
  setpriv: '/usr/bin/setpriv',
};

interface Seen {
  cmd: HarnessCommand;
  config: HarnessRunnerConfig;
  /** CLAUDE_CONFIG_DIR's credentials while the child ran, when there was one. */
  credentials?: string;
}

function recordingRun(stdout: string): { run: (cmd: HarnessCommand, config: HarnessRunnerConfig) => Promise<HarnessSpawnResult>; seen: Seen[] } {
  const seen: Seen[] = [];
  const run = async (cmd: HarnessCommand, config: HarnessRunnerConfig): Promise<HarnessSpawnResult> => {
    const dir = config.injectedEnv?.CLAUDE_CONFIG_DIR;
    const credentials = dir !== undefined && existsSync(join(dir, '.credentials.json')) ? readFileSync(join(dir, '.credentials.json'), 'utf8') : undefined;
    seen.push({ cmd, config, ...(credentials !== undefined ? { credentials } : {}) });
    return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false, idledOut: false };
  };
  return { run, seen };
}

let scratch: string;
let helperCalls: string[][];

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'conduit-run-as-adapter-'));
  helperCalls = [];
  const helper: RunAsHelper = (_spec, argv, input) => {
    helperCalls.push([...argv]);
    const result = Bun.spawnSync([...argv], { ...(input !== undefined ? { stdin: input } : {}), stdout: 'pipe', stderr: 'pipe' });
    return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  setRunAsHelperForTesting(helper);
});

afterEach(() => {
  setRunAsHelperForTesting();
  rmSync(scratch, { recursive: true, force: true });
});

const call = { prompt: 'p', inputs: [], tools: ['Read', 'Write', 'Bash'], timeoutMs: 10_000 };

describe('claude-headless under run_as (issue #181)', () => {
  function operatorHome(): string {
    const home = join(scratch, 'operator');
    mkdirSync(join(home, '.claude'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.claude', '.credentials.json'), '{"oauth":1}', { mode: 0o600 });
    return home;
  }

  it('passes the spec to the runner, constructs a config dir as the user with the credentials copied, and removes it', async () => {
    const home = operatorHome();
    const { run, seen } = recordingRun(CLAUDE_SUCCESS);
    const adapter = createClaudeHarnessAdapter({ projectRoot: scratch, envAllowlist: [], sourceEnv: { HOME: home }, run });
    await adapter.invoke({ ...call, runAs: meSpec });

    expect(seen).toHaveLength(1);
    const { cmd, config, credentials } = seen[0]!;
    expect(config.runAs).toBe(meSpec);
    expect(cmd.args).toContain('--strict-mcp-config');
    const dir = config.injectedEnv?.CLAUDE_CONFIG_DIR;
    expect(dir).toBeDefined();
    expect(credentials).toBe('{"oauth":1}');
    expect(helperCalls[0]).toEqual(['/bin/mkdir', '-m', '0700', '--', dir!]);
    expect(helperCalls.some((argv) => argv[0] === '/bin/sh' && argv.at(-1) === join(dir!, '.credentials.json'))).toBe(true);
    expect(helperCalls.at(-1)).toEqual(['/bin/rm', '-rf', '--', dir!]);
    expect(existsSync(dir!)).toBe(false);
    // The operator's file is read, never moved or re-moded.
    expect(statSync(join(home, '.claude', '.credentials.json')).mode & 0o777).toBe(0o600);
  });

  it('without run_as builds the same call as before: no runAs key, no config dir, no helper', async () => {
    const { run, seen } = recordingRun(CLAUDE_SUCCESS);
    const adapter = createClaudeHarnessAdapter({ projectRoot: scratch, envAllowlist: [], sourceEnv: { HOME: operatorHome() }, run });
    await adapter.invoke(call);

    const { cmd, config } = seen[0]!;
    expect('runAs' in config).toBe(false);
    expect(config.injectedEnv).toBeUndefined();
    expect(cmd.args).not.toContain('--strict-mcp-config');
    expect(helperCalls).toEqual([]);
  });
});

describe('codex-exec under run_as (issue #181)', () => {
  it('passes the spec to the runner, and nothing without it', async () => {
    const { run, seen } = recordingRun(CODEX_SUCCESS);
    const adapter = createCodexHarnessAdapter({ projectRoot: scratch, envAllowlist: [], run });
    await adapter.invoke({ ...call, runAs: meSpec });
    await adapter.invoke(call);

    expect(seen[0]!.config.runAs).toBe(meSpec);
    expect('runAs' in seen[1]!.config).toBe(false);
    expect(adapter.canRunAs).toBe(true);
  });
});

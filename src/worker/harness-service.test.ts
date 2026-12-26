import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ChildProcess } from 'node:child_process';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import * as cgroups from './cgroup-containment';
import * as groups from './process-group';
import { startHarnessService } from './harness-service';
import { createAgentSdkHarnessAdapter } from './harness-adapter-agent-sdk';
import { setRunAsHelperForTesting, setSwitchCapabilitiesForTesting } from './run-as';
import { parseHarnessConfig } from './harness-config';
import { HARNESS_GATE_HOLD_CODE } from './harness-gate';

const service = { command: '/opt/provider', run_as: 'agent', env: ['PGPORT', 'PGPASSWORD'] };
function parse(def: unknown) {
  return parseHarnessConfig({
    CONDUIT_HARNESS_ADAPTERS: 'agent-sdk', CONDUIT_HARNESS_AGENT_SDK_ENV: 'API_KEY',
    CONDUIT_HARNESS_AGENT_SDK_SERVICES: JSON.stringify({ pg: def }),
  });
}
it('accepts only operator-selected services and explicit, non-shadowing keys', () => {
  expect(parse(service).ok).toBe(true);
  for (const bad of [{ command: './server' }, { run_as: '' }, { env: ['PATH'] }, { env: ['API_KEY'] },
    { env: ['LD_PRELOAD'] }, { env: [] }, { env: ['X', 'X'] }, { password: 'private' }]) {
    const result = parse({ ...service, ...bad });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private');
  }
});

const runAs = { user: { name: 'agent', uid: process.getuid!(), gid: process.getgid!(), home: '/tmp' }, setpriv: '' };
const call = { prompt: 'test', inputs: [], tools: ['Bash'], timeoutMs: 5000, runAs, service: 'pg' };
const success = { type: 'result', subtype: 'success', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } };
let root: string;
let provider: string;
let dirs: string[];
let failServiceRemoval = false;
const seen: string[][] = [];

// A real server, CLI subprocess and group kill. Stand in for cgroupfs and setpriv only.
describe.skipIf(process.platform !== 'linux')('agent-sdk service lifecycle', () => {
  let onServiceRemoved: (() => void) | undefined;
  beforeEach(() => {
    onServiceRemoved = undefined;
    root = mkdtempSync(join(tmpdir(), 'conduit-service-test-'));
    dirs = [];
    failServiceRemoval = false;
    seen.length = 0;
    setRunAsHelperForTesting((_spec, argv, input) => {
      if (argv[0] === '/bin/mkdir') dirs.push(argv.at(-1)!);
      const r = Bun.spawnSync([...argv], { stdin: input ?? 'ignore', stdout: 'pipe', stderr: 'pipe' });
      if (argv[0] === '/bin/rm' && argv.at(-1) === dirs[0] && r.exitCode === 0) onServiceRemoved?.();
      // Simulate an error from the removal helper after it deleted the service directory.
      if (failServiceRemoval && argv[0] === '/bin/rm' && argv.at(-1) === dirs[0]) {
        return { status: 1, stdout: '', stderr: 'private helper detail' };
      }
      return { status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    });
    setSwitchCapabilitiesForTesting({ platform: 'linux', capabilities: () => undefined,
      ops: { raise: () => true, lower: () => {}, isSet: () => false } });
    runAs.setpriv = join(root, 'setpriv');
    writeFileSync(runAs.setpriv, `#!/bin/sh
while [ "$1" != -- ]; do shift; done
shift
for file in "${root}"/*/cgroup.procs; do
  if [ -f "$file" ] && [ "$(cat "$file")" = "$$" ]; then rm "$file"; rmdir "$(dirname "$file")"; fi
done
exec "$@"
`, { mode: 0o700 });
    provider = join(root, 'provider');
    writeFileSync(provider, `#!${process.execPath}
if (process.env.ANTHROPIC_API_KEY || !process.env.TMPDIR || process.env.HOME !== process.env.TMPDIR) process.exit(2);
const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
console.log(JSON.stringify({PGPORT:String(server.port), PGPASSWORD:crypto.randomUUID()}));
process.stdin.on("end", () => process.exit(0)); process.stdin.resume();
`, { mode: 0o700 });
  });
  afterEach(() => {
    setRunAsHelperForTesting();
    setSwitchCapabilitiesForTesting();
    rmSync(root, { recursive: true, force: true });
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
  });

  function adapter(script: (o: Options, secret: string) => Promise<void | object[]>) {
    return createAgentSdkHarnessAdapter({
      projectRoot: root, command: '/bin/sh', envAllowlist: ['ANTHROPIC_API_KEY'],
      sourceEnv: { ANTHROPIC_API_KEY: 'operator' }, services: { pg: { ...service, command: provider } },
      containment: { mechanism: 'cgroup', parent: root },
      query: ({ prompt, options }) => (async function* () {
        expect(prompt).toBe('test');
        expect(options.env!.PGPASSWORD).toBeUndefined();
        const cli = options.spawnClaudeCodeProcess!({
          command: '/bin/sh', args: ['-c', 'echo "$PGPORT $PGPASSWORD"'], env: { PATH: '/usr/bin:/bin' },
          signal: options.abortController!.signal,
        }) as unknown as ChildProcess;
        let data = '';
        for await (const chunk of cli.stdout!) data += chunk;
        const pair = data.trim().split(' ');
        seen.push(pair);
        expect(pair[1]).toHaveLength(36);
        const messages = await script(options, pair[1]!);
        for (const message of messages ?? [success]) yield message as SDKMessage;
      })(),
    });
  }
  it('passes only the private service directory to the provider confinement helper', async () => {
    const helper = join(root, 'llexec');
    const marker = join(root, 'confined');
    writeFileSync(helper, `#!/bin/sh
set -eu
if [ "$1" = "\${HOME:-}" ] && [ "$2" = "--" ] && [ "$3" = "${provider}" ]; then
  touch "${marker}"
fi
while [ "$1" != -- ]; do shift; done
shift
exec "$@"
`, { mode: 0o700 });
    await adapter(async () => {}).invoke({ ...call, confinement: { helper, writable: [root] } });
    expect(existsSync(marker)).toBe(true);
  });
  it('disables SDK transcript persistence and refuses keyed sessions before starting a provider', async () => {
    let persistSession: boolean | undefined;
    const a = adapter(async options => { persistSession = options.persistSession; });
    await expect(a.invoke({ ...call, session: { storeDir: root, onSessionId() {} } })).rejects.toThrow('fresh session');
    expect(dirs).toHaveLength(0);
    await a.invoke(call);
    expect(persistSession).toBe(false);
  });
  it('detects escaped, base64 and URL-encoded binding values in keys and values', async () => {
    const secret = 'secret"/test+value'.padEnd(36, '!');
    writeFileSync(provider, `#!/bin/sh
echo '{"PGPORT":"12345","PGPASSWORD":${JSON.stringify(secret)}}'
cat >/dev/null
`);
    const a = adapter(async () => {});
    let guard!: (value: unknown) => boolean;
    await a.invoke({ ...call, onServiceGuard: contains => { guard = contains; } });
    for (const form of [secret, JSON.stringify(secret).slice(1, -1), Buffer.from(secret).toString('base64'), encodeURIComponent(secret)]) {
      expect(guard({ nested: ['prefix:' + form] })).toBe(true);
      expect(guard({ [form]: 'value' })).toBe(true);
    }
    expect(guard({ nested: ['ok'] })).toBe(false);
  });
  it('rejects an otherwise successful result when usage names a private binding', async () => {
    const a = adapter(async (_, secret) => [{ ...success, modelUsage: { [secret]: { inputTokens: 1 } } }]);
    const error = await a.invoke(call).catch(e => e);
    expect(error.code).toBe('harness-service-binding-exposed');
    expect(error.usage).toBeUndefined();
    expect(JSON.stringify(error) + String(error)).not.toContain(seen[0]![1]!);
  });
  it('preserves the rate-limit code but drops contaminated usage, rate-limit data and events', async () => {
    const events: unknown[] = [];
    const a = adapter(async (_, secret) => [
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: secret, utilization: 1, resetsAt: 1790748000 } },
      { ...success, is_error: true },
    ]);
    const error = await a.invoke({ ...call, onEvent: e => events.push(e) }).catch(e => e);
    expect(error.code).toBe('harness-rate-limited');
    expect(error.resetAtMs).toBe(1790748000000);
    expect(error.usage).toBeUndefined();
    expect(error.rateLimit).toBeUndefined();
    expect(JSON.stringify([events, error]) + String(error)).not.toContain(seen[0]![1]!);
  });
  it('rejects a gate-approved StructuredOutput containing a binding before publishing', async () => {
    const destination = { name: 'output.json', path: join(root, 'output.json') };
    const a = adapter(async (options, secret) => {
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      const answer = { answer: secret };
      await hook({ hook_event_name: 'PreToolUse', tool_name: 'StructuredOutput', tool_input: answer } as never, 'id', {} as never);
      return [{ ...success, structured_output: answer }];
    });
    const error = await a.invoke({
      ...call, tools: ['StructuredOutput'], declaredOutputs: [destination],
      outputFields: [{ name: 'answer', type: 'string', required: true }], gate: () => ({ decision: 'allow' }),
    }).catch(e => e);
    expect(error.code).toBe('harness-service-binding-exposed');
    expect(error.usage.tokens).toBe(2);
    expect(JSON.stringify(error) + String(error)).not.toContain(seen[0]![1]!);
    expect(existsSync(destination.path)).toBe(false);
  });
  it('isolates overlapping listeners and removes both before returning', async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const a = adapter(async () => {
      if (seen.length === 2) release();
      await barrier;
      for (const [port] of seen) {
        const client = await Bun.connect({ hostname: '127.0.0.1', port: Number(port), socket: { data() {} } });
        client.end();
      }
    });
    const guards: Array<(value: unknown) => boolean> = [];
    const invoke = () => a.invoke({ ...call, onServiceGuard: contains => { guards.push(contains); } });
    const results = await Promise.all([invoke(), invoke()]);
    expect(seen[0]![0]).not.toBe(seen[1]![0]);
    expect(seen[0]![1]).not.toBe(seen[1]![1]);
    for (const [, password] of seen) {
      expect(JSON.stringify(results)).not.toContain(password!);
      expect(guards.filter(contains => contains({ echo: password }))).toHaveLength(1);
    }
    await closed();
  });
  async function closed() {
    expect(seen.length).toBeGreaterThan(0);
    for (const [port] of seen) {
      const probe = Bun.listen({ hostname: '127.0.0.1', port: Number(port), socket: { data() {} } });
      probe.stop(true);
    }
  }
  it.each(['error', 'timeout', 'hold'])('tears down on %s and keeps private text out of events and errors', async mode => {
    const events: unknown[] = [];
    const a = adapter(async (options, secret) => {
      if (mode === 'hold') {
        const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
        await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} } as never, secret, {} as never);
        return;
      }
      if (mode === 'timeout') await new Promise(resolve => options.abortController!.signal.addEventListener('abort', resolve));
      throw new Error(secret);
    });
    const err = await a.invoke({ ...call, timeoutMs: mode === 'timeout' ? 500 : 5000,
      gate: () => ({ decision: 'hold', reason: 'review', code: 'needs_human' }), onEvent: e => events.push(e),
    }).catch(e => e);
    expect(err.code).toBe(mode === 'hold' ? HARNESS_GATE_HOLD_CODE : mode === 'timeout' ? 'harness-timeout' : 'harness-nonzero-exit');
    expect(JSON.stringify(events) + String(err)).not.toContain(seen[0]![1]!);
    await closed();
  });
  it('reports cleanup failure alongside a hold without exposing helper or SDK details', async () => {
    failServiceRemoval = true;
    const a = adapter(async (options, secret) => {
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} } as never, secret, {} as never);
    });
    const error = await a.invoke({ ...call, gate: () => ({ decision: 'hold', reason: 'review', code: 'needs_human' }) })
      .catch(e => e);
    expect(error.code).toBe(HARNESS_GATE_HOLD_CODE);
    expect(error.message).toBe('agent-sdk: service invocation and cleanup failed');
    expect(error.usage).toBeDefined();
    await closed();
  });
  it('aborts the CLI when the provider dies after readiness', async () => {
    writeFileSync(provider, `#!${process.execPath}
console.log(JSON.stringify({PGPORT:'12345', PGPASSWORD:crypto.randomUUID()}));
setTimeout(() => process.exit(1), 250);
`);
    const a = adapter(async options => {
      await new Promise(resolve => options.abortController!.signal.addEventListener('abort', resolve));
    });
    await expect(a.invoke(call)).rejects.toMatchObject({ code: 'harness-nonzero-exit' });
    expect(seen).toHaveLength(1);
  });
  const start = () => startHarnessService({ ...service, command: provider }, runAs, { mechanism: 'cgroup', parent: root }, 5000);
  it('removes the service directory after exit even if removing an empty cgroup rejects', async () => {
    const binding = await start();
    const remove = spyOn(cgroups, 'removeCgroup').mockImplementation(async dir => {
      mkdirSync(dir);
      writeFileSync(join(dir, 'cgroup.events'), 'populated 0\n');
      throw new Error('removal failed');
    });
    try {
      await expect(binding.stop()).rejects.toThrow('removal failed');
      expect(existsSync(dirs[0]!)).toBe(false);
    } finally {
      remove.mockRestore();
      rmSync(dirs[0]!, { recursive: true, force: true });
    }
  });
  it.each(['populated 1', 'unknown', 'missing'])('retains the directory if cgroup removal times out with %s state', async state => {
    const binding = await start();
    const remove = spyOn(cgroups, 'removeCgroup').mockImplementation(async dir => {
      mkdirSync(dir);
      if (state !== 'missing') writeFileSync(join(dir, 'cgroup.events'), state + '\n');
    });
    try {
      await expect(binding.stop()).rejects.toThrow('service cgroup');
      expect(existsSync(dirs[0]!)).toBe(true);
    } finally {
      remove.mockRestore();
      rmSync(dirs[0]!, { recursive: true, force: true });
    }
  });
  it('keeps a live provider tracked and defers directory removal until a late exit', async () => {
    writeFileSync(provider, `#!${process.execPath}
console.log(JSON.stringify({PGPORT:'12345', PGPASSWORD:String(process.pid)}));
setInterval(() => {}, 1000);
`);
    const binding = await start();
    const pid = Number(binding.env.PGPASSWORD);
    const kill = spyOn(groups, 'killContained').mockImplementation(() => {});
    const untrack = spyOn(groups, 'untrackProcessGroup');
    const removed = new Promise<void>(resolve => { onServiceRemoved = resolve; });
    try {
      await expect(binding.stop()).rejects.toThrow('service did not stop');
      expect(untrack).not.toHaveBeenCalledWith(pid);
      expect(existsSync(dirs[0]!)).toBe(true);
    } finally {
      kill.mockRestore();
      process.kill(pid, 'SIGKILL');
      untrack.mockRestore();
    }
    await removed;
    expect(existsSync(dirs[0]!)).toBe(false);
  }, 15_000);
  it('does not signal a recycled process group after graceful exit', async () => {
    const binding = await start();
    const kill = spyOn(groups, 'killContained');
    try {
      await binding.stop();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
  it('kills a provider that ignores EOF and removes its private directory', async () => {
    writeFileSync(provider, `#!${process.execPath}
const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
console.log(JSON.stringify({PGPORT:String(server.port), PGPASSWORD:crypto.randomUUID()}));
setInterval(() => {}, 1000);
`);
    await adapter(async () => {}).invoke(call);
    expect(dirs.length).toBeGreaterThan(0);
    await closed();
  });
  it('preserves the startup timeout when the removal helper also fails', async () => {
    failServiceRemoval = true;
    writeFileSync(provider, '#!/bin/sh\ncat >/dev/null\n');
    await expect(adapter(async () => {}).invoke({ ...call, timeoutMs: 100 })).rejects.toMatchObject({
      code: 'harness-timeout',
      message: 'agent-sdk: service startup timed out and cleanup failed',
    });
    expect(seen).toHaveLength(0);
  });
  it('reports both startup and cleanup failures without exposing private details', async () => {
    failServiceRemoval = true;
    writeFileSync(provider, '#!/bin/sh\necho private\ncat >/dev/null\n');
    await expect(start()).rejects.toMatchObject({ message: 'agent-sdk: service startup and cleanup failed' });
    expect(seen).toHaveLength(0);
  });
  it('bounds readiness and never runs the SDK on startup timeout', async () => {
    writeFileSync(provider, '#!/bin/sh\ncat >/dev/null\n');
    await expect(adapter(async () => {}).invoke({ ...call, timeoutMs: 100 })).rejects.toMatchObject({ code: 'harness-timeout' });
    expect(seen).toHaveLength(0);
  });
  it.each([
    ['NUL', 'before\0after'],
    ['oversized line', 'a'.repeat(65537)],
    ['empty string', ''],
    ['non-string', 42],
  ] as const)('rejects readiness with %s before invoking the SDK', async (_label, value) => {
    const line = JSON.stringify({ PGPORT: '12345', PGPASSWORD: value });
    writeFileSync(provider, `#!/bin/sh
printf '%s\\n' '${line}'
cat >/dev/null
`);
    await expect(adapter(async () => {}).invoke(call)).rejects.toThrow('service failed to start');
    expect(seen).toHaveLength(0);
  });
  it('fails closed on missing login, malformed readiness or unexpected environment keys', async () => {
    const a = adapter(async () => {});
    await expect(a.invoke({ ...call, runAs: undefined })).rejects.toThrow('configured run_as');
    writeFileSync(provider, '#!/bin/sh\necho private >&2\necho \'{"PGPORT":"1","PATH":"private"}\'\ncat >/dev/null\n');
    await expect(a.invoke(call)).rejects.toThrow('service failed to start');
    expect(seen).toHaveLength(0);
  });
});

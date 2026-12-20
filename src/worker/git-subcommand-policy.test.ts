import { describe, expect, it } from 'bun:test';
import { tmpdir } from 'node:os';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createAgentSdkHarnessAdapter } from './harness-adapter-agent-sdk';
import type { HarnessEvent } from './harness-events';
import { createHarnessToolGate } from './harness-gate';

const projectRoot = tmpdir();
const verifier = ['Read', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(head:*)'];
const coder = [...verifier, 'Write', 'Bash(git add:*)', 'Bash(git commit:*)'];
const denied = { decision: 'deny', code: 'not_allowlisted' };

function station(tools: string[]) {
  const gate = createHarnessToolGate({ projectRoot, tools });
  return (command: string, agentId?: string) => gate({ toolName: 'Bash', input: { command }, agentId });
}

describe('station Git subcommand allowlist', () => {
  const code = station(coder);
  const verify = station(verifier);

  it.each([
    'git add -- file',
    'git commit -m "do not push"',
    "git --no-pager commit -m fix",
    'git -P add -- push',
  ])('allows only the coder to run %s', (command) => {
    expect(code(command)).toEqual({ decision: 'allow' });
    expect(verify(command)).toMatchObject(denied);
  });

  it('matches hyphens and digits in literal subcommands without granting prefixes', () => {
    const run = station(['Bash(git fsck-objects:*)', 'Bash(git review-2:*)']);
    expect(run('git fsck-objects --strict')).toEqual({ decision: 'allow' });
    expect(run('git review-2')).toEqual({ decision: 'allow' });
    expect(run('git fsck')).toMatchObject(denied);
    expect(run('git review-20')).toMatchObject(denied);
  });

  it('allows inspection in both stations, including pipelines and literal arguments', () => {
    for (const run of [code, verify]) {
      expect(run('git status --short')).toEqual({ decision: 'allow' });
      expect(run("git -P diff -- 'push | git push' | head -5")).toEqual({ decision: 'allow' });
    }
    const gate = createHarnessToolGate({ projectRoot, tools: verifier });
    expect(gate({ toolName: 'Edit', input: {} })).toMatchObject({ decision: 'deny', code: 'tool_not_allowed' });
  });

  it.each([
    'git push origin HEAD', "git p'us'h", 'git "push"', 'git push-to-origin',
    'git -C clone push', 'git -C status push', 'git -C a -C b -P push',
    'git --no-pager push', 'git --git-dir=.git --work-tree=. push',
    'git status | git push', 'git push | head', 'git status|git -C . push|head',
    'git send-pack origin', 'git config alias.publish push', 'git publish', 'git commit-tree',
    'git', 'git -C', 'git -C status', "git -C '' status", 'git --no-pager', 'git -- status',
    'git -c alias.publish=push publish', 'git -c core.hooksPath=hooks commit',
    'git --config-env=core.editor=CMD commit', 'git --unknown status', 'git -Cdir status',
    '/usr/bin/git push', 'git-push origin', 'env git push',
  ])('denies %s in both stations and their subagents', (command) => {
    for (const run of [code, verify]) {
      expect(run(command)).toMatchObject(denied);
      expect(run(command, 'child')).toMatchObject(denied);
    }
  });

  it.each([
    'git -C ../sibling commit -m fix', 'git -C /tmp/other add file',
    'git --no-pager -C . -C ../other status', "git '-C' clone diff",
    'git diff --output=/tmp/other', 'git diff --output file',
    'git log --output=out', 'git show "--output=out"', 'git diff --out=out',
    'git diff --output-indicator-new=+ --output=out | head',
  ])('denies directory overrides and inspection output options: %s', command => {
    const run = station([...coder, 'Bash(git log:*)', 'Bash(git show:*)']);
    expect(run(command)).toMatchObject(denied);
    expect(run(command, 'child')).toMatchObject(denied);
  });

  it('allows output-like pathspecs after the option terminator', () => {
    expect(verify('git diff -- --output=file')).toEqual({ decision: 'allow' });
  });

  it('keeps syntax checks ahead of subcommand decisions', () => {
    for (const command of ['git push; git status', 'git push | "git" status', 'git $(echo status)']) {
      expect(code(command)).toMatchObject({ decision: 'deny', code: 'shell_metacharacter' });
    }
  });

  it('scopes mixed rules regardless of order and preserves legacy executable grants alone', () => {
    for (const broad of ['Bash(git)', 'Bash(git:*)']) {
      expect(station([broad])('git push')).toEqual({ decision: 'allow' });
      for (const rules of [[broad, ...verifier], [...verifier, broad]]) {
        expect(station(rules)('git push')).toMatchObject(denied);
        expect(station(rules)('git status')).toEqual({ decision: 'allow' });
      }
    }
  });

  it.each(['Bash(git *:*)', 'Bash(git status)', 'Bash(git  status:*)', 'Bash(git status --short:*)'])(
    'does not grant access for unsupported rule %s',
    (rule) => {
      expect(station([rule])('git status')).toMatchObject(denied);
      expect(station([rule, 'Bash(git:*)'])('git push')).toMatchObject(denied);
    },
  );
});

it('agent-sdk passes scoped rules through and journals the hook decisions', async () => {
  const events: HarnessEvent[] = [];
  const adapter = createAgentSdkHarnessAdapter({
    projectRoot, envAllowlist: [], sourceEnv: {}, command: '/bin/sh',
    containment: { mechanism: 'process-group', reason: 'unit test' },
    query: ({ options }) => ({
      async *[Symbol.asyncIterator]() {
        expect(options.allowedTools).toEqual(coder);
        const hook = options.hooks!.PreToolUse![0].hooks[0];
        for (const [id, command] of [['local', 'git commit -m fix'], ['publish', 'git -C . push']]) {
          const answer = await hook({
            hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '', cwd: projectRoot,
            tool_use_id: id, tool_name: 'Bash', tool_input: { command },
          }, id, { signal: new AbortController().signal });
          if (id === 'local') expect(answer).toEqual({ continue: true });
          else expect(answer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 } as SDKMessage;
      },
    }),
  });
  await adapter.invoke({
    prompt: 'test', inputs: [], tools: coder, timeoutMs: 5000,
    gate: createHarnessToolGate({ projectRoot, tools: coder }), onEvent: (event) => events.push(event),
  });
  expect(events.filter((event) => event.type === 'gate-decision')).toMatchObject([
    { toolCallId: 'local', decision: 'allow' },
    { toolCallId: 'publish', ...denied },
  ]);
});

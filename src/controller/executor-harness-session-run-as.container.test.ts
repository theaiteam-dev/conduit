/**
 * Issue #182: keyed agent-sdk sessions under run_as, in the engine image, with
 * the real switch. Driven through the REAL runExecutor and the REAL agent-sdk
 * adapter; only `query()` is faked, and the fake starts a real child through
 * the adapter's own spawn hook (`options.spawnClaudeCodeProcess`), so the
 * "CLI" runs as the run_as login, in its cgroup, with the run-scoped config dir
 * the login owns. The child keeps its transcript where Claude Code does and
 * can repeat a word only by reading it from the transcript of an earlier run.
 *
 * Run by scripts/run-as-container-test.sh, which creates the login
 * (CONDUIT_RUN_AS_TEST_USER) and a second one (CONDUIT_RUN_AS_OTHER_USER),
 * both with the kernel's user in their group. Elsewhere every test is skipped
 * with the reason, and CONDUIT_REQUIRE_RUN_AS=1 makes them fail instead.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants as FS, cpSync, existsSync, openSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { ensureCheckpointSchema } from '../checkpoint/checkpoint';
import { loadFlow } from '../flow/load';
import type { FlowConfig } from '../types/kernel';
import { createBackup } from '../backup/backup';
import { verifyBackup } from '../backup/verify';
import { runExecutor } from './executor';
import { main, type CliDeps, type RunEngineArgs } from '../cli/main';
import type { ModelAdapter } from '../worker/adapter';
import { resolveContainment } from '../worker/cgroup-containment';
import { RUN_AS_TEST_USER_ENV, runAsRequired } from '../worker/containment-fixture-files';
import { createHarnessRegistry, type HarnessRegistry } from '../worker/harness-adapter';
import { createAgentSdkHarnessAdapter, type AgentSdkQueryFn } from '../worker/harness-adapter-agent-sdk';
import {
  ensureHarnessSessionDir, ensureRunAsSessionSlot, harnessSessionDir, HARNESS_SESSIONS_DIRNAME, removeHarnessSessionDir, runAsSessionParent, runAsSessionSlot, storedSessionPresent,
} from '../worker/harness-session-store';
import { callRunAsHelper, fchmodKeepingSetgid, lowerSwitchCapabilities, resolveRunAs, type RunAsSpec } from '../worker/run-as';
import { checkRunAs } from '../worker/run-as-probe';
import { harnessSessionKeyJson, readHarnessSession, type HarnessSessionRef } from '../run/harness-sessions';

/** The second login the container script creates; also the third user for a session the first login kept. */
const OTHER_USER_ENV = 'CONDUIT_RUN_AS_OTHER_USER';

const user = process.env[RUN_AS_TEST_USER_ENV];
const other = process.env[OTHER_USER_ENV];
const unavailable =
  process.platform !== 'linux'
    ? `run_as needs Linux (platform ${process.platform})`
    : user === undefined || user === '' || other === undefined || other === ''
      ? `${RUN_AS_TEST_USER_ENV} and ${OTHER_USER_ENV} are not set; scripts/run-as-container-test.sh runs this file in the engine image`
      : undefined;
const runIt = unavailable === undefined || runAsRequired();
if (!runIt) process.stderr.write(`executor-harness-session-run-as.container.test.ts: skipping: ${unavailable}\n`);
const describeRunAs = runIt ? describe : describe.skip;

function specOf(name: string | undefined): RunAsSpec {
  if (unavailable !== undefined) throw new Error(`run_as is required here (CONDUIT_REQUIRE_RUN_AS=1) but unavailable: ${unavailable}`);
  const resolved = resolveRunAs(name!);
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.spec;
}

const throwingModel: ModelAdapter = {
  async call() {
    throw new Error('ModelAdapter.call must not be used by a harness maker');
  },
};
const io = { out: (_l: string) => {}, err: (_l: string) => {} };

/**
 * The stand-in CLI, a shell script run as the login. `$1` prompt, `$2` the id to
 * resume or empty, `$3` where to write the station's output, `$4` what to plant.
 * Prints `<session id> <answer> <uid> <links staged>`. A prompt with "repeat"
 * is answered with the word from the first "remember <word>" in the resumed
 * transcript, or "unknown".
 */
const CLI_SCRIPT = `
prompt=$1; resume=$2; out=$3; plant=$4
slug=$(pwd | tr -c 'A-Za-z0-9\\n' '-')
dir="$CLAUDE_CONFIG_DIR/projects/$slug"
links=$(find "$CLAUDE_CONFIG_DIR" -type l 2>/dev/null | wc -l)
staged=$(find "$CLAUDE_CONFIG_DIR/projects" -type f 2>/dev/null | wc -l)
mkdir -p "$dir" || exit 90
if [ -n "$resume" ]; then
  [ -f "$dir/$resume.jsonl" ] || { echo "No conversation found with session ID: $resume" >&2; exit 1; }
  id=$resume
else
  id=$(cat /proc/sys/kernel/random/uuid)
fi
word=$(sed -n 's/.*remember \\([A-Za-z0-9]*\\).*/\\1/p' "$dir/$id.jsonl" 2>/dev/null | head -n 1)
case $prompt in *repeat*) answer=\${word:-unknown};; *) answer=ok;; esac
printf '%s\\n' "$prompt" | tr '\\n' ' ' >> "$dir/$id.jsonl"
echo >> "$dir/$id.jsonl"
mkdir -p "$dir/$id" && echo notes > "$dir/$id/notes.txt"
case $plant in
  links)
    ln -s "$PLANT_FILE" "$dir/$id/planted-file"
    ln -s / "$dir/$id/planted-dir"
    ln -s "$PLANT_FILE" "$dir/planted-beside.jsonl" ;;
esac
printf '{"summary":"%s"}' "$answer" > "$out" || exit 91
echo "$id $answer $(id -u) $links $staged"
`;

interface ChildCli {
  query: AgentSdkQueryFn;
  seen: Options[];
  /** Per call: what the child printed. */
  reports: Array<{ id: string; answer: string; uid: number; links: number; staged: number }>;
}

function childCli(projectDir: string, plant: (index: number) => string = () => ''): ChildCli {
  const seen: Options[] = [];
  const reports: ChildCli['reports'] = [];
  const query: AgentSdkQueryFn = ({ prompt, options }) => {
    const index = seen.length;
    seen.push(options);
    async function* run(): AsyncGenerator<Record<string, unknown>, void> {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(options.env ?? {})) if (v !== undefined) env[k] = v;
      env.PLANT_FILE = '/etc/hostname';
      const child = options.spawnClaudeCodeProcess!({
        command: '/bin/sh',
        args: ['-c', CLI_SCRIPT, 'sh', String(prompt), options.resume ?? '', join(projectDir, 'cards', 'a', 'result.json'), plant(index)],
        cwd: options.cwd,
        env,
        signal: new AbortController().signal,
      }) as unknown as ChildProcess;
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (c: Buffer) => (stdout += c.toString()));
      child.stderr!.on('data', (c: Buffer) => (stderr += c.toString()));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('exit', (c) => resolve(c));
        child.once('error', reject);
      });
      if (code !== 0) throw new Error(`Claude Code process exited with code ${String(code)}: ${stderr.trim()}`);
      const [id, answer, uid, links, staged] = stdout.trim().split(' ');
      reports.push({ id: id!, answer: answer!, uid: Number(uid), links: Number(links), staged: Number(staged) });
      yield { type: 'system', subtype: 'init', session_id: id, agents: [] };
      yield {
        type: 'assistant', session_id: id, parent_tool_use_id: null,
        message: { id: `m${index}`, content: [{ type: 'text', text: answer }], usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      };
      yield {
        type: 'result', subtype: 'success', is_error: false, session_id: id, result: answer, num_turns: 1, permission_denials: [],
        total_cost_usd: 0.001,
        usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: { m: { inputTokens: 4 * (index + 1), outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 } },
      };
    }
    const gen = run();
    return { async *[Symbol.asyncIterator]() { for await (const m of gen) yield m as unknown as SDKMessage; } };
  };
  return { query, seen, reports };
}

let originalCwd: string;
let dataDir: string;
let projectDir: string;
let db: ConduitDB | null;

beforeEach(() => {
  originalCwd = process.cwd();
  // The state DB and the session store live in a directory only the kernel can enter, as on a deployment's volume;
  // the project root is a separate directory the login can enter.
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-session-run-as-data-')));
  projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'conduit-session-run-as-project-')));
  chmodSync(projectDir, 0o755);
  mkdirSync(join(projectDir, 'cards', 'a'), { recursive: true });
  process.chdir(projectDir);
  db = openConduitDB({ stateDbPath: join(dataDir, 'conduit.sqlite'), journalDbPath: join(dataDir, 'journal.sqlite') });
  ensureCheckpointSchema(db.getStateDb());
});

afterEach(() => {
  db?.close();
  db = null;
  process.chdir(originalCwd);
  // The login's files are removed as the login (the kernel cannot read inside them). A test may have left a
  // directory the login made unreadable, so each login first opens its own directories again.
  try {
    const parent = runAsSessionParent(storeDir());
    if (existsSync(parent)) {
      for (const name of [user, other]) {
        if (name === undefined || name === '') continue;
        const s = specOf(name);
        callRunAsHelper(s, ['/bin/sh', '-c', '[ -L "$0" ] || chmod -R u+rwX "$0" 2>/dev/null; true', String(s.user.uid)], undefined, { cwd: parent });
      }
      removeHarnessSessionDir(storeDir());
    }
  } catch (err) {
    process.stderr.write(`cleanup: ${(err as Error).message}\n`);
  }
  // What a login made in the project root (a planted link's target) is removed as that login.
  for (const name of [user, other]) {
    if (name === undefined || name === '' || unavailable !== undefined) continue;
    const s = specOf(name);
    callRunAsHelper(s, ['/bin/sh', '-c', 'find "$0" -depth -user "$1" -delete 2>/dev/null; true', projectDir, String(s.user.uid)]);
  }
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

const REF: HarnessSessionRef = { flow: 'orchestrator', station: 'wake', key: harnessSessionKeyJson(['acme/repo', '7']) };
const storeDir = (): string => harnessSessionDir(join(dataDir, HARNESS_SESSIONS_DIRNAME), REF.flow, REF.station, REF.key);

async function registryFor(cli: ChildCli): Promise<HarnessRegistry> {
  return createHarnessRegistry([
    createAgentSdkHarnessAdapter({
      projectRoot: projectDir,
      envAllowlist: ['ANTHROPIC_API_KEY'],
      command: '/bin/sh',
      sourceEnv: { ANTHROPIC_API_KEY: 'sk-test' },
      containment: await resolveContainment(),
      query: cli.query,
    }),
  ]);
}

function writeFlow(registry: HarnessRegistry, runAs: string | undefined): FlowConfig {
  mkdirSync(join(projectDir, 'prompts'), { recursive: true });
  writeFileSync(join(projectDir, 'prompts', 'wake.md'), 'EVENT: {{event.json}}');
  writeFileSync(
    join(projectDir, 'flow.yaml'),
    `
flow: orchestrator
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 600, max_tokens: 100000 }
  per_card: { max_execution_attempts: 1 }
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
      tools: [Read, Write]${runAs !== undefined ? `\n      run_as: ${runAs}` : ''}
      session:
        key: ["$.repo", "$.number"]
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    inputs: [event.json]
    outputs: [result.json]
    output_scope: owned_dir
    next: done
`,
  );
  const loaded = loadFlow(join(projectDir, 'flow.yaml'), { harnessRegistry: registry });
  if (!loaded.ok) throw new Error(`fixture flow invalid: ${JSON.stringify(loaded.errors)}`);
  return loaded.flow;
}

async function runOnce(runId: string, flow: FlowConfig, registry: HarnessRegistry, ask: string): Promise<void> {
  writeFileSync(join(projectDir, 'event.json'), JSON.stringify({ repo: 'acme/repo', number: 7, ask }));
  db!.insertCard({
    run_id: runId, id: 'entry', parent_id: null, lane: 'wake', status: 'ready',
    attempt: 0, wave: 0, owned_paths: ['cards/a'], rework_count: 0,
  });
  let clock = 1000;
  await runExecutor({
    db: db!, flow, runId, now: () => clock, sleep: async (ms: number) => { clock += Math.max(1, Math.ceil(ms / 1000)); },
    adapter: throwingModel, io, harnessRegistry: registry,
  } as unknown as RunEngineArgs);
}

const laneOf = (runId: string): string | undefined => db!.getCard(runId, 'entry')?.lane;
const phasesOf = (runId: string): string[] =>
  db!.getHarnessEventsForRun(runId, 'entry').filter((e) => e.kind === 'lifecycle').map((e) => e.phase ?? '');
const reasonsOf = (runId: string): string =>
  db!.getCardLog('entry').filter((e) => e.kind === 'terminal').map((e) => (e as { reason: string }).reason).join('\n');

/**
 * Run `script` as `spec` with the working directory in the key's run-as/ directory, as the session helper is.
 * The login can search that directory but not read it, and cannot reach it by its absolute name: a script
 * enters its own directory with `cd -P` (dash's plain `cd` rebuilds the absolute path) before running a tool
 * that saves and restores its starting directory, such as find.
 */
function asLoginInParent(spec: RunAsSpec, script: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = callRunAsHelper(spec, ['/bin/sh', '-c', script, 'sh', ...args], undefined, { cwd: runAsSessionParent(storeDir()) });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr };
}

describeRunAs(`issue #182: keyed sessions under run_as in the engine image${unavailable !== undefined ? ` (${unavailable})` : ''}`, () => {
  it('done when 1: resumes across two runs, and the word given in the first comes back in the second', async () => {
    const spec = specOf(user);
    const cli = childCli(projectDir);
    const registry = await registryFor(cli);
    const flow = writeFlow(registry, user);

    await runOnce('run-1', flow, registry, 'remember zebra');
    expect(reasonsOf('run-1')).toBe('');
    expect(laneOf('run-1')).toBe('done');
    // The child ran as the login.
    expect(cli.reports[0]!.uid).toBe(spec.user.uid);
    const firstId = cli.reports[0]!.id;
    expect(readHarnessSession(db!, REF)!.sessionId).toBe(firstId);

    await runOnce('run-2', flow, registry, 'repeat the word');
    expect(laneOf('run-2')).toBe('done');
    expect(cli.seen[1]!.resume).toBe(firstId);
    expect(cli.reports[1]!.answer).toBe('zebra');
    expect(phasesOf('run-2')).not.toContain('session-lost');
    expect(phasesOf('run-2')).not.toContain('session-not-kept');
    expect(JSON.parse(readFileSync(join(projectDir, 'cards', 'a', 'result.json'), 'utf8'))).toEqual({ summary: 'zebra' });
    // The kernel's own store holds no transcript.
    expect(existsSync(join(storeDir(), 'session'))).toBe(false);
  });

  it('done when 2: the kept files are the login\'s, and neither a third user nor the login\'s reach extends past them', async () => {
    const spec = specOf(user);
    const third = specOf(other);
    const cli = childCli(projectDir);
    const registry = await registryFor(cli);
    await runOnce('run-1', writeFlow(registry, user), registry, 'remember zebra');
    const id = cli.reports[0]!.id;

    const slot = runAsSessionSlot(storeDir(), spec.user.uid);
    const parent = runAsSessionParent(storeDir());
    // The kernel sees the login's directory (it owns the parent) and cannot read inside it.
    expect([lstatSync(slot).uid, lstatSync(slot).mode & 0o7777]).toEqual([spec.user.uid, 0o700]);
    expect(() => readdirSync(slot)).toThrow(/EACCES/);
    expect([statSync(parent).uid, statSync(parent).gid, statSync(parent).mode & 0o7777]).toEqual([process.getuid!(), spec.user.gid, 0o710]);
    expect(statSync(storeDir()).mode & 0o777).toBe(0o700);

    // Every kept entry is the login's: files 0600, directories 0700, no link.
    const listed = asLoginInParent(spec, 'cd -P "$1" && find . -printf "%U %m %y %P\\n"', String(spec.user.uid));
    expect(listed.status).toBe(0);
    const entries = listed.stdout.trim().split('\n');
    expect(entries.some((l) => l.endsWith(`${id}.jsonl`))).toBe(true);
    for (const line of entries) {
      const [uid, mode, type] = line.split(' ');
      expect(Number(uid), line).toBe(spec.user.uid);
      expect(mode, line).toBe(type === 'd' ? '700' : '600');
      expect(['d', 'f'], line).toContain(type!);
    }

    // A third user can read none of it, by any path, nor even enter the kernel's directories above it.
    const transcript = entries.map((l) => l.split(' ')[3]!).find((p) => p.endsWith(`${id}.jsonl`))!;
    for (const script of [`cat "${join(slot, transcript)}"`, `ls "${storeDir()}"`, `ls "${parent}"`, `ls "${slot}"`]) {
      const r = callRunAsHelper(third, ['/bin/sh', '-c', script]);
      expect(r.status, script).not.toBe(0);
    }
    // The login itself cannot read the state DB, the journal, the kernel's baseline, or list the kernel's key directory.
    for (const script of [
      `cat "${join(dataDir, 'conduit.sqlite')}"`, `cat "${join(dataDir, 'journal.sqlite')}"`,
      `cat "${join(storeDir(), 'run-as-baseline.json')}"`, `ls "${storeDir()}"`, `cat ../run-as-baseline.json`, 'ls ..', 'ls .',
    ]) {
      const r = callRunAsHelper(spec, ['/bin/sh', '-c', script], undefined, { cwd: parent });
      expect(r.status, script).not.toBe(0);
    }
    // Between calls the login cannot add, rename or remove anything in the parent, its own directory included.
    for (const script of [`mkdir x`, `mv ${spec.user.uid} moved`, `ln -s / ${spec.user.uid}-link`, `rmdir ${spec.user.uid}`]) {
      expect(asLoginInParent(spec, script).status, script).not.toBe(0);
    }
    expect(lstatSync(slot).isDirectory()).toBe(true);
  });

  it('done when 3: symlinks the child plants, in its config dir and in the kept session, are not followed or kept', async () => {
    const spec = specOf(user);
    const cli = childCli(projectDir, (i) => (i === 0 ? 'links' : ''));
    const registry = await registryFor(cli);
    const flow = writeFlow(registry, user);
    await runOnce('run-1', flow, registry, 'remember zebra');
    expect(laneOf('run-1')).toBe('done');
    expect(phasesOf('run-1')).not.toContain('session-not-kept');
    const id = cli.reports[0]!.id;

    // Planted in the config dir during the call: none was kept, and nothing they point at.
    const kept = asLoginInParent(spec, 'cd -P "$1" && find . -printf "%y %P\\n"', String(spec.user.uid));
    expect(kept.status).toBe(0);
    expect(kept.stdout).not.toContain('planted');
    expect(kept.stdout.split('\n').some((l) => l.startsWith('l '))).toBe(false);

    // Planted in the kept session directly, by the login: a link beside the transcript, one in the session's
    // directory, and one in place of a file the session kept.
    const plant = asLoginInParent(
      spec,
      'cd -P "$1" && cd -P session/projects/* && ln -s /etc/hostname planted.jsonl && ln -s / "$2/planted-dir" && rm "$2/notes.txt" && ln -s /etc/hostname "$2/notes.txt"',
      String(spec.user.uid), id,
    );
    expect(plant.stderr).toBe('');
    expect(plant.status).toBe(0);
    await runOnce('run-2', flow, registry, 'repeat the word');
    expect(laneOf('run-2')).toBe('done');
    expect(cli.reports[1]!.answer).toBe('zebra');
    // What the child found staged: the transcript only, and no link.
    expect(cli.reports[1]!.links).toBe(0);
    expect(cli.reports[1]!.staged).toBe(1);
  });

  it('done when 4: conduit session drop removes the key\'s files as the login, and the stored id', async () => {
    const spec = specOf(user);
    const cli = childCli(projectDir);
    const registry = await registryFor(cli);
    await runOnce('run-1', writeFlow(registry, user), registry, 'remember zebra');
    expect(lstatSync(runAsSessionSlot(storeDir(), spec.user.uid)).uid).toBe(spec.user.uid);

    const errs: string[] = [];
    const lines: string[] = [];
    const deps: CliDeps = {
      io: { out: (l) => lines.push(l), err: (l) => errs.push(l) }, now: () => 1_000, db: db!, adapter: throwingModel,
      runEngine: async () => {}, prereqs: [{ name: 'noop', check: () => ({ ok: true }) }],
    };
    const code = await main(['session', 'drop', 'orchestrator', 'wake', 'acme/repo', '7'], deps);
    expect(errs).toEqual([]);
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('dropped');
    expect(existsSync(storeDir())).toBe(false);
    expect(readHarnessSession(db!, REF)).toBeNull();
  });

  it('issue #232: a backup has the login\'s session, and the restored files continue the conversation', async () => {
    const spec = specOf(user);
    const cli = childCli(projectDir);
    const registry = await registryFor(cli);
    const flow = writeFlow(registry, user);
    await runOnce('run-1', flow, registry, 'remember zebra');

    const folder = join(dataDir, 'backup');
    const { manifest } = createBackup({ stateDbPath: join(dataDir, 'conduit.sqlite'), journalDbPath: join(dataDir, 'journal.sqlite') }, folder);
    expect(manifest.sessions).toEqual({ included: 1, skipped: [] });
    expect(verifyBackup(folder).problems).toEqual([]);
    const copy = harnessSessionDir(join(folder, HARNESS_SESSIONS_DIRNAME), REF.flow, REF.station, REF.key);
    expect(existsSync(join(copy, 'run-as-baseline.json'))).toBe(true);

    // Lose the live files. The kernel cannot chown, so here the login unpacks its own; scripts/test-container-backup.sh
    // runs the documented restore as root.
    removeHarnessSessionDir(storeDir());
    ensureHarnessSessionDir(storeDir(), REF);
    ensureRunAsSessionSlot(storeDir(), spec);
    cpSync(join(copy, 'run-as-baseline.json'), join(storeDir(), 'run-as-baseline.json'));
    const tar = spawnSync('tar', ['-C', runAsSessionSlot(copy, spec.user.uid), '-cf', '-', '.']).stdout;
    const unpacked = callRunAsHelper(spec, ['/bin/sh', '-c', 'cd -P "$0" && exec tar -xf - --no-same-owner', String(spec.user.uid)], tar, {
      cwd: runAsSessionParent(storeDir()),
    });
    expect(unpacked).toMatchObject({ status: 0 });

    await runOnce('run-2', flow, registry, 'repeat the word');
    expect(cli.reports[1]!.answer).toBe('zebra');
    expect(phasesOf('run-2')).not.toContain('session-lost');
    expect(phasesOf('run-2')).not.toContain('session-baseline-missing');
  });

  it('session drop without the switch capabilities refuses, and drops neither the files nor the id', async () => {
    const spec = specOf(user);
    const cli = childCli(projectDir);
    const registry = await registryFor(cli);
    await runOnce('run-1', writeFlow(registry, user), registry, 'remember zebra');
    const id = cli.reports[0]!.id;
    db!.close();
    db = null;
    // A child of this process without the ambient capabilities starts with none.
    lowerSwitchCapabilities();
    const r = spawnSync(process.execPath, [join(originalCwd, 'src', 'cli', 'main.ts'), 'session', 'drop', 'orchestrator', 'wake', 'acme/repo', '7'], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', CONDUIT_STATE_DB: join(dataDir, 'conduit.sqlite'), CONDUIT_JOURNAL_DB: join(dataDir, 'journal.sqlite') },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.stderr).toContain('some files may already be gone');
    expect(r.stderr).toContain('CAP_SETUID');
    expect(r.status).toBe(1);
    db = openConduitDB({ stateDbPath: join(dataDir, 'conduit.sqlite'), journalDbPath: join(dataDir, 'journal.sqlite') });
    expect(readHarnessSession(db, REF)!.sessionId).toBe(id);
    expect(lstatSync(runAsSessionSlot(storeDir(), spec.user.uid)).uid).toBe(spec.user.uid);
  });

  it('a stage that fails partway starts a fresh session with session-lost, and the child finds nothing staged', async () => {
    const spec = specOf(user);
    const cli = childCli(projectDir);
    const registry = await registryFor(cli);
    const flow = writeFlow(registry, user);
    await runOnce('run-1', flow, registry, 'remember zebra');
    const id = cli.reports[0]!.id;
    // A directory the login's own helper cannot read, inside the kept session.
    const broke = asLoginInParent(spec, 'cd -P "$1" && cd -P session/projects/*/"$2" && mkdir unreadable && echo x > unreadable/f && chmod 000 unreadable', String(spec.user.uid), id);
    expect(broke.status).toBe(0);

    await runOnce('run-2', flow, registry, 'repeat the word');
    expect(laneOf('run-2')).toBe('done');
    expect(cli.seen[1]!.resume).toBeUndefined();
    expect(cli.reports[1]!.staged).toBe(0);
    expect(cli.reports[1]!.answer).toBe('unknown');
    expect(phasesOf('run-2')).toContain('session-lost');
  });

  describe('sessions kept in one mode and resumed in another', () => {
    it('kept without run_as, then run_as turned on: a fresh session with session-lost', async () => {
      // Without run_as the fake child runs as the kernel's user; it writes its output where the kernel can read it.
      const cli = childCli(projectDir);
      const registry = await registryFor(cli);
      await runOnce('run-1', writeFlow(registry, undefined), registry, 'remember zebra');
      expect(laneOf('run-1')).toBe('done');
      const firstId = cli.reports[0]!.id;
      expect(storedSessionPresent(storeDir(), firstId)).toBe(true);

      await runOnce('run-2', writeFlow(registry, user), registry, 'repeat the word');
      expect(laneOf('run-2')).toBe('done');
      expect(cli.seen[1]!.resume).toBeUndefined();
      expect(cli.reports[1]!.answer).toBe('unknown');
      expect(phasesOf('run-2')).toContain('session-lost');
      expect(readHarnessSession(db!, REF)!.sessionId).toBe(cli.reports[1]!.id);
    });

    it('kept under run_as, then run_as turned off: a fresh session with session-lost', async () => {
      const cli = childCli(projectDir);
      const registry = await registryFor(cli);
      await runOnce('run-1', writeFlow(registry, user), registry, 'remember zebra');
      expect(laneOf('run-1')).toBe('done');
      // The login's output file stays in the owned dir; the kernel's next attempt removes it before invoking.
      await runOnce('run-2', writeFlow(registry, undefined), registry, 'repeat the word');
      expect(reasonsOf('run-2')).toBe('');
      expect(laneOf('run-2')).toBe('done');
      expect(cli.seen[1]!.resume).toBeUndefined();
      expect(phasesOf('run-2')).toContain('session-lost');
      expect(storedSessionPresent(storeDir(), cli.reports[1]!.id)).toBe(true);
    });

    it('the login changed between runs: a fresh session with session-lost, and the first login\'s files stay its own', async () => {
      const first = specOf(user);
      const second = specOf(other);
      const cli = childCli(projectDir);
      const registry = await registryFor(cli);
      await runOnce('run-1', writeFlow(registry, user), registry, 'remember zebra');
      await runOnce('run-2', writeFlow(registry, other), registry, 'repeat the word');
      expect(laneOf('run-2')).toBe('done');
      expect(cli.reports[1]!.uid).toBe(second.user.uid);
      expect(cli.reports[1]!.answer).toBe('unknown');
      expect(phasesOf('run-2')).toContain('session-lost');
      expect(lstatSync(runAsSessionSlot(storeDir(), first.user.uid)).uid).toBe(first.user.uid);
      expect(lstatSync(runAsSessionSlot(storeDir(), second.user.uid)).uid).toBe(second.user.uid);
      expect(statSync(runAsSessionParent(storeDir())).gid).toBe(second.user.gid);
      // The second login cannot read the first login's session.
      const r = callRunAsHelper(second, ['/bin/sh', '-c', `ls ${first.user.uid}`], undefined, { cwd: runAsSessionParent(storeDir()) });
      expect(r.status).not.toBe(0);

      // Back to the first login: the stored id is the second login's session, which the first does not hold.
      await runOnce('run-3', writeFlow(registry, user), registry, 'repeat the word');
      expect(laneOf('run-3')).toBe('done');
      expect(phasesOf('run-3')).toContain('session-lost');

      // Drop removes both logins' directories, each as its owner.
      const code = await main(['session', 'drop', 'orchestrator', 'wake', 'acme/repo', '7'], {
        io, now: () => 1_000, db: db!, adapter: throwingModel, runEngine: async () => {}, prereqs: [],
      } as CliDeps);
      expect(code).toBe(0);
      expect(existsSync(storeDir())).toBe(false);
    });
  });

  /**
   * What a process of a login holding a descriptor to `run-as/` (opened through a session helper's /proc entries)
   * can do while the kernel has it open to the login's group, for making or removing a directory there: the test
   * opens it as the kernel does, runs `script` as `spec` in it, and closes it again.
   */
  function plantDuringWindow(spec: RunAsSpec, script: string, ...args: string[]): void {
    const fd = openSync(runAsSessionParent(storeDir()), FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
    try {
      fchmodKeepingSetgid(fd, 0o1730);
      const r = asLoginInParent(spec, script, ...args);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    } finally {
      fchmodKeepingSetgid(fd, 0o710);
      closeSync(fd);
    }
  }

  /** A directory `spec` owns, mode 0755, outside the session store, holding one file: what a planted link points at. */
  function loginDir(spec: RunAsSpec, name: string): string {
    // The project root is the kernel's; give the login a directory it can make its target in.
    mkdirSync(join(projectDir, 'cards', name), { recursive: true });
    chmodSync(join(projectDir, 'cards', name), 0o777);
    const path = join(projectDir, 'cards', name, 'target');
    const r = callRunAsHelper(spec, ['/bin/sh', '-c', 'mkdir -m 0755 "$0" && echo keep > "$0/keep"', path]);
    expect(r.stderr).toBe('');
    return path;
  }

  describe('entries a login plants in run-as/ while it is open (review of #182)', () => {
    it('a symlink named with another login\'s uid: that login\'s call holds with a sentence, and the link\'s target keeps its mode', async () => {
      const first = specOf(user);
      const second = specOf(other);
      const cli = childCli(projectDir);
      const registry = await registryFor(cli);
      await runOnce('run-1', writeFlow(registry, user), registry, 'remember zebra');
      const target = loginDir(second, 'second');
      plantDuringWindow(first, 'ln -s "$1" "$2"', target, String(second.user.uid));

      await runOnce('run-2', writeFlow(registry, other), registry, 'repeat the word');
      expect(laneOf('run-2')).toBe('hold');
      expect(reasonsOf('run-2')).toContain(`cannot make its session directory for run_as user '${other}'`);
      expect(reasonsOf('run-2')).toContain('is not a directory owned by');
      expect(cli.reports).toHaveLength(1);
      expect(statSync(target).mode & 0o777).toBe(0o755);
      expect(lstatSync(runAsSessionSlot(storeDir(), second.user.uid)).isSymbolicLink()).toBe(true);
    });

    it('a regular file named with another login\'s uid: that login\'s call holds with a sentence', async () => {
      const first = specOf(user);
      const second = specOf(other);
      const cli = childCli(projectDir);
      const registry = await registryFor(cli);
      await runOnce('run-1', writeFlow(registry, user), registry, 'remember zebra');
      plantDuringWindow(first, 'echo planted > "$1"', String(second.user.uid));

      await runOnce('run-2', writeFlow(registry, other), registry, 'repeat the word');
      expect(laneOf('run-2')).toBe('hold');
      expect(reasonsOf('run-2')).toContain('is not a directory owned by');
      expect(cli.reports).toHaveLength(1);
    });

    it('a symlink named with its own uid in place of its directory: its next call holds, and the link\'s target keeps its mode', async () => {
      const first = specOf(user);
      const cli = childCli(projectDir);
      const registry = await registryFor(cli);
      const flow = writeFlow(registry, user);
      await runOnce('run-1', flow, registry, 'remember zebra');
      const target = loginDir(first, 'first');
      plantDuringWindow(first, 'rm -rf "$2" && ln -s "$1" "$2"', target, String(first.user.uid));

      await runOnce('run-2', flow, registry, 'repeat the word');
      expect(laneOf('run-2')).toBe('hold');
      expect(reasonsOf('run-2')).toContain(`cannot make its session directory for run_as user '${user}'`);
      expect(reasonsOf('run-2')).toContain('is not a directory owned by');
      expect(cli.reports).toHaveLength(1);
      expect(statSync(target).mode & 0o777).toBe(0o755);
      expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('keep\n');
    });

    it('drop removes planted files, links and directories as their owner, and follows no link', async () => {
      const first = specOf(user);
      const cli = childCli(projectDir);
      const registry = await registryFor(cli);
      await runOnce('run-1', writeFlow(registry, user), registry, 'remember zebra');
      const target = loginDir(first, 'first');
      writeFileSync(join(projectDir, 'kernel-file'), 'kernel\n');
      plantDuringWindow(
        first,
        'echo x > junk-file && ln -s "$1" junk-link && ln -s "$2" junk-kernel-link && mkdir junk-dir && echo y > junk-dir/f && ln -s "$1" junk-dir/inner-link',
        target, projectDir,
      );

      const errs: string[] = [];
      const code = await main(['session', 'drop', 'orchestrator', 'wake', 'acme/repo', '7'], {
        io: { out: () => {}, err: (l: string) => errs.push(l) }, now: () => 1_000, db: db!, adapter: throwingModel,
        runEngine: async () => {}, prereqs: [],
      } as CliDeps);
      expect(errs).toEqual([]);
      expect(code).toBe(0);
      expect(existsSync(storeDir())).toBe(false);
      expect(readHarnessSession(db!, REF)).toBeNull();
      // What the links pointed at is untouched.
      expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('keep\n');
      expect(statSync(target).mode & 0o777).toBe(0o755);
      expect(readFileSync(join(projectDir, 'kernel-file'), 'utf8')).toBe('kernel\n');
      expect(existsSync(join(projectDir, 'flow.yaml'))).toBe(true);
    });
  });

  it('conduit doctor: the run_as check verifies the session directory next to the state DB', async () => {
    const result = await checkRunAs(user!, { sessionsRoot: join(dataDir, HARNESS_SESSIONS_DIRNAME) });
    expect(result).toEqual({ ok: true, detail: expect.stringContaining('switch, cgroup kill and session directory verified') });
    // The scratch key it used is gone.
    expect(readdirSync(join(dataDir, HARNESS_SESSIONS_DIRNAME))).toEqual([]);
  });
});

/**
 * Issue #191, in the engine image: a deterministic station with
 * `worker.switch_caps: keep` is started with CAP_SETUID and CAP_SETGID, and no
 * other child gets them.
 *
 * Run by scripts/run-as-container-test.sh, where this process (the stand-in
 * kernel) runs as `conduit` with only those two capabilities, in its
 * permitted, inheritable, ambient and bounding sets. The `conduit run` and
 * `conduit doctor` cases start the real CLI, which lowers the two from its
 * ambient set at start as a deployed kernel does. Elsewhere skipped with the
 * reason; CONDUIT_REQUIRE_RUN_AS=1 makes it fail instead.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { RUN_AS_TEST_USER_ENV, runAsRequired } from '../worker/containment-fixture-files';
import { holdsSwitchCapabilities, lowerSwitchCapabilities, passSwitchCapabilities, readCapabilitySets, SWITCH_CAPS_MISSING } from '../worker/run-as';
import { runDeterministic } from '../worker/deterministic';
import { containedSpawn } from '../worker/harness-contained-spawn';
import { resolveContainment } from '../worker/cgroup-containment';
import { openConduitDB, DEFAULT_RUN_ID } from '../persistence/db';
import { ensureCheckpointSchema } from '../checkpoint/checkpoint';
import { loadFlow } from '../flow/load';
import { runExecutor } from './executor';
import type { RunEngineArgs } from '../cli/main';
import type { ModelAdapter } from '../worker/adapter';
import { createHarnessRegistry, type HarnessAdapter } from '../worker/harness-adapter';

const MAIN = resolve(import.meta.dir, '../cli/main.ts');
const BOTH = 0xc0n; // CAP_SETUID (7) and CAP_SETGID (6)

const user = process.env[RUN_AS_TEST_USER_ENV];
const caps = readCapabilitySets();
const unavailable =
  process.platform !== 'linux'
    ? `switch_caps needs Linux (platform ${process.platform})`
    : user === undefined || user === ''
      ? `${RUN_AS_TEST_USER_ENV} is not set; scripts/run-as-container-test.sh runs this file in the engine image`
      : caps === undefined || !holdsSwitchCapabilities(caps)
        ? 'this process does not hold CAP_SETUID and CAP_SETGID; scripts/run-as-container-test.sh grants them'
        : undefined;
const runIt = unavailable === undefined || runAsRequired();
if (!runIt) process.stderr.write(`executor-deterministic-switch-caps.container.test.ts: skipping: ${unavailable}\n`);
const describeIt = runIt ? describe : describe.skip;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-switch-caps-'));
  chmodSync(dir, 0o755);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The capability fields of a /proc/<pid>/status text, as numbers. */
function capFields(status: string): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const field of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
    const match = new RegExp(`^${field}:\\s*([0-9a-fA-F]+)`, 'm').exec(status);
    if (match?.[1] === undefined) throw new Error(`no ${field} in status:\n${status}`);
    out[field] = BigInt(`0x${match[1]}`);
  }
  const nnp = /^NoNewPrivs:\s*(\d)/m.exec(status);
  out.NoNewPrivs = BigInt(nnp?.[1] ?? '-1');
  return out;
}

/**
 * A station command: writes its own status, and its parent's (the kernel's,
 * since the cgroup wrapper execs the command), then waits for `release` when
 * asked to, then switches to the test login when asked to.
 */
function stationScript(name: string, opts: { wait?: boolean; switchTo?: string } = {}): string {
  const path = join(dir, `${name}.sh`);
  writeFileSync(
    path,
    [
      '#!/bin/sh',
      `cat /proc/$$/status > "${dir}/${name}.status"`,
      // The kernel lowers its ambient set once the spawn returns, and this script can run before that. So give
      // it up to 5 s, and keep the last status either way: one that never lowers them is recorded as it is.
      `n=0`,
      `while cat /proc/$PPID/status > "${dir}/${name}.kernel.status"; [ $n -lt 100 ]; do`,
      `  grep -q '^CapAmb:[[:space:]]*0*$' "${dir}/${name}.kernel.status" && break`,
      `  sleep 0.05; n=$((n+1))`,
      `done`,
      ...(opts.wait
        ? [`i=0`, `while [ ! -e "${dir}/release" ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done`]
        : []),
      ...(opts.switchTo !== undefined
        ? [`exec setpriv --reuid=${opts.switchTo} --regid=${opts.switchTo} --clear-groups --inh-caps=-all --ambient-caps=-all -- id -u`]
        : []),
      '',
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  return path;
}

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function flowYaml(command: string, keep: boolean, args: string[] = []): string {
  return `
flow: switch-caps
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 5, max_tokens: 1000 }
  per_card: { max_execution_attempts: 1 }
  liveness: { no_progress_minutes: 3 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: switcher
    worker:
      kind: deterministic
      command: ${command}
      args: [${args.map((a) => JSON.stringify(a)).join(', ')}]${keep ? '\n      switch_caps: keep' : ''}
    outputs: [uid.txt]
    next: done
`;
}

/** The output of the last CLI call, shown when a check of its run fails. */
let lastOut = '';

/** Run the real CLI as a kernel would be run, optionally prefixed (setpriv). */
function cli(args: string[], prefix: string[] = []): { status: number | null; out: string } {
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    CONDUIT_STATE_DB: join(dir, 'state.sqlite'),
    CONDUIT_JOURNAL_DB: join(dir, 'journal.sqlite'),
    CONDUIT_API_KEY: 'unused',
    CONDUIT_BASE_URL: 'http://127.0.0.1:9',
    CONDUIT_PROJECT_ROOT: dir,
  };
  const argv = [...prefix, process.execPath, MAIN, ...args];
  // A test file that ran earlier in this process may have lowered its ambient set (the bun runner picks the
  // file order), so the kernel under test gets the two capabilities the way a deployed one is started with them.
  const result = passSwitchCapabilities(() => spawnSync(argv[0]!, argv.slice(1), { cwd: dir, env, timeout: 60_000 }));
  lastOut = `${result.stdout?.toString() ?? ''}${result.stderr?.toString() ?? ''}`;
  return { status: result.status, out: lastOut };
}

/** The entry card's state and terminal reasons, read from the run's databases. */
function entryCard(): { lane: string; status: string; attempt: number; reasons: string[] } {
  const state = new Database(join(dir, 'state.sqlite'), { readonly: true });
  const card = state.query('SELECT id, lane, status, attempt FROM cards WHERE parent_id IS NULL').get() as {
    id: string; lane: string; status: string; attempt: number;
  } | null;
  state.close();
  if (card === null) throw new Error(`no entry card; the CLI printed:\n${lastOut}`);
  const journal = new Database(join(dir, 'journal.sqlite'), { readonly: true });
  const reasons = (journal.query("SELECT reason FROM card_log WHERE card_id = ? AND kind = 'terminal'").all(card.id) as Array<{ reason: string }>).map((r) => r.reason);
  journal.close();
  return { ...card, reasons };
}

function loginUid(name: string): string {
  const result = spawnSync('id', ['-u', name]);
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`id -u ${name} failed: ${result.error?.message ?? result.stderr.toString().trim()}`);
  }
  return result.stdout.toString().trim();
}

describeIt(`issue #191: worker.switch_caps in the engine image${unavailable !== undefined ? ` (${unavailable})` : ''}`, () => {
  // ── Done when 1 ──────────────────────────────────────────────────────────
  it('conduit run: a keyed station switches to the login with setpriv and gets its uid', () => {
    const args = [`--reuid=${user}`, `--regid=${user}`, '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--', 'id', '-u'];
    writeFileSync(join(dir, 'flow.yaml'), flowYaml('setpriv', true, args));
    const run = cli(['run', 'flow.yaml', '--project-root', dir, '--input-inline', 'go']);
    expect(run.out).not.toContain('FAIL');
    expect(entryCard().lane).toBe('done');
    expect(readFileSync(join(dir, 'uid.txt'), 'utf8').trim()).toBe(loginUid(user!));
  });

  it('conduit run: the same station without the key cannot switch, as at 7178e06', () => {
    const args = [`--reuid=${user}`, `--regid=${user}`, '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--', 'id', '-u'];
    writeFileSync(join(dir, 'flow.yaml'), flowYaml('setpriv', false, args));
    cli(['run', 'flow.yaml', '--project-root', dir, '--input-inline', 'go']);
    const card = entryCard();
    expect(card.lane).toBe('scrap');
    expect(card.reasons.join('\n')).toContain('Operation not permitted');
    expect(existsSync(join(dir, 'uid.txt'))).toBe(false);
  });

  it('conduit run: the keyed process holds SETUID and SETGID in all four sets and nothing the kernel lacks', () => {
    const script = stationScript('keyed', { switchTo: user! });
    writeFileSync(join(dir, 'flow.yaml'), flowYaml(script, true));
    cli(['run', 'flow.yaml', '--project-root', dir, '--input-inline', 'go']);
    expect(entryCard().lane).toBe('done');
    const station = capFields(readFileSync(join(dir, 'keyed.status'), 'utf8'));
    const kernel = capFields(readFileSync(join(dir, 'keyed.kernel.status'), 'utf8'));
    expect(station.CapAmb).toBe(BOTH);
    expect(station.CapPrm).toBe(BOTH);
    expect(station.CapEff).toBe(BOTH);
    expect(station.CapInh & BOTH).toBe(BOTH);
    // Nothing beyond the kernel: its permitted set, its inheritable and bounding sets unchanged.
    expect(station.CapPrm & ~kernel.CapPrm).toBe(0n);
    expect(station.CapInh).toBe(kernel.CapInh);
    expect(station.CapBnd).toBe(kernel.CapBnd);
    // The kernel itself lowered them from its ambient set at start, and has them lowered again while the station runs.
    expect(kernel.CapAmb).toBe(0n);
    expect(station.NoNewPrivs).toBe(kernel.NoNewPrivs);
    expect(readFileSync(join(dir, 'uid.txt'), 'utf8').trim()).toBe(loginUid(user!));
  });

  it('conduit run under no_new_privs: the keyed station keeps no_new_privs and still switches', () => {
    const script = stationScript('keyed', { switchTo: user! });
    writeFileSync(join(dir, 'flow.yaml'), flowYaml(script, true));
    cli(['run', 'flow.yaml', '--project-root', dir, '--input-inline', 'go'], ['setpriv', '--no-new-privs', '--']);
    expect(entryCard().lane).toBe('done');
    const station = capFields(readFileSync(join(dir, 'keyed.status'), 'utf8'));
    expect(station.NoNewPrivs).toBe(1n);
    expect(station.CapAmb).toBe(BOTH);
    expect(readFileSync(join(dir, 'uid.txt'), 'utf8').trim()).toBe(loginUid(user!));
  });

  // ── Done when 4 ──────────────────────────────────────────────────────────
  it('conduit run without the capabilities: the keyed station holds with a sentence and runs nothing', () => {
    const script = stationScript('keyed');
    writeFileSync(join(dir, 'flow.yaml'), flowYaml(script, true));
    // The kernel started without the two: no inheritable and no ambient set, so its permitted set is empty.
    cli(['run', 'flow.yaml', '--project-root', dir, '--input-inline', 'go'], ['setpriv', '--inh-caps=-all', '--ambient-caps=-all', '--']);
    const card = entryCard();
    expect(card.status).toBe('held');
    expect(card.lane).toBe('switcher');
    expect(card.attempt).toBe(0);
    expect(card.reasons).toEqual([
      `deterministic station 'switcher' keeps the switch capabilities (worker.switch_caps: keep), and ${SWITCH_CAPS_MISSING}`,
    ]);
    expect(existsSync(join(dir, 'keyed.status'))).toBe(false);
  });

  it('conduit doctor <flow>: names the problem without the capabilities, and passes with them', () => {
    writeFileSync(join(dir, 'flow.yaml'), flowYaml('setpriv', true));
    const without = cli(['doctor', 'flow.yaml'], ['setpriv', '--inh-caps=-all', '--ambient-caps=-all', '--']);
    expect(without.out).toContain(
      `switch-caps: FAIL — station 'switcher' keeps the switch capabilities (worker.switch_caps: keep), and ${SWITCH_CAPS_MISSING}`,
    );
    const granted = cli(['doctor', 'flow.yaml']);
    expect(granted.out).toContain(
      "switch-caps: ok — station 'switcher' keeps the switch capabilities: a child started with them holds CAP_SETUID and CAP_SETGID in its ambient set",
    );
  });

  // ── Done when 2 ──────────────────────────────────────────────────────────
  describe('no leak while the keyed station runs', () => {
    beforeAll(() => {
      // As the kernel does at start (src/cli/main.ts).
      lowerSwitchCapabilities();
    });

    it('a harness child, a second deterministic station and a transform call started meanwhile see no ambient capabilities', async () => {
      const keyedScript = stationScript('keyed', { wait: true });
      const plainScript = stationScript('plain');
      const directScript = stationScript('direct');
      const harnessStatus = join(dir, 'harness.status');

      // Run A: the keyed station, through the executor. Its command waits for `release`.
      writeFileSync(join(dir, 'a.yaml'), flowYaml(keyedScript, true).replace('outputs: [uid.txt]', 'outputs: []'));
      const a = loadFlow(join(dir, 'a.yaml'));
      if (!a.ok) throw new Error(JSON.stringify(a.errors));
      const dbA = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
      ensureCheckpointSchema(dbA.getStateDb());
      dbA.insertCard({ run_id: DEFAULT_RUN_ID, id: 'entry', parent_id: null, lane: 'switcher', status: 'ready', attempt: 0, wave: 0, owned_paths: [] });
      const throwingModel: ModelAdapter = { async call() { throw new Error('no model call in run A'); } };
      const runA = runExecutor({ db: dbA, flow: a.flow, now: () => 1000, adapter: throwingModel, io: { out: () => {}, err: () => {} } } as RunEngineArgs);
      await until(() => existsSync(join(dir, 'keyed.status')));

      // Run B, while A's station runs: a deterministic station without the key, then a harness station
      // whose adapter starts its child through the harness spawn path, then a transform station.
      const containment = await resolveContainment();
      const harness: HarnessAdapter = {
        name: 'fake-harness',
        reportsUsage: true,
        canRestrictTools: true,
        async probeBinary() {
          return { present: true };
        },
        async invoke() {
          const lines: string[] = [];
          await new Promise<void>((done, fail) => {
            try {
              containedSpawn(containment)(
                { command: '/bin/cat', args: ['/proc/self/status'], cwd: dir, env: { PATH: '/usr/bin:/bin' } },
                { onLine: (line) => lines.push(line), onStderr: () => {}, onExit: () => done() },
              );
            } catch (err) {
              fail(err);
            }
          });
          writeFileSync(harnessStatus, lines.join('\n'));
          writeFileSync(join(dir, 'result.json'), JSON.stringify({ summary: 'ok' }));
          return { outputs: [], usage: { tokens: 1, cost: 0 } };
        },
      };
      const registry = createHarnessRegistry([harness]);
      // A transform call makes no child process; it runs on the kernel's own thread, so the
      // model call records that thread's ambient set.
      let transformThreadAmbient: bigint | undefined;
      const model: ModelAdapter = {
        async call() {
          transformThreadAmbient = capFields(readFileSync('/proc/thread-self/status', 'utf8')).CapAmb;
          return { text: JSON.stringify({ summary: 'ok' }), inputTokens: 1, outputTokens: 1, costUsd: 0 };
        },
      };
      writeFileSync(join(dir, 'p.md'), 'Summarize.');
      writeFileSync(
        join(dir, 'b.yaml'),
        `
flow: switch-caps-b
project_root: .
flow_version: 1
budgets:
  run: { wall_clock_minutes: 5, max_tokens: 100000 }
  per_card: { max_execution_attempts: 1 }
  liveness: { no_progress_minutes: 3 }
terminal_lanes: [done, scrap, hold]
stations:
  - id: plain
    worker: { kind: deterministic, command: ${plainScript} }
    next: coder
  - id: coder
    worker:
      kind: harness
      harness: fake-harness
      model: m
      prompt_file: p.md
      prompt_version: "1"
      tools: [Read]
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    outputs: [result.json]
    next: summarize
  - id: summarize
    worker:
      kind: transform
      model: m
      prompt_file: p.md
      prompt_version: "1"
      output_schema:
        fields:
          - { name: summary, type: string, required: true }
    outputs: [summary.json]
    next: done
`,
      );
      const b = loadFlow(join(dir, 'b.yaml'), { harnessRegistry: registry });
      if (!b.ok) throw new Error(JSON.stringify(b.errors));
      const dbB = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
      ensureCheckpointSchema(dbB.getStateDb());
      dbB.insertCard({
        run_id: DEFAULT_RUN_ID, id: 'entry', parent_id: null, lane: 'plain', status: 'ready', attempt: 0, wave: 0,
        owned_paths: ['harness.status', 'result.json'],
      });
      await runExecutor({ db: dbB, flow: b.flow, projectRoot: dir, now: () => 1000, adapter: model, io: { out: () => {}, err: () => {} }, harnessRegistry: registry } as RunEngineArgs);

      // A second deterministic station of A's own kind, started directly, also meanwhile.
      const direct = await runDeterministic({ command: directScript, args: [] }, { allowlist: [directScript], cwd: dir });
      expect(direct.ok).toBe(true);

      // A is still running: the keyed process has not been released.
      expect(existsSync(join(dir, 'release'))).toBe(false);
      writeFileSync(join(dir, 'release'), '');
      await runA;
      const terminal = (target: typeof dbA) =>
        target.getCardLog('entry').flatMap((e) => (e.kind === 'terminal' ? [e.reason] : []));
      expect(terminal(dbA)).toEqual([]);
      expect(terminal(dbB)).toEqual([]);
      expect(dbA.getCard(DEFAULT_RUN_ID, 'entry')!.lane).toBe('done');
      expect(dbB.getCard(DEFAULT_RUN_ID, 'entry')!.lane).toBe('done');

      expect(capFields(readFileSync(join(dir, 'keyed.status'), 'utf8')).CapAmb).toBe(BOTH);
      expect(capFields(readFileSync(join(dir, 'plain.status'), 'utf8')).CapAmb).toBe(0n);
      expect(capFields(readFileSync(join(dir, 'direct.status'), 'utf8')).CapAmb).toBe(0n);
      expect(capFields(readFileSync(harnessStatus, 'utf8')).CapAmb).toBe(0n);
      expect(transformThreadAmbient).toBe(0n);
      dbA.close();
      dbB.close();
    }, 60_000);
  });
});

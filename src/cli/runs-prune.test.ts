/**
 * `conduit runs prune` (issue #222), and what the other commands do with a run
 * whose files it removed. Everything lives in a temp directory.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { EXIT_PASS_REFUSED, EXIT_RUN_LEASE_CONFLICT } from '../run/run-passes';
import { getRunCleanup, isRunCleaned } from '../run/run-cleanup';
import { emptyReport } from '../run/run-folder';
import { leaseClaimFor, leaseClock } from '../run/run-lock';
import { main, type CliDeps, type RunEngineArgs } from './main';
import { readPruneOutcome } from './runs-prune';

const describeLinux = process.platform === 'linux' ? describe : describe.skip;
const now = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;

describeLinux('conduit runs prune', () => {
  let dir: string;
  let flowPath: string;
  let db: ConduitDB;
  /** How the engine double leaves the entry card. */
  let finish: 'done' | 'ready';
  const saved = { ...process.env };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'conduit-runs-prune-'));
    process.env.CONDUIT_STATE_DB = join(dir, 'state.db');
    process.env.CONDUIT_JOURNAL_DB = join(dir, 'journal.db');
    db = openConduitDB({ stateDbPath: process.env.CONDUIT_STATE_DB, journalDbPath: process.env.CONDUIT_JOURNAL_DB });
    finish = 'done';
    flowPath = writeFlow('retention: { completed_days: 14, failed_days: 14, keep: ["*.md"] }');
  });
  afterEach(() => {
    db.close();
    process.env = { ...saved };
    rmSync(dir, { recursive: true, force: true });
  });

  function writeFlow(retention: string, name = 'flow.yaml'): string {
    const path = join(dir, name);
    writeFileSync(path, `flow: f
project_root: .
flow_version: 1
defaults: { workspace: per_run }
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [bun] } }
stations:
  - { id: a, next: done, inputs: [in.json], worker: { kind: deterministic, command: bun, args: [-v] } }
${retention}
`);
    return path;
  }
  const engine = async ({ db: d, runId, projectRoot }: RunEngineArgs): Promise<void> => {
    writeFileSync(join(projectRoot!, 'out.txt'), 'o'.repeat(5000));
    writeFileSync(join(projectRoot!, 'report.md'), 'r');
    d.appendJournalSpan({ runId: runId!, cardId: `entry-${runId}`, station: 'a', attempt: 0, name: 'a.harness', usage: { model: 'm', inputTokens: 100, outputTokens: 20, costUsd: 0.5 } });
    if (finish === 'done') d.getStateDb().query("UPDATE cards SET lane = 'done', status = 'complete' WHERE run_id = ? AND status = 'ready'").run(runId!);
  };
  let beforeLease: (() => Promise<unknown>) | undefined;
  async function cli(...argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const deps: CliDeps = {
      io: { out: (l) => out.push(l), err: (l) => err.push(l) }, now, db, runEngine: engine,
      adapter: { call: async () => { throw new Error('no model here'); } }, prereqs: [{ name: 'noop', check: () => ({ ok: true }) }],
      containment: async () => {
        const hook = beforeLease;
        beforeLease = undefined;
        await hook?.();
        return { mechanism: 'process-group', reason: 'test' };
      },
    };
    const code = await main(argv, deps);
    return { code, out: out.join('\n'), err: err.join('\n'), json: () => JSON.parse(out.join('\n')) };
  }
  const folder = (id: string) => join(dir, '.conduit', 'runs', id);
  const files = (id: string) => (existsSync(folder(id)) ? readdirSync(folder(id)).sort() : null);
  const start = (id: string, ...rest: string[]) => cli('run', flowPath, '--run-id', id, '--input-inline', '{"n":1}', ...rest);
  const age = (id: string): void => {
    db.getStateDb().query('UPDATE runs SET created_at = ?1, last_active_at = ?1 WHERE run_id = ?2').run(now() - 30 * DAY, id);
    for (const path of ['', ...readdirSync(folder(id), { recursive: true }).map(String)]) utimesSync(join(folder(id), path), 1, 1);
    const journal = new Database(join(dir, 'journal.db'));
    journal.query("UPDATE journal SET created_at = unixepoch() - 30 * 86400 WHERE run_id = ?").run(id);
    journal.close();
  };
  async function oldRun(id: string, ends: 'done' | 'ready' = 'done'): Promise<void> {
    finish = ends;
    await start(id);
    finish = 'done';
    age(id);
  }

  it('removes the files of an old run and says what it did', async () => {
    await oldRun('r1');
    await start('new');
    const { code, out } = await cli('runs', 'prune', flowPath);
    expect(code).toBe(0);
    expect(out).toContain('removed r1 (completed): 2 file(s)');
    expect(out).toContain('1 kept');
    expect(out).toContain('keep new: within_limit: completed_days is 14');
    expect(files('r1')).toEqual(['report.md']);
    expect(files('new')).toEqual(['in.json', 'out.txt', 'report.md']);
  });

  it('--json prints one conduit.runs-prune/v1 object on stdout', async () => {
    await oldRun('r1');
    await start('new');
    mkdirSync(folder('stray'));
    const { code, json, err } = await cli('runs', 'prune', flowPath, '--json');
    expect(code).toBe(0);
    expect(json()).toEqual({
      schema: 'conduit.runs-prune/v1', flow_path: flowPath, dry_run: false,
      removed: [{
        run_id: 'r1', kind: 'completed', last_active_at: expect.stringMatching(/^\d{4}-.*Z$/), removed_files: 2, kept_files: 1,
        freed_bytes: expect.any(Number), folder_removed: false,
      }],
      kept: [{ run_id: 'new', reason: 'within_limit', detail: 'completed_days is 14', last_active_at: expect.any(String), past_limit: false }],
      unknown_folders: ['stray'], freed_bytes: expect.any(Number),
      size_bytes_before: null, size_bytes_after: null, max_size_bytes: null, alert: null,
    });
    expect(err).toContain('removed r1');
  });

  it('--dry-run changes nothing on disk or in the DB', async () => {
    await oldRun('r1');
    const tables = () => {
      const state = db.getStateDb();
      const names = state.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      return JSON.stringify(names.map(({ name }) => state.query(`SELECT * FROM "${name}"`).all()));
    };
    const before = tables();
    const { code, json } = await cli('runs', 'prune', flowPath, '--dry-run', '--json');
    expect(code).toBe(0);
    expect(json()).toMatchObject({ dry_run: true, removed: [{ run_id: 'r1', removed_files: 2, kept_files: 1 }] });
    expect(json().freed_bytes).toBeGreaterThanOrEqual(5000);
    expect(tables()).toBe(before);
    // Detection kills what a dead engine left, and `confirm` must not start it either.
    const detect = spyOn(await import('../worker/cgroup-containment'), 'resolveContainment');
    try {
      flowPath = writeFlow('retention: { completed_days: 14, confirm: { command: bun, args: [-v] } }');
      expect((await cli('runs', 'prune', flowPath, '--dry-run', '--json')).json().removed).toHaveLength(1);
      expect(detect).not.toHaveBeenCalled();
    } finally {
      detect.mockRestore();
    }
    expect(files('r1')).toEqual(['in.json', 'out.txt', 'report.md']);
  });

  it('a flow without the block loses nothing', async () => {
    flowPath = writeFlow('');
    await oldRun('r1');
    for (const extra of [[], ['--dry-run'], ['--json']]) {
      const { code, err } = await cli('runs', 'prune', flowPath, ...extra);
      expect(code).toBe(1);
      expect(err).toContain('has no retention block, so nothing is ever removed');
    }
    expect(files('r1')).toEqual(['in.json', 'out.txt', 'report.md']);
  });

  it.each([
    [['runs']], [['runs', 'clean', 'FLOW']], [['runs', 'prune']], [['runs', 'prune', 'FLOW', '--dryrun']], [['runs', 'prune', 'FLOW', 'other.yaml']],
    [['runs', 'prune', 'FLOW', '-n']],
  ])('refuses arguments it does not know: %j', async (argv) => {
    await oldRun('r1');
    const { code, err } = await cli(...argv.map((a) => (a === 'FLOW' ? flowPath : a)));
    expect(code).toBe(1);
    expect(err).toContain('usage: conduit runs prune');
    expect(files('r1')).toHaveLength(3);
  });

  it('gives its errors as codes', async () => {
    expect((await cli('runs', 'prune', join(dir, 'none.yaml'), '--json')).json()).toMatchObject({ schema: 'conduit.error/v1', code: 'invalid_flow' });
    expect((await cli('runs', 'prune', '--json')).json()).toMatchObject({ code: 'usage' });
    db.getStateDb().query('INSERT INTO retention_passes (flow, holder_pid, holder_start_time, holder_clock) VALUES (?, ?, ?, ?)')
      .run(flowPath, process.ppid, leaseClaimFor(process.ppid, 0).startTime, leaseClock());
    const locked = await cli('runs', 'prune', flowPath, '--json');
    expect(locked.json()).toMatchObject({ code: 'run_locked' });
    expect(readPruneOutcome(locked.out, locked.code)).toEqual({ busy: true });
    // A dry run takes no lock.
    expect((await cli('runs', 'prune', flowPath, '--dry-run')).code).toBe(0);
  });

  it('reads the outcome of a pass for the listener', async () => {
    const ok = await cli('runs', 'prune', flowPath, '--json');
    expect(readPruneOutcome(ok.out, 0)).toEqual({ alert: null });
    expect(readPruneOutcome(JSON.stringify({ ...ok.json(), alert: 'full' }), 0)).toEqual({ alert: 'full' });
    const bad = await cli('runs', 'prune', join(dir, 'none.yaml'), '--json');
    expect(readPruneOutcome(bad.out, 1)).toEqual({ error: expect.stringContaining('none.yaml') });
    expect(readPruneOutcome('', 137)).toEqual({ error: 'conduit runs prune exited with 137 and printed no conduit.runs-prune/v1 result' });
  });

  // ── The other commands ───────────────────────────────────────────────────

  it('status and usage give the same figures afterwards, and status says when the files went', async () => {
    await oldRun('r1');
    const read = async () => [(await cli('run', 'status', '--run', 'r1')).out, (await cli('run', 'usage', '--run', 'r1')).out, (await cli('run', 'status', '--run', 'r1', '--json')).json()] as const;
    const [status, usage, json] = await read();
    expect(json.files_removed_at).toBeNull();
    await cli('runs', 'prune', flowPath);
    const [after, usageAfter, jsonAfter] = await read();
    const { startedAt, finishedAt } = getRunCleanup(db, 'r1')!;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const at = iso(finishedAt!);
    expect(after.split('\n').filter((l) => !l.startsWith('files: '))).toEqual(status.split('\n'));
    expect(after).toContain(`files: removed ${at} by the flow's retention rules; the run cannot be resumed`);
    expect(usageAfter).toBe(usage);
    expect(jsonAfter).toEqual({ ...json, files_removal_started_at: iso(startedAt), files_removed_at: at });
  });

  it('resume of a cleaned run is refused and says why', async () => {
    await oldRun('r1', 'ready');
    expect((await cli('run', 'status', '--run', 'r1')).out).toContain('resume with');
    await cli('runs', 'prune', flowPath);
    const resumed = await cli('resume', flowPath, '--run', 'r1');
    expect(resumed.code).toBe(1);
    expect(resumed.err).toContain("by the flow's retention rules");
    expect(files('r1')).toEqual(['report.md']);
    expect((await cli('resume', flowPath, '--run', 'r1', '--json')).json()).toMatchObject({ schema: 'conduit.error/v1', message: expect.stringContaining('retention') });
    expect((await cli('run', 'status', '--run', 'r1')).out).not.toContain('resume with');
  });

  it('status does not offer to resume a cleaned run that the listener stopped resuming', async () => {
    await oldRun('r1', 'ready');
    db.getStateDb().query("UPDATE runs SET status = 'running', resume_stopped = 1, holder_pid = 1073741824, holder_start_time = 1, holder_clock = ? WHERE run_id = 'r1'")
      .run(JSON.stringify(['00000000-0000-4000-8000-000000000000', null, null]));
    db.getStateDb().query(`INSERT INTO ingress_events (event_id, received_at, spawn_state, spawn_attempts, flow_id, flow_path, run_id, substrate_json)
      VALUES ('e1', 1, 'spawned', 1, 'f', ?, 'r1', '{}')`).run(flowPath);
    const status = async () => (await cli('run', 'status', '--run', 'r1')).out;
    expect(await status()).toMatch(/the listener stopped trying\..*resume with/);
    await cli('runs', 'prune', flowPath);
    expect(await status()).not.toContain('resume with');
  });

  it('a resume of every run of the flow skips it and drives the others', async () => {
    await oldRun('r1', 'ready');
    finish = 'ready';
    await start('r2');
    await cli('runs', 'prune', flowPath);
    finish = 'done';
    const { code, err } = await cli('resume', flowPath);
    expect(code).toBe(0);
    expect(err).toContain('r1');
    expect(db.getRun('r2')!.outcome).toBe('complete');
    expect(files('r1')).toEqual(['report.md']);
  });

  it('a cleaned run takes a new pass, which starts with the kept files', async () => {
    await oldRun('r1');
    await cli('runs', 'prune', flowPath);
    writeFileSync(join(folder('r1'), 'report.md'), 'from pass 1');
    const pass = await cli('run', flowPath, '--run-id', 'r1', '--input-inline', '{"n":2}', '--append-pass');
    expect(pass.code).toBe(0);
    expect(files('r1')).toEqual(['in.json', 'out.txt', 'report.md']);
    expect(JSON.parse(readFileSync(join(folder('r1'), 'in.json'), 'utf8'))).toEqual({ n: 2 });
    expect(isRunCleaned(db, 'r1')).toBe(false);
    expect((await cli('run', 'status', '--run', 'r1', '--json')).json()).toMatchObject({ files_removed_at: null, passes: { last: 2 } });
  });

  it('stopped recovery blocks a pass until the files are gone, since then no work is left to resume', async () => {
    await oldRun('r1');
    db.getStateDb().query("UPDATE runs SET resume_stopped = 1 WHERE run_id = 'r1'").run();
    const pass = () => cli('run', flowPath, '--run-id', 'r1', '--input-inline', '{"n":2}', '--append-pass');
    const passes = async () => (await cli('run', 'status', '--run', 'r1', '--json')).json().passes;
    expect((await pass()).code).toBe(EXIT_PASS_REFUSED);
    expect(await passes()).toMatchObject({ can_append: false, blocked_by: 'recovery_stopped' });
    await cli('runs', 'prune', flowPath);
    expect(await passes()).toMatchObject({ can_append: true });
    expect((await pass()).code).toBe(0);
    expect(db.getStateDb().query("SELECT resume_stopped FROM runs WHERE run_id = 'r1'").get()).toEqual({ resume_stopped: 0 });
  });

  it.each([[[]], [['--project-root']]])('a new pass first finishes a cleanup that was interrupted %j', async (flag) => {
    await oldRun('r1');
    writeFileSync(join(folder('r1'), 'old-checkout.txt'), 'half gone');
    age('r1');
    db.getStateDb().query("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES ('r1', 'r1', unixepoch(), '[\"*.md\"]')").run();
    const root = flag.length > 0 ? ['--project-root', folder('r1')] : [];
    expect((await cli('run', flowPath, '--run-id', 'r1', '--input-inline', '{"n":2}', '--append-pass', ...root)).code).toBe(0);
    expect(files('r1')).toEqual(['in.json', 'out.txt', 'report.md']);
    expect(getRunCleanup(db, 'r1')).toBeNull();
  });

  it('a new pass deletes nothing once the flow has no retention block', async () => {
    await oldRun('r1');
    db.getStateDb().query("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES ('r1', 'r1', unixepoch(), '[]')").run();
    writeFlow('');
    const pass = await cli('run', flowPath, '--run-id', 'r1', '--input-inline', '{"n":2}', '--append-pass');
    expect(pass.code).toBe(EXIT_PASS_REFUSED);
    expect(pass.err).toContain('no longer has a retention block');
    expect(files('r1')).toEqual(['in.json', 'out.txt', 'report.md']);
    expect(getRunCleanup(db, 'r1')!.finishedAt).toBeNull();
  });

  it('a new pass is refused while old files cannot be removed', async () => {
    await oldRun('r1');
    db.getStateDb().query("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES ('r1', 'r1', unixepoch(), '[]')").run();
    // In production, another login's directory or a mount.
    const clean = spyOn(await import('../run/run-folder'), 'cleanRunFolder').mockImplementation(() => ({ ...emptyReport(), left: { count: 1, samples: ['stuck (EACCES)'] } }));
    try {
      const pass = await cli('run', flowPath, '--run-id', 'r1', '--input-inline', '{"n":2}', '--append-pass', '--json');
      expect(pass.code).toBe(EXIT_PASS_REFUSED);
      expect(pass.json()).toMatchObject({ code: 'pass_refused', message: expect.stringContaining('stuck (EACCES)') });
    } finally {
      clean.mockRestore();
    }
    expect(getRunCleanup(db, 'r1')!.finishedAt).toBeNull();
    expect(db.getRun('r1')).toMatchObject({ outcome: 'complete', holder_pid: null });
    expect((await cli('run', 'status', '--run', 'r1', '--json')).json()).toMatchObject({ files_removal_started_at: expect.stringMatching(/^2/), files_removed_at: null });
    expect(JSON.parse(readFileSync(join(folder('r1'), 'in.json'), 'utf8'))).toEqual({ n: 1 });
  });

  it('a pass that fails to seed does not bring back an input the cleanup removed', async () => {
    await oldRun('r1');
    db.getStateDb().query("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES ('r1', 'r1', unixepoch(), '[\"*.md\"]')").run();
    const insert = spyOn(db, 'insertCard').mockImplementation(() => { throw new Error('disk full'); });
    try {
      await expect(cli('run', flowPath, '--run-id', 'r1', '--input-inline', '{"n":2}', '--append-pass')).rejects.toThrow('disk full');
    } finally {
      insert.mockRestore();
    }
    expect(files('r1')).toEqual(['report.md']);
  });

  it('nor one that another process removed between the look at the input and the lease', async () => {
    await oldRun('r1');
    beforeLease = () => cli('runs', 'prune', flowPath);
    const insert = spyOn(db, 'insertCard').mockImplementation(() => { throw new Error('disk full'); });
    try {
      await expect(cli('run', flowPath, '--run-id', 'r1', '--input-inline', '{"n":2}', '--append-pass')).rejects.toThrow('disk full');
    } finally {
      insert.mockRestore();
    }
    expect(getRunCleanup(db, 'r1')!.finishedAt).not.toBeNull();
    expect(files('r1')).toEqual(['report.md']);
  });

  it('a cleaned run with unfinished cards takes no pass, and the message says what to do', async () => {
    await oldRun('r1', 'ready');
    await cli('runs', 'prune', flowPath);
    const { code, err } = await cli('run', flowPath, '--run-id', 'r1', '--input-inline', '{"n":2}', '--append-pass');
    expect(code).toBe(EXIT_PASS_REFUSED);
    expect(err).toContain('conduit run delete');
  });

  it('asking for a cleaned run again reports it and leaves no empty folder behind', async () => {
    flowPath = writeFlow('retention: { completed_days: 14 }');
    await oldRun('r1');
    await cli('runs', 'prune', flowPath);
    expect(files('r1')).toBeNull();
    const again = await start('r1');
    expect(again.code).toBe(0);
    expect(again.out).toContain('files: removed');
    expect(files('r1')).toBeNull();
  });

  it('run delete refuses a run with a live process, and deletes the cleanup record with the run', async () => {
    await oldRun('r1');
    await cli('runs', 'prune', flowPath);
    const holder = (pid: number | null) => db.getStateDb().query('UPDATE runs SET holder_pid = ?, holder_start_time = ?, holder_clock = ? WHERE run_id = ?')
      .run(pid, pid === null ? null : pid === 2 ** 30 ? 1 : leaseClaimFor(pid, 0).startTime, leaseClock(), 'r1');
    holder(process.ppid);
    const refused = await cli('run', 'delete', '--run', 'r1');
    expect(refused.code).toBe(EXIT_RUN_LEASE_CONFLICT);
    expect(refused.err).toContain(String(process.ppid));
    expect(db.getRun('r1')).not.toBeNull();
    // A delete that fails puts the dead holder back.
    holder(2 ** 30);
    const drop = spyOn(db, 'deleteRun').mockImplementation(() => { throw new Error('disk full'); });
    try {
      await expect(cli('run', 'delete', '--run', 'r1')).rejects.toThrow('disk full');
    } finally {
      drop.mockRestore();
    }
    expect(db.getRun('r1')!.holder_pid).toBe(2 ** 30);
    holder(null);
    expect((await cli('run', 'delete', '--run', 'r1')).code).toBe(0);
    expect([db.getRun('r1'), isRunCleaned(db, 'r1')]).toEqual([null, false]);
  });
});

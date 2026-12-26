/**
 * Which run folders a pass removes, and every reason it keeps one (issue #222).
 * Everything here lives in a temp directory.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, linkSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import type { Card, FlowConfig, FlowRetention } from '../types/kernel';
import { newResumeClaim } from '../ingress/gated-resume';
import { acquireResumeLease } from './interruption';
import { finishRunCleanup, getRunCleanup, isRunCleaned, subflowChildRunId } from './run-cleanup';
import { acquireRunLease, leaseClaimFor, leaseClock } from './run-lock';
import { claimDailyPass, forgetDailyPass, pruneRunFolders, releasePruneLock, takePruneLock, type RetentionDeps } from './retention';
import { cleanRunFolder, emptyReport } from './run-folder';
import { getRunState } from './run-state';

const NOW = 1_800_000_000;
const DAY = 86_400;
const DEAD_PID = 2 ** 30;
/** A clock from another boot: proof that nothing its holder started still runs. */
const OTHER_BOOT = JSON.stringify(['00000000-0000-4000-8000-000000000000', null, null]);

const describeLinux = process.platform === 'linux' ? describe : describe.skip;

describeLinux('run folder retention (issue #222)', () => {
  let base: string;
  let root: string;
  let flowPath: string;
  let db: ConduitDB;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'conduit-retention-'));
    root = join(base, 'project');
    flowPath = join(base, 'flow.yaml');
    mkdirSync(root);
    db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  });
  afterEach(() => {
    db.close();
    rmSync(base, { recursive: true, force: true });
  });

  const folder = (id: string) => join(root, '.conduit', 'runs', id);
  const files = (id: string): string[] => (existsSync(folder(id)) ? readdirSync(folder(id), { recursive: true }).map(String).sort() : []);
  const sql = (text: string, ...args: Array<string | number | null>) => db.getStateDb().query(text).run(...args);

  type Card_ = [lane: string, status: Card['status']];
  /** A run that ended `days` ago with one file, `out.txt`. */
  function run(id: string, over: {
    status?: string; outcome?: string | null; days?: number; cards?: Card_[]; root?: string; flow?: string; bytes?: number; folder?: boolean;
  } = {}): void {
    const { status = 'done', outcome = 'complete', days = 30, cards = [['done', 'complete']], bytes = 10 } = over;
    db.insertRun({
      run_id: id, flow: over.flow ?? flowPath, project_root: over.root ?? folder(id), input_fingerprint: 'fp', status, outcome: outcome ?? undefined,
    });
    sql('UPDATE runs SET created_at = ?, last_active_at = ? WHERE run_id = ?', NOW - (days + 5) * DAY, NOW - days * DAY, id);
    cards.forEach(([lane, st], i) => db.insertCard({
      run_id: id, id: i === 0 ? `entry-${id}` : `c${i}`, parent_id: null, lane, status: st, attempt: 1, wave: 0, owned_paths: [], rework_count: 0,
    }));
    if (over.folder === false) return;
    mkdirSync(folder(id), { recursive: true });
    writeFileSync(join(folder(id), 'out.txt'), 'x'.repeat(bytes));
  }
  const holder = (id: string, pid: number, start: number | null, clock: string | null) =>
    sql('UPDATE runs SET holder_pid = ?, holder_start_time = ?, holder_clock = ?, lease_acquired_at = ? WHERE run_id = ?', pid, start, clock, NOW - 40 * DAY, id);
  const live = (id: string) => holder(id, process.ppid, leaseClaimFor(process.ppid, NOW).startTime, leaseClock());

  /** Give everything in the run folders, which this test just wrote, an old modification time. */
  function backdate(at = 0): void {
    const runs = join(root, '.conduit/runs');
    for (const entry of existsSync(runs) ? readdirSync(runs, { recursive: true, withFileTypes: true }) : []) {
      lutimesSync(join(entry.parentPath, entry.name), at, at);
    }
  }
  function prune(retention: Partial<FlowRetention>, over: Partial<RetentionDeps> & { dryRun?: boolean; asWritten?: boolean } = {}) {
    const { dryRun = false, asWritten = false, ...deps } = over;
    if (!asWritten) backdate();
    const flow = { project_root: root, retention: { keep: [], ...retention } } as unknown as FlowConfig;
    return pruneRunFolders({ db, now: () => NOW, redriveCap: 3, cgroup: null, ...deps }, flow, flowPath, dryRun);
  }
  const BOTH = { completedDays: 14, failedDays: 14 };
  const reasons = (r: Awaited<ReturnType<typeof prune>>): Record<string, string> => Object.fromEntries(r.kept.map((k) => [k.runId, k.reason]));
  const removed = (r: Awaited<ReturnType<typeof prune>>) => r.removed.map((x) => x.runId);

  // ── What goes ────────────────────────────────────────────────────────────

  it('removes completed and failed runs past their limits, and keeps their history', async () => {
    run('done');
    run('halted', { status: 'halted', outcome: 'halted', cards: [['a', 'ready']] });
    run('scrapped', { status: 'halted', outcome: 'halted', cards: [['scrap', 'scrapped']] });
    run('recent', { days: 13 });
    db.appendJournalSpan({ runId: 'done', cardId: 'entry-done', station: 'a', attempt: 0, name: 'a.harness' });
    sql("UPDATE runs SET last_active_at = ? WHERE run_id = 'done'", NOW - 30 * DAY);
    // The journal stamps the span with the real clock, which may be before or after NOW.
    const later = Math.max(NOW, Math.floor(Date.now() / 1000)) + 30 * DAY;
    const report = await prune(BOTH, { now: () => later });
    expect(new Set(removed(report))).toEqual(new Set(['done', 'halted', 'scrapped', 'recent']));
    expect(readdirSync(join(root, '.conduit/runs'))).toEqual([]);
    expect(report.removed.find((r) => r.runId === 'halted')!.kind).toBe('failed');
    expect(db.getRun('done')).toMatchObject({ status: 'done', outcome: 'complete', holder_pid: null });
    expect(db.getCard('done', 'entry-done')).not.toBeNull();
    expect(db.getJournalSpansForRun('done')).toHaveLength(1);
    expect(getRunState(db, 'halted', NOW).status).toBe('halted');
    expect(getRunCleanup(db, 'done')!.finishedAt).not.toBeNull();
  });

  it('a kind without a limit is never removed by age', async () => {
    run('done', { days: 9999 });
    run('failed', { status: 'halted', outcome: 'halted', cards: [['a', 'ready']], days: 9999 });
    const report = await prune({ failedDays: 0 });
    expect(removed(report)).toEqual(['failed']);
    expect(reasons(report)).toEqual({ done: 'within_limit' });
    expect(files('done')).toEqual(['out.txt']);
  });

  it('a second pass has nothing to do, and a cleaned run is not on the kept list', async () => {
    run('done');
    await prune(BOTH);
    const again = await prune(BOTH);
    expect([again.removed, again.kept]).toEqual([[], []]);
  });

  it('keeps files that match, and leaves a run alone when every file does', async () => {
    run('mixed');
    writeFileSync(join(folder('mixed'), 'report.md'), 'r');
    run('all-kept');
    writeFileSync(join(folder('all-kept'), 'report.md'), 'r');
    rmSync(join(folder('all-kept'), 'out.txt'));
    const report = await prune({ ...BOTH, keep: ['**/*.md'] });
    expect(files('mixed')).toEqual(['report.md']);
    expect(removed(report)).toEqual(['mixed']);
    expect(reasons(report)).toEqual({ 'all-kept': 'nothing_to_remove' });
    expect(isRunCleaned(db, 'all-kept')).toBe(false);
  });

  it("does not touch another flow's runs or a folder with no recorded run", async () => {
    run('other', { flow: join(base, 'other.yaml') });
    mkdirSync(folder('stray'), { recursive: true });
    writeFileSync(join(folder('stray'), 'f'), '');
    const report = await prune({ completedDays: 0, failedDays: 0 });
    expect(report).toMatchObject({ removed: [], kept: [], unknownFolders: ['stray'] });
    expect([files('other'), files('stray')]).toEqual([['out.txt'], ['f']]);
  });

  it('refuses a flow without the block', async () => {
    run('done');
    const flow = { project_root: root } as unknown as FlowConfig;
    await expect(pruneRunFolders({ db, now: () => NOW, redriveCap: 3, cgroup: null }, flow, flowPath, false)).rejects.toThrow('no retention block');
    expect(files('done')).toEqual(['out.txt']);
  });

  // ── What stays ───────────────────────────────────────────────────────────

  const event = (id: string, runId: string, state: string, attempts = 1) => sql(`
    INSERT INTO ingress_events (event_id, received_at, spawn_state, spawn_attempts, flow_id, flow_path, run_id, substrate_json)
    VALUES (?, ?, ?, ?, 'f', ?, ?, '{}')`, id, (NOW - 50 * DAY) * 1000, state, attempts, flowPath, runId);
  const halted = { status: 'halted', outcome: 'halted', cards: [['a', 'ready']] as Card_[] };

  const KEEP: Array<[reason: string, what: string, seed: () => void]> = [
    ['live_process', 'a live driver', () => { run('r'); live('r'); }],
    ['live_process', 'a live pooled worker of a dead driver', () => {
      run('r', halted);
      sql("INSERT INTO active_workers (run_id, card_id, station, worker_id, lease_until, pid, pid_start_time) VALUES ('r', 'c', 'a', 'w', 0, ?, ?)",
        process.ppid, leaseClaimFor(process.ppid, NOW).startTime);
    }],
    ['live_process', 'a dead driver whose commands may still run', () => { run('r', { ...halted, status: 'running', outcome: null }); holder('r', DEAD_PID, 2 ** 40, leaseClock()); }],
    ['held', 'a held card', () => run('r', { ...halted, cards: [['a', 'held']] })],
    ['held', 'a card in the hold lane beside finished ones', () => run('r', { ...halted, cards: [['done', 'complete'], ['hold', 'held']] })],
    ['parked', 'a rate-limit park', () => run('r', { ...halted, outcome: 'parked' })],
    ['queued', 'an accepted event', () => { run('r'); event('e1', 'r', 'accepted'); }],
    ['queued', 'a failed launch under the cap', () => { run('r', { status: 'running', outcome: null, cards: [] }); event('e1', 'r', 'failed'); }],
    ['queued', 'a reserved resume', () => { run('r', halted); sql("UPDATE runs SET resume_claim = ? WHERE run_id = 'r'", newResumeClaim()); }],
    ['queued', 'a reply that waits to resume it', () => {
      run('r', halted);
      sql("INSERT INTO pending_hitl_resumes (run_id, card_id, station, attempt) VALUES ('r', 'entry-r', 'a', 1)");
    }],
    ['pending_pass', 'an event waiting to be the next pass', () => {
      run('r');
      event('e1', 'r', 'spawned');
      event('e2', 'r', 'coalesced');
      db.upsertKeyedRun({ runId: 'r', flowId: 'f', flowPath, runKey: ['k'], maxPasses: null });
      db.setKeyedRunPending('r', 'e2');
    }],
    ['waiting_for_resume', 'an interrupted run the listener resumes', () => {
      run('r', { ...halted, status: 'running', outcome: null });
      holder('r', DEAD_PID, 1, OTHER_BOOT);
      event('e1', 'r', 'spawned');
    }],
    ['unknown_state', 'a run status this version does not know', () => run('r', { status: 'archived' })],
    ['unknown_state', 'an outcome this version does not know', () => run('r', { outcome: 'paused' })],
    ['unknown_state', 'a card status this version does not know', () => run('r', { cards: [['a', 'sleeping' as Card['status']]] })],
    ['folder_refused', 'a run recorded with another project root', () => run('r', { root: '/nonexistent' })],
  ];
  it.each(KEEP)('keeps a run: %s, %s', async (reason, _what, seed) => {
    seed();
    const report = await prune({ completedDays: 0, failedDays: 0, maxSizeBytes: 1 });
    expect(reasons(report)).toEqual({ r: reason });
    expect(removed(report)).toEqual([]);
    expect(files('r')).toEqual(['out.txt']);
    expect(isRunCleaned(db, 'r')).toBe(false);
  });

  it('removes an interrupted run once automatic recovery has stopped', async () => {
    run('r', { ...halted, status: 'running', outcome: null });
    holder('r', DEAD_PID, 1, OTHER_BOOT);
    event('e1', 'r', 'spawned');
    sql("UPDATE runs SET resume_stopped = 1 WHERE run_id = 'r'");
    expect(removed(await prune(BOTH))).toEqual(['r']);
    // The dead holder stays: `run status` reads from it how the run stopped.
    expect(db.getRun('r')!.holder_pid).toBe(DEAD_PID);
  });

  it('an accepted event that has used its launch attempts does not keep the run', async () => {
    run('r');
    event('ev', 'r', 'accepted', 2);
    expect(reasons(await prune(BOTH))).toEqual({ r: 'queued' });
    sql('UPDATE ingress_events SET spawn_attempts = 3');
    expect(removed(await prune(BOTH))).toEqual(['r']);
  });

  it('counts the limit from the last activity, not the start', async () => {
    run('r', { days: 2 });
    sql('UPDATE runs SET created_at = ? WHERE run_id = ?', NOW - 400 * DAY, 'r');
    expect(reasons(await prune(BOTH))).toEqual({ r: 'within_limit' });
  });

  it('a folder that is a link is refused, and what it names is left alone', async () => {
    run('r', { folder: false });
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'precious'), 'p');
    mkdirSync(join(root, '.conduit/runs'), { recursive: true });
    symlinkSync(outside, folder('r'));
    const report = await prune(BOTH);
    expect(reasons(report)).toEqual({ r: 'folder_refused' });
    expect(readFileSync(join(outside, 'precious'), 'utf8')).toBe('p');
    expect(existsSync(folder('r'))).toBe(true);
  });

  // ── Subflow children ─────────────────────────────────────────────────────

  describe('a subflow child works in its parent\'s folder', () => {
    const child = (over: Parameters<typeof run>[1] = {}) => run('child', { flow: join(base, 'child.yaml'), root: folder('parent'), folder: false, ...over });

    it('is cleaned with the parent, and cannot resume either', async () => {
      run('parent', halted);
      child({ ...halted });
      expect(removed(await prune(BOTH))).toEqual(['parent']);
      expect(getRunCleanup(db, 'child')).toMatchObject({ folderRunId: 'parent' });
      expect(acquireResumeLease(db, 'child', NOW, 1)).toEqual({ acquired: false, cleaned: true });
    });
    it.each([
      ['live_process', () => { child(); live('child'); }],
      ['held', () => child({ ...halted, cards: [['a', 'held']] })],
      ['parked', () => child({ ...halted, outcome: 'parked' })],
    ] as Array<[string, () => void]>)('keeps the parent folder when the child is %s', async (reason, seed) => {
      run('parent');
      seed();
      const report = await prune(BOTH);
      expect(reasons(report)).toEqual({ parent: reason });
      expect(report.kept[0]!.detail).toContain("run 'child' works in its folder");
      expect(files('parent')).toEqual(['out.txt']);
    });
    it.each([
      ['live', () => { run('parent'); live('parent'); }],
      ['held', () => run('parent', { ...halted, cards: [['a', 'held']] })],
      ['resumable', () => { run('parent', { ...halted, status: 'running', outcome: null }); holder('parent', DEAD_PID, 1, OTHER_BOOT); event('e1', 'parent', 'spawned'); }],
    ] as Array<[string, () => void]>)('a finished child does not free the folder of a %s parent', async (_what, seed) => {
      seed();
      child();
      expect(removed(await prune(BOTH))).toEqual([]);
      expect(files('parent')).toEqual(['out.txt']);
    });
    it('counts the activity of the child', async () => {
      run('parent');
      child({ days: 1 });
      expect(reasons(await prune(BOTH))).toEqual({ parent: 'within_limit' });
    });
    it("a pass over the child's own flow leaves the parent's folder alone", async () => {
      run('parent');
      child();
      const flow = { project_root: root, retention: { keep: [], completedDays: 0 } } as unknown as FlowConfig;
      const report = await pruneRunFolders({ db, now: () => NOW, redriveCap: 3, cgroup: null }, flow, join(base, 'child.yaml'), false);
      expect([report.removed, report.kept]).toEqual([[], []]);
      expect(files('parent')).toEqual(['out.txt']);
    });
    it('a later pass of the parent runs a new child', () => {
      run('parent');
      const first = subflowChildRunId(db, 'parent', 'sub', 1);
      expect(subflowChildRunId(db, 'parent', 'sub', 1)).toBe(first);
      sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, finished_at, keep_json) VALUES (?, 'parent', 1, 2, '[]')", first);
      expect(subflowChildRunId(db, 'parent', 'sub', 1)).not.toBe(first);
    });
  });

  // ── Size ─────────────────────────────────────────────────────────────────

  describe('max_size_gb', () => {
    const MB = 1_000_000;
    it('removes the oldest completed runs until the rest fit, and never a failed one early', async () => {
      run('failed', { ...halted, days: 9, bytes: MB });
      run('old', { days: 8, bytes: MB });
      run('mid', { days: 7, bytes: MB });
      run('new', { days: 6, bytes: MB });
      const report = await prune({ maxSizeBytes: 2.5 * MB });
      expect(removed(report)).toEqual(['old', 'mid']);
      expect(reasons(report)).toEqual({ failed: 'within_limit', new: 'within_limit' });
      expect(report.sizeBefore!).toBeGreaterThan(4 * MB - 1);
      expect(report.sizeAfter!).toBeLessThan(2.5 * MB);
      expect(report.alert).toBeNull();
    });
    it('alerts when the folders are still over it, naming the first kept run', async () => {
      run('failed', { ...halted, days: 9, bytes: MB });
      const report = await prune({ maxSizeBytes: 1000 });
      expect(removed(report)).toEqual([]);
      expect(report.alert).toContain('over max_size_gb');
      expect(report.alert).toContain("'failed' (within_limit");
    });
    describe('files with hard links in two run folders', () => {
      const link = (from: string, to: string) => linkSync(join(folder(from), 'big'), join(folder(to), 'big'));
      const big = (id: string) => writeFileSync(join(folder(id), 'big'), 'b'.repeat(1_000_000));
      const both = async (over: Partial<FlowRetention>) => {
        const dry = await prune(over, { dryRun: true });
        const real = await prune(over);
        // The second folder's links are fewer once the first is gone. Only the totals must agree.
        const plain = (r: typeof real) => ({ ...r, dryRun: false, removed: r.removed.map((x) => ({ ...x, report: { ...x.report, linked: null } })) });
        expect(plain(dry)).toEqual(plain(real));
        return real;
      };

      it('count once, and are freed with the last link', async () => {
        run('a');
        big('a');
        run('b', { days: 20 });
        link('a', 'b');
        const report = await both({ ...BOTH, maxSizeBytes: 1e9 });
        expect(removed(report)).toEqual(['a', 'b']);
        expect(report.sizeBefore).toBeGreaterThan(1_000_000);
        expect(report.sizeBefore).toBeLessThan(1_100_000);
        expect(report.removed[0]!.report.freedBytes).toBeLessThan(100_000);
        expect(report.removed[1]!.report.freedBytes).toBeGreaterThan(1_000_000);
        expect(report.sizeAfter).toBe(0);
      });

      it('go when every folder that holds one can go early', async () => {
        for (const [id, days] of [['a', 5], ['b', 4]] as const) {
          run(id, { days });
          rmSync(join(folder(id), 'out.txt'));
        }
        big('a');
        link('a', 'b');
        const report = await both({ ...BOTH, maxSizeBytes: 500_000 });
        expect(removed(report)).toEqual(['a', 'b']);
        expect(report.sizeAfter).toBe(0);
      });

      it('stay when a run that cannot go holds one too', async () => {
        run('a', { days: 5 });
        rmSync(join(folder('a'), 'out.txt'));
        big('a');
        run('failed', { ...halted, days: 5 });
        link('a', 'failed');
        const report = await both({ ...BOTH, maxSizeBytes: 500_000 });
        expect(removed(report)).toEqual([]);
        expect(report.alert).toContain('over max_size_gb');
      });

      it('count once when one of them is left from an unfinished cleanup', async () => {
        run('a');
        big('a');
        run('b', { days: 1 });
        link('a', 'b');
        sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES ('a', 'a', 1, '[]')");
        const report = await both({ ...BOTH, maxSizeBytes: 1e9 });
        expect(removed(report)).toEqual(['a']);
        expect(report.sizeAfter).toBeGreaterThan(1_000_000);
        expect(report.sizeAfter).toBeLessThan(1_100_000);
      });
    });

    it('asks confirm before an early removal too', async () => {
      run('old', { bytes: MB });
      const report = await prune({ maxSizeBytes: 1000, confirm: { command: 'x', args: [], timeoutSeconds: 1 } }, { confirm: async () => ({ verdict: 'not_yet' }) });
      expect(reasons(report)).toEqual({ old: 'confirm_not_yet' });
      expect(files('old')).toEqual(['out.txt']);
    });
  });

  // ── confirm ──────────────────────────────────────────────────────────────

  describe('confirm, with a real command', () => {
    const script = (body: string, timeoutSeconds = 20) => {
      writeFileSync(join(root, 'ask.ts'), body);
      return { ...BOTH, confirm: { command: 'bun', args: ['../../../ask.ts'], timeoutSeconds } };
    };
    it('gets the run as JSON on stdin, in the run folder, and allows it with exit 0', async () => {
      run('r', halted);
      event('evt-9', 'r', 'spawned', 5);
      const report = await prune(script(`await Bun.write('${join(base, 'asked')}', process.cwd() + '\\n' + await Bun.stdin.text());`));
      expect(removed(report)).toEqual(['r']);
      const [cwd, input] = readFileSync(join(base, 'asked'), 'utf8').split('\n');
      expect(cwd).toBe(folder('r'));
      expect(JSON.parse(input!)).toEqual({ run_id: 'r', event_id: 'evt-9', outcome: 'failed' });
    });
    it.each([
      ['confirm_not_yet', 'process.exit(10)', 20, 'not yet'],
      ['confirm_failed', "console.error('no network'); process.exit(3)", 20, 'exited with 3: no network'],
      ['confirm_failed', 'await Bun.sleep(60_000)', 1, 'did not finish in 1 seconds'],
      ['confirm_failed', "console.log('x'.repeat(2_000_000)); await Bun.sleep(1000)", 20, 'more than 1 MiB'],
    ])('%s: %s', async (reason, body, timeout, detail) => {
      run('r');
      const report = await prune(script(body, timeout));
      expect(reasons(report)).toEqual({ r: reason });
      expect(report.kept[0]!.detail).toContain(detail);
      expect(files('r')).toEqual(['out.txt']);
      expect(isRunCleaned(db, 'r')).toBe(false);
    }, 20_000);
    it('a command that cannot run keeps the run', async () => {
      run('r');
      expect(reasons(await prune({ ...BOTH, confirm: { command: 'no-such-program-222', args: [], timeoutSeconds: 5 } }))).toEqual({ r: 'confirm_failed' });
    });
    it('a signal kills confirm and ends the pass before anything is removed', async () => {
      run('r');
      const stopping = new AbortController();
      const rules = script(`await Bun.write('${join(base, 'pid')}', String(process.pid)); await Bun.sleep(60_000)`);
      const pass = prune(rules, { signal: stopping.signal });
      while (!existsSync(join(base, 'pid'))) await Bun.sleep(10);
      stopping.abort(new Error('stopped'));
      await expect(pass).rejects.toThrow('stopped');
      expect([files('r'), isRunCleaned(db, 'r')]).toEqual([['out.txt'], false]);
    });
    it('stops asking after ten failures in a row', async () => {
      for (let i = 0; i < 12; i++) run(`r${i}`);
      let asked = 0;
      const report = await prune({ ...BOTH, confirm: { command: 'x', args: [], timeoutSeconds: 1 } }, {
        confirm: async () => { asked++; return { verdict: 'failed', detail: 'down' }; },
      });
      expect(asked).toBe(10);
      expect(new Set(Object.values(reasons(report)))).toEqual(new Set(['confirm_failed']));
      expect(report.alert).toContain('12 runs are past their retention limit');
    });
    it('a run that became active while confirm ran is kept', async () => {
      run('r');
      const report = await prune({ ...BOTH, confirm: { command: 'x', args: [], timeoutSeconds: 1 } }, {
        confirm: async () => { live('r'); return { verdict: 'yes' }; },
      });
      expect(reasons(report)).toEqual({ r: 'live_process' });
      expect(files('r')).toEqual(['out.txt']);
    });
    it('a run whose recorded path came to lead into the folder while confirm ran keeps it', async () => {
      run('r');
      const link = join(base, 'link');
      const elsewhere = join(base, 'elsewhere');
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, link);
      run('held', { ...halted, cards: [['a', 'held']], root: link, folder: false });
      const report = await prune({ ...BOTH, confirm: { command: 'x', args: [], timeoutSeconds: 1 } }, {
        confirm: async () => { rmSync(link); symlinkSync(folder('r'), link); return { verdict: 'yes' }; },
      });
      expect(removed(report)).toEqual([]);
      expect(reasons(report).r).toBe('held');
      expect(files('r')).toEqual(['out.txt']);
    });
    it('a run that was active and ended again while confirm ran is kept', async () => {
      run('r');
      const report = await prune({ ...BOTH, confirm: { command: 'x', args: [], timeoutSeconds: 1 } }, {
        confirm: async () => { sql("UPDATE runs SET last_active_at = ? WHERE run_id = 'r'", NOW - 20 * DAY); return { verdict: 'yes' }; },
      });
      expect(reasons(report)).toEqual({ r: 'changed' });
      expect(files('r')).toEqual(['out.txt']);
    });
  });

  // ── The removal ──────────────────────────────────────────────────────────

  it('records the cleanup and holds the lease before the first file goes, so a resume is refused', async () => {
    run('r', halted);
    let checked = false;
    await prune(BOTH, {
      clean: (folder_, keep, dryRun, deps) => {
        if (!dryRun) {
          checked = true;
          expect(files('r')).toEqual(['out.txt']);
          expect(getRunCleanup(db, 'r')).toMatchObject({ finishedAt: null });
          expect(db.getRun('r')!.holder_pid).toBe(process.pid);
          expect(acquireResumeLease(db, 'r', NOW, 1)).toEqual({ acquired: false, cleaned: true });
          expect(acquireRunLease(db, 'r', process.ppid, NOW)).toMatchObject({ acquired: false });
        }
        return cleanRunFolder(folder_, keep, dryRun, deps);
      },
    });
    expect(checked).toBe(true);
    expect(db.getRun('r')!.holder_pid).toBeNull();
  });

  it('an interrupted cleanup is finished by the next pass, with the patterns it began with', async () => {
    run('r');
    writeFileSync(join(folder('r'), 'report.md'), 'r');
    // As a process killed after its first transaction leaves it.
    sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json, prior_lease_json) VALUES ('r', 'r', ?, '[\"*.md\"]', NULL)", NOW - DAY);
    holder('r', DEAD_PID, 1, leaseClock());
    const report = await prune({ completedDays: 9999 });
    expect(removed(report)).toEqual(['r']);
    expect(files('r')).toEqual(['report.md']);
    expect(getRunCleanup(db, 'r')).toMatchObject({ startedAt: NOW - DAY, finishedAt: NOW });
    expect(db.getRun('r')!.holder_pid).toBeNull();
  });

  it('keeps a file that any record of the folder keeps', async () => {
    run('r');
    run('child', { root: folder('r'), folder: false });
    writeFileSync(join(folder('r'), 'report.md'), 'r');
    for (const [id, keep] of [['r', '[]'], ['child', '["*.md"]']]) {
      sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES (?, 'r', 1, ?)", id!, keep!);
    }
    await prune(BOTH);
    expect(files('r')).toEqual(['report.md']);
  });

  it('leaves an unfinished cleanup to the live process that has the run', async () => {
    run('r');
    sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES ('r', 'r', 1, '[]')");
    live('r');
    expect(reasons(await prune(BOTH))).toEqual({ r: 'live_process' });
    expect(files('r')).toEqual(['out.txt']);
  });

  it('records a cleanup whose folder went before it was marked finished', async () => {
    run('r', { folder: false });
    mkdirSync(join(root, '.conduit', 'runs'), { recursive: true });
    sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES ('r', 'r', 1, '[]')");
    await prune(BOTH);
    expect(getRunCleanup(db, 'r')!.finishedAt).toBe(NOW);
  });

  it('an unfinished cleanup deletes nothing in a folder the run did not work in', async () => {
    run('r', { root: join(base, 'before', '.conduit', 'runs', 'r') });
    run('gone', { root: join(base, 'before', '.conduit', 'runs', 'gone'), folder: false });
    for (const id of ['r', 'gone']) sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES (?1, ?1, 1, '[]')", id);
    expect(reasons(await prune(BOTH, { dryRun: true }))).toEqual({ r: 'folder_refused' });
    expect(reasons(await prune(BOTH))).toEqual({ r: 'folder_refused', gone: 'not_removable' });
    expect(finishRunCleanup({ db, now: () => NOW }, root, 'r').left.samples[0]).toContain('is recorded with the project root');
    expect(files('r')).toEqual(['out.txt']);
    expect([getRunCleanup(db, 'r')!.finishedAt, getRunCleanup(db, 'gone')!.finishedAt]).toEqual([null, null]);
  });

  it('a stopped pass finishes no cleanup', async () => {
    run('r');
    run('gone', { folder: false });
    const stopping = new AbortController();
    stopping.abort(new Error('stopped'));
    for (const id of ['r', 'gone']) {
      sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES (?1, ?1, 1, '[]')", id);
      await expect(prune(BOTH, { signal: stopping.signal })).rejects.toThrow('stopped');
      expect(getRunCleanup(db, id)!.finishedAt).toBeNull();
    }
    expect(files('r')).toEqual(['out.txt']);
  });

  // ── A state database that is older than the folders (docs/backup.md) ─────

  /** Change one path's modification time to `days` before NOW. */
  const touch = (path: string, days: number) => lutimesSync(path, NOW - days * DAY, NOW - days * DAY);
  /** An app read a finished run's output and left a marker in its folder, `days` before NOW. */
  function mark(id: string, days: number): void {
    writeFileSync(join(folder(id), '.seen'), '');
    touch(join(folder(id), '.seen'), days);
    touch(folder(id), days);
  }

  it('counts the limit from a later change in the folder', async () => {
    for (const id of ['old', 'recent']) run(id, { days: 20 });
    backdate();
    mark('old', 16);
    mark('recent', 3);
    const report = await prune(BOTH, { asWritten: true });
    expect(removed(report)).toEqual(['old']);
    expect(report.removed[0]!.lastActiveAt).toBe(NOW - 16 * DAY);
    expect(report.kept).toMatchObject([{ runId: 'recent', reason: 'within_limit', lastActiveAt: NOW - 3 * DAY, pastLimit: false }]);
    expect(files('recent')).toEqual(['.seen', 'out.txt']);
  });

  it.each([
    ['a file written over', () => touch(join(folder('r'), 'out.txt'), 3)],
    ['a kept file', () => touch(join(folder('r'), 'a.md'), 3)],
    ['a file deep in it', () => touch(join(folder('r'), 'a/b/f'), 3)],
    ['a directory a file went from', () => touch(join(folder('r'), 'a'), 3)],
  ])('a later change is %s', async (_what, change) => {
    run('r', { days: 400 });
    mkdirSync(join(folder('r'), 'a/b'), { recursive: true });
    for (const file of ['a.md', 'a/b/f']) writeFileSync(join(folder('r'), file), '');
    backdate();
    change();
    expect(reasons(await prune({ ...BOTH, keep: ['*.md'] }, { asWritten: true }))).toEqual({ r: 'within_limit' });
  });

  it('removes many old runs that all have later markers, without an alert', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `r${i}`);
    for (const [i, id] of ids.entries()) run(id, { days: 60 + i });
    backdate();
    for (const [i, id] of ids.entries()) mark(id, i < 30 ? 20 + i : 5);
    const report = await prune(BOTH, { asWritten: true });
    expect(new Set(removed(report))).toEqual(new Set(ids.slice(0, 30)));
    expect(new Set(Object.values(reasons(report)))).toEqual(new Set(['within_limit']));
    expect(report.alert).toBeNull();
  });

  it('over the size limit, later markers decide the order and exempt no run', async () => {
    run('a', { days: 9, bytes: 1_000_000 });
    run('b', { days: 8, bytes: 1_000_000 });
    run('c', { days: 7, bytes: 1_000_000 });
    backdate();
    mark('a', 1);
    mark('b', 3);
    mark('c', 2);
    const report = await prune({ completedDays: 14, maxSizeBytes: 1_500_000 }, { asWritten: true });
    expect(removed(report)).toEqual(['b', 'c']);
    expect(reasons(report)).toEqual({ a: 'within_limit' });
    expect(report.alert).toBeNull();
  });

  it('keeps and reports a run with a modification time in the future', async () => {
    for (const id of ['r', 'near']) run(id);
    backdate();
    lutimesSync(join(folder('r'), 'out.txt'), NOW + 61, NOW + 61);
    lutimesSync(join(folder('near'), 'out.txt'), NOW + 60, NOW + 60);
    for (const dryRun of [true, false]) {
      const report = await prune({ ...BOTH, maxSizeBytes: 1 }, { asWritten: true, dryRun });
      expect(report.kept.find((k) => k.runId === 'r')).toMatchObject({
        reason: 'folder_newer', detail: expect.stringContaining('in the future'), lastActiveAt: NOW - 30 * DAY, pastLimit: true,
      });
    }
    expect(files('r')).toEqual(['out.txt']);
  });

  it.each([
    ['a new file', () => writeFileSync(join(folder('r'), 'note'), '')],
    ['a file written over', () => writeFileSync(join(folder('r'), 'out.txt'), 'new')],
  ])('keeps a run whose folder changed while confirm ran: %s', async (_what, write) => {
    run('r');
    const rules = { ...BOTH, confirm: { command: 'x', args: [], timeoutSeconds: 1 } };
    const report = await prune(rules, { confirm: async () => { write(); return { verdict: 'yes' }; } });
    expect(report.kept).toMatchObject([{ runId: 'r', reason: 'changed', detail: expect.stringContaining('during this pass') }]);
    expect(removed(report)).toEqual([]);
    expect(files('r')).toContain('out.txt');
    expect(isRunCleaned(db, 'r')).toBe(false);
    expect(db.getRun('r')!.holder_pid).toBeNull();
    expect(removed(await prune(rules, { confirm: async () => ({ verdict: 'yes' }) }))).toEqual(['r']);
  });

  it('an unfinished cleanup deletes nothing when a file is newer than its record', async () => {
    run('r');
    sql("INSERT INTO run_cleanups (run_id, folder_run_id, started_at, keep_json) VALUES ('r', 'r', ?, '[]')", NOW - DAY);
    writeFileSync(join(folder('r'), 'old.txt'), '');
    backdate();
    lutimesSync(join(folder('r'), 'out.txt'), NOW - DAY + 0.5, NOW - DAY + 0.5);
    for (const dryRun of [true, false]) expect(reasons(await prune(BOTH, { asWritten: true, dryRun }))).toEqual({ r: 'folder_newer' });
    expect(finishRunCleanup({ db, now: () => NOW }, root, 'r').left.samples[0]).toContain('the state database is older than the folder');
    expect(files('r')).toEqual(['old.txt', 'out.txt']);
    // The cleanup itself changed the directory, which says nothing about the files.
    lutimesSync(join(folder('r'), 'out.txt'), NOW - DAY - 1, NOW - DAY - 1);
    lutimesSync(folder('r'), NOW, NOW);
    expect(removed(await prune(BOTH, { asWritten: true }))).toEqual(['r']);
  });

  it('alerts when a folder could not be measured for max_size_gb', async () => {
    run('r', { days: 1 });
    const report = await prune({ maxSizeBytes: 1e9 }, { clean: () => ({ ...emptyReport(), removedFiles: 1, unread: 1 }) });
    expect(report.alert).toContain('1 directory in the run folders could not be read');
    expect((await prune(BOTH, { clean: () => ({ ...emptyReport(), unread: 1 }) })).alert).toBeNull();
  });

  it('reports files that could not go, does not count them, and tries again', async () => {
    run('r');
    const some = { ...emptyReport(), totalBytes: 100, freedBytes: 40, removedFiles: 1, left: { count: 2, samples: ['a', 'b'] } };
    const report = await prune({ ...BOTH, maxSizeBytes: 1e9 }, { clean: () => some });
    expect(reasons(report)).toEqual({ r: 'not_removable' });
    expect(report.removed[0]!.report.freedBytes).toBe(40);
    expect(report.sizeAfter).toBe(60);
    expect(getRunCleanup(db, 'r')!.finishedAt).toBeNull();
    expect(removed(await prune(BOTH))).toEqual(['r']);
    expect(getRunCleanup(db, 'r')!.finishedAt).toBe(NOW);
  });

  it('a cleanup that removed nothing at all leaves the run resumable', async () => {
    run('r', halted);
    const none = { ...emptyReport(), totalBytes: 100, left: { count: 1, samples: ['a'] } };
    expect(reasons(await prune(BOTH, { clean: () => none }))).toEqual({ r: 'not_removable' });
    expect(isRunCleaned(db, 'r')).toBe(false);
  });

  it('a dry run changes nothing on disk or in the DB and reports what a pass would do', async () => {
    run('r');
    run('recent', { days: 1 });
    const dump = () => JSON.stringify(['runs', 'cards', 'run_cleanups', 'retention_passes'].map((t) => db.getStateDb().query(`SELECT * FROM ${t}`).all()));
    const before = dump();
    const dry = await prune({ ...BOTH, maxSizeBytes: 1e9 }, { dryRun: true });
    expect(dump()).toBe(before);
    expect(files('r')).toEqual(['out.txt']);
    const real = await prune({ ...BOTH, maxSizeBytes: 1e9 });
    expect({ ...dry, dryRun: false }).toEqual(real);
  });

  // ── Alerts, the lock and the daily claim ─────────────────────────────────

  it('alerts when more than ten runs are blocked and nothing went', async () => {
    for (let i = 0; i < 10; i++) run(`r${i}`, { ...halted, cards: [['a', 'held']], days: 30 + i });
    expect((await prune(BOTH)).alert).toBeNull();
    run('r10', { ...halted, cards: [['a', 'held']], days: 99 });
    expect((await prune(BOTH)).alert).toContain("11 runs are past their retention limit and none could be removed. First kept run: 'r10' (held");
    run('free');
    expect((await prune(BOTH)).alert).toBeNull();
  });

  it('one prune per flow at a time', () => {
    expect(takePruneLock(db, flowPath, NOW)).toBeNull();
    releasePruneLock(db, flowPath);
    sql('UPDATE retention_passes SET holder_pid = ?, holder_start_time = ?, holder_clock = ? WHERE flow = ?',
      process.ppid, leaseClaimFor(process.ppid, NOW).startTime, leaseClock(), flowPath);
    expect(takePruneLock(db, flowPath, NOW)).toBe(process.ppid);
    releasePruneLock(db, flowPath);
    expect(takePruneLock(db, flowPath, NOW)).toBe(process.ppid);
    sql('UPDATE retention_passes SET holder_pid = ?, holder_start_time = 1', DEAD_PID);
    expect(takePruneLock(db, flowPath, NOW)).toBeNull();
  });

  it('the daily pass is due once a day', () => {
    expect(claimDailyPass(db, flowPath, NOW)).toBe(true);
    expect(claimDailyPass(db, flowPath, NOW + DAY - 1)).toBe(false);
    expect(claimDailyPass(db, `${flowPath}2`, NOW)).toBe(true);
    expect(claimDailyPass(db, flowPath, NOW + DAY)).toBe(true);
    expect(claimDailyPass(db, flowPath, NOW - 9 * DAY)).toBe(true); // The clock went back.
    forgetDailyPass(db, flowPath);
    expect(claimDailyPass(db, flowPath, NOW - 9 * DAY)).toBe(true);
  });
});

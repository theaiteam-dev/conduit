import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cleanRunFolder, listRunFolders, openRunFolder, type FolderReport, type RunFolder } from './run-folder';
import type { AnchoredDeps } from '../worker/anchored-fs';

const describeLinux = process.platform === 'linux' ? describe : describe.skip;
// Mounting needs root. scripts/run-as-container-test.sh runs this file with it.
const itMount = process.env.CONDUIT_REQUIRE_MOUNT === '1' ? it : it.skip;
const itNotRoot = process.getuid?.() === 0 ? it.skip : it;

describeLinux('run folder removal (issue #222)', () => {
  let base: string;
  let root: string;
  let run: string;
  let outside: string;
  const open: RunFolder[] = [];

  function put(path: string, content = 'x'): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  }
  function openIt(projectRoot = root): RunFolder {
    const opened = openRunFolder(projectRoot, 'r1');
    if (opened.status !== 'open') throw new Error(JSON.stringify(opened));
    open.push(opened.folder);
    return opened.folder;
  }
  const clean = (keep: string[] = [], dryRun = false, deps?: AnchoredDeps): FolderReport => cleanRunFolder(openIt(), keep, dryRun, deps);

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'conduit-run-folder-'));
    root = join(base, 'project');
    run = join(root, '.conduit', 'runs', 'r1');
    outside = join(base, 'outside');
    mkdirSync(run, { recursive: true });
    put(join(outside, 'precious.txt'), 'precious');
  });
  afterEach(() => {
    for (const f of open.splice(0)) f.close();
    rmSync(base, { recursive: true, force: true });
  });
  const intact = () => expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('precious');

  it('removes the folder with everything in it, and nothing beside it', () => {
    put(join(run, 'a/b/c.txt'), 'y'.repeat(10_000));
    put(join(run, '.hidden'));
    put(join(root, '.conduit/runs/r10/other.txt'));
    const report = clean();
    expect(report).toMatchObject({ removedFiles: 2, keptFiles: 0, gone: true, left: { count: 0 } });
    expect(report.freedBytes).toBe(report.totalBytes);
    expect(report.freedBytes).toBeGreaterThanOrEqual(10_000);
    expect(readdirSync(join(root, '.conduit/runs'))).toEqual(['r10']);
    expect(existsSync(join(root, '.conduit/runs/r10/other.txt'))).toBe(true);
  });

  it('keeps matching files and the directories that hold them', () => {
    put(join(run, 'top.json'));
    put(join(run, 'deep/er/x.json'));
    put(join(run, 'deep/er/x.bin'));
    put(join(run, '.cache/y.json'));
    put(join(run, '.cache/.z.json'));
    put(join(run, 'gone/z.bin'));
    put(join(run, 'out/any/thing.bin'));
    symlinkSync(join(outside, 'precious.txt'), join(run, 'link.json'));
    const report = clean(['**/*.json', './out/']);
    expect(report).toMatchObject({ removedFiles: 2, keptFiles: 6, gone: false, left: { count: 0 } });
    expect(readdirSync(run).sort()).toEqual(['.cache', 'deep', 'link.json', 'out', 'top.json']);
    expect(readdirSync(join(run, 'deep/er'))).toEqual(['x.json']);
    expect(existsSync(join(run, 'out/any/thing.bin'))).toBe(true);
    expect(report.freedBytes).toBeLessThan(report.totalBytes);
    intact();
  });

  it('a dry run changes nothing and reports the same figures', () => {
    put(join(run, 'a/x.bin'), 'y'.repeat(5000));
    put(join(run, 'x.json'));
    const before = statSync(run).mtimeMs;
    const dry = clean(['*.json'], true);
    expect(existsSync(join(run, 'a/x.bin'))).toBe(true);
    expect(statSync(run).mtimeMs).toBe(before);
    expect(clean(['*.json'])).toEqual(dry);
    expect(clean([], true).gone).toBe(true);
    expect(existsSync(run)).toBe(true);
  });

  it('removes links inside the folder and never what they name', () => {
    symlinkSync(outside, join(run, 'dir-link'));
    symlinkSync(join(outside, 'precious.txt'), join(run, 'file-link'));
    symlinkSync('/nowhere', join(run, 'dangling'));
    symlinkSync('..', join(run, 'up'));
    expect(clean()).toMatchObject({ gone: true, removedFiles: 4 });
    intact();
  });

  it.each(['r1', 'runs', '.conduit'])('refuses when %s is a link', (part) => {
    const path = { r1: run, runs: dirname(run), '.conduit': join(root, '.conduit') }[part]!;
    renameSync(path, join(base, 'moved'));
    symlinkSync(join(base, 'moved'), path);
    expect(openRunFolder(root, 'r1')).toMatchObject({ status: 'refused', reason: expect.stringContaining('is a link or not a directory') });
    if (part !== 'r1') expect(listRunFolders(root)).toEqual([]);
  });

  it('a project root reached through a link is judged by its real path', () => {
    put(join(run, 'x'));
    symlinkSync(root, join(base, 'alias'));
    const folder = openIt(join(base, 'alias'));
    expect(folder.path).toBe(run);
    expect(cleanRunFolder(folder, [], false).gone).toBe(true);
    expect(existsSync(run)).toBe(false);
  });

  it('reports a missing folder and a missing project root as missing', () => {
    expect(openRunFolder(root, 'nope')).toEqual({ status: 'missing' });
    expect(openRunFolder(join(base, 'nope'), 'r1')).toEqual({ status: 'missing' });
    expect(listRunFolders(join(base, 'nope'))).toEqual([]);
  });

  it('a directory swapped for a link between the look and the open is not followed', () => {
    put(join(run, 'sub/x'));
    put(join(run, 'deep/sub2/x'));
    const report = clean([], false, {
      beforeOpen: (_fd, name) => {
        const victim = { sub: join(run, 'sub'), sub2: join(run, 'deep/sub2') }[name];
        if (victim === undefined) return;
        renameSync(victim, join(base, `was-${name}`));
        symlinkSync(outside, victim);
      },
    });
    intact();
    expect(report.gone).toBe(true);
    // Moved out by the racing process, so no longer in the folder.
    expect(existsSync(join(base, 'was-sub/x'))).toBe(true);
  });

  it('a folder replaced after it was opened is left alone', () => {
    put(join(run, 'x'));
    const folder = openIt();
    renameSync(run, join(base, 'elsewhere'));
    mkdirSync(run);
    put(join(run, 'new'));
    expect(cleanRunFolder(folder, [], false)).toMatchObject({ removedFiles: 0, gone: false, left: { count: 1 } });
    expect(existsSync(join(run, 'new'))).toBe(true);
    expect(existsSync(join(base, 'elsewhere/x'))).toBe(true);
  });

  it('a hard link from outside survives and its space does not count as freed', () => {
    const inside = put(join(run, 'big'), 'z'.repeat(20_000));
    linkSync(inside, join(outside, 'big'));
    linkSync(put(join(run, 'pair-a'), 'z'.repeat(8000)), join(run, 'pair-b'));
    const report = clean();
    expect(report.gone).toBe(true);
    expect(lstatSync(join(outside, 'big')).size).toBe(20_000);
    expect(report.freedBytes).toBeGreaterThanOrEqual(8000);
    expect(report.totalBytes - report.freedBytes).toBeGreaterThanOrEqual(20_000);
  });

  itNotRoot('clears a directory this user made read-only', () => {
    put(join(run, 'mod/pkg/x.go'));
    chmodSync(join(run, 'mod/pkg'), 0o555);
    chmodSync(join(run, 'mod'), 0o555);
    expect(clean()).toMatchObject({ gone: true, left: { count: 0 } });
  });

  itNotRoot('leaves a directory that stays with the mode it had', () => {
    put(join(run, 'ro/x.md'), 'k');
    put(join(run, 'ro/gone'), 'y');
    chmodSync(join(run, 'ro'), 0o555);
    const report = clean(['**/*.md']);
    const mode = statSync(join(run, 'ro')).mode & 0o777;
    chmodSync(join(run, 'ro'), 0o755);
    expect(report).toMatchObject({ removedFiles: 1, keptFiles: 1, left: { count: 0 } });
    expect(mode).toBe(0o555);
  });

  it.each(['.', '..', '', 'r1/sub', '../runs/r1'])('refuses %j, which is not a run id', (name) => {
    expect(openRunFolder(root, name).status).toBe('refused');
  });

  itNotRoot('reports what it cannot remove and does not count it as freed', () => {
    put(join(run, 'locked/x'), 'y'.repeat(5000));
    put(join(run, 'free'), 'y'.repeat(5000));
    chmodSync(join(run, 'locked'), 0o000);
    const report = clean();
    chmodSync(join(run, 'locked'), 0o700);
    expect(report).toMatchObject({ removedFiles: 1, gone: false, unread: 1, left: { count: 1, samples: ['locked (EACCES)'] } });
    expect(existsSync(join(run, 'locked/x'))).toBe(true);
  });

  describe('mounts', () => {
    const mounted: string[] = [];
    const bind = (target: string): void => {
      mkdirSync(target, { recursive: true });
      // The same file system on both sides, so a device number would not tell them apart.
      const done = Bun.spawnSync(['mount', '--bind', outside, target]);
      if (done.exitCode !== 0) throw new Error(done.stderr.toString());
      mounted.push(target);
    };
    afterEach(() => { for (const target of mounted.splice(0)) Bun.spawnSync(['umount', target]); });

    itMount.each([true, false])('does not enter one inside the folder (dry run: %s)', (dryRun) => {
      put(join(run, 'out.txt'));
      bind(join(run, 'cache'));
      expect(clean([], dryRun)).toMatchObject({ removedFiles: 1, gone: false, left: { count: 1, samples: ['cache (it is a mount)'] } });
      intact();
    });
    itMount('refuses a run folder that is one', () => {
      bind(run);
      expect(openRunFolder(root, 'r1')).toEqual({ status: 'refused', reason: 'it is a mount' });
    });
  });

  (process.getuid?.() === 0 ? it.skip : it)('counts a kept folder it cannot read as kept', () => {
    put(join(run, 'out/a'));
    chmodSync(join(run, 'out'), 0);
    expect(clean(['out'])).toMatchObject({ removedFiles: 0, keptFiles: 1, gone: false, left: { count: 0 } });
    chmodSync(join(run, 'out'), 0o700);
  });

  it('removes a file whose name is not valid UTF-8', () => {
    writeFileSync(Buffer.concat([Buffer.from(`${run}/bad`), Buffer.from([0xff])]), 'x');
    expect(clean().gone).toBe(true);
  });

  it('lists run folders by name', () => {
    mkdirSync(join(root, '.conduit/runs/a'));
    expect(listRunFolders(root)).toEqual(['a', 'r1']);
  });
});

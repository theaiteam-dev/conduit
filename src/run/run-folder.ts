/**
 * Measuring and removing the files of one `defaults.workspace: per_run` run
 * folder (issue #222): `<project root>/.conduit/runs/<run id>`.
 *
 * This decides nothing about which run may be cleaned; src/run/retention.ts
 * does. What it guarantees is where files are removed:
 *
 *   - The folder is opened from the real path of the project root, one
 *     component at a time, each through its parent's descriptor and without
 *     following a link. Its real path must then be the expected one.
 *   - Everything inside is reached through descriptors too
 *     (src/worker/anchored-fs.ts). A link is removed and never followed, also
 *     when an entry is replaced by one while the walk runs.
 *   - A directory on another mount is left alone.
 *
 * Whatever cannot be removed is reported as left and not counted as freed.
 */
import { accessSync, closeSync, constants as C, fchmodSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, unlinkSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { at, entryNames, errnoOf, lstatAt, openDirAt, removeEntry, type AnchoredDeps, type EntryName } from '../worker/anchored-fs';
import { validateRunId } from './run-id';

/** Where the run folders of a project root are. */
export const RUNS_DIR = ['.conduit', 'runs'] as const;

export interface RunFolder {
  /** Its real path, for messages and for a command that runs in it. */
  path: string;
  name: string;
  fd: number;
  /** The directory that holds it. */
  parentFd: number;
  close(): void;
}

export type OpenedRunFolder =
  | { status: 'open'; folder: RunFolder }
  | { status: 'missing' }
  /** Something is there, and it is not a directory this module may touch. */
  | { status: 'refused'; reason: string };

function mountId(fd: number): string {
  const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
  if (id === undefined) throw new Error('cannot read the mount of a directory');
  return id;
}

/** Open the directory at `parts` below the real path of `projectRoot`. The caller closes every descriptor in `fds`. */
function openChain(projectRoot: string, parts: readonly string[], fds: number[]): OpenedRunFolder['status'] | { reason: string } {
  let path: string;
  try {
    path = realpathSync(projectRoot);
  } catch (err) {
    if (errnoOf(err) === 'ENOENT') return 'missing';
    throw err;
  }
  fds.push(openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_DIRECTORY));
  for (const part of parts) {
    const parent = fds.at(-1)!;
    path = join(path, part);
    if (lstatAt(parent, part) === undefined) return 'missing';
    const fd = openDirAt(parent, part);
    if (fd === undefined) return { reason: `'${path}' is a link or not a directory` };
    fds.push(fd);
  }
  const real = readlinkSync(`/proc/self/fd/${fds.at(-1)}`);
  if (real !== path) return { reason: `its real path is '${real}', not '${path}'` };
  return 'open';
}

export function openRunFolder(projectRoot: string, name: string): OpenedRunFolder {
  if (process.platform !== 'linux') return { status: 'refused', reason: 'removing run folders needs Linux (/proc/self/fd)' };
  const fds: number[] = [];
  const close = (): void => { for (const fd of fds.splice(0)) closeSync(fd); };
  try {
    validateRunId(name);
    const opened = openChain(projectRoot, [...RUNS_DIR, name], fds);
    if (opened === 'open') {
      const [parentFd, fd] = fds.slice(-2) as [number, number];
      if (mountId(fd) === mountId(parentFd)) {
        return { status: 'open', folder: { path: readlinkSync(`/proc/self/fd/${fd}`), name, fd, parentFd, close } };
      }
      close();
      return { status: 'refused', reason: 'it is a mount' };
    }
    close();
    return opened === 'missing' ? { status: 'missing' } : { status: 'refused', reason: (opened as { reason: string }).reason };
  } catch (err) {
    close();
    return { status: 'refused', reason: `it could not be opened (${errorText(err)})` };
  }
}

/** The names in the project root's folder of run folders. Empty when there is none, or when it may not or cannot be used. */
export function listRunFolders(projectRoot: string): string[] {
  if (process.platform !== 'linux') return [];
  const fds: number[] = [];
  try {
    return openChain(projectRoot, RUNS_DIR, fds) === 'open' ? readdirSync(at(fds.at(-1)!, '.')).sort() : [];
  } catch {
    return [];
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}

/** Is the open folder still what its path names? */
function stillInPlace(folder: RunFolder): boolean {
  const open = fstatSync(folder.fd);
  const named = lstatAt(folder.parentFd, folder.name);
  return named !== undefined && named.dev === open.dev && named.ino === open.ino &&
    readlinkSync(`/proc/self/fd/${folder.fd}`) === folder.path;
}

function errorText(err: unknown): string {
  return errnoOf(err) ?? (err instanceof Error ? err.message : String(err));
}

/** Compile `retention.keep`. Paths are relative to the run folder. A pattern that matches a directory keeps all of it. */
export function keepMatcher(patterns: readonly string[]): (path: string) => boolean {
  const globs = patterns.map((p) => new Bun.Glob(normalizeKeepPattern(p)));
  return (path) => globs.some((g) => g.match(path));
}

export function normalizeKeepPattern(pattern: string): string {
  return pattern.replace(/^(\.\/+)+/, '').replace(/\/+$/, '');
}

export interface FolderReport {
  /** Disk space of every file in the folder before the walk, hard links counted once. */
  totalBytes: number;
  /** Disk space of the files that went (or would go). A file with a link elsewhere frees nothing. */
  freedBytes: number;
  removedFiles: number;
  keptFiles: number;
  /** Entries that should go and could not. */
  left: { count: number; samples: string[] };
  /** Directories that could not be opened, so that nothing in them was measured. */
  unread: number;
  /** The folder itself went (or would go). */
  gone: boolean;
  /** The files with more than one hard link, by inode. Another run folder can hold the other links. */
  linked: ReadonlyMap<string, LinkedFile>;
  /** Newest modification time found, in epoch ms: of any entry with the folder itself, and of the files alone. 0 for none. */
  newestEntryMs: number;
  newestFileMs: number;
}

export interface LinkedFile {
  /** Links it had in all, how many of them the walk saw, and how many of those went (or would go). */
  links: number;
  seen: number;
  gone: number;
  bytes: number;
}

export function emptyReport(): FolderReport {
  return { totalBytes: 0, freedBytes: 0, removedFiles: 0, keptFiles: 0, left: { count: 0, samples: [] }, unread: 0, gone: false, linked: new Map(), newestEntryMs: 0, newestFileMs: 0 };
}

const LEFT_SAMPLES = 5;

const myUid = (): number => process.getuid?.() ?? -1;

/**
 * Remove through `dirFd`. A directory of this user's without write permission,
 * as the Go module cache makes, gets it for the removal, on the open descriptor.
 */
function removeIn(dirFd: number, name: EntryName, remove: (p: EntryName) => void): void {
  try {
    removeEntry(at(dirFd, name), remove);
  } catch (err) {
    const code = errnoOf(err);
    if (code !== 'EACCES' && code !== 'EPERM') throw err;
    const st = fstatSync(dirFd);
    if (st.uid !== myUid() || (st.mode & 0o300) === 0o300) throw err;
    fchmodSync(dirFd, (st.mode & 0o7777) | 0o700);
    try {
      removeEntry(at(dirFd, name), remove);
    } finally {
      fchmodSync(dirFd, st.mode & 0o7777);
    }
  }
}

/** For a dry run: could `removeIn` take an entry out of this directory? */
function mayRemoveFrom(dirFd: number): boolean {
  if (fstatSync(dirFd).uid === myUid()) return true;
  try {
    accessSync(`/proc/self/fd/${dirFd}`, C.W_OK | C.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Walk the folder and remove every file that no `keep` pattern matches, then
 * the directories left empty, the folder itself included. With `dryRun`,
 * change nothing and report what would go. `deps.beforeOpen` is a test hook.
 */
export function cleanRunFolder(
  folder: RunFolder, keep: readonly string[], dryRun: boolean, deps: AnchoredDeps = {},
): FolderReport {
  const kept = keepMatcher(keep);
  const mount = mountId(folder.fd);
  const linked = new Map<string, LinkedFile>();
  const report: FolderReport = { ...emptyReport(), linked };
  if (!stillInPlace(folder)) {
    report.left = { count: 1, samples: ['the folder was replaced'] };
    return report;
  }
  report.newestEntryMs = fstatSync(folder.fd).mtimeMs;
  const count = (st: Stats, gone: boolean): void => {
    const id = `${st.dev}:${st.ino}`;
    const bytes = st.blocks * 512;
    let file = linked.get(id);
    // Its link count falls as the walk removes the others, so the first look decides.
    if (file === undefined && st.nlink > 1) linked.set(id, (file = { links: st.nlink, seen: 0, gone: 0, bytes }));
    if (file === undefined) {
      report.totalBytes += bytes;
      if (gone) report.freedBytes += bytes;
      return;
    }
    file.seen++;
    if (gone) file.gone++;
  };
  const leave = (path: string, why: string): void => {
    report.left.count++;
    if (report.left.samples.length < LEFT_SAMPLES) report.left.samples.push(`${path} (${why})`);
  };

  /** Returns whether everything in the directory went. */
  const walk = (dirFd: number, dir: string, keepAll: boolean): boolean => {
    let empty = true;
    const removable = !dryRun || mayRemoveFrom(dirFd);
    for (const name of entryNames(dirFd)) {
      const text = name.toString('utf8');
      const path = dir === '' ? text : `${dir}/${text}`;
      try {
        if (!visit(dirFd, name, path, keepAll, removable)) empty = false;
      } catch (err) {
        empty = false;
        if (keepAll || kept(path)) report.keptFiles++;
        else leave(path, errorText(err));
      }
    }
    return empty;
  };

  /** Returns whether the entry went. */
  const visit = (dirFd: number, name: Buffer, path: string, keepAll: boolean, removable: boolean): boolean => {
    let st = lstatAt(dirFd, name);
    if (st === undefined) return true;
    const keepThis = keepAll || kept(path);
    report.newestEntryMs = Math.max(report.newestEntryMs, st.mtimeMs);
    if (!st.isDirectory()) report.newestFileMs = Math.max(report.newestFileMs, st.mtimeMs);
    if (st.isDirectory()) {
      let fd: number | undefined;
      try {
        fd = openDirAt(dirFd, name, deps);
      } catch (err) {
        report.unread++;
        throw err;
      }
      if (fd !== undefined) {
        let empty: boolean;
        try {
          if (mountId(fd) !== mount) {
            if (!keepThis) leave(path, 'it is a mount');
            return false;
          }
          empty = walk(fd, path, keepThis);
        } finally {
          closeSync(fd);
        }
        if (keepThis || !empty) return false;
        if (!removable) throw new Error('EACCES');
        if (!dryRun) removeIn(dirFd, name, rmdirSync);
        return true;
      }
      // Replaced since the look. What is there now is judged again below, as an entry of its own.
      const now = lstatAt(dirFd, name);
      if (now === undefined) return true;
      if (now.isDirectory()) throw new Error('it changed during the cleanup');
      st = now;
      if (keepThis) return false;
    }
    if (keepThis) {
      count(st, false);
      report.keptFiles++;
      return false;
    }
    let gone = false;
    try {
      if (!removable) throw new Error('EACCES');
      if (!dryRun) removeIn(dirFd, name, unlinkSync);
      gone = true;
      report.removedFiles++;
    } finally {
      count(st, gone);
    }
    return true;
  };

  try {
    if (walk(folder.fd, '', false)) {
      if (!stillInPlace(folder)) throw new Error('the folder was replaced');
      if (dryRun && !mayRemoveFrom(folder.parentFd)) throw new Error('EACCES');
      if (!dryRun) removeIn(folder.parentFd, folder.name, rmdirSync);
      report.gone = true;
    }
  } catch (err) {
    leave('.', errorText(err));
  }
  for (const { links, gone, bytes } of linked.values()) {
    report.totalBytes += bytes;
    if (gone >= links) report.freedBytes += bytes;
  }
  return report;
}

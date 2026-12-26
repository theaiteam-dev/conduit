/**
 * File operations that never follow a path another process could have swapped.
 *
 * Every entry is reached through its parent's open descriptor
 * (`/proc/self/fd/<parent>/<name>`) and a directory is opened with O_NOFOLLOW,
 * so a link is never followed at any depth, also when an entry is replaced
 * between the look and the open. Used by the run_as session helper (issue #182)
 * and by the removal of old run folders (issue #222).
 *
 * Linux only: it needs /proc/self/fd.
 */
import { closeSync, constants as C, fstatSync, lstatSync, openSync, readdirSync, rmdirSync, unlinkSync, type Stats } from 'node:fs';

/** Test hook: runs for each entry after it is inspected and before it is opened, the window a racing process would use. */
export interface AnchoredDeps {
  beforeOpen?: (parentFd: number, name: string) => void;
  /** Test hook: replaces the renames that put a new session in place. */
  rename?: (from: string, to: string) => void;
}

/** A Buffer keeps a name that is not valid UTF-8, which a string would not. */
export type EntryName = string | Buffer;

/** A name inside the directory open at `fd`, reached through that descriptor rather than a path. */
export function at(fd: number, name: string): string;
export function at(fd: number, name: EntryName): EntryName;
export function at(fd: number, name: EntryName): EntryName {
  const text = String(name);
  if (text === '' || text === '..' || text.includes('/')) throw new Error(`'${text}' is not the name of an entry`);
  const dir = `/proc/self/fd/${fd}/`;
  return typeof name === 'string' ? dir + name : Buffer.concat([Buffer.from(dir), name]);
}

/** The names in the directory open at `fd`, as bytes, so that one that is not valid UTF-8 can still be opened or removed. */
export function entryNames(fd: number): Buffer[] {
  // Bun 1.3 returns plain Uint8Arrays here, whose String() is a list of numbers.
  return (readdirSync(at(fd, '.'), { encoding: 'buffer' } as never) as unknown as Uint8Array[]).map((name) => Buffer.from(name));
}

export function errnoOf(err: unknown): string | undefined {
  return (err as { code?: string }).code;
}

/** Remove a file or an empty directory that a racing process may already have removed: missing is done. */
export function removeEntry(path: EntryName, remove: (p: EntryName) => void): void {
  try {
    remove(path);
  } catch (err) {
    if (errnoOf(err) !== 'ENOENT') throw err;
  }
}

export function lstatAt(fd: number, name: EntryName): Stats | undefined {
  try {
    return lstatSync(at(fd, name));
  } catch (err) {
    if (errnoOf(err) === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Open the directory `name` inside `parentFd` without following a link.
 * Undefined when it is missing, a link, or not a directory (including one
 * swapped in after the caller looked).
 */
export function openDirAt(parentFd: number, name: EntryName, deps: AnchoredDeps = {}): number | undefined {
  deps.beforeOpen?.(parentFd, String(name));
  let fd: number;
  try {
    fd = openSync(at(parentFd, name), C.O_RDONLY | C.O_NOFOLLOW | C.O_DIRECTORY);
  } catch (err) {
    const code = errnoOf(err);
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') return undefined;
    throw err;
  }
  if (!fstatSync(fd).isDirectory()) {
    closeSync(fd);
    return undefined;
  }
  return fd;
}

/**
 * Remove `name` inside `parentFd` and, for a directory, everything in it,
 * through descriptors. A link is removed, never followed. Missing is done.
 * It enters mounts. Its callers remove only session files and folders that
 * this code made; run folders go through `cleanRunFolder`, which does not.
 */
export function removeAt(parentFd: number, name: EntryName, deps: AnchoredDeps = {}): void {
  // `at` allows it, to list a directory.
  if (String(name) === '.') throw new Error("'.' is not the name of an entry");
  const st = lstatAt(parentFd, name);
  if (st === undefined) return;
  if (!st.isDirectory()) {
    removeEntry(at(parentFd, name), unlinkSync);
    return;
  }
  const fd = openDirAt(parentFd, name, deps);
  if (fd === undefined) {
    // Swapped for something that is not a directory since the lstat: remove that entry instead.
    removeEntry(at(parentFd, name), unlinkSync);
    return;
  }
  try {
    for (const entry of entryNames(fd)) removeAt(fd, entry, deps);
  } finally {
    closeSync(fd);
  }
  removeEntry(at(parentFd, name), rmdirSync);
}

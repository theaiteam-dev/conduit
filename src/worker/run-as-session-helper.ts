/**
 * The run_as side of a keyed session's files (issue #182).
 *
 * Under run_as the call's config dir belongs to the login, mode 0700, so the
 * kernel cannot read the transcript out of it or write one into it. This
 * script is started by the kernel as that login, through the run_as helper
 * (./run-as.ts `callRunAsHelper`), and moves a session's files between the
 * config dir and the login's per-key directory. The layout and the reasons for
 * it are in ./harness-session-store.ts; this file only copies.
 *
 *   bun run-as-session-helper.ts stage   <slot> <session id> <config dir>
 *   bun run-as-session-helper.ts persist <slot> <session id> <config dir>
 *   bun run-as-session-helper.ts probe   <slot>
 *   bun run-as-session-helper.ts export  <slot> <session id>   the files, on stdout (./session-stream.ts)
 *
 * The kernel starts it with its working directory set to the per-key
 * directory's parent (`<key dir>/run-as/`), which the login can search but
 * cannot reach by path, since every directory above it is the kernel's, mode
 * 0700. `<slot>` is the login's directory there, named by its uid.
 *
 * Exit status: 0 done; 3 there is no session to stage or keep (no regular
 * transcript for the id); 2 bad arguments; anything else a failure, with a
 * sentence on stderr. The kernel reads nothing else from this process, and
 * treats even that as the login's word, not as a fact about kernel state.
 *
 * Nothing here follows a path the login's other processes could have
 * swapped. A child run as the same login can write the config dir (it is in
 * the OS temp dir) while this runs, and can reach the per-key directory
 * through this process's /proc entries. So every entry is opened with
 * O_NOFOLLOW through its parent's descriptor (`/proc/self/fd/<parent>/<name>`)
 * and checked on the descriptor it got, the way the owned-path grant walk in
 * ./run-as.ts does: a directory is listed and entered only through a
 * descriptor, a file is read only through one, and new entries are created
 * through the destination's descriptor with O_EXCL. A symlink, FIFO, socket or
 * device is skipped, never followed, and a directory swapped for one after it
 * was listed is skipped too. Copies are mode 0600 (files) and 0700
 * (directories), as in the store the kernel keeps without run_as.
 *
 * Before it opens anything the helper makes itself non-dumpable
 * (`prctl(PR_SET_DUMPABLE, 0)`), so a process of the same login cannot open
 * its `/proc/<pid>/cwd` or `/proc/<pid>/fd/` and so reach the per-key
 * directory through it; it refuses to run when that fails. execve makes a
 * process dumpable again, so this covers the helper from that call on, not
 * the time Bun takes to start and load this file before it.
 *
 * Linux only: it needs /proc/self/fd, which run_as always has.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync, constants as C, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync,
  rmdirSync, unlinkSync, writeSync, type Stats,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import { makeProcessNonDumpable } from '../cli/non-dumpable';
import { isValidSessionId, PROJECTS_DIR, SESSION_SUBDIR } from './harness-session-store';
import { SessionStreamWriter } from './session-stream';

export const HELPER_EXIT_ABSENT = 3;
export const HELPER_EXIT_USAGE = 2;

const COPY_CHUNK_BYTES = 1 << 20;
const PROBE_FILE = 'probe';
const STDOUT_FD = 1;

/** Test hook: runs for each entry after it is inspected and before it is opened, the window a racing process would use. */
export interface AnchoredDeps {
  beforeOpen?: (parentFd: number, name: string) => void;
  /** Test hook: replaces the renames that put a new session in place. */
  rename?: (from: string, to: string) => void;
}

/** A name inside the directory open at `fd`, reached through that descriptor rather than a path. */
function at(fd: number, name: string): string {
  return `/proc/self/fd/${fd}/${name}`;
}

const myUid = (): number => process.getuid?.() ?? -1;

function errnoOf(err: unknown): string | undefined {
  return (err as { code?: string }).code;
}

/** Remove a file or an empty directory that a racing process may already have removed: missing is done. */
function removeEntry(path: string, remove: (p: string) => void): void {
  try {
    remove(path);
  } catch (err) {
    if (errnoOf(err) !== 'ENOENT') throw err;
  }
}

function lstatAt(fd: number, name: string): Stats | undefined {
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
function openDirAt(parentFd: number, name: string, deps: AnchoredDeps): number | undefined {
  deps.beforeOpen?.(parentFd, name);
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

/** Open the regular file `name` inside `parentFd` for reading, or undefined when it is not one. */
function openFileAt(parentFd: number, name: string, deps: AnchoredDeps): number | undefined {
  deps.beforeOpen?.(parentFd, name);
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO swapped in cannot block the open.
    fd = openSync(at(parentFd, name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  } catch (err) {
    const code = errnoOf(err);
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENXIO') return undefined;
    throw err;
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    return undefined;
  }
  return fd;
}

/** Create the directory `name` inside `parentFd`, mode 0700, and open it. It must not exist. */
function mkdirAt(parentFd: number, name: string): number {
  mkdirSync(at(parentFd, name), { mode: 0o700 });
  const fd = openSync(at(parentFd, name), C.O_RDONLY | C.O_NOFOLLOW | C.O_DIRECTORY);
  const st = fstatSync(fd);
  if (!st.isDirectory() || st.uid !== myUid()) {
    closeSync(fd);
    throw new Error(`'${name}' changed while it was being created`);
  }
  fchmodSync(fd, 0o700);
  return fd;
}

/** Copy the regular file `name` in `srcFd` to a new file `name` in `dstFd`, mode 0600. False when it is not a regular file. */
function copyFileAt(srcFd: number, name: string, dstFd: number, deps: AnchoredDeps): boolean {
  const from = openFileAt(srcFd, name, deps);
  if (from === undefined) return false;
  try {
    const out = openSync(at(dstFd, name), C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(out, 0o600);
      const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      for (;;) {
        const n = readSync(from, buf, 0, buf.length, null);
        if (n === 0) break;
        let written = 0;
        while (written < n) written += writeSync(out, buf, written, n - written);
      }
    } finally {
      closeSync(out);
    }
    return true;
  } finally {
    closeSync(from);
  }
}

/** Copy the real directories and regular files in `srcFd` into the empty directory `dstFd`. */
function copyTreeAt(srcFd: number, dstFd: number, deps: AnchoredDeps): void {
  for (const name of readdirSync(at(srcFd, '.'))) {
    const st = lstatAt(srcFd, name);
    if (st?.isDirectory()) {
      const sub = openDirAt(srcFd, name, deps);
      if (sub === undefined) continue;
      try {
        const made = mkdirAt(dstFd, name);
        try {
          copyTreeAt(sub, made, deps);
        } finally {
          closeSync(made);
        }
      } finally {
        closeSync(sub);
      }
    } else if (st?.isFile()) {
      copyFileAt(srcFd, name, dstFd, deps);
    }
  }
}

/**
 * Remove `name` inside `parentFd` and, for a directory, everything in it,
 * through descriptors. A link is removed, never followed. Missing is done.
 */
export function removeAt(parentFd: number, name: string, deps: AnchoredDeps = {}): void {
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
    for (const entry of readdirSync(at(fd, '.'))) removeAt(fd, entry, deps);
  } finally {
    closeSync(fd);
  }
  removeEntry(at(parentFd, name), rmdirSync);
}

/**
 * Finish a swap an earlier helper died in, as ./harness-session-store.ts
 * `recoverInterruptedSwap` does for the kernel's own store: with no
 * `session/`, the newest `session.old-*` is moved back; every other leftover
 * is removed. Runs while the kernel holds the key's lease.
 */
export function recoverSlot(slotFd: number, deps: AnchoredDeps = {}): void {
  const names = readdirSync(at(slotFd, '.'));
  const leftovers = names.filter((n) => n.startsWith(`${SESSION_SUBDIR}.old-`) || n.startsWith(`${SESSION_SUBDIR}.new-`));
  if (leftovers.length === 0) return;
  const keep =
    lstatAt(slotFd, SESSION_SUBDIR) !== undefined
      ? undefined
      : leftovers
          .filter((n) => n.startsWith(`${SESSION_SUBDIR}.old-`))
          .map((n) => ({ n, t: lstatAt(slotFd, n)?.mtimeMs ?? 0 }))
          .sort((a, b) => b.t - a.t)[0]?.n;
  if (keep !== undefined) renameSync(at(slotFd, keep), at(slotFd, SESSION_SUBDIR));
  // Obsolete trees go on a best-effort basis: one the helper cannot remove (an unreadable directory the
  // child left) must not stop a call from using the session that is in place.
  for (const n of leftovers) {
    if (n === keep) continue;
    try {
      removeAt(slotFd, n, deps);
    } catch {
      /* tried again on the next call */
    }
  }
}

/** Whether `projectsFd` has a project slug holding `<id>.jsonl` as a regular file. */
function holdsTranscript(projectsFd: number, sessionId: string, deps: AnchoredDeps): boolean {
  for (const slug of readdirSync(at(projectsFd, '.'))) {
    const fd = openDirAt(projectsFd, slug, deps);
    if (fd === undefined) continue;
    try {
      if (lstatAt(fd, `${sessionId}.jsonl`)?.isFile() === true) return true;
    } finally {
      closeSync(fd);
    }
  }
  return false;
}

/**
 * Copy the slot's stored session into the config dir, at `projects/`, where the
 * CLI reads it on `--resume`. 'absent' when the slot holds no regular
 * transcript for `sessionId`. A copy that fails partway removes what it put in
 * the config dir and throws, so the call never starts on half a session.
 */
export function stageSession(slotFd: number, configFd: number, sessionId: string, deps: AnchoredDeps = {}): 'staged' | 'absent' {
  if (!isValidSessionId(sessionId)) return 'absent';
  recoverSlot(slotFd, deps);
  const sessionFd = openDirAt(slotFd, SESSION_SUBDIR, deps);
  if (sessionFd === undefined) return 'absent';
  try {
    const projectsFd = openDirAt(sessionFd, PROJECTS_DIR, deps);
    if (projectsFd === undefined) return 'absent';
    try {
      if (!holdsTranscript(projectsFd, sessionId, deps)) return 'absent';
      const dst = mkdirAt(configFd, PROJECTS_DIR);
      try {
        copyTreeAt(projectsFd, dst, deps);
      } catch (err) {
        closeSync(dst);
        try {
          removeAt(configFd, PROJECTS_DIR, deps);
        } catch {
          /* the copy's failure is the one reported */
        }
        throw err;
      }
      try {
        // The transcript may have gone after the look above; copying nothing is not a staged session.
        if (!holdsTranscript(dst, sessionId, deps)) {
          removeAt(configFd, PROJECTS_DIR, deps);
          return 'absent';
        }
      } finally {
        closeSync(dst);
      }
      return 'staged';
    } finally {
      closeSync(projectsFd);
    }
  } finally {
    closeSync(sessionFd);
  }
}

/**
 * Write the slot's stored session to `out`, for `conduit backup` (issue #232).
 * 'absent' when the slot holds no regular transcript for `sessionId`. The slot
 * holds only what this helper copied into it, so an entry that is neither a
 * regular file nor a real directory, or that is gone when it is opened, is an
 * error: a backup must not leave out a file without saying so. The kernel holds
 * the key's lease meanwhile, so no call replaces the session. A process that the
 * login left running could still write to a file as it is read, which nothing
 * here detects.
 */
export function exportSession(slotFd: number, sessionId: string, out: number, deps: AnchoredDeps = {}): 'exported' | 'absent' {
  if (!isValidSessionId(sessionId)) return 'absent';
  recoverSlot(slotFd, deps);
  const sessionFd = openDirAt(slotFd, SESSION_SUBDIR, deps);
  if (sessionFd === undefined) return 'absent';
  try {
    const projectsFd = openDirAt(sessionFd, PROJECTS_DIR, deps);
    if (projectsFd === undefined) return 'absent';
    try {
      if (!holdsTranscript(projectsFd, sessionId, deps)) return 'absent';
    } finally {
      closeSync(projectsFd);
    }
    const writer = new SessionStreamWriter(out);
    exportTreeAt(sessionFd, '', writer, deps);
    writer.end();
    return 'exported';
  } finally {
    closeSync(sessionFd);
  }
}

function exportTreeAt(dirFd: number, prefix: string, writer: SessionStreamWriter, deps: AnchoredDeps): void {
  for (const name of readdirSync(at(dirFd, '.'))) {
    const path = `${prefix}${name}`;
    const isDir = lstatAt(dirFd, name)?.isDirectory() === true;
    const fd = isDir ? openDirAt(dirFd, name, deps) : openFileAt(dirFd, name, deps);
    if (fd === undefined) throw new Error(`'${path}' is not a regular file or directory`);
    try {
      if (isDir) {
        writer.directory(path);
        exportTreeAt(fd, `${path}/`, writer, deps);
      } else {
        writer.file(path, fd);
      }
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * Copy one session's files out of the config dir into the slot, replacing the
 * session stored there: `<id>.jsonl` and `<id>/` from each project slug that
 * holds the transcript as a regular file. Built in `session.new-*` and renamed
 * into place, so the slot holds the old session or the new one, never half.
 * False, with the slot unchanged, when the config dir holds no transcript.
 */
export function persistSessionToSlot(configFd: number, slotFd: number, sessionId: string, deps: AnchoredDeps = {}): boolean {
  if (!isValidSessionId(sessionId)) return false;
  recoverSlot(slotFd, deps);
  const projectsFd = openDirAt(configFd, PROJECTS_DIR, deps);
  if (projectsFd === undefined) return false;
  const slugs: Array<{ name: string; fd: number }> = [];
  const staging = `${SESSION_SUBDIR}.new-${randomBytes(6).toString('hex')}`;
  try {
    for (const name of readdirSync(at(projectsFd, '.'))) {
      const fd = openDirAt(projectsFd, name, deps);
      if (fd === undefined) continue;
      let holds: boolean;
      try {
        holds = lstatAt(fd, `${sessionId}.jsonl`)?.isFile() === true;
      } catch (err) {
        closeSync(fd);
        throw err;
      }
      if (holds) slugs.push({ name, fd });
      else closeSync(fd);
    }
    if (slugs.length === 0) return false;

    let kept = 0;
    const stagingFd = mkdirAt(slotFd, staging);
    try {
      const stagedProjects = mkdirAt(stagingFd, PROJECTS_DIR);
      try {
        for (const slug of slugs) {
          const target = mkdirAt(stagedProjects, slug.name);
          let copied = false;
          try {
            // Checked again on open: a link swapped in after the lstat is no transcript.
            copied = copyFileAt(slug.fd, `${sessionId}.jsonl`, target, deps);
            const sub = copied ? openDirAt(slug.fd, sessionId, deps) : undefined;
            if (sub !== undefined) {
              try {
                const made = mkdirAt(target, sessionId);
                try {
                  copyTreeAt(sub, made, deps);
                } finally {
                  closeSync(made);
                }
              } finally {
                closeSync(sub);
              }
            }
          } finally {
            closeSync(target);
          }
          if (copied) kept += 1;
          else removeAt(stagedProjects, slug.name, deps);
        }
      } finally {
        closeSync(stagedProjects);
      }
    } finally {
      closeSync(stagingFd);
    }
    if (kept === 0) {
      removeAt(slotFd, staging, deps);
      return false;
    }
    swapIn(slotFd, staging, deps);
    return true;
  } catch (err) {
    try {
      removeAt(slotFd, staging, deps);
    } catch {
      /* the original failure is the one to report */
    }
    throw err;
  } finally {
    closeSync(projectsFd);
    for (const slug of slugs) closeSync(slug.fd);
  }
}

/** Put `staging` in place of `session/` inside the slot, moving the old one back if the second rename fails. */
function swapIn(slotFd: number, staging: string, deps: AnchoredDeps): void {
  const old = `${SESSION_SUBDIR}.old-${randomBytes(6).toString('hex')}`;
  const rename = deps.rename ?? ((from: string, to: string) => renameSync(from, to));
  const hadCurrent = lstatAt(slotFd, SESSION_SUBDIR) !== undefined;
  if (hadCurrent) rename(at(slotFd, SESSION_SUBDIR), at(slotFd, old));
  try {
    rename(at(slotFd, staging), at(slotFd, SESSION_SUBDIR));
  } catch (err) {
    if (hadCurrent) {
      try {
        rename(at(slotFd, old), at(slotFd, SESSION_SUBDIR));
      } catch {
        /* recoverSlot moves it back on the next call */
      }
    }
    throw err;
  }
  if (hadCurrent) {
    try {
      removeAt(slotFd, old, deps);
    } catch {
      /* the new session is in place; recoverSlot removes the leftover on the next call */
    }
  }
}

/**
 * Open the login's slot, named relative to the working directory, without
 * following a link: a real directory this process's uid owns, mode 0700.
 */
export function openSlot(name: string): number {
  const fd = openSync(name, C.O_RDONLY | C.O_NOFOLLOW | C.O_DIRECTORY);
  const st = fstatSync(fd);
  if (!st.isDirectory() || st.uid !== myUid() || (st.mode & 0o777) !== 0o700) {
    closeSync(fd);
    throw new Error(`the session directory '${name}' is not a directory owned by uid ${myUid()} with mode 0700`);
  }
  return fd;
}

/** Open the call's config dir by its absolute path, without following a link at its last component. */
export function openConfigDir(path: string): number {
  const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_DIRECTORY);
  const st = fstatSync(fd);
  if (!st.isDirectory() || st.uid !== myUid()) {
    closeSync(fd);
    throw new Error(`the config dir '${path}' is not a directory owned by uid ${myUid()}`);
  }
  return fd;
}

/** Write, read back and remove a file in the slot: what `conduit doctor` asks of a login's session directory. */
export function probeSlot(slotFd: number): void {
  removeAt(slotFd, PROBE_FILE);
  const fd = openSync(at(slotFd, PROBE_FILE), C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, 'ok');
    const buf = Buffer.alloc(2);
    readSync(fd, buf, 0, 2, 0);
    if (buf.toString() !== 'ok') throw new Error('a file written in the session directory did not read back');
  } finally {
    closeSync(fd);
    removeEntry(at(slotFd, PROBE_FILE), unlinkSync);
  }
}

/** Run one operation. Returns the exit status; a failure is written to stderr. */
export function runSessionHelper(args: readonly string[], err: (line: string) => void = (l) => process.stderr.write(`${l}\n`)): number {
  const [op, slot, sessionId, configDir] = args;
  const usage = (why: string): number => {
    err(`run-as-session-helper: ${why}`);
    return HELPER_EXIT_USAGE;
  };
  if (slot === undefined || !/^\d+$/.test(slot)) return usage('the slot must be a uid');
  if (op === 'probe') {
    if (args.length !== 2) return usage('probe takes a slot');
  } else if (op === 'export') {
    if (args.length !== 3) return usage('export takes a slot and a session id');
    if (!isValidSessionId(sessionId!)) return usage('the session id is not one the CLI mints');
  } else if (op === 'stage' || op === 'persist') {
    if (args.length !== 4) return usage(`${op} takes a slot, a session id and a config dir`);
    if (!isValidSessionId(sessionId!)) return usage('the session id is not one the CLI mints');
    if (!isAbsolute(configDir!)) return usage('the config dir must be an absolute path');
  } else {
    return usage(`unknown operation '${String(op)}'`);
  }
  const opened: number[] = [];
  try {
    const slotFd = openSlot(slot);
    opened.push(slotFd);
    if (op === 'probe') {
      probeSlot(slotFd);
      return 0;
    }
    if (op === 'export') return exportSession(slotFd, sessionId!, STDOUT_FD) === 'exported' ? 0 : HELPER_EXIT_ABSENT;
    const configFd = openConfigDir(configDir!);
    opened.push(configFd);
    if (op === 'stage') return stageSession(slotFd, configFd, sessionId!) === 'staged' ? 0 : HELPER_EXIT_ABSENT;
    return persistSessionToSlot(configFd, slotFd, sessionId!) ? 0 : HELPER_EXIT_ABSENT;
  } catch (e) {
    err(`run-as-session-helper: ${op} failed: ${(e as Error).message}`);
    return 1;
  } finally {
    for (const fd of opened) closeSync(fd);
  }
}

/**
 * Close the helper's `/proc` entries to other processes of its login, before
 * it opens anything. Returns a sentence when it could not.
 */
export function closeProcEntries(): string | undefined {
  const result = makeProcessNonDumpable();
  return result.ok ? undefined : `could not make the helper non-dumpable: ${result.reason}`;
}

if (import.meta.main) {
  const refused = closeProcEntries();
  if (refused !== undefined) {
    process.stderr.write(`run-as-session-helper: ${refused}\n`);
    process.exitCode = 1;
  } else {
    process.exitCode = runSessionHelper(process.argv.slice(2));
  }
}

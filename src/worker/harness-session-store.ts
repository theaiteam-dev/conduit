/**
 * Where a keyed harness session's files live between invocations (issue #180).
 *
 * The Claude Code CLI writes a session's transcript to
 * `<CLAUDE_CONFIG_DIR>/projects/<cwd slug>/<session id>.jsonl` (plus a
 * `<session id>/` directory for subagent transcripts), and `--resume <id>`
 * finds it only at that path under the config dir. The agent-sdk adapter
 * builds a run-scoped config dir per invocation and deletes it afterwards
 * (claude-config-isolation.ts), so a session that is to outlive the
 * invocation is copied out of it at the end and copied back into the next
 * invocation's fresh config dir. Nothing else from the config dir is kept.
 *
 * Every path decision is made in this module: `harnessSessionsRoot` picks
 * the root, `harnessSessionDir` the per-key directory under it, and the
 * stage/persist helpers the layout inside it. A change to where session files
 * live, or who owns them, is made here.
 *
 * Layout of one key's directory:
 *
 *   <root>/<sha256 of [flow, station, key]>/
 *     key.json      which flow, station and key the directory belongs to
 *     session/      the `projects/` subtree of the config dir, holding only
 *                   the stored session's files, and `baseline.json`, what
 *                   the kernel has billed for that session so far
 *                   (harness-session-billing.ts)
 *
 * Directories are created mode 0700 and files 0600: a transcript holds the
 * whole conversation, tool inputs and outputs included.
 *
 * The config dir is written by the harness child, so nothing in it is trusted
 * as a path. Copies in both directions keep only regular files and real
 * directories: every entry is inspected with `lstat`, a file is opened with
 * `O_NOFOLLOW` and checked again on the open descriptor, and a symlink, FIFO,
 * socket or device is skipped, never followed. A transcript that is not a
 * regular file counts as no transcript. Modes are set on the copies the
 * kernel creates, never on a path the child chose.
 *
 * Under run_as (issue #182) the call's config dir belongs to the login, mode
 * 0700, and the kernel can neither read nor write inside it. The key's files
 * then live in a directory that login owns, and are moved by a helper running
 * as the login (./run-as-session-helper.ts). The layout, under the same key
 * directory:
 *
 *   <root>/<hash>/                 the kernel's, 0700, as above
 *     run-as/                      the kernel's, group = the login's primary
 *                                  group, mode 0710 (01730 while a login's
 *                                  directory is being created or removed)
 *       <uid>/                     the login's, 0700: its per-key directory,
 *         session/projects/...     made by ensureRunAsOwnedDirs
 *     run-as-baseline.json         the kernel's, 0600: the billing baseline
 *
 * The login reaches `run-as/` only as the working directory the kernel starts
 * the helper in: every directory above it is the kernel's, mode 0700, so no
 * process of the login can name it, and a third user cannot either. The
 * baseline stays with the kernel because billing is the kernel's record: a
 * login that could write it could lower what its next call is billed.
 *
 * `conduit backup` (issue #232) copies a session with `copySessionForBackup`,
 * in the same layout, every copy owned by the kernel's user.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { unpackSessionStream } from './session-stream';
import { bunCommand } from './bun-process';
import {
  callRunAsHelper, ensureRunAsOwnedDirs, fchmodKeepingSetgid, removeRunAsOwnedTree, resolveRunAsByUid, RUN_AS_FAILED_CODE,
  type RunAsResolution, type RunAsSpec,
} from './run-as';

/** Name of the directory, next to the state DB, that holds every key's session files. */
export const HARNESS_SESSIONS_DIRNAME = 'harness-sessions';

export const SESSION_SUBDIR = 'session';
const BASELINE_FILE = 'baseline.json';
/** A baseline is a few hundred bytes; anything far larger is not one. */
const BASELINE_MAX_BYTES = 64 * 1024;
export const PROJECTS_DIR = 'projects';
const COPY_CHUNK_BYTES = 1 << 20;

/**
 * A session id as the CLI mints it. Checked before the id is used in a path,
 * so a malformed id from the stream or the state DB cannot name a file
 * outside the store.
 */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

/**
 * The root that holds every key's session directory: `harness-sessions/` next
 * to the state DB, on the same durable volume. Undefined for an in-memory or
 * temporary state DB, which has no directory to put it in.
 */
export function harnessSessionsRoot(stateDbFile: string | undefined): string | undefined {
  if (stateDbFile === undefined || stateDbFile === '' || stateDbFile === ':memory:') return undefined;
  // Absolute, because the run_as ownership functions refuse a relative path.
  return join(resolve(dirname(stateDbFile)), HARNESS_SESSIONS_DIRNAME);
}

/**
 * The directory for one (flow, station, key). The name is a hash, so a flow
 * name or key part never becomes a path segment; `key.json` inside says what
 * it belongs to.
 */
export function harnessSessionDir(root: string, flow: string, station: string, keyJson: string): string {
  const digest = createHash('sha256').update(JSON.stringify([flow, station, keyJson])).digest('hex');
  return join(root, digest.slice(0, 32));
}

/** Create the key's directory (mode 0700) and its `key.json`. Idempotent. */
export function ensureHarnessSessionDir(dir: string, owner: { flow: string; station: string; key: string }): void {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = join(dir, 'key.json');
  if (!existsSync(keyFile)) writeFileSync(keyFile, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
}

/**
 * Remove a key's directory and everything in it. A login's directory under
 * `run-as/` (issue #182) cannot be read by the kernel, so each is removed
 * first as the login that owns it; that needs the switch capabilities, and a
 * failure throws before anything of the kernel's is removed.
 */
export function removeHarnessSessionDir(dir: string): void {
  if (lstatSync(runAsSessionParent(dir), { throwIfNoEntry: false })?.isDirectory() === true) removeRunAsSessionSlots(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** Whether `path` is a real directory, not a link to one. */
function isRealDir(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Whether `path` is a regular file, not a link to one. */
function isRegularFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** Every real `projects/<slug>` directory under `base`; links are skipped. */
function projectSlugDirs(base: string): string[] {
  const projects = join(base, PROJECTS_DIR);
  if (!isRealDir(projects)) return [];
  return readdirSync(projects, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(projects, entry.name));
}

/**
 * Read a regular file without following a link at its last component: the
 * same open and descriptor check as `copyRegularFile`. Undefined when it is
 * missing, not a regular file, or larger than `maxBytes`.
 */
function readRegularFile(path: string, maxBytes: number): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    return readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
}

/**
 * The stored session's billing baseline, as text, or undefined when there is
 * none. Read with the transcript's no-link rule; the caller parses it as
 * untrusted (parseSessionBaseline).
 */
export function readStoredBaselineText(dir: string): string | undefined {
  const session = join(dir, SESSION_SUBDIR);
  if (!isRealDir(session)) return undefined;
  return readRegularFile(join(session, BASELINE_FILE), BASELINE_MAX_BYTES);
}

/**
 * Copy one regular file to a new file at `dst`, mode 0600. The source is
 * opened with O_NOFOLLOW (and O_NONBLOCK, so a FIFO swapped in cannot block
 * the open) and checked on the descriptor, so a link or special file put
 * there after the caller's lstat is not followed. Returns false without
 * writing when the source is not a regular file.
 */
function copyRegularFile(src: string, dst: string): boolean {
  let fd: number;
  try {
    fd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    if (!fstatSync(fd).isFile()) return false;
    // A fixed buffer, so a long transcript is never held whole in memory. The copy is still synchronous: it
    // runs once per call, after the child has exited, and a chunked async copy would give the swap below no
    // single point at which the session is complete.
    const out = openSync(dst, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        let at = 0;
        while (at < n) at += writeSync(out, buf, at, n - at);
      }
    } finally {
      closeSync(out);
    }
    chmodSync(dst, 0o600);
    return true;
  } finally {
    closeSync(fd);
  }
}

/**
 * Copy the real directories and regular files under `src` to a new directory
 * `dst` (mode 0700). Links and special files are not copied. `onSkip` hears of
 * each of them, and of a file that could not be opened. It may throw to end the
 * copy, as a backup does: that session is then named as left out.
 */
function copyRealTree(src: string, dst: string, onSkip?: (path: string) => void): void {
  mkdirSync(dst, { mode: 0o700 });
  chmodSync(dst, 0o700);
  for (const entry of readdirSync(src)) {
    const from = join(src, entry);
    const to = join(dst, entry);
    const st = lstatSync(from, { throwIfNoEntry: false });
    if (st?.isDirectory()) copyRealTree(from, to, onSkip);
    else if (st?.isFile() !== true || !copyRegularFile(from, to)) onSkip?.(from);
  }
}

/** Whether the stored session's transcript is in the key's directory, as a regular file. */
export function storedSessionPresent(dir: string, sessionId: string): boolean {
  if (!isValidSessionId(sessionId)) return false;
  return projectSlugDirs(join(dir, SESSION_SUBDIR)).some((slug) => isRegularFile(join(slug, `${sessionId}.jsonl`)));
}

/**
 * Copy the stored session's files into a fresh config dir, at the path the CLI
 * reads them from. Call only when `storedSessionPresent` is true. The config
 * dir must not yet hold a `projects/` directory.
 */
export function stageStoredSession(dir: string, configDir: string): void {
  copyRealTree(join(dir, SESSION_SUBDIR, PROJECTS_DIR), join(configDir, PROJECTS_DIR));
}

/**
 * Copy one session's files out of a config dir into the key's directory,
 * replacing whatever was stored before. Only `<id>.jsonl` and `<id>/` are
 * copied, from whichever project slug holds them. `baselineText`, when given,
 * is written as the session's billing baseline in the same new copy, so the
 * baseline always describes the transcript stored beside it; without it the
 * stored session has no baseline. Returns false, and leaves the store as it
 * was, when the config dir holds no transcript for the id.
 *
 * The new copy is built in a sibling directory and renamed into place, so a
 * crash mid-copy leaves either the old session or the new one, never half.
 */
export function persistSession(
  configDir: string, dir: string, sessionId: string, baselineText?: string,
  rename: (from: string, to: string) => void = renameSync,
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const slugs = projectSlugDirs(configDir).filter((slug) => isRegularFile(join(slug, `${sessionId}.jsonl`)));
  if (slugs.length === 0) return false;

  const staging = join(dir, `${SESSION_SUBDIR}.new-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(staging, { mode: 0o700 });
    mkdirSync(join(staging, PROJECTS_DIR), { mode: 0o700 });
    let kept = 0;
    for (const slug of slugs) {
      const target = join(staging, PROJECTS_DIR, basename(slug));
      mkdirSync(target, { mode: 0o700 });
      chmodSync(target, 0o700);
      // The transcript is checked again on open: a link swapped in after the lstat is no transcript.
      if (!copyRegularFile(join(slug, `${sessionId}.jsonl`), join(target, `${sessionId}.jsonl`))) {
        rmSync(target, { recursive: true, force: true });
        continue;
      }
      kept += 1;
      const sub = join(slug, sessionId);
      if (isRealDir(sub)) copyRealTree(sub, join(target, sessionId));
    }
    if (kept === 0) {
      rmSync(staging, { recursive: true, force: true });
      return false;
    }
    for (const d of [staging, join(staging, PROJECTS_DIR)]) chmodSync(d, 0o700);
    if (baselineText !== undefined) {
      writeFileSync(join(staging, BASELINE_FILE), baselineText, { mode: 0o600, flag: 'wx' });
      chmodSync(join(staging, BASELINE_FILE), 0o600);
    }
    swapInSession(join(dir, SESSION_SUBDIR), staging, rename);
    return true;
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Finish a swap a crash interrupted. A process that died between the two
 * renames of `swapInSession` leaves no `session/` and the previous one under
 * `session.old-*`: the newest of those is moved back, and the leftovers of
 * dead swaps (`session.old-*`, `session.new-*`) are removed. Call it while
 * holding the key's lease, so no swap of this key is running.
 */
export function recoverInterruptedSwap(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const leftovers = names.filter((n) => n.startsWith(`${SESSION_SUBDIR}.old-`) || n.startsWith(`${SESSION_SUBDIR}.new-`));
  if (leftovers.length === 0) return;
  const current = join(dir, SESSION_SUBDIR);
  const keep = existsSync(current)
    ? undefined
    : leftovers
        .filter((n) => n.startsWith(`${SESSION_SUBDIR}.old-`))
        .map((n) => ({ n, t: lstatSync(join(dir, n), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
        .sort((a, b) => b.t - a.t)[0]?.n;
  if (keep !== undefined) renameSync(join(dir, keep), current);
  for (const n of leftovers) if (n !== keep) rmSync(join(dir, n), { recursive: true, force: true });
}

/**
 * Put `staging` in place of `current`. The old session is moved aside first and
 * moved back when the second rename fails, so a failure leaves the old session
 * where it was. Removing the old copy after the swap is cleanup: its failure
 * does not undo a session already in place.
 */
export function swapInSession(current: string, staging: string, rename: (from: string, to: string) => void = renameSync): void {
  const old = `${current}.old-${randomBytes(6).toString('hex')}`;
  const hadCurrent = existsSync(current);
  if (hadCurrent) rename(current, old);
  try {
    rename(staging, current);
  } catch (err) {
    if (hadCurrent) {
      try {
        rename(old, current);
      } catch {
        /* the old copy stays beside the key's files; the error below is the one that matters */
      }
    }
    throw err;
  }
  if (hadCurrent) {
    try {
      rmSync(old, { recursive: true, force: true });
    } catch {
      /* the new session is in place; a leftover old copy is not a persist failure */
    }
  }
}

// ---------------------------------------------------------------------------
// Under run_as (issue #182)
// ---------------------------------------------------------------------------

const RUN_AS_SUBDIR = 'run-as';
const RUN_AS_BASELINE_FILE = 'run-as-baseline.json';
/** `run-as/` between calls: the login may search it, not list or change it. */
const RUN_AS_PARENT_MODE = 0o710;
/** `run-as/` while a login's directory is created or removed: the login may add or remove its own entry only. */
const RUN_AS_PARENT_OPEN_MODE = 0o1730;
/** The helper's exit status for "no session to stage or keep" (run-as-session-helper.ts). */
const HELPER_EXIT_ABSENT = 3;
const HELPER_SCRIPT = join(import.meta.dir, 'run-as-session-helper.ts');

/** The kernel's directory that holds each login's per-key directory. */
export function runAsSessionParent(dir: string): string {
  return join(dir, RUN_AS_SUBDIR);
}

/** The per-key directory of the login with `uid`. */
export function runAsSessionSlot(dir: string, uid: number): string {
  return join(dir, RUN_AS_SUBDIR, String(uid));
}

function runAsFailure(message: string): Error {
  return Object.assign(new Error(message), { code: RUN_AS_FAILED_CODE });
}

/**
 * Open `run-as/` (creating it, 0700, when missing) and check it is the
 * kernel's own real directory. Its ancestors are the kernel's, mode 0700, so
 * the path cannot have been swapped; the open still refuses a link.
 */
function openRunAsParent(dir: string): number {
  const parent = runAsSessionParent(dir);
  try {
    mkdirSync(parent, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const fd = openSync(parent, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory() || st.uid !== (process.getuid?.() ?? -1)) {
      throw runAsFailure(`'${parent}' is not a directory owned by the kernel's user`);
    }
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  return fd;
}

/**
 * Give `run-as/` to the login's group, so the login can search it. Every member of that group has the login's
 * access to `run-as/`, so the login needs a primary group no other account is in (docs/harness-containment.md).
 */
function giveParentToGroup(fd: number, parent: string, spec: RunAsSpec): void {
  if (fstatSync(fd).gid === spec.user.gid) return;
  try {
    fchownSync(fd, process.getuid?.() ?? -1, spec.user.gid);
  } catch (err) {
    throw runAsFailure(
      (err as NodeJS.ErrnoException).code === 'EPERM'
        ? `the kernel's user is not a member of group ${spec.user.gid} (the primary group of run_as user ` +
            `'${spec.user.name}'), so it cannot let that user reach '${parent}'`
        : `could not give '${parent}' to group ${spec.user.gid}: ${(err as Error).message}`,
    );
  }
}

/** Run `fn` with `run-as/` open to the login for adding or removing its own entry, and close it again. */
export function withParentOpen<T>(fd: number, fn: () => T): T {
  fchmodKeepingSetgid(fd, RUN_AS_PARENT_OPEN_MODE);
  let result: T;
  try {
    result = fn();
  } catch (err) {
    // `fn`'s failure is the one reported; a failed restore must not replace it.
    try {
      fchmodKeepingSetgid(fd, RUN_AS_PARENT_MODE);
    } catch {
      /* the next call to ensureRunAsSessionSlot closes run-as/ again */
    }
    throw err;
  }
  fchmodKeepingSetgid(fd, RUN_AS_PARENT_MODE);
  return result;
}

/**
 * Make the login's per-key directory, before the call, while the key's lease
 * is held. `run-as/` is given to the login's primary group with mode 0710, and
 * the login's directory is made, or checked, by `ensureRunAsOwnedDirs` as that
 * login, opening `run-as/` to the group for writing only while a new one is
 * made. Throws a sentence naming what is missing; the executor holds the card.
 */
export function ensureRunAsSessionSlot(dir: string, spec: RunAsSpec): string {
  const parent = runAsSessionParent(dir);
  const slot = runAsSessionSlot(dir, spec.user.uid);
  const fd = openRunAsParent(dir);
  try {
    giveParentToGroup(fd, parent, spec);
    if (lstatSync(slot, { throwIfNoEntry: false }) === undefined) {
      withParentOpen(fd, () => ensureRunAsOwnedDirs(spec, [slot], { exclusive: true, within: parent }));
    } else {
      // setgid is kept as it is (fchmodKeepingSetgid), so it is not drift; the other special bits are.
      if ((fstatSync(fd).mode & 0o5777) !== RUN_AS_PARENT_MODE) fchmodKeepingSetgid(fd, RUN_AS_PARENT_MODE);
      ensureRunAsOwnedDirs(spec, [slot], { within: parent });
    }
  } finally {
    closeSync(fd);
  }
  return slot;
}

/** Run the session helper as the login, in `run-as/`. */
function runHelper(
  dir: string, spec: RunAsSpec, args: readonly string[], options: { stdoutFd?: number; timeoutMs?: number } = {},
): { status: number | null; stderr: string } {
  return callRunAsHelper(spec, bunCommand(HELPER_SCRIPT, args), undefined, {
    ...options,
    cwd: runAsSessionParent(dir),
    // The helper is small; a transpiler cache would be written under the login's HOME.
    env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
  });
}

function helperError(action: string, spec: RunAsSpec, result: { status: number | null; stderr: string }): Error {
  return runAsFailure(
    `could not ${action} as '${spec.user.name}' (exit ${String(result.status)}${result.stderr !== '' ? `: ${result.stderr.slice(0, 500)}` : ''})`,
  );
}

/**
 * Copy the login's stored session into the call's config dir, as the login.
 * 'absent' when there is no regular transcript for `sessionId` in the login's
 * directory. Throws when the copy failed; the helper has then removed what it
 * staged.
 */
export function stageRunAsSession(dir: string, spec: RunAsSpec, sessionId: string, configDir: string): 'staged' | 'absent' {
  if (!isValidSessionId(sessionId)) return 'absent';
  const result = runHelper(dir, spec, ['stage', String(spec.user.uid), sessionId, configDir]);
  if (result.status === 0) return 'staged';
  if (result.status === HELPER_EXIT_ABSENT) return 'absent';
  throw helperError('stage the stored session', spec, result);
}

/** The stored billing baseline for the login's session, as text, or undefined. The kernel's own file. */
export function readRunAsBaselineText(dir: string): string | undefined {
  return readRegularFile(join(dir, RUN_AS_BASELINE_FILE), BASELINE_MAX_BYTES);
}

/**
 * Keep the call's session under run_as: the helper copies its files from the
 * config dir into the login's directory, and the kernel writes `baselineText`
 * (or removes the old baseline when there is none) beside it in its own
 * directory. The new baseline is written before the copy and moved into place
 * only after the copy is in place. Returns false, store unchanged, when the config
 * dir holds no transcript for the id. Throws when the helper failed, after removing
 * the baseline: whether the new session was installed is unknown, so the next
 * resumed call is billed its own requests.
 */
export function persistRunAsSession(
  configDir: string, dir: string, spec: RunAsSpec, sessionId: string, baselineText?: string,
): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const baseline = join(dir, RUN_AS_BASELINE_FILE);
  const pending = baselineText !== undefined ? `${baseline}.new-${randomBytes(6).toString('hex')}` : undefined;
  try {
    if (pending !== undefined) writeFileSync(pending, baselineText!, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (pending !== undefined) rmSync(pending, { force: true });
    throw err;
  }
  /**
   * After any end of the helper but success or "no session" the kernel cannot know whether the swap
   * happened, so no baseline may stay: the old one would describe the wrong transcript if it did. The next
   * resumed call journals `session-baseline-missing` and is billed its own requests, right either way.
   */
  const dropUnknownBaseline = (cause: Error): Error => {
    if (pending !== undefined) rmSync(pending, { force: true });
    try {
      rmSync(baseline, { force: true });
    } catch (removeErr) {
      return runAsFailure(
        `the session may have been kept and its old baseline could not be removed (${(removeErr as Error).message}) after: ${cause.message}`,
      );
    }
    return cause;
  };
  let result: { status: number | null; stderr: string };
  try {
    result = runHelper(dir, spec, ['persist', String(spec.user.uid), sessionId, configDir]);
  } catch (err) {
    throw dropUnknownBaseline(err as Error);
  }
  if (result.status !== 0) {
    if (result.status === HELPER_EXIT_ABSENT) {
      if (pending !== undefined) rmSync(pending, { force: true });
      return false;
    }
    throw dropUnknownBaseline(helperError('keep the session', spec, result));
  }
  try {
    if (pending !== undefined) renameSync(pending, baseline);
    else rmSync(baseline, { force: true });
  } catch (err) {
    // The new transcript is in place: a baseline that does not describe it must not stay beside it.
    // Each step is tried on its own; if the old baseline cannot be removed, that is reported with the cause.
    let stale: Error | undefined;
    try {
      rmSync(baseline, { force: true });
    } catch (removeErr) {
      stale = removeErr as Error;
    }
    try {
      if (pending !== undefined) rmSync(pending, { force: true });
    } catch {
      /* a leftover pending file is never read as a baseline */
    }
    if (stale !== undefined) {
      throw runAsFailure(
        `the session was kept but its old baseline could not be removed (${stale.message}) after: ${(err as Error).message}`,
      );
    }
    throw err;
  }
  return true;
}

/** Passes over `run-as/` before `removeRunAsSessionSlots` gives up on entries that keep appearing. */
const REMOVE_PASSES = 4;

/**
 * Remove every entry under `run-as/` that is not the kernel's, each as the
 * login that owns it, whatever its name or type: `rm -rf` as that login
 * removes a link, not what it points at. A process of a login that holds a
 * descriptor to `run-as/` can add entries while it is open to a login's group,
 * so the directory is read again after each pass, and entries still appearing
 * after REMOVE_PASSES passes fail the removal. An entry the kernel's user owns
 * is left for the caller's own removal.
 */
function removeRunAsSessionSlots(dir: string): void {
  const parent = runAsSessionParent(dir);
  const me = process.getuid?.() ?? -1;
  const fd = openRunAsParent(dir);
  try {
    for (let pass = 0; ; pass += 1) {
      const foreign = readdirSync(parent)
        .map((name) => ({ path: join(parent, name), st: lstatSync(join(parent, name), { throwIfNoEntry: false }) }))
        .filter((e): e is { path: string; st: NonNullable<typeof e.st> } => e.st !== undefined && e.st.uid !== me);
      if (foreign.length === 0) return;
      if (pass === REMOVE_PASSES) {
        throw runAsFailure(`entries kept appearing in '${parent}' while it was removed: ${foreign.map((e) => e.path).join(', ')}`);
      }
      for (const { path, st } of foreign) {
        const resolved = resolveRunAsByUid(st.uid);
        if (!resolved.ok) throw runAsFailure(`cannot remove '${path}' as its owner, uid ${st.uid}: ${resolved.reason}`);
        giveParentToGroup(fd, parent, resolved.spec);
        withParentOpen(fd, () => removeRunAsOwnedTree(resolved.spec, path, undefined, { within: parent }));
      }
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * `conduit doctor`'s check that a keyed session can be kept for a login
 * (issue #182): in a scratch key directory under `root`, make the login's
 * directory, have the helper write and read a file in it as the login, and
 * remove it all. Undefined when it works, else the sentence that says why not.
 */
export function checkRunAsSessionStore(
  root: string,
  spec: RunAsSpec,
  remove: (dir: string) => void = removeHarnessSessionDir,
): string | undefined {
  const dir = join(root, `.doctor-${process.pid}-${randomBytes(4).toString('hex')}`);
  let reason: string | undefined;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    ensureRunAsSessionSlot(dir, spec);
    const result = runHelper(dir, spec, ['probe', String(spec.user.uid)]);
    if (result.status !== 0) reason = helperError('use the session directory', spec, result).message;
  } catch (err) {
    reason = (err as Error).message.replace(/^run_as: /, '');
  }
  try {
    remove(dir);
  } catch (err) {
    const left = `the check's scratch directory '${dir}' could not be removed: ${(err as Error).message}`;
    reason = reason === undefined ? left : `${reason}; ${left}`;
  }
  return reason;
}

// ---------------------------------------------------------------------------
// Backup (issue #232)
// ---------------------------------------------------------------------------

/** A long transcript on a slow disk takes longer than the helper's usual 30 seconds. */
const EXPORT_TIMEOUT_MS = 10 * 60_000;

/**
 * Copy the files of the key's session `sessionId` to a new directory `dst`,
 * in the layout of the store. Call it while holding the key's lease. Only the
 * place that holds the session's transcript is copied: the kernel's own
 * `session/`, or the directory of the run_as login that has it, which the
 * login's helper reads out. 'absent' when no place has it; the live key
 * would start a fresh session too. Throws when a file that belongs to the
 * session could not be copied, or when a login's directory could not be read
 * and the session was found nowhere else. `dst` may then be half written.
 */
export function copySessionForBackup(
  dir: string, sessionId: string, dst: string, resolveByUid: (uid: number) => RunAsResolution = resolveRunAsByUid,
): 'copied' | 'absent' {
  recoverInterruptedSwap(dir);
  const begin = (): void => {
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    copyOwnFile(join(dir, 'key.json'), join(dst, 'key.json'));
  };
  if (storedSessionPresent(dir, sessionId)) {
    begin();
    copyRealTree(join(dir, SESSION_SUBDIR), join(dst, SESSION_SUBDIR), (path) => {
      throw new Error(`could not copy '${path}'`);
    });
    return 'copied';
  }

  const parent = runAsSessionParent(dir);
  if (!isRealDir(parent)) return 'absent';
  let failure: Error | undefined;
  for (const name of readdirSync(parent)) {
    const st = lstatSync(join(parent, name), { throwIfNoEntry: false });
    // The slot of the login with uid N is a directory named N that it owns. Nothing else is one.
    if (st?.isDirectory() !== true || name !== String(st.uid)) continue;
    const resolved = resolveByUid(st.uid);
    if (!resolved.ok) {
      failure ??= runAsFailure(`cannot read '${join(parent, name)}' as its owner, uid ${st.uid}: ${resolved.reason}`);
      continue;
    }
    // As before a call: after a restore, `run-as/` is not open to the login yet.
    try {
      ensureRunAsSessionSlot(dir, resolved.spec);
    } catch (err) {
      failure ??= runAsFailure((err as Error).message.replace(/^run_as: /, ''));
      continue;
    }
    // The login cannot reach the backup, so the helper writes to a file that the kernel opened for it.
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    const streamPath = join(dst, 'run-as.stream');
    const fd = openSync(streamPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const result = runHelper(dir, resolved.spec, ['export', name, sessionId], { stdoutFd: fd, timeoutMs: EXPORT_TIMEOUT_MS });
      if (result.status === HELPER_EXIT_ABSENT) continue;
      if (result.status !== 0) {
        failure ??= helperError('read the stored session', resolved.spec, result);
        continue;
      }
      begin();
      mkdirSync(runAsSessionParent(dst), { mode: 0o700 });
      mkdirSync(runAsSessionSlot(dst, st.uid), { mode: 0o700 });
      unpackSessionStream(fd, join(runAsSessionSlot(dst, st.uid), SESSION_SUBDIR));
      if (isRegularFile(join(dir, RUN_AS_BASELINE_FILE))) {
        copyOwnFile(join(dir, RUN_AS_BASELINE_FILE), join(dst, RUN_AS_BASELINE_FILE));
      }
      return 'copied';
    } finally {
      closeSync(fd);
      rmSync(streamPath, { force: true });
    }
  }
  if (failure !== undefined) throw failure;
  return 'absent';
}

function copyOwnFile(src: string, dst: string): void {
  if (!copyRegularFile(src, dst)) throw new Error(`could not copy '${src}'`);
}

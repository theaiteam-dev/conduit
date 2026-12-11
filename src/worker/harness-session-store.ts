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
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Name of the directory, next to the state DB, that holds every key's session files. */
export const HARNESS_SESSIONS_DIRNAME = 'harness-sessions';

const SESSION_SUBDIR = 'session';
const BASELINE_FILE = 'baseline.json';
/** A baseline is a few hundred bytes; anything far larger is not one. */
const BASELINE_MAX_BYTES = 64 * 1024;
const PROJECTS_DIR = 'projects';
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
  return join(dirname(stateDbFile), HARNESS_SESSIONS_DIRNAME);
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

/** Remove a key's directory and everything in it. */
export function removeHarnessSessionDir(dir: string): void {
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
 * `dst` (mode 0700). Links and special files are skipped.
 */
function copyRealTree(src: string, dst: string): void {
  mkdirSync(dst, { mode: 0o700 });
  chmodSync(dst, 0o700);
  for (const entry of readdirSync(src)) {
    const from = join(src, entry);
    const to = join(dst, entry);
    const st = lstatSync(from, { throwIfNoEntry: false });
    if (st?.isDirectory()) copyRealTree(from, to);
    else if (st?.isFile()) copyRegularFile(from, to);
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

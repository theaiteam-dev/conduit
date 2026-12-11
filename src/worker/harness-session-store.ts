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
 *                   the stored session's files
 *
 * Directories are created mode 0700 and files 0600: a transcript holds the
 * whole conversation, tool inputs and outputs included.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Name of the directory, next to the state DB, that holds every key's session files. */
export const HARNESS_SESSIONS_DIRNAME = 'harness-sessions';

const SESSION_SUBDIR = 'session';
const PROJECTS_DIR = 'projects';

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

/** Every `projects/<slug>` directory under `base`. */
function projectSlugDirs(base: string): string[] {
  const projects = join(base, PROJECTS_DIR);
  if (!existsSync(projects)) return [];
  return readdirSync(projects, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(projects, entry.name));
}

/** Whether the stored session's transcript is in the key's directory. */
export function storedSessionPresent(dir: string, sessionId: string): boolean {
  if (!isValidSessionId(sessionId)) return false;
  return projectSlugDirs(join(dir, SESSION_SUBDIR)).some((slug) => existsSync(join(slug, `${sessionId}.jsonl`)));
}

/**
 * Copy the stored session's files into a fresh config dir, at the path the CLI
 * reads them from. Call only when `storedSessionPresent` is true.
 */
export function stageStoredSession(dir: string, configDir: string): void {
  cpSync(join(dir, SESSION_SUBDIR, PROJECTS_DIR), join(configDir, PROJECTS_DIR), { recursive: true });
}

function restrictModes(path: string): void {
  const st = statSync(path);
  if (st.isDirectory()) {
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) restrictModes(join(path, name));
  } else {
    chmodSync(path, 0o600);
  }
}

/**
 * Copy one session's files out of a config dir into the key's directory,
 * replacing whatever was stored before. Only `<id>.jsonl` and `<id>/` are
 * copied, from whichever project slug holds them. Returns false, and leaves
 * the store as it was, when the config dir holds no transcript for the id.
 *
 * The new copy is built in a sibling directory and renamed into place, so a
 * crash mid-copy leaves either the old session or the new one, never half.
 */
export function persistSession(configDir: string, dir: string, sessionId: string): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const slugs = projectSlugDirs(configDir).filter((slug) => existsSync(join(slug, `${sessionId}.jsonl`)));
  if (slugs.length === 0) return false;

  const staging = join(dir, `${SESSION_SUBDIR}.new-${randomBytes(6).toString('hex')}`);
  try {
    for (const slug of slugs) {
      const target = join(staging, PROJECTS_DIR, basename(slug));
      mkdirSync(target, { recursive: true, mode: 0o700 });
      cpSync(join(slug, `${sessionId}.jsonl`), join(target, `${sessionId}.jsonl`));
      const sub = join(slug, sessionId);
      if (existsSync(sub)) cpSync(sub, join(target, sessionId), { recursive: true });
    }
    restrictModes(staging);
    const current = join(dir, SESSION_SUBDIR);
    const old = join(dir, `${SESSION_SUBDIR}.old-${randomBytes(6).toString('hex')}`);
    if (existsSync(current)) renameSync(current, old);
    renameSync(staging, current);
    rmSync(old, { recursive: true, force: true });
    return true;
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

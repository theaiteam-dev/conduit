/**
 * Run-scoped CODEX_HOME for the codex-app-server child (issue #21).
 *
 * `codex app-server` reads its configuration, skills, plugins, MCP servers and
 * credentials from CODEX_HOME (default `$HOME/.codex`). None of that is in
 * flow.yaml or the binding stamp, and a `config.toml` there could enable an
 * ungated tool or change the approval policy. The adapter therefore points the
 * child at a directory it builds per invocation: an empty `config.toml` and,
 * when the operator is logged in, a symlink to the operator's `auth.json`.
 *
 * The credentials file is LINKED, never copied, and never read here. Codex
 * rotates a ChatGPT login's refresh token, and a copy would take the rotated
 * token with it when the directory is deleted, leaving the operator's own file
 * holding a token the provider no longer accepts. Whether codex rewrites
 * `auth.json` in place (which updates the target through the link) or replaces
 * it (which does not) has not been observed here, because no refresh happened
 * in any run.
 *
 * Only removeRunScopedCodexHome deletes the directory, so a kernel killed
 * between creation and removal leaves a `conduit-codex-home-*` directory in the
 * temp dir (an empty config.toml and the link, no credentials copy). Nothing
 * sweeps it, and it is safe to delete when no conduit run is active.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunAsTempDir, removeRunAsOwnedTree, writeRunAsOwnedFile, type RunAsSpec } from './run-as';
import { CODEX_HOME_PREFIX, taggedTempPrefix } from './stale-temp-dirs';

const AUTH_FILE = 'auth.json';

/** Dirs createRunScopedCodexHome returned and removeRunScopedCodexHome has not yet deleted. */
/** Each home this module made and has not removed, with the user it belongs to under run_as. */
const createdHomes = new Map<string, RunAsSpec | undefined>();

/**
 * Variables that authenticate the CLI without an `auth.json`. Any one of them
 * allowlisted and set in the kernel env means the constructed dir needs no
 * credentials link when the operator has no login file.
 */
export const CODEX_AUTH_ENV_VARS: readonly string[] = ['OPENAI_API_KEY', 'CODEX_API_KEY'];

/** Whether an allowlisted key authenticates the child, so no auth.json is needed (issue #181's doctor notice). */
export function codexAuthVarAllowlisted(sourceEnv: Record<string, string | undefined>, envAllowlist: readonly string[]): boolean {
  return CODEX_AUTH_ENV_VARS.some((name) => envAllowlist.includes(name) && (sourceEnv[name] ?? '').trim().length > 0);
}

/** The operator's own codex home as the kernel sees it: CODEX_HOME, else $HOME/.codex. */
export function operatorCodexHome(sourceEnv: Record<string, string | undefined>): string | undefined {
  const explicit = sourceEnv.CODEX_HOME;
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const home = sourceEnv.HOME;
  return home !== undefined && home.length > 0 ? join(home, '.codex') : undefined;
}

/**
 * Create a fresh codex home for one invocation: an empty `config.toml` and a
 * link to the operator's `auth.json` when there is one.
 *
 * Throws before anything is spawned when the child would have no way to
 * authenticate: no login file and no allowlisted auth variable.
 *
 * With `runAs` (issue #181) the home is created as that user, and `auth.json`
 * is copied into it (mode 0600) rather than linked: the other user cannot read
 * the operator's file through a link. A token Codex refreshes is then lost
 * with the dir.
 */
export function createRunScopedCodexHome(
  sourceEnv: Record<string, string | undefined>,
  envAllowlist: readonly string[],
  runAs?: RunAsSpec,
): string {
  const operatorHome = operatorCodexHome(sourceEnv);
  const auth = operatorHome !== undefined ? join(operatorHome, AUTH_FILE) : undefined;
  const linkAuth = auth !== undefined && existsSync(auth);
  const authVar = CODEX_AUTH_ENV_VARS.find(
    (name) => envAllowlist.includes(name) && (sourceEnv[name] ?? '').trim().length > 0,
  );

  if (!linkAuth && authVar === undefined) {
    throw new Error(
      `codex-app-server: no credentials for the child: no ${AUTH_FILE} at ` +
        `${auth ?? '(neither CODEX_HOME nor HOME is set)'} and none of ` +
        `${CODEX_AUTH_ENV_VARS.join(', ')} is allowlisted and set`,
    );
  }

  if (runAs !== undefined) {
    const owned = createRunAsTempDir(runAs, CODEX_HOME_PREFIX);
    try {
      writeRunAsOwnedFile(runAs, join(owned, 'config.toml'), Buffer.alloc(0));
      if (linkAuth) writeRunAsOwnedFile(runAs, join(owned, AUTH_FILE), readFileSync(auth!));
    } catch (err) {
      removeRunAsOwnedTree(runAs, owned);
      throw err;
    }
    createdHomes.set(owned, runAs);
    return owned;
  }

  const dir = mkdtempSync(join(tmpdir(), taggedTempPrefix(CODEX_HOME_PREFIX)));
  try {
    writeFileSync(join(dir, 'config.toml'), '');
    if (linkAuth) symlinkSync(auth!, join(dir, AUTH_FILE));
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  createdHomes.set(dir, undefined);
  return dir;
}

/**
 * Delete a dir made by createRunScopedCodexHome. Removes the link, never its target.
 * Throws, deleting nothing, for a path this module did not create or has already removed.
 * Membership in the created set, not the path's name or parent, is the proof of origin,
 * so a TMPDIR change between creation and removal does not leak the dir.
 */
export function removeRunScopedCodexHome(dir: string): void {
  if (!createdHomes.has(dir)) {
    throw new Error(`refusing to remove '${dir}': not a run-scoped codex home`);
  }
  // A home made under run_as belongs to that user and is removed as them (issue #181).
  const runAs = createdHomes.get(dir);
  if (runAs !== undefined) removeRunAsOwnedTree(runAs, dir);
  else rmSync(dir, { recursive: true, force: true });
  // Forgotten only after a successful removal, so a failed one can be retried.
  createdHomes.delete(dir);
}

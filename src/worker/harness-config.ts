/**
 * CONDUIT_HARNESS_* engine-config parser (WI-586).
 *
 * Pure function: reads only the passed-in env record, does no I/O, and does
 * not validate adapter names against the shipped factory map (that's the
 * registry's job — see harness-config.test.ts header for the full contract).
 */

import { isAbsolute } from 'node:path';
import { parseFreeModels } from './call-cost';
import { HARNESS_USER_ENV, RUN_AS_NAME_RE } from './run-as';

export type HarnessConfigResult =
  | { ok: true; defs: HarnessAdapterConfigDef[] }
  | { ok: false; error: string };

export interface HarnessService {
  command: string;
  run_as: string;
  env: string[];
}

export const SERVICE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

function parseServices(raw: string, allowlist: string[]): Record<string, HarnessService> {
  const services = JSON.parse(raw);
  if (!services || typeof services !== 'object' || Array.isArray(services)) throw new Error();
  for (const [name, def] of Object.entries(services) as [string, HarnessService][]) {
    if (!SERVICE_NAME.test(name) || !def || Object.keys(def).some(k => !['command', 'run_as', 'env'].includes(k)) ||
        typeof def.command !== 'string' || !isAbsolute(def.command) || def.command.includes('\0') ||
        typeof def.run_as !== 'string' || !RUN_AS_NAME_RE.test(def.run_as) ||
        !Array.isArray(def.env) || !def.env.length || new Set(def.env).size !== def.env.length ||
        def.env.some(k => typeof k !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(k) || allowlist.includes(k) ||
          /^(HOME$|PATH$|TMPDIR$|SHELL$|ENV$|BASH_ENV$|IFS$|LD_|DYLD_|NODE_|BUN_|XDG_|CLAUDE|ANTHROPIC_|CONDUIT_)/.test(k))) {
      throw new Error();
    }
  }
  return services;
}

export interface HarnessAdapterConfigDef {
  services?: Record<string, HarnessService>;
  name: string;
  envAllowlist: string[];
  command?: string;
  model?: string;
  /** Default `--agent` (issue #28). A station's own `agent:` wins. From `_AGENT`. */
  agent?: string;
  /**
   * Absolute plugin directories, one `--plugin-dir` each (issue #28). From the
   * `_PLUGIN_DIRS` CSV. Absent when the variable is unset or lists nothing.
   */
  pluginDirs?: string[];
  /**
   * Give the child a run-scoped config dir instead of the operator's (issue
   * #29). From `_ISOLATE_CONFIG`: `1`/`true` or `0`/`false`.
   */
  isolateConfig?: boolean;
  /**
   * Engine-default run_as login for this adapter's calls (issue #181). From
   * `CONDUIT_HARNESS_USER`, which applies to every configured adapter. A
   * station's own `worker.run_as` wins.
   */
  runAs?: string;
  /** Models that cost nothing (issue #235). From `CONDUIT_FREE_MODELS`, which applies to every adapter. */
  freeModels?: string[];
}

const BOOLEAN_VALUES: Record<string, boolean> = { '1': true, true: true, '0': false, false: false };

function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function derivePrefix(name: string): string {
  return `CONDUIT_HARNESS_${name.toUpperCase().replace(/-/g, '_')}_`;
}

export function parseHarnessConfig(env: Record<string, string | undefined>): HarnessConfigResult {
  const adaptersRaw = env.CONDUIT_HARNESS_ADAPTERS;
  if (adaptersRaw === undefined || adaptersRaw.trim() === '') {
    return { ok: true, defs: [] };
  }

  const names = splitCsv(adaptersRaw);

  // Issue #181: one engine default for every adapter. Syntax only here; the
  // login is looked up at dispatch and by `conduit doctor`.
  const harnessUserRaw = env[HARNESS_USER_ENV];
  let harnessUser: string | undefined;
  if (harnessUserRaw !== undefined && harnessUserRaw.trim() !== '') {
    harnessUser = harnessUserRaw.trim();
    if (!RUN_AS_NAME_RE.test(harnessUser)) {
      return { ok: false, error: `harness config: ${HARNESS_USER_ENV} "${harnessUser}" is not a valid login name` };
    }
  }

  const freeModels = parseFreeModels(env);

  const prefixToNames = new Map<string, string[]>();
  for (const name of names) {
    const prefix = derivePrefix(name);
    const existing = prefixToNames.get(prefix);
    if (existing) {
      existing.push(name);
    } else {
      prefixToNames.set(prefix, [name]);
    }
  }
  for (const [, collidingNames] of prefixToNames) {
    if (collidingNames.length > 1) {
      return {
        ok: false,
        error: `harness config: adapter names collide on the same derived env prefix: ${collidingNames.join(', ')}`,
      };
    }
  }

  const defs: HarnessAdapterConfigDef[] = [];
  for (const name of names) {
    const prefix = derivePrefix(name);
    const envVarName = `${prefix}ENV`;
    const envAllowlistRaw = env[envVarName];
    if (envAllowlistRaw === undefined) {
      return {
        ok: false,
        error: `harness config: adapter "${name}" is missing required env allowlist var ${envVarName}`,
      };
    }

    const def: HarnessAdapterConfigDef = {
      name,
      envAllowlist: splitCsv(envAllowlistRaw),
    };

    const services = env[`${prefix}SERVICES`];
    if (services !== undefined) {
      try {
        def.services = parseServices(services, def.envAllowlist);
      } catch {
        return { ok: false, error: `harness config: invalid ${prefix}SERVICES (expected named command, run_as and env bindings)` };
      }
    }

    const command = env[`${prefix}COMMAND`];
    if (command !== undefined) {
      def.command = command;
    }

    const model = env[`${prefix}MODEL`];
    if (model !== undefined) {
      def.model = model;
    }

    const agentVar = `${prefix}AGENT`;
    const agentRaw = env[agentVar];
    if (agentRaw !== undefined) {
      const agent = agentRaw.trim();
      if (agent.length === 0) {
        return {
          ok: false,
          error: `harness config: ${agentVar} is set but empty`,
        };
      }
      def.agent = agent;
    }

    // Absolute only: the kernel and the child resolve paths from different
    // working directories, and this parser does no I/O to settle which one a
    // relative entry meant. Existence is checked where the adapter is built.
    const pluginDirsVar = `${prefix}PLUGIN_DIRS`;
    const pluginDirsRaw = env[pluginDirsVar];
    if (pluginDirsRaw !== undefined) {
      const pluginDirs = splitCsv(pluginDirsRaw);
      const relative = pluginDirs.find((dir) => !isAbsolute(dir));
      if (relative !== undefined) {
        return {
          ok: false,
          error: `harness config: ${pluginDirsVar} entry "${relative}" is not an absolute path`,
        };
      }
      if (pluginDirs.length > 0) {
        def.pluginDirs = pluginDirs;
      }
    }

    const isolateVar = `${prefix}ISOLATE_CONFIG`;
    const isolateRaw = env[isolateVar];
    if (isolateRaw !== undefined) {
      const isolate = BOOLEAN_VALUES[isolateRaw.trim()];
      if (isolate === undefined) {
        return {
          ok: false,
          error: `harness config: ${isolateVar} must be 1, true, 0 or false, got "${isolateRaw}"`,
        };
      }
      def.isolateConfig = isolate;
    }

    if (harnessUser !== undefined) def.runAs = harnessUser;
    if (freeModels.length > 0) def.freeModels = freeModels;

    defs.push(def);
  }

  return { ok: true, defs };
}

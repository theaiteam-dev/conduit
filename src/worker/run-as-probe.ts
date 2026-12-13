/**
 * `conduit doctor`'s run_as check (issue #181): for one login, whether the
 * kernel can start a child as that user and end it again.
 *
 * In order, each failure a sentence naming what is missing:
 *
 *   1. the login exists and is usable (./run-as.ts `resolveRunAs`);
 *   2. the kernel holds CAP_SETUID and CAP_SETGID where the switch needs them;
 *   3. cgroup containment is available, since `cgroup.kill` is how the kernel
 *      ends another user's processes;
 *   4. the kernel's user is a member of the login's primary group, which the
 *      grant of a card's owned paths needs;
 *   5. a real child, started through the same spawn path a harness call uses,
 *      runs as that uid, and a descendant it starts in a new session with
 *      SIGTERM ignored is gone after the kernel kills the invocation;
 *   6. with a session store root (the state DB is a file), a keyed session can
 *      be kept for the login (issue #182): its directory for a scratch key is
 *      made as the login, the session helper writes and reads a file in it as
 *      the login, and the scratch key is removed again.
 */

import type { HarnessAdapterConfigDef } from './harness-config';
import { claudeAuthVarAllowlisted } from './claude-config-isolation';
import { CODEX_AUTH_ENV_VARS, codexAuthVarAllowlisted } from './codex-home-isolation';
import { existsSync, readFileSync } from 'node:fs';
import { killContained } from './process-group';
import { checkRunAsSessionStore } from './harness-session-store';
import { prepareContainedCommand, removeCgroup, resolveContainment, type Containment } from './cgroup-containment';
import { spawnSync } from 'node:child_process';
import {
  checkKeepSwitchCapabilities,
  CAP_SETGID,
  CAP_SETUID,
  holdsSwitchCapabilities,
  readCapabilitySets,
  resolveRunAs,
  SWITCH_CAPS_MISSING,
  withSwitchCapabilities,
  type ResolveRunAsDeps,
  type RunAsSpec,
} from './run-as';

/** How long the probe waits for each step. */
const PROBE_STEP_MS = 3_000;

/**
 * The probe child: a shell that starts a descendant in a new session with
 * SIGTERM ignored (as a daemonizing tool or a Claude Code Bash-tool command
 * would), prints the descendant's pid, and waits.
 */
const PROBE_SCRIPT = `setsid /bin/sh -c 'trap "" TERM; echo $$; exec sleep 30' & wait`;

export interface RunAsProbeDeps extends ResolveRunAsDeps {
  capabilities?: () => { permitted: bigint; inheritable: bigint } | undefined;
  containment?: () => Promise<Containment>;
  /** The kernel's supplementary and primary groups. */
  groups?: () => number[];
  /** Run step 5. Injected by tests that cannot switch users. */
  /** Whether /proc can be read. Injected by tests of the host without one. */
  procPresent?: () => boolean;
  endToEnd?: (spec: RunAsSpec, containment: Containment & { mechanism: 'cgroup' }) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Step 6 runs when given: the `harness-sessions/` directory next to the state DB. */
  sessionsRoot?: string;
  /** Step 6. Injected by tests that cannot switch users. */
  sessionStore?: (root: string, spec: RunAsSpec) => string | undefined;
}

function procUid(pid: number): number | undefined {
  try {
    const match = /^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
    return match?.[1] !== undefined ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** The pid on the first complete line of the probe child's stdout, or NaN when there is none yet. */
export function parseProbePid(text: string): number {
  const line = text.includes('\n') ? text.split('\n')[0]!.trim() : '';
  return /^[0-9]+$/.test(line) ? Number(line) : NaN;
}

/** Child output echoed into doctor's text: control characters (ESC included) replaced, so it cannot rewrite the terminal. */
export function printable(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  return text.trim().replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').slice(0, max);
}

export function procAlive(pid: number, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): boolean {
  // A zombie is dead for this purpose: it runs nothing and holds nothing.
  try {
    return !/^State:\s+Z/m.test(read(`/proc/${pid}/status`));
  } catch (err) {
    // Only a missing entry means the process is gone. Any other read failure is unknown, and the probe fails closed.
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

async function waitFor(predicate: () => boolean, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await Bun.sleep(25);
  }
  return predicate();
}

/** Step 5: start a real child as the user and end it, through the harness spawn path. */
export async function probeRunAsEndToEnd(
  spec: RunAsSpec,
  containment: Containment,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let contained;
  try {
    contained = prepareContainedCommand(containment, ['/bin/sh', '-c', PROBE_SCRIPT], { cwd: '/', env: { PATH: '/usr/bin:/bin' } }, undefined, spec);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = contained.spawn(() =>
      Bun.spawn(contained.argv, { cwd: '/', env: { PATH: '/usr/bin:/bin', HOME: spec.user.home }, stdout: 'pipe', stderr: 'pipe', detached: true }),
    );
  } catch (err) {
    if (contained.cgroup !== undefined) await removeCgroup(contained.cgroup);
    return { ok: false, reason: `the kernel could not start a process as '${spec.user.name}': ${(err as Error).message}` };
  }
  let ended = false;
  const end = async (): Promise<void> => {
    if (ended) return;
    ended = true;
    killContained(proc.pid, contained.cgroup);
    await Promise.race([proc.exited, Bun.sleep(PROBE_STEP_MS)]);
    if (contained.cgroup !== undefined) await removeCgroup(contained.cgroup);
  };
  try {
    // Accumulate stdout until the first newline (a chunk may end inside the digits) or the step timeout.
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + PROBE_STEP_MS;
    try {
      while (!text.includes('\n') && Date.now() < deadline) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(Math.max(1, deadline - Date.now())).then(() => undefined)]);
        if (chunk === undefined || chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      // The timed-out read may still be pending: cancel it so releasing the lock cannot reject it unhandled.
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    const pid = parseProbePid(text);
    if (!Number.isInteger(pid) || pid <= 0) {
      const stderr = await Promise.race([new Response(proc.stderr as ReadableStream).text(), Bun.sleep(500).then(() => '')]);
      return {
        ok: false,
        reason: `the kernel could not start a process as '${spec.user.name}'${printable(stderr) !== '' ? `: ${printable(stderr)}` : ''}`,
      };
    }
    const uid = procUid(pid);
    if (uid !== spec.user.uid) {
      return { ok: false, reason: `a process started as '${spec.user.name}' ran as uid ${String(uid)}, not ${spec.user.uid}` };
    }
    await end();
    if (!(await waitFor(() => !procAlive(pid), PROBE_STEP_MS))) {
      return {
        ok: false,
        reason:
          `the kernel cannot end a process it starts as '${spec.user.name}': a descendant in its own session ` +
          `that ignores SIGTERM (pid ${pid}) was still running after the invocation was killed`,
      };
    }
    return { ok: true };
  } finally {
    await end();
  }
}

/** Steps 1 to 5 for one login. */
export async function checkRunAs(name: string, deps: RunAsProbeDeps = {}): Promise<{ ok: true; detail: string } | { ok: false; reason: string }> {
  const resolved = resolveRunAs(name, deps);
  if (!resolved.ok) return resolved;
  const { spec } = resolved;
  const caps = (deps.capabilities ?? (() => readCapabilitySets()))();
  if (caps === undefined || !holdsSwitchCapabilities(caps)) return { ok: false, reason: SWITCH_CAPS_MISSING };
  const containment = await (deps.containment ?? resolveContainment)();
  if (containment.mechanism !== 'cgroup') {
    return {
      ok: false,
      reason:
        `the kernel cannot end a process it starts as '${name}': run_as needs cgroup containment, and this ` +
        `host has only the process-group kill (${containment.reason})`,
    };
  }
  const groups = (deps.groups ?? (() => [...(process.getgroups?.() ?? []), process.getgid?.() ?? -1]))();
  if (!groups.includes(spec.user.gid)) {
    return {
      ok: false,
      reason:
        `the kernel's user is not a member of group ${spec.user.gid}, the primary group of '${name}', so it ` +
        `cannot make a card's owned paths writable by that user`,
    };
  }
  if (!(deps.procPresent ?? (() => existsSync('/proc/self/status')))() && deps.endToEnd === undefined) {
    return { ok: false, reason: 'no /proc to check the probe process against' };
  }
  const ended = await (deps.endToEnd ?? probeRunAsEndToEnd)(spec, containment);
  if (!ended.ok) return ended;
  if (deps.sessionsRoot !== undefined) {
    const failed = (deps.sessionStore ?? checkRunAsSessionStore)(deps.sessionsRoot, spec);
    if (failed !== undefined) {
      return { ok: false, reason: `a keyed session (worker.session.key) cannot be kept for '${name}' in ${deps.sessionsRoot}: ${failed}` };
    }
    return {
      ok: true,
      detail: `${name} (uid ${spec.user.uid}, gid ${spec.user.gid}): switch, cgroup kill and session directory verified`,
    };
  }
  return { ok: true, detail: `${name} (uid ${spec.user.uid}, gid ${spec.user.gid}): switch and cgroup kill verified` };
}

// ---------------------------------------------------------------------------
// worker.switch_caps (issue #191)
// ---------------------------------------------------------------------------

export interface SwitchCapsProbeDeps {
  platform?: NodeJS.Platform;
  capabilities?: () => { permitted: bigint; inheritable: bigint } | undefined;
  /**
   * Start a child the way a keyed deterministic station is started, and return
   * its /proc/self/status. Throws when the capabilities cannot be raised.
   * Injected by tests.
   */
  childStatus?: () => string;
}

/** Why a spawned child's run failed: its stderr when it wrote some, else the spawn error (a timeout), else its exit status or signal. */
export function childFailure(result: { stderr?: Buffer | null; error?: Error; status?: number | null; signal?: string | null }): string {
  const stderr = printable(result.stderr?.toString('utf8') ?? '');
  if (stderr !== '') return stderr;
  if (result.error !== undefined) return printable(String(result.error));
  return result.signal ? `killed by ${result.signal}` : `exit ${String(result.status)}`;
}

/** A child's status, read by `cat` started with the switch capabilities raised, through the same helper the station's spawn uses. */
function keptChildStatus(): string {
  const result = withSwitchCapabilities(
    () => spawnSync('/bin/cat', ['/proc/self/status'], { env: { PATH: '/usr/bin:/bin' }, timeout: PROBE_STEP_MS }),
    undefined,
    'switch_caps',
  );
  if (result.status !== 0) {
    throw new Error(`a child started with the switch capabilities could not read its status (${childFailure(result)})`);
  }
  return result.stdout.toString('utf8');
}

/**
 * `conduit doctor`'s check for a flow whose deterministic stations keep the
 * switch capabilities: the kernel is on Linux and holds CAP_SETUID and
 * CAP_SETGID where the raise needs them (the executor's own check before a
 * keyed station runs), and a child started the way such a station is started
 * holds both in its ambient set. Each failure is a sentence naming what is
 * missing.
 */
export function checkSwitchCaps(deps: SwitchCapsProbeDeps = {}): { ok: true; detail: string } | { ok: false; reason: string } {
  const ready = checkKeepSwitchCapabilities({
    ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
    ...(deps.capabilities !== undefined ? { capabilities: deps.capabilities } : {}),
  });
  if (!ready.ok) return ready;
  let status: string;
  try {
    status = (deps.childStatus ?? keptChildStatus)();
  } catch (err) {
    return { ok: false, reason: (err as Error).message.replace(/^switch_caps: /, '') };
  }
  const match = /^CapAmb:\s*([0-9a-fA-F]+)/m.exec(status);
  const ambient = match?.[1] !== undefined ? BigInt(`0x${match[1]}`) : undefined;
  const both = (1n << BigInt(CAP_SETUID)) | (1n << BigInt(CAP_SETGID));
  if (ambient === undefined || (ambient & both) !== both) {
    return {
      ok: false,
      reason:
        `a child started with the switch capabilities raised does not hold CAP_SETUID and CAP_SETGID in its ` +
        `ambient set (CapAmb ${match?.[1] ?? 'unreadable'})`,
    };
  }
  return { ok: true, detail: 'a child started with them holds CAP_SETUID and CAP_SETGID in its ambient set' };
}

/** Adapters whose run_as child authenticates from a copy of the operator's credentials file, and that file. */
const COPYING_ADAPTERS: Record<string, { file: string; allowlisted: typeof claudeAuthVarAllowlisted; vars: readonly string[] }> = {
  'claude-headless': { file: '.credentials.json', allowlisted: claudeAuthVarAllowlisted, vars: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] },
  'agent-sdk': { file: '.credentials.json', allowlisted: claudeAuthVarAllowlisted, vars: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] },
  'codex-app-server': { file: 'auth.json', allowlisted: codexAuthVarAllowlisted, vars: CODEX_AUTH_ENV_VARS },
};

/**
 * The doctor notice for run_as (issue #181): which configured adapters, among
 * `adapters` (all when absent), would authenticate their run_as child from a
 * copy of the operator's credentials file because no token or key variable is
 * allowlisted. A notice, not a failure: the copy works, but a token the child
 * refreshes is lost with it. Undefined when none would.
 */
export function credentialCopyNotice(
  defs: readonly HarnessAdapterConfigDef[],
  sourceEnv: Record<string, string | undefined>,
  adapters?: readonly string[],
): string | undefined {
  const copying = defs.filter(
    (def) =>
      (adapters === undefined || adapters.includes(def.name)) &&
      COPYING_ADAPTERS[def.name] !== undefined &&
      !COPYING_ADAPTERS[def.name]!.allowlisted(sourceEnv, def.envAllowlist),
  );
  if (copying.length === 0) return undefined;
  const which = copying.map((def) => `${def.name} (${COPYING_ADAPTERS[def.name]!.file}; allowlist ${COPYING_ADAPTERS[def.name]!.vars.join(' or ')})`);
  return (
    `notice: under run_as, ${which.join(', ')} authenticate from a copy of the operator's credentials file. ` +
    'A token the child refreshes is lost with the copy, and if the provider rotates refresh tokens on use, a ' +
    "refresh made from the copy could leave the operator's stored login unable to refresh. Authenticate with an " +
    'allowlisted token or key variable instead'
  );
}

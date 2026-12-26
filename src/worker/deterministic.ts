/**
 * Deterministic station runtime + Law-lite enforcement hook (WI-297, SPEC §4/§7, NFR-3).
 *
 * A deterministic station spawns ONE allowlisted command (NO shell — array form
 * only), captures stdout, stderr, and the exit code.
 *
 * The Law-lite positive allowlist is the enforcement hook (NFR-3: every enforcement
 * hook ships with unit tests).  The hook refuses BEFORE spawning any command that:
 *   (a) is not on the positive allowlist, or
 *   (b) contains a shell metacharacter in the command name or any argument.
 *
 * Denylist-based approaches are insufficient on an untrusted substrate — only a
 * positive allowlist guarantees the blast radius stays bounded.
 *
 * Containment (issues #10, #17): the command runs as its own process group, and
 * the runner SIGKILLs that group on timeout and again after the command exits,
 * so nothing the station started outlives it, whatever the exit reason. Where
 * the host allows it, the command also runs in its own cgroup, so a descendant
 * that calls setsid() is killed too (issue #77, ./cgroup-containment.ts).
 */

import { killContained, trackProcessGroup, untrackProcessGroup } from './process-group';
import { cgroupJoinError, prepareContainedCommand, removeCgroup, resolveContainment, type Containment } from './cgroup-containment';
import { withSwitchCapabilities, type AmbientCapabilityOps } from './run-as';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The command + argument list to spawn (no shell). */
export interface DeterministicCommand {
  command: string;
  args: string[];
}

/** The positive allowlist config for the Law-lite hook. */
export interface LawLiteConfig {
  allowlist: readonly string[];
  /** The station the command belongs to. Only used to name it in a refusal. */
  station?: string;
  cwd?: string;
  /**
   * Optional wall-clock timeout in MILLISECONDS (pre-launch punch-list #8).
   * When set (> 0), the spawned command's process group is killed (SIGKILL) if
   * it exceeds the deadline and runDeterministic returns a timeout failure
   * rather than hanging.
   * Absent / undefined → unbounded (today's behaviour). The executor converts a
   * station's `timeout_seconds` to ms and threads it here.
   */
  timeoutMs?: number;
  /**
   * Extra environment variables to inject into the spawned command, layered
   * OVER the inherited process env (they take precedence on key collision).
   * The executor uses this to surface per-card execution context a deterministic
   * station cannot otherwise learn — CONDUIT_REWORK_COUNT / CONDUIT_ATTEMPT —
   * so downstream flows can implement rework-aware behaviour (e.g. flag-a-human
   * at the rework cap, or salt a no-progress regeneration).
   *
   * Absent / undefined → the command inherits the parent process env unchanged,
   * byte-for-byte today's behaviour (no env option passed to the spawn at all).
   */
  env?: Record<string, string>;
  /**
   * The containment mechanism to use. Injected for tests; defaults to the
   * process-wide detection in ./cgroup-containment.ts.
   */
  containment?: Containment;
  /**
   * Issue #191: start the command with CAP_SETUID and CAP_SETGID in its
   * ambient set (the station's `worker.switch_caps: keep`). The kernel raises
   * them around the one synchronous spawn and lowers them before the spawn
   * returns, so no other child is started while they are raised. Absent: the
   * spawn is made exactly as before.
   */
  keepSwitchCaps?: boolean;
  /** Text the command reads on its standard input. Absent: the input is empty. */
  stdin?: string;
  /** Issue #230: the open, locked host lock file. The command inherits it; the caller closes its own copy. */
  hostLockFd?: number;
  /**
   * Issue #219: kill the command once it has written more than this many bytes
   * to stdout, and keep only the end of a long stderr. A station sets no limit.
   */
  maxStdoutBytes?: number;
  /** Issue #219: abort to kill the command. A command that has not started is refused. */
  signal?: AbortSignal;
  /** The ambient-set operations for keepSwitchCaps. Injected by tests; defaults to prctl through libc. */
  ambientOps?: AmbientCapabilityOps;
}

export type LawLiteVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'not_allowlisted' | 'shell_metacharacter' };

/** What the spawned command produced. */
export interface DeterministicResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  /**
   * True iff the command was killed because it exceeded the configured
   * `timeoutMs` (pre-launch punch-list #8). Absent/false on a normal exit.
   * A timeout is a failure (`ok: false`) that flows down the executor's normal
   * failure path (cap_policy → rework/scrap) — never thrown.
   */
  timedOut?: boolean;
  /** True iff the command was killed for writing more than `maxStdoutBytes`. */
  stdoutTooLong?: boolean;
}

// ---------------------------------------------------------------------------
// Law-lite enforcement hook (pure, synchronous — NFR-3 tested hook)
// ---------------------------------------------------------------------------

/**
 * Positive character-class allowlist (poka-yoke — same philosophy as the
 * executable allowlist). A token is safe ONLY if every character is inside this
 * conservative safe set; anything outside it is treated as a shell metacharacter
 * and refused. The flow loader applies the same set through
 * unsafeCommandTokens, so a bad argument is refused before any station runs.
 *
 * Safe set: ASCII letters, digits, and  _ . / : = @ , + -
 *
 * Deliberately EXCLUDED (and therefore always rejected): control characters
 * (\n \r \t and the rest), whitespace, glob characters (* ? [ ]), brace
 * expansion ({ }), quotes (' "), parentheses ( ), and the shell operators
 * $ ` ; | & < > # ~ \ !.
 *
 * The empty string is safe (a zero-length token has no unsafe character).
 */
const SAFE_CHAR_RE = /^[A-Za-z0-9_./:=@,+-]$/;

/** SAFE_CHAR_RE in words, for messages. */
const SAFE_CHARS_TEXT = 'letters, digits and _ . / : = @ , + -';

/** A command name or argument that holds characters outside the safe set. */
export interface UnsafeCommandToken {
  /** `command`, or `args[<index>]`. */
  position: string;
  value: string;
  /** Each disallowed character once, in order of appearance. */
  characters: string[];
}

/**
 * The one character rule for a deterministic command: every token of the
 * command that breaks it. The loader (UNSAFE_COMMAND_ARG) and
 * checkCommandAllowed both call this, so they cannot disagree.
 */
export function unsafeCommandTokens(cmd: DeterministicCommand): UnsafeCommandToken[] {
  return [cmd.command, ...cmd.args].flatMap((value, i) => {
    const characters = [...new Set(value)].filter((c) => !SAFE_CHAR_RE.test(c));
    return characters.length === 0 ? [] : [{ position: i === 0 ? 'command' : `args[${i - 1}]`, value, characters }];
  });
}

/** JSON-quote a string, escaping every other character that prints as nothing or as blank space. */
function quoteVisible(s: string): string {
  return JSON.stringify(s).replace(/(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, (c) =>
    c.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
  );
}

/** Name the token, its value and the characters it may not have. */
export function describeUnsafeToken({ position, value, characters }: UnsafeCommandToken): string {
  const shown = characters.map((c) => {
    if (c === "'") return `"'"`;
    return c === '"' || c === '\\' ? `'${c}'` : `'${quoteVisible(c).slice(1, -1)}'`;
  });
  return (
    `${position} ${quoteVisible(value)} contains characters a command argument may not have: ` +
    `${shown.join(', ')}. Allowed: ${SAFE_CHARS_TEXT}`
  );
}

/**
 * Pure enforcement hook: decide whether a command may be spawned.
 *
 * Checks in this order:
 *   1. Shell metacharacters in the command name or any argument → 'shell_metacharacter'.
 *      (Checked first so an attacker cannot learn the allowlist via error-oracle.)
 *   2. Command name not on the positive allowlist → 'not_allowlisted'.
 *   3. Both checks pass → allowed.
 */
export function checkCommandAllowed(
  cmd: DeterministicCommand,
  config: LawLiteConfig,
): LawLiteVerdict {
  // Guard 1 — metacharacter check (command name + every arg).
  if (unsafeCommandTokens(cmd).length > 0) {
    return { allowed: false, reason: 'shell_metacharacter' };
  }

  // Guard 2 — positive allowlist check.
  if (!(config.allowlist as readonly string[]).includes(cmd.command)) {
    return { allowed: false, reason: 'not_allowlisted' };
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// deterministicCardEnv — per-card execution context for the spawned command
// ---------------------------------------------------------------------------

/**
 * Build the per-card env a deterministic station is spawned with (market-flow
 * parity PATCH 2). A deterministic station has no worker IPC and no stdin
 * payload, so — unlike transform/harness workers — it cannot otherwise learn how
 * many times its card has been reworked or which attempt this is:
 *   - CONDUIT_REWORK_COUNT: times this card has been sent back for rework (a
 *     verdict/gate station can flag a human once this reaches the rework cap).
 *   - CONDUIT_ATTEMPT: the current execution attempt (salt a regeneration so a
 *     stuck no-progress card produces a different artifact next time).
 *   - CONDUIT_SETTING_<NAME>: each of the run's settings (issue #220), from
 *     `settingsEnv` in flow/settings.ts.
 *
 * SINGLE source of truth for these var names so the synchronous in-process path
 * (executor.executeDeterministicStation) and the out-of-process pool path
 * (worker-entry) inject an identical env — otherwise a plain pure deterministic
 * station, which is pool-eligible, would silently see these vars only at
 * concurrency=1 and get empty strings under `--concurrency K>1`.
 */
export function deterministicCardEnv(
  reworkCount: number, attempt: number, settings: Record<string, string> = {},
): Record<string, string> {
  return {
    ...settings,
    CONDUIT_REWORK_COUNT: String(reworkCount),
    CONDUIT_ATTEMPT: String(attempt),
  };
}

// ---------------------------------------------------------------------------
// runDeterministic — spawn + capture (async)
// ---------------------------------------------------------------------------

/**
 * Spawn the (possibly cgroup-wrapped) command argv. Split out so the caller
 * can remove an already-created cgroup when the spawn itself throws.
 */
function spawnCommand(
  argv: string[], cwd: string | undefined, env: Record<string, string | undefined> | undefined, hostLockFd: number | undefined,
  input: string | undefined,
) {
  const stdin = input === undefined ? 'ignore' : Buffer.from(input);
  return Bun.spawn(argv, {
    // The fourth entry is HOST_LOCK_CHILD_FD: the command inherits the lock (issue #230).
    stdio: hostLockFd === undefined ? [stdin, 'pipe', 'pipe'] : [stdin, 'pipe', 'pipe', hostLockFd],
    // setsid(): the child becomes its own session/process-group leader, so
    // `-proc.pid` addresses the whole group (grandchildren included) below.
    // Under cgroup containment the wrapper shell execs the command, so the
    // command keeps this pid and group.
    detached: true,
    ...(cwd ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
  });
}

const STDERR_TAIL_BYTES = 64 * 1024;

/** Read `stream` to its end, keeping at most the last `max` bytes. `onOver` is called at each chunk past `max`. */
async function readBounded(stream: ReadableStream<Uint8Array>, max: number, onOver: () => void = () => {}): Promise<string> {
  let chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.length;
    if (size <= max) continue;
    onOver();
    chunks = [Buffer.concat(chunks).subarray(-max)];
    size = max;
  }
  return Buffer.concat(chunks).toString();
}

/**
 * Run a deterministic command and return its captured output.
 *
 * Calls checkCommandAllowed FIRST.  If the verdict is denied, throws before
 * any process is spawned — the marker-file test verifies this invariant.
 *
 * Uses Bun.spawn with an array (no shell) so no metacharacter expansion can
 * occur at the OS level even if the guard were somehow bypassed.
 *
 * The command is spawned detached (its own process group), and in its own
 * cgroup where the host allows it. Both are SIGKILLed when the timeout fires
 * and again once the command has exited, so a descendant it backgrounded
 * neither keeps running nor holds the output pipes open past the return.
 *
 * Throws CgroupUnavailableError when the command could not get its own cgroup.
 * It has not run then.
 */
export async function runDeterministic(
  cmd: DeterministicCommand,
  config: LawLiteConfig,
): Promise<DeterministicResult> {
  const verdict = checkCommandAllowed(cmd, config);
  if (!verdict.allowed) {
    const station = config.station !== undefined ? ` in station '${config.station}'` : '';
    // The loader lets a station without `next` omit its command, so it can be undefined here.
    const command = quoteVisible(String(cmd.command));
    const unsafe = unsafeCommandTokens(cmd).map((token) => `; ${describeUnsafeToken(token)}`).join('');
    throw new Error(`Law-lite: command refused (${verdict.reason})${station}: ${command}${unsafe}`);
  }

  // Punch-list #8: an optional wall-clock timeout. A timeout <= 0 or absent
  // means unbounded.
  const hasTimeout = typeof config.timeoutMs === 'number' && config.timeoutMs > 0;

  // Env injection: when extra vars are supplied, spawn with an explicit env that
  // is the inherited process env with the injected vars layered on top. Bun.spawn
  // REPLACES the environment when `env` is given, so we must spread process.env
  // first or the command would lose PATH and everything else. When no vars are
  // injected we pass no `env` at all, preserving today's plain inheritance
  // byte-for-byte.
  const hasEnv = config.env !== undefined && Object.keys(config.env).length > 0;

  const env = hasEnv ? { ...process.env, ...config.env } : undefined;
  const containment = config.containment ?? (await resolveContainment());
  config.signal?.throwIfAborted();
  const contained = prepareContainedCommand(containment, [cmd.command, ...cmd.args], {
    ...(config.cwd ? { cwd: config.cwd } : {}),
    ...(env !== undefined ? { env } : {}),
  });
  const { cgroup } = contained;

  let proc: ReturnType<typeof spawnCommand>;
  try {
    const spawn = () => spawnCommand(contained.argv, config.cwd, env, config.hostLockFd, config.stdin);
    // Issue #191: Bun.spawn creates the child before it returns, from this
    // thread, so the child copies the raised ambient set. The raise, the spawn
    // and the lower are one synchronous call: no other spawn can run inside it.
    proc = config.keepSwitchCaps === true ? withSwitchCapabilities(spawn, config.ambientOps, 'switch_caps') : spawn();
  } catch (err) {
    if (cgroup !== undefined) await removeCgroup(cgroup);
    throw err;
  }
  // The detached group no longer receives the terminal's Ctrl-C, so register
  // it for the kernel's signal and exit handlers until the final kill below.
  trackProcessGroup(proc.pid, cgroup);

  // Our own timer instead of Bun.spawn's native `timeout`, which kills only the
  // immediate child (#10). Killing the group also closes the pipes any
  // descendant inherited, so the drains below settle at the deadline.
  let timerFired = false;
  let exited = false;
  const kill = () => killContained(proc.pid, cgroup);
  const timer = hasTimeout
    ? setTimeout(() => {
        timerFired = true;
        kill();
      }, config.timeoutMs)
    : undefined;
  config.signal?.addEventListener('abort', kill, { once: true });

  // Start draining now so a command that writes more than a pipe buffer is not
  // blocked on a full pipe while we wait for it to exit.
  const { maxStdoutBytes } = config;
  let stdoutTooLong = false;
  const stdoutText = maxStdoutBytes === undefined
    ? new Response(proc.stdout).text()
    : readBounded(proc.stdout, maxStdoutBytes, () => {
        stdoutTooLong = true;
        if (!exited) kill();
      });
  const stderrText = maxStdoutBytes === undefined
    ? new Response(proc.stderr as ReadableStream).text()
    : readBounded(proc.stderr as ReadableStream<Uint8Array>, STDERR_TAIL_BYTES);
  // Attach a handler now: a drain that rejects while we await proc.exited
  // would otherwise be an unhandled rejection. `await drains` below rethrows it.
  const drains = Promise.all([stdoutText, stderrText]);
  drains.catch(() => {});

  let exitCode: number;
  try {
    exitCode = await proc.exited;
  } finally {
    exited = true;
    clearTimeout(timer);
    config.signal?.removeEventListener('abort', kill);
    // #17: the command has exited, but a descendant it backgrounded may still
    // be running and holding the pipes. Kill the group BEFORE awaiting the
    // drains so they settle. Bytes already written stay readable, so no output
    // is lost. The leader has already exited, so this does not change its exit
    // status. While any member is alive the group id cannot be reused, so the
    // signal reaches only this command's descendants; an empty group is ESRCH.
    // The cgroup kill reaches what left the group.
    killContained(proc.pid, cgroup);
    untrackProcessGroup(proc.pid);
  }

  let stdout: string;
  let stderr: string;
  try {
    [stdout, stderr] = await drains;
  } finally {
    if (cgroup !== undefined) await removeCgroup(cgroup);
  }

  const joinError = cgroupJoinError(contained, exitCode, stderr);
  if (joinError !== undefined) throw joinError;

  // Distinguish OUR timeout-kill from a normal exit or an unrelated SIGKILL
  // (OOM-killer, a child that self-kills). Both must hold: our timer fired, and
  // the leader died of SIGKILL. The timer can fire in the gap between a natural
  // exit and the clearTimeout above; the leader then exited on its own, carries
  // no SIGKILL signalCode, and is not reported as timed out. The post-exit
  // group kill never reaches the leader, so it cannot mark a normal exit either.
  // Either way an unsuccessful exit is a failure (ok:false) on the same path;
  // only the `timedOut` label + message are gated on this check.
  const timedOut = timerFired && proc.signalCode === 'SIGKILL';

  if (timedOut) {
    // On a SIGKILL, `await proc.exited` resolves to 137 (128 + SIGKILL), even
    // though the `proc.exitCode` getter reads null. We use the resolved value;
    // SIGKILL_EXIT is a defensive fallback for that getter/promise skew.
    const SIGKILL_EXIT = 137;
    return {
      ok: false,
      exitCode: typeof exitCode === 'number' && exitCode !== 0 ? exitCode : SIGKILL_EXIT,
      stdout,
      stderr:
        stderr +
        (stderr.endsWith('\n') || stderr.length === 0 ? '' : '\n') +
        `Law-lite: deterministic command '${cmd.command}' exceeded its timeout of ${config.timeoutMs}ms and was killed (SIGKILL).`,
      timedOut: true,
    };
  }

  if (stdoutTooLong) return { ok: false, exitCode, stdout, stderr, stdoutTooLong };

  return {
    ok: exitCode === 0,
    exitCode,
    stdout,
    stderr,
  };
}

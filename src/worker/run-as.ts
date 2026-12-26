/**
 * Run a harness child as a different OS user from the kernel (issue #181).
 *
 * A harness child that runs as the kernel's user can read every file that user
 * can, reach any unix socket that authenticates by that uid, and change every
 * file the deterministic stations write. With `run_as` (a station's
 * `worker.run_as`, or the engine default `CONDUIT_HARNESS_USER`) the adapter's
 * spawn switches to another login immediately before the CLI runs.
 *
 * The switch. The child is started through `setpriv` (util-linux), chained
 * inside the cgroup wrapper (./cgroup-containment.ts `prepareContainedCommand`)
 * and before llexec when the call is write-confined:
 *
 *   /bin/sh -c 'join cgroup; exec "$@"' <procs> setpriv --reuid --regid
 *     --init-groups --inh-caps=-all --ambient-caps=-all --no-new-privs --
 *     [llexec <writable> --] <cli> ...
 *
 * setpriv sets the real, effective and saved uid and gid, the login's
 * supplementary groups, clears the inheritable and ambient capability sets and
 * sets no_new_privs, then execs. The CLI therefore starts with empty
 * permitted, effective, inheritable and ambient sets, and no_new_privs stops it
 * gaining any through a setuid or file-capability binary.
 *
 * Where setpriv gets CAP_SETUID and CAP_SETGID. The kernel is not root. The
 * deployment starts it with both capabilities in its permitted, inheritable and
 * ambient sets (`setpriv --inh-caps=+setuid,+setgid --ambient-caps=+setuid,+setgid`).
 * An ambient capability is handed to every program a process execs, so at
 * start the kernel lowers those two from its ambient set
 * (`lowerSwitchCapabilities`): its deterministic stations, harness calls
 * without run_as and every other child then start with none. Around the one
 * synchronous spawn that needs them, `withSwitchCapabilities` raises them into
 * the ambient set and lowers them again before returning. Capabilities are
 * per thread, and the spawn is made by the thread that raised them.
 *
 * Termination. A process of another user cannot be signalled by an
 * unprivileged kernel, so `run_as` requires cgroup containment: `cgroup.kill`
 * is written by the kernel, which owns the invocation's cgroup, and it kills
 * every process in the cgroup whatever its uid. The process-group kill is
 * still sent and fails with EPERM, which is ignored as before. The child cannot
 * leave the cgroup either: moving a process needs write access to the parent
 * cgroup's `cgroup.procs`, which belongs to the kernel's user.
 *
 * Files the child must own. Without CAP_CHOWN the kernel cannot give a file to
 * another user, so a run-scoped dir the child writes (a constructed config
 * dir, a per-call temp dir) is created by a short helper that runs as the
 * target user through the same switch (`ensureRunAsOwnedDirs`), and removed
 * the same way (`removeRunAsOwnedTree`). A credentials file the child needs is
 * copied into such a dir by the kernel, which can read it, through the same
 * helper (`writeRunAsOwnedFile`): a link would need the operator's file to be
 * readable by the target user.
 *
 * Linux only.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchownSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Containment } from './cgroup-containment';
import { taggedTempPrefix } from './stale-temp-dirs';

/** A login the kernel can switch a child to. */
export interface RunAsUser {
  name: string;
  uid: number;
  gid: number;
  home: string;
}

/** What a spawn needs to switch: the login and the setpriv binary that performs the switch. */
export interface RunAsSpec {
  user: RunAsUser;
  setpriv: string;
}

/**
 * Login names `run_as` accepts: the portable shadow-utils set, a lowercase
 * letter or underscore, then letters, digits, `_`, `-` and `.`, at most 32.
 */
export const RUN_AS_NAME_RE = /^[a-z_][a-z0-9_.-]{0,31}$/;

/** Engine-config variable naming the default run_as login for every harness station. */
export const HARNESS_USER_ENV = 'CONDUIT_HARNESS_USER';

/** Error code a run_as failure carries, so the executor can hold the card rather than retry. */
export const RUN_AS_FAILED_CODE = 'harness-run-as-failed';

export type RunAsResolution = { ok: true; spec: RunAsSpec } | { ok: false; reason: string };

/** Parse one `/etc/passwd`-format line. Undefined when it is not one. */
export function parsePasswdEntry(line: string): RunAsUser | undefined {
  const fields = line.trim().split(':');
  if (fields.length < 7) return undefined;
  const [name, , uidText, gidText, , home] = fields;
  if (name === undefined || uidText === undefined || gidText === undefined || home === undefined) return undefined;
  if (!/^\d+$/.test(uidText) || !/^\d+$/.test(gidText)) return undefined;
  return { name, uid: Number(uidText), gid: Number(gidText), home };
}

/**
 * The passwd line for `name`: `getent passwd`, which also reads NSS sources, else /etc/passwd. A key of
 * digits only is a uid (a login name never is, by RUN_AS_NAME_RE).
 */
function defaultLookup(name: string): string | undefined {
  const getent = Bun.which('getent', { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
  if (getent !== null) {
    const result = spawnSync(getent, ['passwd', name], { encoding: 'utf8', env: {}, timeout: 5_000 });
    if (result.status === 0) return result.stdout.split('\n')[0];
    return undefined;
  }
  try {
    return readFileSync('/etc/passwd', 'utf8')
      .split('\n')
      .find((line) => (/^\d+$/.test(name) ? line.split(':')[2] === name : line.startsWith(`${name}:`)));
  } catch {
    return undefined;
  }
}

export interface ResolveRunAsDeps {
  platform?: string;
  /** The passwd line for a name, or undefined. */
  lookup?: (name: string) => string | undefined;
  /** The kernel's own uid. */
  kernelUid?: number;
  /** Locate setpriv. */
  findSetpriv?: () => string | null;
}

/** setpriv on the usual system paths; the kernel's PATH is not trusted to find it. */
function defaultFindSetpriv(): string | null {
  return Bun.which('setpriv', { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
}

/**
 * Resolve a `run_as` login to the uid, gid and home the switch uses. Every
 * failure is a sentence naming what is missing.
 */
export function resolveRunAs(name: string, deps: ResolveRunAsDeps = {}): RunAsResolution {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') {
    return { ok: false, reason: `run_as needs Linux, and this kernel runs on ${platform}` };
  }
  if (!RUN_AS_NAME_RE.test(name)) {
    return { ok: false, reason: `'${name}' is not a valid login name for run_as` };
  }
  const line = (deps.lookup ?? defaultLookup)(name);
  const user = line !== undefined ? parsePasswdEntry(line) : undefined;
  if (user === undefined || user.name !== name) {
    return { ok: false, reason: `no login named '${name}' exists on this host (run_as names a user from the passwd database)` };
  }
  if (user.uid === 0 || user.gid === 0) {
    return { ok: false, reason: `login '${name}' has uid ${user.uid} and gid ${user.gid}; run_as must name a user that is not root and is not in group 0` };
  }
  const kernelUid = deps.kernelUid ?? process.getuid?.() ?? -1;
  if (user.uid === kernelUid) {
    return { ok: false, reason: `login '${name}' is the kernel's own user (uid ${user.uid}); run_as must name a different user` };
  }
  if (!isAbsolute(user.home)) {
    return { ok: false, reason: `login '${name}' has no absolute home directory in the passwd database ('${user.home}')` };
  }
  const setpriv = (deps.findSetpriv ?? defaultFindSetpriv)();
  if (setpriv === null) {
    return { ok: false, reason: 'setpriv (util-linux) was not found in /usr/bin, /bin, /usr/sbin or /sbin, and run_as switches users through it' };
  }
  return { ok: true, spec: { user, setpriv } };
}

/**
 * Resolve the login that has `uid`, with every check `resolveRunAs` makes.
 * Used where only an owner is known: `conduit session drop` removing a keyed
 * session's directory as the login that owns it (issue #182).
 */
export function resolveRunAsByUid(uid: number, deps: ResolveRunAsDeps = {}): RunAsResolution {
  if (!Number.isInteger(uid) || uid < 0) return { ok: false, reason: `uid ${uid} is not a user id` };
  const line = (deps.lookup ?? defaultLookup)(String(uid));
  const user = line !== undefined ? parsePasswdEntry(line) : undefined;
  if (user === undefined || user.uid !== uid) {
    return { ok: false, reason: `no login with uid ${uid} exists on this host` };
  }
  const resolved = resolveRunAs(user.name, deps);
  if (resolved.ok && resolved.spec.user.uid !== uid) {
    return { ok: false, reason: `login '${user.name}' no longer has uid ${uid}` };
  }
  return resolved;
}

/**
 * The argv that runs `argv` as `spec.user`. Numeric ids, so the switch cannot
 * resolve a different entry than the one checked here.
 */
export function buildRunAsArgv(spec: RunAsSpec, argv: readonly string[]): string[] {
  return [
    spec.setpriv,
    `--reuid=${spec.user.uid}`,
    `--regid=${spec.user.gid}`,
    '--init-groups',
    '--inh-caps=-all',
    '--ambient-caps=-all',
    '--no-new-privs',
    '--',
    ...argv,
  ];
}

/**
 * The child env under run_as: HOME is the target user's home. An adapter that
 * builds its own run-scoped HOME (opencode) overrides it afterwards.
 */
export function applyRunAsEnv(env: Record<string, string>, spec: RunAsSpec | undefined): Record<string, string> {
  if (spec === undefined) return env;
  return { ...env, HOME: spec.user.home };
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

const PR_CAP_AMBIENT = 47;
const PR_CAP_AMBIENT_IS_SET = 1;
const PR_CAP_AMBIENT_RAISE = 2;
const PR_CAP_AMBIENT_LOWER = 3;
export const CAP_SETGID = 6;
export const CAP_SETUID = 7;
const SWITCH_CAPS = [CAP_SETUID, CAP_SETGID] as const;

/** The ambient-set operations the switch needs. Injected by tests. */
export interface AmbientCapabilityOps {
  isSet(cap: number): boolean;
  /** False when the cap is not in both the permitted and inheritable sets. */
  raise(cap: number): boolean;
  lower(cap: number): void;
}

const LIBC_NAMES = ['libc.so.6', `libc.musl-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`];

let libcOps: AmbientCapabilityOps | { error: string } | undefined;

/** What the switch_caps path sees instead of the host, set only by tests (`setSwitchCapabilitiesForTesting`). */
let testSwitchCaps:
  | { platform: NodeJS.Platform; capabilities: () => { permitted: bigint; inheritable: bigint } | undefined; ops: AmbientCapabilityOps }
  | undefined;

/**
 * Make `checkKeepSwitchCapabilities` and the default ambient-set operations
 * report the given host, for executor tests on a host that cannot raise the
 * capabilities; no argument restores the real host. The container suite
 * (../controller/executor-deterministic-switch-caps.container.test.ts) runs
 * the real one.
 */
export function setSwitchCapabilitiesForTesting(host?: typeof testSwitchCaps): void {
  testSwitchCaps = host;
}

/** prctl through libc, opened once. An error when there is no libc to call it through. */
function defaultAmbientOps(): AmbientCapabilityOps | { error: string } {
  if (testSwitchCaps !== undefined) return testSwitchCaps.ops;
  if (libcOps !== undefined) return libcOps;
  if (process.platform !== 'linux') {
    libcOps = { error: `capabilities are Linux-only (platform ${process.platform})` };
    return libcOps;
  }
  // Imported lazily: bun:ffi is only needed on the Linux path.
  const { dlopen, FFIType } = require('bun:ffi') as typeof import('bun:ffi');
  const errors: string[] = [];
  for (const name of LIBC_NAMES) {
    try {
      // prctl is variadic; on Linux x86_64 and aarch64 its integer arguments
      // are passed in registers either way (as in ../cli/non-dumpable.ts).
      const lib = dlopen(name, {
        prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      });
      const prctl = lib.symbols.prctl;
      libcOps = {
        isSet: (cap) => prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_IS_SET, cap, 0, 0) === 1,
        raise: (cap) => prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, cap, 0, 0) === 0,
        lower: (cap) => {
          prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_LOWER, cap, 0, 0);
        },
      };
      return libcOps;
    } catch (err) {
      errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  libcOps = { error: `no libc to call prctl through (${errors.join('; ')})` };
  return libcOps;
}

/**
 * Called once at kernel start: take CAP_SETUID and CAP_SETGID out of the
 * ambient set, so no child inherits them. A no-op when they are not there,
 * which is every deployment that does not grant them.
 */
export function lowerSwitchCapabilities(ops?: AmbientCapabilityOps): void {
  const resolved = ops ?? defaultAmbientOps();
  if ('error' in resolved) return;
  for (const cap of SWITCH_CAPS) if (resolved.isSet(cap)) resolved.lower(cap);
}

/** The sentence a missing switch capability produces. */
export const SWITCH_CAPS_MISSING =
  'the kernel cannot switch users: CAP_SETUID and CAP_SETGID must be in its permitted and inheritable ' +
  'capability sets (start it with setpriv --inh-caps=+setuid,+setgid --ambient-caps=+setuid,+setgid)';

/**
 * Run `fn`, a synchronous spawn, with CAP_SETUID and CAP_SETGID in the ambient
 * set, so the program it execs (the cgroup wrapper, then setpriv) holds them.
 * Lowered again before this returns or throws. Throws, without calling `fn`,
 * when they cannot be raised; `label` prefixes that error.
 */
export function withSwitchCapabilities<T>(fn: () => T, ops?: AmbientCapabilityOps, label = 'run_as'): T {
  const resolved = ops ?? defaultAmbientOps();
  if ('error' in resolved) {
    throw Object.assign(new Error(`${label}: ${SWITCH_CAPS_MISSING}: ${resolved.error}`), { code: RUN_AS_FAILED_CODE });
  }
  try {
    for (const cap of SWITCH_CAPS) {
      if (!resolved.raise(cap)) {
        throw Object.assign(new Error(`${label}: ${SWITCH_CAPS_MISSING}`), { code: RUN_AS_FAILED_CODE });
      }
    }
    return fn();
  } finally {
    for (const cap of SWITCH_CAPS) resolved.lower(cap);
  }
}

/**
 * For the kernel's own child kernels (a subflow run, a run the ingress
 * listener launches, a resume): pass CAP_SETUID and CAP_SETGID on when this
 * kernel holds them, so their harness stations can switch too. A kernel that
 * does not hold them spawns exactly as before.
 */
export function passSwitchCapabilities<T>(fn: () => T, ops?: AmbientCapabilityOps): T {
  const resolved = ops ?? defaultAmbientOps();
  if ('error' in resolved) return fn();
  const raised: number[] = [];
  try {
    for (const cap of SWITCH_CAPS) {
      if (!resolved.raise(cap)) return fn();
      raised.push(cap);
    }
    return fn();
  } finally {
    for (const cap of raised) resolved.lower(cap);
  }
}

/** The kernel's capability sets, from /proc/self/status. Undefined off Linux. */
export function readCapabilitySets(
  status: () => string = () => readFileSync('/proc/self/status', 'utf8'),
): { permitted: bigint; inheritable: bigint; effective: bigint } | undefined {
  let text: string;
  try {
    text = status();
  } catch {
    return undefined;
  }
  const read = (field: string): bigint | undefined => {
    const match = new RegExp(`^${field}:\\s*([0-9a-fA-F]+)`, 'm').exec(text);
    return match?.[1] !== undefined ? BigInt(`0x${match[1]}`) : undefined;
  };
  const permitted = read('CapPrm');
  const inheritable = read('CapInh');
  const effective = read('CapEff');
  if (permitted === undefined || inheritable === undefined || effective === undefined) return undefined;
  return { permitted, inheritable, effective };
}

/** Whether `sets` holds both switch capabilities where withSwitchCapabilities needs them. */
export function holdsSwitchCapabilities(sets: { permitted: bigint; inheritable: bigint }): boolean {
  return SWITCH_CAPS.every((cap) => {
    const bit = 1n << BigInt(cap);
    return (sets.permitted & bit) !== 0n && (sets.inheritable & bit) !== 0n;
  });
}

// ---------------------------------------------------------------------------
// A deterministic station that keeps the switch capabilities (issue #191)
// ---------------------------------------------------------------------------

/**
 * The one value of a deterministic station's `worker.switch_caps`. The station
 * keeps CAP_SETUID and CAP_SETGID, which the kernel lowers for every other
 * child, so the station's own code can switch users (`setpriv --reuid ...`).
 * The executor checks `checkKeepSwitchCapabilities` before the first attempt,
 * and runDeterministic (./deterministic.ts) makes the spawn inside
 * `withSwitchCapabilities`.
 */
export const SWITCH_CAPS_KEEP = 'keep';

/**
 * Whether the kernel can start a station with the switch capabilities: Linux,
 * and both capabilities in its permitted and inheritable sets, as
 * `withSwitchCapabilities` needs to raise them. A sentence naming what is
 * missing otherwise.
 */
export function checkKeepSwitchCapabilities(
  deps: {
    platform?: NodeJS.Platform;
    capabilities?: () => { permitted: bigint; inheritable: bigint } | undefined;
  } = {},
): { ok: true } | { ok: false; reason: string } {
  const platform = deps.platform ?? testSwitchCaps?.platform ?? process.platform;
  if (platform !== 'linux') return { ok: false, reason: `worker.switch_caps needs Linux (platform ${platform})` };
  const caps = (deps.capabilities ?? testSwitchCaps?.capabilities ?? (() => readCapabilitySets()))();
  if (caps === undefined || !holdsSwitchCapabilities(caps)) return { ok: false, reason: SWITCH_CAPS_MISSING };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Files the target user owns
// ---------------------------------------------------------------------------

/**
 * Where a helper runs. `cwd` defaults to `/`. The directory change is made by
 * the spawn before setpriv switches users, so a helper can start inside a
 * directory of the kernel's that the target user can search but could not
 * reach by path (issue #182: a keyed session's directory). `env` adds to the
 * helper's fixed PATH and HOME. With `stdoutFd` the helper writes to that open
 * file of the kernel's and no stdout is returned. `timeoutMs` replaces the
 * default of 30 seconds.
 */
export interface RunAsHelperOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdoutFd?: number;
  timeoutMs?: number;
}

/** Run a short helper as the target user. Synchronous, so a finally block can call it. */
export type RunAsHelper = (
  spec: RunAsSpec,
  argv: readonly string[],
  input?: Buffer,
  options?: RunAsHelperOptions,
) => { status: number | null; stderr: string; stdout?: string };

export const defaultRunAsHelper: RunAsHelper = (spec, argv, input, options = {}) =>
  withSwitchCapabilities(() => {
    const full = buildRunAsArgv(spec, argv);
    const result = spawnSync(full[0]!, full.slice(1), {
      cwd: options.cwd ?? '/',
      env: { ...options.env, PATH: '/usr/bin:/bin', HOME: spec.user.home },
      ...(input !== undefined ? { input } : {}),
      stdio: [input !== undefined ? 'pipe' : 'ignore', options.stdoutFd ?? 'pipe', 'pipe'],
      timeout: options.timeoutMs ?? 30_000,
    });
    return {
      status: result.status,
      stdout: result.stdout?.toString('utf8') ?? '',
      stderr: result.stderr?.toString('utf8').trim() ?? (result.error?.message ?? ''),
    };
  });

let activeHelper: RunAsHelper = defaultRunAsHelper;

/**
 * Replace the helper the ownership functions use by default, for unit tests on
 * a host that cannot switch users; no argument restores the real one. The
 * container suite (run-as.container.test.ts) runs the real one.
 */
export function setRunAsHelperForTesting(helper?: RunAsHelper): void {
  activeHelper = helper ?? defaultRunAsHelper;
}

/** Run `argv` as the target user through the helper the ownership functions use (the test seam above included). */
export function callRunAsHelper(
  spec: RunAsSpec,
  argv: readonly string[],
  input?: Buffer,
  options?: RunAsHelperOptions,
): { status: number | null; stderr: string; stdout?: string } {
  return activeHelper(spec, argv, input, options);
}

function helperFailure(action: string, spec: RunAsSpec, result: { status: number | null; stderr: string }): Error {
  return Object.assign(
    new Error(`run_as: could not ${action} as '${spec.user.name}' (exit ${String(result.status)}${result.stderr !== '' ? `: ${result.stderr}` : ''})`),
    { code: RUN_AS_FAILED_CODE },
  );
}

/**
 * The check `verifyOwned` runs as the target user for entries the kernel
 * cannot see: a path inside a 0700 directory that user owns. `[ -O ]` is true
 * when the effective uid owns the path; `find -prune -perm 0700` prints it only
 * when its mode is exactly 0700. Each path is `$1`, never shell text.
 */
const VERIFY_DIR_SCRIPT =
  'for p; do [ -d "$p" ] && [ ! -L "$p" ] && [ -O "$p" ] && [ -n "$(find "$p" -prune -perm 0700)" ] || { echo "$p"; exit 1; }; done';
const VERIFY_FILE_SCRIPT =
  'for p; do [ -f "$p" ] && [ ! -L "$p" ] && [ -O "$p" ] && [ -n "$(find "$p" -prune -perm 0600)" ] || { echo "$p"; exit 1; }; done';

function notOwned(spec: RunAsSpec, path: string, kind: 'dir' | 'file'): Error {
  const what = kind === 'dir' ? 'a directory' : 'a file';
  const mode = kind === 'dir' ? '0700' : '0600';
  return Object.assign(new Error(`run_as: '${path}' is not ${what} owned by '${spec.user.name}' with mode ${mode}, so it is not used`), {
    code: RUN_AS_FAILED_CODE,
  });
}

/**
 * Throw unless each of `paths` is a real directory (or file) owned by the
 * target user, mode 0700 (0600), not a symlink. Checked with lstat from the
 * kernel when it can see the path. A path inside a directory only the target
 * user can search is checked by the helper instead, as that user.
 */
function verifyOwned(spec: RunAsSpec, paths: readonly string[], kind: 'dir' | 'file', helper: RunAsHelper, within?: string): void {
  const hidden: string[] = [];
  for (const path of paths) {
    let st;
    try {
      st = lstatSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EACCES') {
        hidden.push(path);
        continue;
      }
      throw Object.assign(new Error(`run_as: '${path}' is missing after it was created as '${spec.user.name}' (${(err as Error).message})`), { code: RUN_AS_FAILED_CODE });
    }
    const typeOk = kind === 'dir' ? st.isDirectory() : st.isFile();
    const modeOk = (st.mode & 0o777) === (kind === 'dir' ? 0o700 : 0o600);
    if (!typeOk || st.isSymbolicLink() || st.uid !== spec.user.uid || !modeOk) throw notOwned(spec, path, kind);
  }
  if (hidden.length === 0) return;
  const args = within !== undefined ? hidden.map((path) => relative(within, path)) : hidden;
  const result = helper(
    spec, ['/bin/sh', '-c', kind === 'dir' ? VERIFY_DIR_SCRIPT : VERIFY_FILE_SCRIPT, 'sh', ...args], undefined,
    within !== undefined ? { cwd: within } : undefined,
  );
  if (result.status !== 0) throw notOwned(spec, result.stdout?.trim() || hidden[0]!, kind);
}

/**
 * Make each of `paths` a directory owned by the target user, mode 0700. The
 * one place ownership of a directory the child writes is established: a
 * constructed config dir, its subdirectories, a per-call temp dir, and any
 * directory a later change keeps across calls (session files) go through it.
 *
 * Created by a helper running as that user, so each path's parent must be
 * writable by them (the OS temp dir, or another dir made here). With
 * `exclusive`, a path that already exists is an error; without it, an existing
 * directory is accepted when the target user owns it, and set to 0700. An
 * existing entry the kernel can see that is a symlink, not a directory, or
 * another user's is refused before the helper runs.
 * Verified with lstat afterwards: a symlink, a non-directory or another
 * owner is refused.
 *
 * With `within` (issue #182), every path lies inside that directory, which
 * belongs to the kernel and which the target user can search but whose
 * ancestors it cannot: the helper starts there and is given each path
 * relative to it. The kernel still verifies each path by its absolute name.
 */
export function ensureRunAsOwnedDirs(
  spec: RunAsSpec,
  paths: readonly string[],
  options: { exclusive?: boolean; within?: string } = {},
  helper: RunAsHelper = activeHelper,
): void {
  if (paths.length === 0) return;
  for (const path of paths) {
    if (!isAbsolute(path)) throw new Error(`run_as: '${path}' is not an absolute path`);
  }
  const { within } = options;
  const args = within !== undefined ? relativeInside(within, paths) : paths;
  const where = within !== undefined ? { cwd: within } : undefined;
  // mkdir -p and chmod act by name and follow a link: an entry the kernel can see that is a link, not a
  // directory, or another user's is refused before either runs, so neither touches what a link points at.
  // A path inside a directory only the target user can search is not visible here; verifyOwned checks it after.
  for (const path of paths) {
    let st;
    try {
      st = lstatSync(path, { throwIfNoEntry: false });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EACCES') continue;
      throw err;
    }
    if (st !== undefined && (!st.isDirectory() || st.uid !== spec.user.uid)) throw notOwned(spec, path, 'dir');
  }
  const made = helper(spec, ['/bin/mkdir', ...(options.exclusive === true ? [] : ['-p']), '-m', '0700', '--', ...args], undefined, where);
  if (made.status !== 0) throw helperFailure(`create ${paths.join(', ')}`, spec, made);
  if (options.exclusive !== true) {
    // mkdir -p leaves an existing directory's mode alone. A link is refused by the check below.
    const chmod = helper(spec, ['/bin/chmod', '0700', ...args], undefined, where);
    if (chmod.status !== 0) throw helperFailure(`set the mode of ${paths.join(', ')}`, spec, chmod);
  }
  verifyOwned(spec, paths, 'dir', helper, within);
}

/** Each of `paths` relative to `within`; throws for one that is not strictly inside it. */
function relativeInside(within: string, paths: readonly string[]): string[] {
  if (!isAbsolute(within)) throw new Error(`run_as: '${within}' is not an absolute path`);
  return paths.map((path) => {
    const rel = relative(within, path);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`run_as: '${path}' is not inside '${within}'`);
    }
    return rel;
  });
}

/** A fresh, tagged temp dir owned by the target user, named like the kernel's own run-scoped dirs. */
export function createRunAsTempDir(spec: RunAsSpec, prefix: string, helper: RunAsHelper = activeHelper): string {
  const path = join(tmpdir(), `${taggedTempPrefix(prefix)}${randomBytes(6).toString('base64url').replace(/[-_]/g, 'x')}`);
  try {
    ensureRunAsOwnedDirs(spec, [path], { exclusive: true }, helper);
  } catch (err) {
    // mkdir may have made the directory before verification refused it: remove it as the target user.
    try {
      removeRunAsOwnedTree(spec, path, helper);
    } catch {
      /* the original failure is the one to report */
    }
    throw err;
  }
  return path;
}

/**
 * Write `data` to a new file at `path`, owned by the target user, mode 0600.
 * The kernel reads the source (an operator credentials file) and the helper
 * writes it, so the source's own permissions are unchanged. An existing file is
 * not overwritten (noclobber).
 */
export function writeRunAsOwnedFile(spec: RunAsSpec, path: string, data: Buffer, helper: RunAsHelper = activeHelper): void {
  const result = helper(spec, ['/bin/sh', '-c', 'umask 077 && set -C && exec cat > "$0"', path], data);
  if (result.status !== 0) throw helperFailure(`write ${path}`, spec, result);
  verifyOwned(spec, [path], 'file', helper);
}

/**
 * Remove a tree the target user owns, as that user. `rm -rf` does not follow
 * links, and as that user it can remove nothing the user could not. Throws
 * when the path is still there afterwards. `within` is as for
 * `ensureRunAsOwnedDirs`: the helper starts there and removes the path by its
 * name relative to it.
 */
export function removeRunAsOwnedTree(
  spec: RunAsSpec,
  path: string,
  helper: RunAsHelper = activeHelper,
  options: { within?: string } = {},
): void {
  // existsSync reports a path the kernel cannot search (inside a 0700 dir of the target user) as absent, so only ENOENT skips the removal.
  const present = (): boolean => {
    try {
      lstatSync(path);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  };
  if (!present()) return;
  const { within } = options;
  const result =
    within !== undefined
      ? helper(spec, ['/bin/rm', '-rf', '--', ...relativeInside(within, [path])], undefined, { cwd: within })
      : helper(spec, ['/bin/rm', '-rf', '--', path]);
  // After a clean rm -rf, a path the kernel still cannot stat is not evidence that it survived.
  if (result.status !== 0 || existsSync(path)) throw helperFailure(`remove ${path}`, spec, result);
}

// ---------------------------------------------------------------------------
// The workspace
// ---------------------------------------------------------------------------

export interface GrantOwnedPathsDeps {
  kernelUid?: number;
  fchown?: (fd: number, uid: number, gid: number) => void;
  fchmod?: (fd: number, mode: number) => void;
  /**
   * Test hook: runs for each entry after it is opened and checked and before
   * its group and mode change, which is the window a racing child would use.
   */
  beforeChange?: (path: string) => void;
}

type GrantResult = { ok: true } | { ok: false; reason: string };

let libcFchmod: ((fd: number, mode: number) => number) | null | undefined;

/**
 * fchmod that keeps the setgid bit. Bun's fchmodSync and chmodSync mask the
 * mode to 0o777 (seen with Bun 1.3.11, as root too), which would leave a
 * granted directory without setgid, so libc's fchmod is called through
 * bun:ffi. Throws when it fails; the walk checks the result with fstat.
 * Also sets the sticky bit when asked (a keyed session's directory, issue #182).
 */
export function fchmodKeepingSetgid(fd: number, mode: number): void {
  if (libcFchmod === undefined) {
    libcFchmod = null;
    const { dlopen, FFIType } = require('bun:ffi') as typeof import('bun:ffi');
    for (const name of LIBC_NAMES) {
      try {
        const fchmod = dlopen(name, { fchmod: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 } }).symbols.fchmod;
        libcFchmod = (f, m) => fchmod(f, m);
        break;
      } catch {
        /* try the next name */
      }
    }
  }
  if (libcFchmod === null) throw new Error('no libc to call fchmod through');
  if (libcFchmod(fd, mode) !== 0) throw new Error(`fchmod(${mode.toString(8)}) failed`);
}

const GRANT_OK: GrantResult = { ok: true };

/** A name inside the directory open at `fd`, resolved through that descriptor rather than a path. */
function underFd(fd: number, name?: string): string {
  return name === undefined ? `/proc/self/fd/${fd}` : `/proc/self/fd/${fd}/${name}`;
}

/**
 * Make the card's owned paths writable by the target user before the call,
 * and nothing else. Each file and directory under each owned path that the
 * kernel's user owns is given to the target user's primary group, with group
 * read and write (and search on directories) added, and setgid on directories
 * so files created in them keep that group. The rest of the project root is
 * not touched.
 *
 * The walk never follows a path twice. A child run as the same login may be
 * running at the same time with write access to directories granted earlier
 * (grants are not revoked), so it can rename an entry and put a symlink in its
 * place at any moment. Every entry is therefore opened with O_NOFOLLOW through
 * its parent's descriptor (`/proc/self/fd/<parent>/<name>`), checked with
 * fstat, and changed with fchown and fchmod on that descriptor; a directory's
 * entries are listed and opened through its own descriptor. A swap after the
 * open changes nothing the walk touches, and a symlink or a swapped-in
 * non-directory is skipped. The owned path itself is reached from the
 * canonical project root one component at a time, the same way.
 *
 * Skipped: symlinks, entries that are neither regular files nor directories,
 * entries another user owns (the login's own are writable already), a path
 * that does not exist, and a regular file with more than one hard link, which
 * could be a link to a kernel-owned file from outside the owned path.
 * A failure is a sentence, and the caller holds the card: the kernel's user is
 * not in the login's group, an owned path leaves the project root or passes
 * through a symlink, or the kernel cannot open one of its own entries.
 * Needs /proc/self/fd, which run_as (Linux only) always has.
 */
export function grantOwnedPathsToRunAsUser(
  spec: RunAsSpec,
  projectRoot: string,
  ownedPaths: readonly string[],
  deps: GrantOwnedPathsDeps = {},
): GrantResult {
  const kernelUid = deps.kernelUid ?? process.getuid?.() ?? -1;
  const fchown = deps.fchown ?? fchownSync;
  const fchmod = deps.fchmod ?? fchmodKeepingSetgid;
  const group = spec.user.gid;
  const name = spec.user.name;

  const changeFailed = (path: string, err: unknown): GrantResult => ({
    ok: false,
    reason:
      (err as { code?: string }).code === 'EPERM'
        ? `the kernel's user is not a member of group ${group} (the primary group of run_as user ` +
          `'${name}'), so it cannot make owned path '${path}' writable by that user`
        : `could not make owned path '${path}' writable by run_as user '${name}': ${(err as Error).message}`,
  });

  /** Grant the entry open at `fd` and, for a directory, everything in it. */
  const grantOpen = (fd: number, path: string): GrantResult => {
    const st = fstatSync(fd);
    const dir = st.isDirectory();
    if (!dir && !st.isFile()) return GRANT_OK;
    if (st.uid !== kernelUid) return GRANT_OK;
    if (!dir && st.nlink > 1) return GRANT_OK;
    deps.beforeChange?.(path);
    try {
      if (st.gid !== group) fchown(fd, kernelUid, group);
      const wanted = (dir ? st.mode | 0o2070 : st.mode | 0o060) & 0o7777;
      if ((st.mode & 0o7777) !== wanted) {
        fchmod(fd, wanted);
        const now = fstatSync(fd).mode & 0o7777;
        if (deps.fchmod === undefined && now !== wanted) {
          throw new Error(`its mode is ${now.toString(8)} after setting ${wanted.toString(8)}`);
        }
      }
    } catch (err) {
      return changeFailed(path, err);
    }
    if (!dir) return GRANT_OK;
    let entries: string[];
    try {
      entries = readdirSync(underFd(fd));
    } catch (err) {
      return { ok: false, reason: `could not list owned path '${path}': ${(err as Error).message}` };
    }
    for (const entry of entries) {
      const result = visit(fd, entry, join(path, entry));
      if (!result.ok) return result;
    }
    return GRANT_OK;
  };

  /** Open `entry` inside the directory open at `parentFd`, without following it, and grant it. */
  const visit = (parentFd: number, entry: string, path: string): GrantResult => {
    let st;
    try {
      st = lstatSync(underFd(parentFd, entry));
    } catch {
      return GRANT_OK;
    }
    // Decided before the open, so a device or FIFO is never opened; re-checked on the descriptor.
    if ((!st.isFile() && !st.isDirectory()) || st.uid !== kernelUid) return GRANT_OK;
    let fd: number;
    try {
      fd = openSync(
        underFd(parentFd, entry),
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | (st.isDirectory() ? fsConstants.O_DIRECTORY : 0),
      );
    } catch (err) {
      const code = (err as { code?: string }).code;
      // Removed, or replaced by a symlink or a non-directory, since the lstat: nothing of the kernel's to grant.
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') return GRANT_OK;
      return {
        ok: false,
        reason:
          `the kernel cannot open owned path '${path}' (${code ?? (err as Error).message}) to make it writable ` +
          `by run_as user '${name}'; give the kernel's user read access to it`,
      };
    }
    try {
      return grantOpen(fd, path);
    } finally {
      closeSync(fd);
    }
  };

  let rootFd: number;
  try {
    rootFd = openSync(realpathSync(projectRoot), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  } catch (err) {
    return { ok: false, reason: `could not open project root '${projectRoot}': ${(err as Error).message}` };
  }
  try {
    for (const owned of ownedPaths) {
      const rel = relative(resolve(projectRoot), resolve(owned));
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        return { ok: false, reason: `owned path '${owned}' is outside the project root, so run_as does not grant it` };
      }
      if (rel === '') {
        // Granting the root would give the login's group every kernel-owned file in it (a state
        // database, the journal, .git). A card that needs the whole tree is not a run_as card.
        return {
          ok: false,
          reason:
            `owned path '${owned}' is the project root, so run_as would grant the kernel's own files in it to ` +
            `'${name}'; give the card a directory inside the root`,
        };
      }
      const parts = rel.split(sep);
      const opened: number[] = [];
      try {
        let dirFd = rootFd;
        let missing = false;
        for (const part of parts.slice(0, -1)) {
          try {
            dirFd = openSync(underFd(dirFd, part), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY);
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === 'ENOENT') {
              missing = true;
              break;
            }
            return {
              ok: false,
              reason:
                code === 'ELOOP' || code === 'ENOTDIR'
                  ? `owned path '${owned}' passes through a symlink or a file at '${part}', so run_as does not grant it`
                  : `could not open '${part}' on the way to owned path '${owned}': ${(err as Error).message}`,
            };
          }
          opened.push(dirFd);
        }
        if (missing) continue;
        const result = visit(dirFd, parts[parts.length - 1]!, owned);
        if (!result.ok) return result;
      } finally {
        for (const fd of opened) closeSync(fd);
      }
    }
  } finally {
    closeSync(rootFd);
  }
  return GRANT_OK;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export interface PrepareRunAsCallInput {
  /** The effective login: the station's run_as, else the adapter's engine default. */
  name: string;
  /** The run's project root; owned paths are reached from it without following links. */
  projectRoot: string;
  /** The card's owned paths, absolute. */
  ownedPaths: readonly string[];
  /** Where the kernel collects each declared output, absolute. */
  declaredOutputs: readonly string[];
  /** The containment mechanism the call will spawn under. */
  containment: Containment;
  /**
   * Files and directories of the kernel's own (its state and journal databases) that no owned path may
   * contain, absolute. Defaults to the paths CONDUIT_STATE_DB and CONDUIT_JOURNAL_DB name.
   */
  kernelPaths?: readonly string[];
}

export interface PrepareRunAsCallDeps extends ResolveRunAsDeps, GrantOwnedPathsDeps {
  /** The grant step. Replaced by unit tests on a host without /proc/self/fd. */
  grant?: typeof grantOwnedPathsToRunAsUser;
  /** The kernel's capability sets. Defaults to /proc/self/status. */
  capabilities?: () => { permitted: bigint; inheritable: bigint } | undefined;
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Read a declared output the child wrote, without following a link. The child
 * can create entries in a granted owned path after the grant, so a symlink
 * there could point the kernel at a file only the kernel can read. The owned
 * path is opened with O_NOFOLLOW, each directory below it through its parent's
 * descriptor with O_NOFOLLOW, and the output itself with O_NOFOLLOW; the
 * result must be a regular file. Throws otherwise, and for a path that is not
 * inside an owned path. The call has ended (its cgroup is killed) when this
 * runs, so only a sibling run as the same login can race it, and a descriptor
 * walk is not affected by such a swap.
 */
export function readRunAsOutput(ownedPaths: readonly string[], path: string): Buffer {
  const target = resolve(path);
  const root = ownedPaths.map((owned) => resolve(owned)).find((owned) => isWithin(target, owned));
  if (root === undefined) throw new Error(`declared output '${path}' is outside the card's owned paths`);
  const parts = relative(root, target).split(sep).filter((part) => part !== '');
  const opened: number[] = [];
  try {
    if (parts.length === 0) {
      opened.push(openSync(root, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK));
    } else {
      let dirFd = openSync(root, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY);
      opened.push(dirFd);
      for (const part of parts.slice(0, -1)) {
        dirFd = openSync(underFd(dirFd, part), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY);
        opened.push(dirFd);
      }
      opened.push(openSync(underFd(dirFd, parts[parts.length - 1]), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK));
    }
    const fd = opened[opened.length - 1]!;
    if (!fstatSync(fd).isFile()) throw new Error(`declared output '${path}' is not a regular file`);
    return readFileSync(fd);
  } finally {
    for (const fd of opened) closeSync(fd);
  }
}

/**
 * Everything the executor checks before it invokes a call with run_as, in the
 * order an operator fixes them: the login, the switch capabilities, the kill
 * mechanism, that every declared output is inside the card's owned paths (the
 * only paths the child can write), and then the grant of those paths. Each
 * failure is a sentence naming what is missing; the executor holds the card
 * with it.
 */
export function prepareRunAsCall(
  input: PrepareRunAsCallInput,
  deps: PrepareRunAsCallDeps = {},
): { ok: true; spec: RunAsSpec } | { ok: false; reason: string } {
  const resolved = resolveRunAs(input.name, deps);
  if (!resolved.ok) return resolved;
  const caps = (deps.capabilities ?? (() => readCapabilitySets()))();
  if (caps === undefined || !holdsSwitchCapabilities(caps)) {
    return { ok: false, reason: SWITCH_CAPS_MISSING };
  }
  if (input.containment.mechanism !== 'cgroup') {
    return {
      ok: false,
      reason:
        `the kernel cannot end a process it starts as '${input.name}' on this host: run_as needs cgroup ` +
        `containment, and only the process-group kill is available (${input.containment.reason})`,
    };
  }
  const owned = input.ownedPaths.map((path) => resolve(path));
  for (const output of input.declaredOutputs) {
    if (!owned.some((root) => isWithin(resolve(output), root))) {
      return {
        ok: false,
        reason:
          `declared output '${output}' is outside the card's owned paths, and a child run as '${input.name}' ` +
          `can write only those (declare the output with output_scope: owned_dir, or inside an owned path)`,
      };
    }
  }
  const kernelPaths = input.kernelPaths ?? [process.env.CONDUIT_STATE_DB, process.env.CONDUIT_JOURNAL_DB, process.env.CONDUIT_DB].filter((p): p is string => p !== undefined && p !== '');
  for (const kernelPath of kernelPaths) {
    const holder = owned.find((root) => isWithin(resolve(kernelPath), root));
    if (holder !== undefined) {
      return {
        ok: false,
        reason:
          `owned path '${holder}' contains the kernel's own file '${kernelPath}', and the grant would give it to ` +
          `'${input.name}'; use an owned path that does not contain the kernel's databases`,
      };
    }
  }
  const granted = (deps.grant ?? grantOwnedPathsToRunAsUser)(resolved.spec, input.projectRoot, owned, deps);
  if (!granted.ok) return granted;
  return resolved;
}

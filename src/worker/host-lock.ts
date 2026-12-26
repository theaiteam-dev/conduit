/**
 * Named host lock for a deterministic station (issue #230, `worker.host_lock`):
 * an exclusive flock(2) on `<CONDUIT_HOST_LOCK_DIR>/<name>.lock`, so one command
 * at a time holds it across flows, state databases and containers, and against
 * a command wrapped in `/usr/bin/flock` on the same file.
 *
 * The lock belongs to the open file, not to a process. The command inherits the
 * descriptor, so the lock lasts until the command and the kernel's own copy are
 * both gone, also when the kernel is killed. Nothing here ever unlocks
 * explicitly, which would release it under a running command, or deletes the file,
 * which would let a waiter and a newcomer lock two different files.
 */
import { accessSync, closeSync, constants, fstatSync, openSync, statSync } from 'node:fs';
import type { Pointer } from 'bun:ffi';
import { isAbsolute, join } from 'node:path';

export const HOST_LOCK_DIR_ENV = 'CONDUIT_HOST_LOCK_DIR';

/** The descriptor a command, and a pooled worker, inherits the lock on. */
export const HOST_LOCK_CHILD_FD = 3;

/** The kernel's copy of a held lock. The lock itself lasts until every inherited copy is closed too. */
export class HostLockHold {
  #open = true;
  constructor(readonly fd: number) {}
  /** Safe to call more than once. */
  release(): void {
    if (!this.#open) return;
    this.#open = false;
    closeSync(this.fd);
  }
  [Symbol.dispose](): void {
    this.release();
  }
}

const LOCK_EX_NB = 2 | 4;
/** The errno of a lock that another process holds: EWOULDBLOCK. */
export const FLOCK_HELD = process.platform === 'darwin' ? 35 : 11;

// On Linux glibc first (the oven/bun image), then musl. macOS runs only `conduit backup` through this.
const LIBC_NAMES = process.platform === 'darwin'
  ? ['libSystem.B.dylib']
  : ['libc.so.6', `libc.musl-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`];
const ERRNO_LOCATION = process.platform === 'darwin' ? '__error' : '__errno_location';

let libcFlock: ((fd: number) => number) | undefined;

/** Lock `fd` without waiting. Returns 0 or the errno. */
export function flock(fd: number): number {
  if (libcFlock === undefined) {
    // Imported lazily: bun:ffi is only needed for a flow that uses a host lock and for a backup.
    const { dlopen, FFIType, read } = require('bun:ffi') as typeof import('bun:ffi');
    const errors: string[] = [];
    for (const name of LIBC_NAMES) {
      try {
        const { symbols } = dlopen(name, {
          flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
          [ERRNO_LOCATION]: { args: [], returns: FFIType.ptr },
        });
        libcFlock = (f) => {
          // errno is read in a second call, and the runtime could change it in
          // between, so an unexpected value counts only when it comes back.
          for (let tries = 1; ; tries++) {
            if (symbols.flock(f, LOCK_EX_NB) === 0) return 0;
            const errno = read.i32(symbols[ERRNO_LOCATION]!() as Pointer, 0);
            if (errno === FLOCK_HELD || tries >= 5) return errno;
          }
        };
        break;
      } catch (err) {
        errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (libcFlock === undefined) throw new Error(`no libc to call flock through (${errors.join('; ')})`);
  }
  return libcFlock(fd);
}

/** The lock folder, or why no station can take a host lock here. */
export function resolveHostLockDir(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): { ok: true; dir: string } | { ok: false; reason: string } {
  if (platform !== 'linux') return { ok: false, reason: `worker.host_lock needs Linux (platform ${platform})` };
  const dir = env[HOST_LOCK_DIR_ENV];
  if (dir === undefined || dir === '') return { ok: false, reason: `${HOST_LOCK_DIR_ENV} is not set` };
  if (!isAbsolute(dir)) return { ok: false, reason: `${HOST_LOCK_DIR_ENV} must be an absolute path, got '${dir}'` };
  try {
    if (!statSync(dir).isDirectory()) return { ok: false, reason: `${HOST_LOCK_DIR_ENV} '${dir}' is not a folder` };
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return {
      ok: false,
      reason: `${HOST_LOCK_DIR_ENV} '${dir}' ${code === 'ENOENT' ? 'does not exist' : `is not writable (${code})`}`,
    };
  }
  return { ok: true, dir };
}

/**
 * Open the lock file, creating it if needed, never through a symlink. Tried
 * without O_CREAT first: in a sticky shared folder such as /tmp, Linux refuses
 * O_CREAT on another user's file (fs.protected_regular). O_NONBLOCK keeps a
 * FIFO at that path from blocking the kernel.
 */
function openLockFile(path: string): number {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  try {
    return openSync(path, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return openSync(path, flags | constants.O_CREAT, 0o666);
  }
}

/**
 * Try to take the lock, without waiting. Returns the open descriptor, which the
 * caller closes, or null while another holder has it. Throws when the lock
 * cannot be used at all.
 */
export function tryHostLock(name: string, env: Record<string, string | undefined> = process.env): number | null {
  const resolved = resolveHostLockDir(env);
  if (!resolved.ok) throw new Error(resolved.reason);
  const path = join(resolved.dir, `${name}.lock`);
  let fd: number;
  try {
    fd = openLockFile(path);
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    throw new Error(code === 'ELOOP' ? `lock file '${path}' is a symlink` : `cannot open lock file '${path}': ${message}`);
  }
  let locked = false;
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`lock file '${path}' is not a regular file`);
    const errno = flock(fd);
    if (errno !== 0 && errno !== FLOCK_HELD) throw new Error(`cannot lock '${path}' (errno ${errno})`);
    locked = errno === 0;
    return locked ? fd : null;
  } finally {
    if (!locked) closeSync(fd);
  }
}

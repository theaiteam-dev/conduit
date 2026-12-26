import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { bunCommand } from './bun-process';
import { callRunAsHelper, readRunAsOutput, type RunAsSpec } from './run-as';

type Identity = Pick<BigIntStats, 'dev' | 'ino'>;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const under = (fd: number) => `${process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd'}/${fd}`;

function verifyDirectory(fd: number, expected: Identity): void {
  const actual = fstatSync(fd, { bigint: true });
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new Error('StructuredOutput directory changed');
  }
}

// Stat a child through the descriptor. Some hosts can stat /dev/fd/N itself
// but cannot traverse it as a directory. Probe before spending a model call.
export function checkStructuredOutputHost(root: string, expected: Identity, descriptorPath = under): void {
  const fd = openSync(realpathSync(root), directoryFlags);
  try {
    verifyDirectory(fd, expected);
    verifyDirectory(fd, statSync(`${descriptorPath(fd)}/.`, { bigint: true }));
  } finally {
    closeSync(fd);
  }
}

export function publishStructuredOutput(
  root: string, originalRoot: Identity, destination: string, value: unknown, checkGate: () => void, runAs?: RunAsSpec,
): void {
  publishOutputFile(root, originalRoot, destination, Buffer.from(JSON.stringify(value) + '\n'), checkGate, runAs);
}

/**
 * Replace `destination` with `bytes`, whole, as the engine or as the station's
 * login. `mode` is the file's mode; without it the file is private to its
 * owner, and under run_as also readable by the shared group.
 */
export function publishOutputFile(
  root: string, originalRoot: Identity, destination: string, bytes: Buffer, checkGate: () => void, runAs?: RunAsSpec, mode?: number,
): void {
  if (!runAs) return publish(root, originalRoot, destination, bytes, checkGate, undefined, mode);

  // The login may be the only writer of a parent it created. Give the helper
  // only the approved destination and bytes, never the engine's credentials.
  checkGate();
  const result = callRunAsHelper(runAs, bunCommand(import.meta.path, [
    root, String(originalRoot.dev), String(originalRoot.ino), destination,
    ...(mode !== undefined ? [mode.toString(8)] : []),
  ]), bytes, { env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } });
  if (result.status !== 0) throw new Error(`run_as publication failed: ${result.stderr.slice(0, 500)}`);
  checkGate();
  // A successful exit from a different login is not proof of the result.
  if (!readRunAsOutput([root], destination).equals(bytes)) throw new Error('run_as structured output differs from the approved result');
}

/**
 * Walk from the original project root, one directory descriptor at a time.
 * A replaced ancestor must never redirect creation, rename or cleanup. The
 * path checks detect a stale destination, but all mutations use the pinned fd.
 */
function publish(
  root: string, originalRoot: Identity, destination: string, bytes: Buffer, checkGate: () => void, sharedGroup?: number, mode?: number,
): void {
  const parent = dirname(destination);
  const canonicalRoot = realpathSync(root);
  const local = relative(root, parent);
  if (isAbsolute(local) || local.split(sep).includes('..')) throw new Error('destination parent is outside the project root');
  let dir = openSync(canonicalRoot, directoryFlags);
  try {
    verifyDirectory(dir, originalRoot);
    for (const part of local ? local.split(sep) : []) {
      const child = join(under(dir), part);
      try {
        mkdirSync(child);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const next = openSync(child, directoryFlags);
      closeSync(dir);
      dir = next;
    }
    const verify = () => {
      checkGate();
      verifyDirectory(dir, statSync(parent, { bigint: true }));
    };
    verify();
    const temp = join(under(dir), `.structured-output-${randomUUID()}.tmp`);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let published = false;
    try {
      try {
        writeFileSync(fd, bytes);
        verify();
        // The engine belongs to the login's primary group. Keep the temporary
        // file private, then grant just that group read access on the same fd.
        if (sharedGroup !== undefined && fstatSync(fd).gid !== sharedGroup) fchownSync(fd, -1, sharedGroup);
        const finalMode = mode ?? (sharedGroup !== undefined ? 0o640 : undefined);
        if (finalMode !== undefined) fchmodSync(fd, finalMode);
        renameSync(temp, join(under(dir), basename(destination)));
        published = true;
      } finally { closeSync(fd); }
    } finally {
      if (!published) {
        try { unlinkSync(temp); } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
    }
  } finally {
    closeSync(dir);
  }
}

// The helper runs as the station login, with no switch capabilities. Reuse
// the descriptor walk and check the root identity captured before the SDK ran.
if (import.meta.main) {
  const [root, dev, ino, destination, mode] = process.argv.slice(2);
  if (!root || !dev || !ino || !destination || !process.getgid) throw new Error('invalid publication arguments');
  process.umask(0o007);
  publish(root, { dev: BigInt(dev), ino: BigInt(ino) }, destination, readFileSync(0), () => {}, process.getgid(), mode === undefined ? undefined : parseInt(mode, 8));
}

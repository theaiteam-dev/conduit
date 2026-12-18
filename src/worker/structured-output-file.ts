import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const under = (fd: number) => `${process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd'}/${fd}`;

function verifyDirectory(fd: number, expected: BigIntStats): void {
  const actual = fstatSync(fd, { bigint: true });
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new Error('StructuredOutput directory changed');
  }
}

// Stat a child through the descriptor. Some hosts can stat /dev/fd/N itself
// but cannot traverse it as a directory. Probe before spending a model call.
export function checkStructuredOutputHost(root: string, expected: BigIntStats, descriptorPath = under): void {
  const fd = openSync(realpathSync(root), directoryFlags);
  try {
    verifyDirectory(fd, expected);
    verifyDirectory(fd, statSync(`${descriptorPath(fd)}/.`, { bigint: true }));
  } finally {
    closeSync(fd);
  }
}

/**
 * Walk from the original project root, one directory descriptor at a time.
 * A replaced ancestor must never redirect creation, rename or cleanup. The
 * path checks detect a stale destination, but all mutations use the pinned fd.
 */
export function publishStructuredOutput(
  root: string, originalRoot: BigIntStats, destination: string, value: unknown, checkGate: () => void,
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
      try { writeFileSync(fd, JSON.stringify(value) + '\n'); } finally { closeSync(fd); }
      verify();
      renameSync(temp, join(under(dir), basename(destination)));
      published = true;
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

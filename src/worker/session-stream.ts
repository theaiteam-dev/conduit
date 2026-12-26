/**
 * The form in which a run_as login's session files reach the kernel for
 * `conduit backup` (issue #232). The helper (run-as-session-helper.ts) writes
 * it as the login, and the kernel unpacks it into the backup.
 *
 * A stream is a list of entries: one byte `d` (directory) or `f` (file), the
 * length of the path (u32), the size (u64), the path relative to the session
 * directory, then the file's bytes. `e` with both numbers 0 ends it, so a
 * stream that was cut short is noticed. The login wrote it, so the kernel
 * checks every path before it creates anything.
 */
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const HEADER_BYTES = 13;
const CHUNK_BYTES = 1 << 20;
const MAX_PATH_BYTES = 4096;

function writeAll(fd: number, data: Uint8Array): void {
  let at = 0;
  while (at < data.length) at += writeSync(fd, data, at, data.length - at);
}

export class SessionStreamWriter {
  constructor(private readonly out: number) {}

  directory(path: string): void {
    this.header('d', path, 0);
  }

  /** The regular file open at `fd`, from its start. */
  file(path: string, fd: number): void {
    const { size } = fstatSync(fd);
    this.header('f', path, size);
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    for (let at = 0; at < size;) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - at), at);
      if (n === 0) throw new Error(`'${path}' became shorter while it was read`);
      writeAll(this.out, buf.subarray(0, n));
      at += n;
    }
  }

  end(): void {
    this.header('e', '', 0);
  }

  private header(kind: 'd' | 'f' | 'e', path: string, size: number): void {
    const name = Buffer.from(path, 'utf8');
    const head = Buffer.alloc(HEADER_BYTES);
    head.write(kind, 0, 'latin1');
    head.writeUInt32BE(name.length, 1);
    head.writeBigUInt64BE(BigInt(size), 5);
    writeAll(this.out, Buffer.concat([head, name]));
  }
}

/**
 * Create `dst` (mode 0700) and unpack the stream in the file open at `fd` into
 * it: directories 0700, files 0600. Throws on anything but a whole stream of
 * entries inside `dst`.
 */
export function unpackSessionStream(fd: number, dst: string): void {
  let pos = 0;
  const read = (length: number): Buffer => {
    const buf = Buffer.allocUnsafe(length);
    for (let at = 0; at < length;) {
      const n = readSync(fd, buf, at, length - at, pos);
      if (n === 0) throw new Error('the session stream is cut short');
      at += n;
      pos += n;
    }
    return buf;
  };
  mkdirSync(dst, { mode: 0o700 });
  for (;;) {
    const head = read(HEADER_BYTES);
    const kind = head.toString('latin1', 0, 1);
    const nameLength = head.readUInt32BE(1);
    let left = Number(head.readBigUInt64BE(5));
    if ((kind === 'e' && nameLength !== 0) || (kind !== 'f' && left !== 0)) throw new Error('the session stream has a malformed entry');
    if (kind === 'e') {
      if (pos !== fstatSync(fd).size) throw new Error('the session stream has data after its end');
      return;
    }
    if (nameLength > MAX_PATH_BYTES) throw new Error('the session stream has a path that is too long');
    const path = read(nameLength).toString('utf8');
    if (path.split('/').some((part) => part === '' || part === '.' || part === '..') || path.includes('\0')) {
      throw new Error(`the session stream has the path ${JSON.stringify(path)}`);
    }
    // Every directory below `dst` was made here, so no component can be a link.
    if (kind === 'd') {
      mkdirSync(join(dst, path), { mode: 0o700 });
    } else if (kind === 'f') {
      const out = openSync(join(dst, path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        while (left > 0) {
          const chunk = read(Math.min(left, CHUNK_BYTES));
          writeAll(out, chunk);
          left -= chunk.length;
        }
      } finally {
        closeSync(out);
      }
    } else {
      throw new Error('the session stream has an entry of an unknown kind');
    }
  }
}

/** Issue #232: the login writes the session stream, so the kernel trusts nothing in it. */
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStreamWriter, unpackSessionStream } from './session-stream';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'conduit-stream-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function stream(write: (writer: SessionStreamWriter) => void): string {
  const path = join(root, 'stream');
  const fd = openSync(path, 'w');
  write(new SessionStreamWriter(fd));
  closeSync(fd);
  return path;
}
function unpack(path: string): void {
  const fd = openSync(path, 'r');
  try {
    unpackSessionStream(fd, join(root, 'out'));
  } finally {
    closeSync(fd);
  }
}
function source(text: string): number {
  writeFileSync(join(root, 'source'), text);
  return openSync(join(root, 'source'), 'r');
}

it('round-trips directories and files, private modes included', () => {
  const big = 'é'.repeat(1_500_000);
  unpack(stream((w) => {
    w.directory('projects');
    w.file('projects/a b.jsonl', source(big));
    w.file('empty', source(''));
    w.end();
  }));
  expect(readFileSync(join(root, 'out', 'projects', 'a b.jsonl'), 'utf8')).toBe(big);
  expect(statSync(join(root, 'out', 'empty')).size).toBe(0);
  expect(statSync(join(root, 'out', 'empty')).mode & 0o777).toBe(0o600);
  expect(statSync(join(root, 'out', 'projects')).mode & 0o777).toBe(0o700);
});

it.each(['../escape', '/etc/x', 'a/../../b', 'a//b', '.', '', 'a\0b'])('refuses the path %j', (path) => {
  expect(() => unpack(stream((w) => { w.directory(path); w.end(); }))).toThrow('has the path');
  expect(readdirSync(join(root, 'out'))).toEqual([]);
  expect(existsSync(join(root, 'escape'))).toBe(false);
});

it('refuses a stream that is cut short, goes on after its end, or names a file twice', () => {
  const whole = stream((w) => { w.file('a', source('12345')); w.end(); });
  const bytes = readFileSync(whole);
  const check = (data: Buffer, message: string) => {
    rmSync(join(root, 'out'), { recursive: true, force: true });
    writeFileSync(whole, data);
    expect(() => unpack(whole)).toThrow(message);
  };
  check(bytes.subarray(0, bytes.length - 13), 'cut short');
  check(bytes.subarray(0, 16), 'cut short');
  check(Buffer.concat([bytes, Buffer.from('x')]), 'after its end');
  check(Buffer.concat([bytes.subarray(0, bytes.length - 13), bytes]), 'EEXIST');
  check(Buffer.concat([Buffer.from('l'), bytes.subarray(1, 5), Buffer.alloc(8), bytes.subarray(13)]), 'unknown kind');
});

it('refuses an end with a path or a size, and a directory with a size', () => {
  const header = (kind: string, nameLength: number, size: number) => {
    const head = Buffer.alloc(13);
    head.write(kind, 0, 'latin1');
    head.writeUInt32BE(nameLength, 1);
    head.writeBigUInt64BE(BigInt(size), 5);
    return head;
  };
  for (const bytes of [header('e', 1, 0), header('e', 0, 1), Buffer.concat([header('d', 1, 3), Buffer.from('a')])]) {
    rmSync(join(root, 'out'), { recursive: true, force: true });
    writeFileSync(join(root, 'stream'), bytes);
    expect(() => unpack(join(root, 'stream'))).toThrow('malformed entry');
  }
});

// A sysfs file says it has a page of data and has less.
const SHORT = '/sys/devices/system/cpu/online';
it.skipIf(!existsSync(SHORT))('fails for a file that ends before its size', () => {
  const fd = openSync(SHORT, 'r');
  try {
    expect(() => stream((w) => w.file('a', fd))).toThrow("'a' became shorter while it was read");
  } finally {
    closeSync(fd);
  }
});

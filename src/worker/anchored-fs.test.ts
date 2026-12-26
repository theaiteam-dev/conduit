/** File operations through a parent's descriptor. Everything lives in a temp directory. */
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeAt } from './anchored-fs';

let dir: string;
let fd: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-anchored-'));
  mkdirSync(join(dir, 'in/sub'), { recursive: true });
  writeFileSync(join(dir, 'outside'), 'x');
  fd = openSync(join(dir, 'in'), 'r');
});
afterEach(() => {
  closeSync(fd);
  rmSync(dir, { recursive: true, force: true });
});
const itLinux = it.skipIf(process.platform !== 'linux');

itLinux.each(['', '.', '..', '../outside', 'sub/x'])('refuses %j, which is not the name of an entry', (name) => {
  expect(() => removeAt(fd, name)).toThrow('is not the name of an entry');
  expect(existsSync(join(dir, 'outside'))).toBe(true);
});

itLinux('removes a directory that holds a name that is not valid UTF-8', () => {
  writeFileSync(Buffer.concat([Buffer.from(`${dir}/in/sub/bad`), Buffer.from([0xff])]), 'x');
  removeAt(fd, 'sub');
  expect(readdirSync(join(dir, 'in'))).toEqual([]);
});

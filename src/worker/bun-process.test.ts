import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bunCommand, checkEnvFilesIgnored } from './bun-process';

it('puts the flag before the script, where Bun reads it', () => {
  expect(bunCommand('/x/main.ts', ['run', '--json'])).toEqual([process.execPath, '--no-env-file', '/x/main.ts', 'run', '--json']);
});

it('sees whether Bun reads a planted file, whatever BUN_OPTIONS says', async () => {
  const before = process.env.BUN_OPTIONS;
  process.env.BUN_OPTIONS = '--no-env-file';
  try {
    expect(await checkEnvFilesIgnored()).toBe('ignored');
    // What an older Bun that ignores the flag does.
    expect(await checkEnvFilesIgnored((script) => [process.execPath, script])).toBe('read');
  } finally {
    if (before === undefined) delete process.env.BUN_OPTIONS;
    else process.env.BUN_OPTIONS = before;
  }
});

it('says why it could not check', async () => {
  expect(await checkEnvFilesIgnored(() => ['/no/such/bun'])).toMatchObject({ error: expect.stringContaining('/no/such/bun') });
  expect(await checkEnvFilesIgnored(() => ['/bin/sh', '-c', 'echo broken >&2; exit 3'])).toEqual({ error: 'broken' });
});

it('no other module of the engine starts Bun by itself', () => {
  const src = join(import.meta.dir, '..');
  const others = [...new Bun.Glob('**/*.{ts,tsx}').scanSync(src)]
    .filter((file) => file !== 'worker/bun-process.ts' && !/\.test\.tsx?$/.test(file) && !file.startsWith('test-harness/'));
  expect(others).toContain('cli/main.ts');
  const starts = /execPath|argv0|process\.argv\[0\]|Bun\.argv\b|Bun\.which\(['"]bun|['"`]bunx?['"`]/;
  expect(others.filter((file) => starts.test(readFileSync(join(src, file), 'utf8')))).toEqual([]);
});

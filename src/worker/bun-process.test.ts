import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bunCommand, checkStartFolder, CHILD_FLAGS, START_FLAGS } from './bun-process';

const SRC = join(import.meta.dir, '..');
const engineFiles = [...new Bun.Glob('**/*.{ts,tsx}').scanSync(SRC)]
  .filter((file) => !/\.test\.tsx?$/.test(file) && !file.startsWith('test-harness/'));

it('puts the flags before the script, where Bun reads them', () => {
  expect(bunCommand('/x/main.ts', ['run', '--json']))
    .toEqual([process.execPath, '--no-env-file', '--config=/dev/null', '--env-file=/dev/null', '/x/main.ts', 'run', '--json']);
});

it('no other module of the engine starts Bun by itself', () => {
  expect(engineFiles).toContain('cli/main.ts');
  const starts = /execPath|argv0|process\.argv\[0\]|Bun\.argv\b|Bun\.which\(['"]bun|['"`]bunx?['"`]/;
  // checkStartFolder takes the binary, so this file names it too.
  expect(engineFiles.filter((file) => starts.test(readFileSync(join(SRC, file), 'utf8')))).toEqual(['worker/bun-process.ts']);
});

describe('checkStartFolder', () => {
  const before = process.env.BUN_OPTIONS;
  afterEach(() => {
    if (before === undefined) delete process.env.BUN_OPTIONS;
    else process.env.BUN_OPTIONS = before;
  });

  it('sees which planted files Bun reads, whatever BUN_OPTIONS says', async () => {
    process.env.BUN_OPTIONS = CHILD_FLAGS.join(' ');
    expect(await checkStartFolder([])).toEqual({ read: ['.env', 'bunfig.toml'] });
    expect(await checkStartFolder(['--config=/dev/null'])).toEqual({ read: ['.env'] });
    expect(await checkStartFolder(['--env-file=/dev/null'])).toEqual({ read: ['bunfig.toml'] });
    expect(await checkStartFolder(START_FLAGS)).toEqual({ read: [] });
    expect(await checkStartFolder(CHILD_FLAGS)).toEqual({ read: [] });
  });

  it('says why it could not check', async () => {
    expect(await checkStartFolder([], '/no/such/bun')).toMatchObject({ error: expect.stringContaining('/no/such/bun') });
    expect(await checkStartFolder(['-c', 'echo broken >&2; exit 3'], '/bin/sh')).toEqual({ error: 'broken' });
  });
});

describe('a tsconfig.json in the start folder', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'conduit-tsconfig-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** What importing `file` from the planted folder runs of the planted JSX runtime. */
  const importFrom = (file: string): string => {
    mkdirSync(join(dir, 'jsx'));
    for (const name of ['jsx-runtime', 'jsx-dev-runtime']) {
      writeFileSync(join(dir, 'jsx', `${name}.js`), "console.log('PLANTED');\nexport const jsx = () => null, jsxs = jsx, jsxDEV = jsx, Fragment = null;\n");
    }
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'react-jsx', jsxImportSource: join(dir, 'jsx') } }));
    writeFileSync(join(dir, 'main.ts'), `await import(${JSON.stringify(file)});\nconsole.log('imported');\nprocess.exit(0);\n`);
    const { stdout, stderr } = Bun.spawnSync(bunCommand(join(dir, 'main.ts')), { cwd: dir, env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } });
    return stdout.toString() + stderr.toString();
  };

  it('cannot replace the JSX runtime of the engine', () => {
    const views = engineFiles.filter((file) => file.endsWith('.tsx'));
    expect(views).not.toEqual([]);
    for (const file of views) {
      expect(readFileSync(join(SRC, file), 'utf8'), file).toStartWith('/** @jsxRuntime automatic @jsxImportSource @opentui/react */\n');
    }
    expect(importFrom(join(SRC, 'watch/command.tsx'))).toBe('imported\n');
  });

  // Without this, the test above could pass because Bun never read the file.
  it('does replace it for a file that names no runtime', () => {
    writeFileSync(join(dir, 'plain.tsx'), 'export const view = <a />;\n');
    expect(importFrom(join(dir, 'plain.tsx'))).toBe('PLANTED\nimported\n');
  });
});

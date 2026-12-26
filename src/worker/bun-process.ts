/**
 * How the engine starts another Bun process: a pooled worker, a child kernel, or
 * a helper that runs as a station login.
 *
 * Bun reads files from the folder a process starts in, and for the engine that
 * is often the project folder, where stations write:
 *   - `bunfig.toml` can name scripts to run before the engine's own. The engine
 *     has none, so it points Bun at an empty one.
 *   - `.env` files set variables, which deterministic stations then receive. A
 *     child inherits the engine's environment, a file that the operator passed
 *     with `--env-file` included, so it needs none. Older versions of Bun ignore
 *     `--no-env-file`; naming an empty file keeps them from the default ones.
 *   - `tsconfig.json` can replace the JSX runtime of every `.tsx` file, and no
 *     flag turns that off. So each `.tsx` file of the engine names its runtime
 *     itself.
 *
 * Flags must stand before the script: after it, Bun gives them to the script.
 * Every such process starts through here. bun-process.test.ts fails when another
 * module names the running Bun binary, and when a `.tsx` file names no runtime.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The flags of the documented start command. An operator can add `--env-file=<file>`. */
export const START_FLAGS: readonly string[] = ['--no-env-file', '--config=/dev/null'];

/** The flags of every Bun process the engine starts itself. */
export const CHILD_FLAGS: readonly string[] = [...START_FLAGS, '--env-file=/dev/null'];

/** The command that runs `script` with the Bun binary this process runs on. */
export function bunCommand(script: string, args: readonly string[] = []): string[] {
  return [process.execPath, ...CHILD_FLAGS, script, ...args];
}

/** The files Bun read from the folder it started in, or why that is not known. */
export type StartFolderCheck = { read: string[] } | { error: string };

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_SCRIPT = `
const read = [];
if (process.env.CONDUIT_START_CHECK !== undefined) read.push('.env');
if (globalThis.conduitStartCheck !== undefined) read.push('bunfig.toml');
process.stdout.write(JSON.stringify(read));
`;

/**
 * Which files the running Bun reads from its start folder although `flags` tell
 * it not to: some older versions take a flag and ignore it. This starts Bun in a
 * temporary folder with planted files, rather than trusting a version list.
 */
export async function checkStartFolder(flags: readonly string[], bun = process.execPath): Promise<StartFolderCheck> {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'conduit-start-check-'));
    writeFileSync(join(dir, '.env'), 'CONDUIT_START_CHECK=read\n');
    writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./preload.js"]\n');
    writeFileSync(join(dir, 'preload.js'), 'globalThis.conduitStartCheck = true;\n');
    writeFileSync(join(dir, 'check.js'), PROBE_SCRIPT);
    const proc = Bun.spawn([bun, ...flags, join(dir, 'check.js')], {
      // Nothing from the engine's environment: BUN_OPTIONS could hide the answer.
      cwd: dir, env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL',
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) return { error: err.trim().split('\n').at(-1) || `exit ${code}` };
    return { read: JSON.parse(out) as string[] };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

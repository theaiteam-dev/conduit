/**
 * How the engine starts another Bun process: a pooled worker, a child kernel, or
 * a helper that runs as a station login.
 *
 * Bun reads `.env`, `.env.local` and their `NODE_ENV` variants from the folder a
 * process starts in, and those files are not the operator's configuration for
 * Conduit. A child inherits the engine's environment, so it needs no file, one
 * that the operator passed with `--env-file` included. A Bun flag must stand
 * before the script: after it, Bun gives the flag to the script.
 *
 * Every such process starts through here. bun-process.test.ts fails when another
 * module names the running Bun binary.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Keeps Bun from reading env files by itself. An explicit `--env-file` still works. */
export const NO_ENV_FILE = '--no-env-file';

/** The command that runs `script` with the Bun binary this process runs on. */
export function bunCommand(script: string, args: readonly string[] = []): string[] {
  return [process.execPath, NO_ENV_FILE, script, ...args];
}

export type EnvFileCheck = 'ignored' | 'read' | { error: string };

const PROBE_TIMEOUT_MS = 10_000;

/**
 * Whether the running Bun leaves env files alone when it is told to. Some older
 * versions take the flag and read the files anyway. This starts Bun in a
 * temporary folder with a planted file, rather than trusting a version list.
 */
export async function checkEnvFilesIgnored(command: (script: string) => string[] = bunCommand): Promise<EnvFileCheck> {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'conduit-env-check-'));
    writeFileSync(join(dir, '.env'), 'CONDUIT_ENV_CHECK=read\n');
    writeFileSync(join(dir, 'check.ts'), "process.stdout.write(process.env.CONDUIT_ENV_CHECK ?? 'ignored');\n");
    const proc = Bun.spawn(command(join(dir, 'check.ts')), {
      // Nothing from the engine's environment: BUN_OPTIONS could hide the answer.
      cwd: dir, env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL',
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code === 0 && (out === 'ignored' || out === 'read')) return out;
    return { error: err.trim().split('\n').at(-1) || `exit ${code}` };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The CLI side of the JSON run objects (issue #216, docs/run-json.md):
 *
 *   conduit run status --json, conduit run usage, conduit run export
 *     read the databases through a read-only connection, and nothing else:
 *     they need no engine configuration.
 *   conduit run ... --json, conduit resume ... --json
 *     drive the run as usual and then print its status (`driveWithJson`).
 *
 * With JSON output, stdout holds one object and a newline. Everything else the
 * command prints goes to stderr.
 */
import { DatabaseNotFoundError } from '../persistence/read-only';
import { SchemaMismatchError, withReadOnlyConduitDB, type ConduitDB } from '../persistence/db';
import { validateRunId } from '../run/run-id';
import {
  buildErrorJson,
  buildRunExport,
  buildRunStatus,
  buildRunUsage,
  formatRunUsage,
  resolveKeyedRunId,
  type JsonErrorCode,
} from '../run/run-json';
import { defaultIsPidAlive } from '../run/run-lock';
import { databasePaths } from './db-paths';

interface JsonIO {
  out(line: string): void;
  err(line: string): void;
}

/** A failure with the code its JSON error carries. */
export class CliError extends Error {
  constructor(readonly code: JsonErrorCode, message: string) {
    super(message);
    this.name = 'CliError';
  }
}

/** The code of an error that no command classified itself. */
export function jsonErrorCode(err: unknown): JsonErrorCode {
  if (err instanceof CliError) return err.code;
  if (err instanceof SchemaMismatchError) return 'schema_mismatch';
  if (err instanceof DatabaseNotFoundError) return 'database_not_found';
  return 'engine_error';
}

export function errorJsonLine(err: unknown): string {
  return JSON.stringify(buildErrorJson(jsonErrorCode(err), err instanceof Error ? err.message : String(err)));
}

// ---------------------------------------------------------------------------
// Which command is this
// ---------------------------------------------------------------------------

/** Flags of run, resume and their subcommands that take the next argument as their value. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--run', '--run-id', '--flow', '--run-key', '--input', '--input-inline', '--pass-event',
  '--budget-tokens', '--budget-cost-usd', '--budget-wall-clock-seconds', '--concurrency', '--project-root', '--set',
]);

/** The ones whose value can be any text, so `--input-inline --json` passes the input "--json". */
const TEXT_FLAGS: ReadonlySet<string> = new Set(['--input-inline', '--run-key', '--pass-event', '--set']);

/**
 * Is `flag` given as a flag, not as another flag's value? In `--run --json` it
 * is, and the run id is what is missing.
 */
export function hasFlag(argv: readonly string[], flag: string): boolean {
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === flag) return true;
    if (TEXT_FLAGS.has(argv[i]!) || (VALUE_FLAGS.has(argv[i]!) && argv[i + 1] !== flag)) i++;
  }
  return false;
}

export type RunReadCommand = 'status' | 'usage' | 'export';

/** The read command `argv` names, or null. `run status` is one only with --json: its text form is unchanged. */
export function runReadCommand(argv: readonly string[]): RunReadCommand | null {
  if (argv[0] !== 'run') return null;
  if (argv[1] === 'usage' || argv[1] === 'export') return argv[1];
  return argv[1] === 'status' && hasFlag(argv, '--json') ? 'status' : null;
}

/** Does this command promise JSON on stdout, errors included? */
export function wantsJson(argv: readonly string[]): boolean {
  if (argv[0] === 'run' && argv[1] === 'export') return true;
  if (argv[0] === 'run' && argv[1] === 'delete') return false;
  if (argv[0] === 'backup') return argv.includes('--json');
  return (argv[0] === 'run' || argv[0] === 'resume' || argv[0] === 'runs') && hasFlag(argv, '--json');
}

// ---------------------------------------------------------------------------
// Naming a run: --run <id>, or --flow <flow id> --run-key <part>...
// ---------------------------------------------------------------------------

export type RunSelector = { runId: string } | { flowId: string; runKey: string[] };

const SELECTOR_USAGE = '(--run <id> | --flow <flow id> --run-key <part> [--run-key <part> ...])';

/**
 * Parse the arguments after `run <sub>`. Throws a `CliError` for an unknown
 * argument, for both forms at once and for neither.
 */
export function parseRunSelector(sub: string, args: readonly string[], switches: readonly string[]): RunSelector {
  const usage = (problem: string): CliError =>
    new CliError(
      'usage',
      `${problem}. usage: conduit run ${sub} ${SELECTOR_USAGE}${switches.map((s) => ` [${s}]`).join('')}`,
    );
  let runId: string | undefined;
  let flowId: string | undefined;
  const runKey: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (switches.includes(arg)) continue;
    if (arg !== '--run' && arg !== '--run-id' && arg !== '--flow' && arg !== '--run-key') {
      throw usage(`unknown argument ${JSON.stringify(arg)}`);
    }
    const value = args[++i];
    if (value === undefined || (!TEXT_FLAGS.has(arg) && switches.includes(value))) throw usage(`${arg} needs a value`);
    if (arg === '--run-key') runKey.push(value);
    else if (arg === '--flow') flowId = value;
    else runId = value;
  }
  const keyed = flowId !== undefined || runKey.length > 0;
  if (runId !== undefined && keyed) throw usage('--run cannot be combined with --flow and --run-key');
  if (runId !== undefined) {
    try {
      return { runId: validateRunId(runId) };
    } catch {
      throw new CliError(
        'invalid_run_id',
        `invalid run-id ${JSON.stringify(runId)}: run-id must match [A-Za-z0-9_-]{1..128}`,
      );
    }
  }
  if (!keyed) throw usage('no run named');
  if (flowId === undefined || runKey.length === 0) throw usage('--flow and --run-key go together');
  return { flowId, runKey };
}

export function selectRunId(db: ConduitDB, selector: RunSelector): string {
  return 'runId' in selector ? selector.runId : resolveKeyedRunId(db, selector.flowId, selector.runKey);
}

// ---------------------------------------------------------------------------
// The read commands
// ---------------------------------------------------------------------------

const SWITCHES: Record<RunReadCommand, readonly string[]> = {
  status: ['--json'],
  usage: ['--json'],
  export: ['--harness-events', '--json'],
};

/**
 * `conduit run status --json`, `conduit run usage [--json]` and
 * `conduit run export [--harness-events]`. Exits 0 when the run was found and
 * 1 otherwise, as the text `run status` does. An unknown run is a state to
 * `status` and an error to the other two.
 */
export function cmdRunRead(sub: RunReadCommand, argv: readonly string[], deps: { io: JsonIO; now: () => number }): number {
  const json = wantsJson(argv);
  try {
    const selector = parseRunSelector(sub, argv.slice(2), SWITCHES[sub]);
    const { lines, found } = withReadOnlyConduitDB(databasePaths(), (db) => {
      const runId = selectRunId(db, selector);
      if (sub === 'status') {
        const status = buildRunStatus(db, runId, deps.now());
        return { lines: [JSON.stringify(status)], found: status.state !== 'not_found' };
      }
      if (db.getRun(runId) === null) throw new CliError('run_not_found', `run ${runId} is not in the state database`);
      if (sub === 'export') {
        const opts = { harnessEvents: argv.includes('--harness-events') };
        return { lines: [JSON.stringify(buildRunExport(db, runId, deps.now(), opts))], found: true };
      }
      const usage = buildRunUsage(db, runId);
      return { lines: json ? [JSON.stringify(usage)] : formatRunUsage(usage), found: true };
    });
    for (const line of lines) deps.io.out(line);
    return found ? 0 : 1;
  } catch (err) {
    if (json) deps.io.out(errorJsonLine(err));
    else deps.io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// run --json and resume --json
// ---------------------------------------------------------------------------

/**
 * What `conduit run` and `conduit resume` tell `driveWithJson` about how they
 * ended. A command that drove the run, or found it already there, names it
 * with `ran`. One that refused to start says why with `fail`.
 */
export interface DriveReport {
  fail(code: JsonErrorCode, message: string): void;
  ran(runId: string): void;
}

interface DriveDeps {
  io: JsonIO;
  now: () => number;
  db: ConduitDB;
  report?: DriveReport;
}

/**
 * Run a driving command with all its own output on stderr, then print one
 * object on stdout: the run's status, or the error that kept it from running.
 * The exit code is the command's own.
 */
export async function driveWithJson<D extends DriveDeps>(deps: D, drive: (deps: D) => Promise<number>): Promise<number> {
  let runId: string | undefined;
  const failures: Array<{ code: JsonErrorCode; message: string }> = [];
  const report: DriveReport = {
    fail: (code, message) => failures.push({ code, message: message.replace(/^error: /, '') }),
    ran: (id) => {
      runId = id;
    },
  };
  const err = deps.io.err.bind(deps.io);
  try {
    const exitCode = await drive({ ...deps, io: { out: err, err }, report });
    if (failures.length > 0) {
      deps.io.out(errorJsonLine(new CliError(failures[0]!.code, failures.map((f) => f.message).join('\n'))));
    } else if (runId === undefined) {
      deps.io.out(errorJsonLine(new CliError('engine_error', `the command exited with code ${exitCode}`)));
    } else {
      // This process has stopped driving the run, even if it could not release the lease.
      const isPidAlive = (pid: number): boolean => pid !== process.pid && defaultIsPidAlive(pid);
      deps.io.out(JSON.stringify(buildRunStatus(deps.db, runId, deps.now(), { isPidAlive })));
    }
    return exitCode;
  } catch (error) {
    deps.io.out(errorJsonLine(error));
    // The entry point prints this line for a text command that threw.
    err(`fatal: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

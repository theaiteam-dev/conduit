/**
 * `conduit runs prune <flow.yaml> [--dry-run] [--json]` (issue #222): one pass
 * of the flow's `retention` rules over its run folders. The listener starts the
 * same command once a day (src/ingress/daily-retention.ts).
 *
 * A dry run opens the databases read-only and takes no lock. It does run
 * `confirm`, since that decides what a real pass would remove.
 *
 * Exits 0 when the pass ran, whatever it removed, and 1 when it could not.
 */
import { resolve } from 'node:path';
import { loadFlow } from '../flow/load';
import type { PruneOutcome } from '../ingress/daily-retention';
import { redriveCapFromEnv } from '../ingress/redrive-cap';
import { openReadOnlyConduitDB, type ConduitDB } from '../persistence/db';
import { pruneRunFolders, releasePruneLock, takePruneLock, type PruneResult } from '../run/retention';
import { cgroupIdentity } from '../run/run-lock';
import { buildRunsPrune, RUNS_PRUNE_SCHEMA } from '../run/run-json';
import { findContainment, resolveContainment } from '../worker/cgroup-containment';
import { databasePaths } from './db-paths';
import { CliError, errorJsonLine } from './run-json-commands';

const USAGE = 'usage: conduit runs prune <flow.yaml> [--dry-run] [--json]';

interface RunsDeps {
  db: ConduitDB;
  now: () => number;
  io: { out(line: string): void; err(line: string): void };
}

export function isPruneDryRun(argv: readonly string[]): boolean {
  return argv[0] === 'runs' && argv.includes('--dry-run');
}

/** This command deletes files, so an argument it does not know stops it. */
function parseArgs(argv: readonly string[]): { flowPath: string; dryRun: boolean; json: boolean } {
  if (argv[1] !== 'prune') throw new CliError('usage', `unknown runs subcommand: ${argv[1] ?? '(none)'}. ${USAGE}`);
  let flowPath: string | undefined;
  const flags = new Set<string>();
  for (const arg of argv.slice(2)) {
    if (arg === '--dry-run' || arg === '--json') flags.add(arg);
    else if (arg.startsWith('-') || flowPath !== undefined) throw new CliError('usage', `unknown argument ${JSON.stringify(arg)}. ${USAGE}`);
    else flowPath = resolve(arg);
  }
  if (flowPath === undefined) throw new CliError('usage', USAGE);
  return { flowPath, dryRun: flags.has('--dry-run'), json: flags.has('--json') };
}

async function prune(flowPath: string, dryRun: boolean, deps: RunsDeps, signal: AbortSignal): Promise<PruneResult> {
  const loaded = loadFlow(flowPath, { settings: { mode: 'declared' } });
  if (!loaded.ok) {
    throw new CliError('invalid_flow', loaded.errors.map((e) => `validation error [${e.code}]: ${e.message}`).join('\n'));
  }
  const { flow } = loaded;
  if (flow.retention === undefined) {
    throw new CliError('usage', `${flowPath} has no retention block, so nothing is ever removed`);
  }
  const db = dryRun ? openReadOnlyConduitDB(databasePaths()) : deps.db;
  try {
    if (!dryRun) {
      const holder = takePruneLock(db, flowPath, deps.now());
      if (holder !== null) throw new CliError('run_locked', `process ${holder} is already pruning the runs of ${flowPath}`);
    }
    try {
      // Detection kills what a dead engine left running, so a dry run only looks for the cgroup.
      const cgroup = cgroupIdentity(dryRun ? findContainment() : await resolveContainment());
      return await pruneRunFolders({ db, now: deps.now, redriveCap: redriveCapFromEnv(deps.io.err), cgroup, signal }, flow, flowPath, dryRun);
    } finally {
      if (!dryRun) releasePruneLock(db, flowPath);
    }
  } finally {
    if (dryRun) db.close();
  }
}

function size(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

export function formatPrune(result: PruneResult): string[] {
  const { dryRun, removed, kept, unknownFolders } = result;
  const lines = removed.map(({ runId, kind, report }) =>
    `${dryRun ? 'would remove' : 'removed'} ${runId} (${kind}): ${report.removedFiles} file(s), ${size(report.freedBytes)}` +
      (report.keptFiles > 0 ? `, ${report.keptFiles} kept` : ''));
  lines.push(...kept.map(({ runId, reason, detail, pastLimit }) => `keep ${runId}${pastLimit ? ' (past its limit)' : ''}: ${reason}: ${detail}`));
  lines.push(...unknownFolders.map((name) => `unknown folder ${name}: no run is recorded with this id, so it is left alone`));
  const freed = removed.reduce((n, r) => n + r.report.freedBytes, 0);
  lines.push(`${dryRun ? 'would clean' : 'cleaned'} ${removed.length} run(s) and ${dryRun ? 'free' : 'freed'} ${size(freed)}; kept ${kept.length} run(s)`);
  if (result.sizeAfter !== null) lines.push(`run folders: ${size(result.sizeBefore!)} before, ${size(result.sizeAfter)} after, limit ${size(result.maxSizeBytes!)}`);
  return lines;
}

export async function cmdRuns(argv: readonly string[], deps: RunsDeps): Promise<number> {
  const json = argv.includes('--json');
  // The folder being removed is finished. `confirm` is killed, since nothing else would end it.
  const stopping = new AbortController();
  const stop = (): void => stopping.abort(new Error('stopped by a signal'));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    const { flowPath, dryRun } = parseArgs(argv);
    const result = await prune(flowPath, dryRun, deps, stopping.signal);
    for (const line of formatPrune(result)) (json ? deps.io.err : deps.io.out)(line);
    if (result.alert !== null) deps.io.err(`warning: ${result.alert}`);
    if (json) deps.io.out(JSON.stringify(buildRunsPrune(result, flowPath)));
    return 0;
  } catch (err) {
    if (json) deps.io.out(errorJsonLine(err));
    deps.io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

/** Read what `conduit runs prune --json` printed, for the listener that started it. */
export function readPruneOutcome(stdout: string, exitCode: number): PruneOutcome {
  try {
    const report = JSON.parse(stdout) as { schema?: string; alert?: string | null; code?: string; message?: string };
    if (exitCode === 0 && report.schema === RUNS_PRUNE_SCHEMA) return { alert: report.alert ?? null };
    if (report.code === 'run_locked') return { busy: true };
    if (report.message !== undefined) return { error: report.message };
  } catch { /* It ended before it printed its object. */ }
  return { error: `conduit runs prune exited with ${exitCode} and printed no ${RUNS_PRUNE_SCHEMA} result` };
}

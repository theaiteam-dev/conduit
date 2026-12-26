/**
 * A harness station's `worker.fallback` (issue #234): which failures it may
 * cover, how many attempts of this visit failed, and the write that puts the
 * file in place of the station's output. The executor decides when.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { StoredJournalSpan } from '../persistence/db';
import type { CardStopCause, CardStopCode } from '../run/stop-cause';
import { HARNESS_BAD_RESULT_CODE, HARNESS_INVALID_STRUCTURED_OUTPUT_CODE } from '../worker/harness-failure';
import { isContainedIn, resolveOwnedPath } from '../worker/integrity';
import type { RunAsSpec } from '../worker/run-as';
import { publishOutputFile } from '../worker/structured-output-file';
import { canonicalOwnedPaths } from './harness-overlap';

/**
 * The stop causes a fallback may cover: the agent ran and failed, or its output
 * is not usable. Every other cause, and any cause added later, gets none until
 * someone adds it here. A safety stop, a limit and a station that cannot start
 * as configured must never be on this list.
 */
const FALLBACK_CAUSES: ReadonlySet<CardStopCode> = new Set<CardStopCode>(['timeout', 'nonzero_exit', 'output_missing', 'output_invalid']);

/**
 * `invoke_failed` is every other error an adapter throws, setup errors
 * included, so it counts only with a code that says the agent ran and gave a
 * bad result.
 */
const FALLBACK_ADAPTER_CODES: ReadonlySet<string> = new Set([HARNESS_BAD_RESULT_CODE, HARNESS_INVALID_STRUCTURED_OUTPUT_CODE]);

export function fallbackCovers(cause: CardStopCause): boolean {
  if (cause.code === 'invoke_failed') return cause.detail.adapter_code !== null && FALLBACK_ADAPTER_CODES.has(cause.detail.adapter_code);
  return FALLBACK_CAUSES.has(cause.code);
}

/** The failed attempts of one visit to a station. */
export interface VisitFailures {
  /** Attempts that failed with a cause the fallback covers. */
  count: number;
  /** One failed in another way. The station then ends as it would without a fallback. */
  blocked: boolean;
  /** The last covered failure. */
  last: CardStopCause | null;
}

export function addFailure(failures: VisitFailures, cause: CardStopCause): void {
  if (!fallbackCovers(cause)) failures.blocked = true;
  else {
    failures.count++;
    failures.last = cause;
  }
}

/**
 * The failures already journaled for this visit, so that a wait for a rate
 * limit or a restart of the engine does not start the count again. A visit is
 * one value of the card's `attempt`, which every rework raises. Spans with
 * another binding stamp are left out: the station has been changed since, and
 * the changed one gets its full number of attempts.
 */
export function visitFailures(spans: readonly StoredJournalSpan[], station: string, visit: number, bindingStamp: string): VisitFailures {
  const failures: VisitFailures = { count: 0, blocked: false, last: null };
  for (const span of spans) {
    if (span.name !== `${station}.harness` || span.attributes['visit'] !== visit || span.bindingStamp !== bindingStamp) continue;
    if (span.attributes['outcome'] === 'harness-rate-limited' || span.attributes['outcome'] === 'success') continue;
    const cause = span.attributes['cause'] as CardStopCause | undefined;
    if (cause === undefined) failures.blocked = true;
    else addFailure(failures, cause);
  }
  return failures;
}

/**
 * The real path the fallback is written to: symlinks in the folder resolved,
 * the file itself not, because the write replaces a link instead of following
 * it. Null when that is not inside the card's owned paths, where the agent
 * could not have written it either.
 */
export function fallbackDestination(projectRoot: string, path: string, ownedPaths: readonly string[]): string | null {
  const destination = join(resolveOwnedPath(dirname(path)), basename(path));
  return canonicalOwnedPaths(projectRoot, ownedPaths).some((owned) => isContainedIn(destination, owned)) ? destination : null;
}

/** Put `bytes` at `destination` by a temp file and a rename, replacing whatever file or link is there. */
export function writeFallback(projectRoot: string, destination: string, bytes: Buffer, runAs: RunAsSpec | undefined): void {
  const root = realpathSync(projectRoot);
  if (process.platform === 'linux') {
    // 0664 is what a run_as child's own files get: the engine must be able to replace them later.
    const mode = runAs !== undefined ? 0o664 : 0o666 & ~process.umask();
    publishOutputFile(root, statSync(root, { bigint: true }), destination, bytes, () => {}, runAs, mode);
    return;
  }
  // Without /proc/self/fd there is no run_as either, so a plain temp file and rename will do.
  mkdirSync(dirname(destination), { recursive: true });
  const temp = join(dirname(destination), `.fallback-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, bytes, { flag: 'wx' });
    renameSync(temp, destination);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

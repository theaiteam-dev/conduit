/**
 * The setting values a run started with (issue #220, SPEC §4 "Run settings").
 *
 * `run_settings` in the state DB has one row per pass, written in the
 * transaction that seeds the pass. A resume and every report read the row of
 * the newest pass, so a changed flag, environment, manifest or default cannot
 * change a run that has started. The values are stored and printed as plain
 * text: settings are not for secrets.
 */
import type { Database } from 'bun:sqlite';
import { withBusyRetry } from '../persistence/busy-retry';
import type { ConduitDB } from '../persistence/db';
import type { ResolvedSetting } from '../types/kernel';
import { nextPassNumber } from './run-passes';

/**
 * The saved values of the run's newest pass, or null when none were saved (the
 * run predates settings). A row that cannot be read is an error, not a missing
 * one: treating it as missing would resume or report the run with other values.
 */
export function readRunSettings(stateDb: Database, runId: string): ResolvedSetting[] | null {
  const row = stateDb
    .query('SELECT settings_json FROM run_settings WHERE run_id = ? ORDER BY pass DESC LIMIT 1')
    .get(runId) as { settings_json: string } | null;
  if (row === null) return null;
  const values = parseJson(row.settings_json);
  if (!Array.isArray(values)) throw new Error(`corrupt run_settings row for run '${runId}': settings_json is not a JSON list`);
  return values as ResolvedSetting[];
}

/** The parsed text, or undefined when it is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Save a pass's values. A flow without settings saves an empty list, so an older pass's values are not read for it. */
export function saveRunSettings(stateDb: Database, runId: string, pass: number, settings: readonly ResolvedSetting[]): void {
  stateDb
    .query('INSERT OR REPLACE INTO run_settings (run_id, pass, settings_json) VALUES (?, ?, ?)')
    .run(runId, pass, JSON.stringify(settings));
}

/**
 * Add values a resume resolved because the run had none saved for them: the
 * flow file gained a setting, or the run predates settings. Saved values stay
 * as they are, one for a setting the flow no longer declares included. Call it
 * while holding the run lease.
 */
export function addRunSettings(db: ConduitDB, runId: string, resolved: readonly ResolvedSetting[]): void {
  const saved = readRunSettings(db.getStateDb(), runId) ?? [];
  const names = new Set(saved.map(s => s.name));
  const added = resolved.filter(s => !names.has(s.name));
  if (added.length === 0) return;
  // The default run's entry card is outside the pass naming scheme, which makes its next pass 1.
  const pass = Math.max(1, nextPassNumber(db, runId) - 1);
  withBusyRetry(() => saveRunSettings(db.getStateDb(), runId, pass, [...saved, ...added]));
}

/** Set by the listener for a `conduit run` or `resume` it starts: the engine manifest's values for the flow, as JSON. */
export const MANIFEST_SETTINGS_ENV = 'CONDUIT_MANIFEST_SETTINGS';

/** Read and remove the listener's values. A station or a subflow child must not inherit them. */
export function takeManifestSettings(env: Record<string, string | undefined> = process.env): Record<string, unknown> {
  const raw = env[MANIFEST_SETTINGS_ENV];
  delete env[MANIFEST_SETTINGS_ENV];
  if (raw === undefined || raw === '') return {};
  const values = parseJson(raw);
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error(`Invalid ${MANIFEST_SETTINGS_ENV}: it must be a JSON mapping`);
  }
  return values as Record<string, unknown>;
}

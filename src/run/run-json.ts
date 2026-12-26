/**
 * The versioned JSON objects a program reads a run through (issue #216):
 * `conduit.run-status/v1`, `conduit.run-usage/v1`, `conduit.run-export/v1`,
 * `conduit.runs-prune/v1` and `conduit.error/v1`. docs/run-json.md documents every field.
 *
 * This is the only module that builds them, so `conduit run --json` and
 * `conduit run status --json` cannot differ. The field names and types are a
 * published contract. Adding a field keeps the version. Renaming or removing
 * one, or changing what it means, needs a new version. run-json.test.ts pins
 * the exact key set of each object.
 *
 * Every function here only reads, and works on the kernel's own connection
 * and on the read-only one from `withReadOnlyConduitDB`.
 */
import { DEFAULT_RUN_ID, type ConduitDB, type StoredCardLogEntry, type StoredHarnessEvent, type StoredJournalSpan } from '../persistence/db';
import { deriveKeyedIngressRunId } from '../ingress/run-id';
import { readFlowBudgetView } from './budget-usage';
import { getRunCleanup, isRunCleaned } from './run-cleanup';
import type { PruneResult } from './retention';
import { readRunSettings } from './run-settings';
import type { ResolvedSetting } from '../types/kernel';
import { hostLockWaits } from './host-lock-waits';
import { isLeaseHolderAlive, peekRunLeaseHolder, type LeaseLiveness } from './run-lock';
import { checkRunAppendable, leafRows, nextPassNumber, runBudgetTokens, type RunNotAppendableState } from './run-passes';
import { addCost, costSpanOf, isModelCall, spanCost } from './run-cost';
import { formatReleaseAt, getRunState, getRunStopCause, type RunStateResult } from './run-state';
import { isDeepStrictEqual } from 'node:util';
import { parseStopCause, type CardStopCause, type RunStopCause } from './stop-cause';

export const RUN_STATUS_SCHEMA = 'conduit.run-status/v1';
export const RUN_USAGE_SCHEMA = 'conduit.run-usage/v1';
export const RUN_EXPORT_SCHEMA = 'conduit.run-export/v1';
export const RUNS_PRUNE_SCHEMA = 'conduit.runs-prune/v1';
export const ERROR_SCHEMA = 'conduit.error/v1';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type JsonErrorCode =
  | 'usage'
  | 'invalid_run_id'
  | 'run_not_found'
  | 'database_not_found'
  | 'schema_mismatch'
  | 'invalid_flow'
  | 'preflight_failed'
  | 'run_locked'
  | 'pass_refused'
  | 'engine_error';

export interface ErrorJson {
  schema: typeof ERROR_SCHEMA;
  code: JsonErrorCode;
  message: string;
}

export function buildErrorJson(code: JsonErrorCode, message: string): ErrorJson {
  return { schema: ERROR_SCHEMA, code, message };
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** A card that reached scrap or is held, and why. */
export interface StoppedCardJson {
  card_id: string;
  lane: string;
  status: string;
  /** The station it was at when it stopped. */
  station: string;
  attempt: number;
  reason: string | null;
  /** Why, as a code (issue #217). Null when it was not recorded. */
  cause: CardStopCause | null;
}

/** A station whose fallback file became its output (issue #234). */
export interface FallbackJson {
  card_id: string;
  station: string;
  attempt: number;
  /** Why the last failed attempt failed. `detail.attempts` is how many failed. */
  cause: CardStopCause;
}

export interface HostLockWaitJson {
  card_id: string;
  station: string;
  lock: string;
  since: string;
}

export interface RunPassesJson {
  last: number;
  can_append: boolean;
  blocked_by: RunNotAppendableState | 'recovery_stopped' | 'default_run' | null;
  detail: string | null;
}

export interface RunIngressJson {
  flow_id: string | null;
  run_key: string[] | null;
  max_passes: number | null;
  pending_event_id: string | null;
  events: { accepted: number; failed: number; spawned: number };
}

export interface RunStatusJson {
  schema: typeof RUN_STATUS_SCHEMA;
  run_id: string;
  flow_path: string | null;
  state: RunStateResult['status'];
  outcome: 'complete' | 'halted' | 'parked' | null;
  created_at: string | null;
  driven: boolean;
  /** When the flow's retention rules began to remove the run's files (issue #222). From then on it cannot be resumed. */
  files_removal_started_at: string | null;
  /** When they were gone. Null while some that should go may be left. */
  files_removed_at: string | null;
  release_at: string | null;
  /** Why the run stopped. Null for a run that completed or that a live process drives. */
  cause: RunStopCause | null;
  cards: { total: number; done: number; scrapped: number; held: number; unfinished: number };
  stopped_cards: StoppedCardJson[];
  /** Every fallback the run used, in the order they were used. A run can be complete and have some. */
  fallbacks: FallbackJson[];
  /** Cards that wait for a host lock now (issue #230). Empty unless a live process drives the run. */
  host_lock_waits: HostLockWaitJson[];
  passes: RunPassesJson;
  /** The setting values of the newest pass (issue #220). Empty when none were saved. */
  settings: ResolvedSetting[];
  ingress: RunIngressJson | null;
}

interface CardRow {
  id: string;
  parent_id: string | null;
  lane: string;
  status: string;
  attempt: number;
  rework_count: number;
  stop_cause_json: string | null;
}

function cardRows(db: ConduitDB, runId: string): CardRow[] {
  return db
    .getStateDb()
    .prepare('SELECT id, parent_id, lane, status, attempt, rework_count, stop_cause_json FROM cards WHERE run_id = $r ORDER BY id')
    .all({ $r: runId }) as CardRow[];
}

/**
 * Where a card stopped and why. The lane of a scrapped or held card is just
 * 'scrap' or 'hold': the station it was working and the reason come from its
 * last 'terminal' card_log entry. A move with no recorded reason has no such
 * entry, and then the move itself names the station. A card with neither is
 * still in a station's lane, so the lane is the station. The cause is the
 * card's own, not the log's: a card that is held and then scrapped in one
 * attempt keeps its first 'terminal' entry. When the entry does not carry the
 * card's cause, the reason is the cause's message, so that both describe the
 * same stop.
 */
export function describeStoppedCard(
  db: ConduitDB,
  runId: string,
  card: Pick<CardRow, 'id' | 'lane' | 'status' | 'attempt' | 'stop_cause_json'>,
): StoppedCardJson {
  const log = db.getCardLogForRun(runId, card.id);
  const last = log.findLast((entry) => entry.kind === 'terminal');
  const move = log.findLast((entry) => entry.kind === 'entered_lane' && entry.destLane === card.lane && entry.sourceLane !== card.lane);
  const cause = parseStopCause<CardStopCause>(card.stop_cause_json);
  const logged = last?.kind === 'terminal' ? last.cause : null;
  return {
    card_id: card.id,
    lane: card.lane,
    status: card.status,
    station: last?.station ?? (card.lane === 'scrap' || card.lane === 'hold' ? move?.station : undefined) ?? card.lane,
    attempt: card.attempt,
    reason: cause !== null && !isDeepStrictEqual(logged, cause) ? cause.message : (last?.reason ?? null),
    cause,
  };
}

export function runFallbacks(db: ConduitDB, runId: string): FallbackJson[] {
  return db.getCardLogForRun(runId).flatMap((entry) =>
    entry.kind === 'fallback' ? [{ card_id: entry.cardId, station: entry.station, attempt: entry.attempt, cause: entry.cause }] : []);
}

/** One line per fallback, for `run status` and the end of a run. */
export function formatFallback({ card_id, station, cause }: FallbackJson): string {
  const attempts = cause.detail.attempts ?? 0;
  return `fallback: card ${card_id} at '${station}' used its fallback output after ${attempts} failed attempt${attempts === 1 ? '' : 's'} (${cause.code}: ${cause.message})`;
}

/**
 * The one count a card belongs to. The lane decides before the status, because
 * a gate can reject a card to scrap with status 'complete'. A card resting in
 * a custom terminal lane is 'unfinished', as it is for `checkRunAppendable`
 * and for the run's outcome, which only the done lane completes.
 */
function cardCount(card: CardRow): 'done' | 'scrapped' | 'held' | 'unfinished' {
  if (card.lane === 'hold' || card.status === 'held') return 'held';
  if (card.lane === 'scrap' || card.status === 'scrapped') return 'scrapped';
  return card.lane === 'done' ? 'done' : 'unfinished';
}

function buildPasses(db: ConduitDB, runId: string, driven: boolean, now: number): RunPassesJson {
  const last = nextPassNumber(db, runId) - 1;
  const blocked = (blocked_by: RunPassesJson['blocked_by'], detail: string): RunPassesJson => ({
    last,
    can_append: false,
    blocked_by,
    detail,
  });
  if (driven) return blocked('running', 'a live process is driving the run');
  const appendable = checkRunAppendable(db, runId, now);
  if (!appendable.ok) return blocked(appendable.state, appendable.detail);
  // `conduit run --append-pass` refuses these two on its own.
  if (runId === DEFAULT_RUN_ID) return blocked('default_run', 'the default run cannot take passes; use --run-id');
  // The stop protects work a resume would continue. A cleaned run has none left, and a pass starts afresh.
  if (!isRunCleaned(db, runId) && db.getStateDb().query('SELECT 1 FROM runs WHERE run_id = ? AND resume_stopped = 1').get(runId)) {
    return blocked('recovery_stopped', 'automatic recovery stopped; review the run before resuming manually');
  }
  return { last, can_append: true, blocked_by: null, detail: null };
}

function buildIngress(db: ConduitDB, runId: string): RunIngressJson | null {
  const keyed = db.getKeyedRun(runId);
  // flow_path and run_id are written together, and the index on run_id covers
  // only rows with a flow_path.
  const rows = db
    .getStateDb()
    .prepare(
      `SELECT spawn_state, flow_id, COUNT(*) AS n FROM ingress_events
       WHERE run_id = $r AND flow_path IS NOT NULL GROUP BY spawn_state, flow_id ORDER BY flow_id`,
    )
    .all({ $r: runId }) as Array<{ spawn_state: string; flow_id: string | null; n: number }>;
  if (keyed === null && rows.length === 0) return null;
  const count = (state: string): number => rows.reduce((n, r) => (r.spawn_state === state ? n + r.n : n), 0);
  return {
    flow_id: keyed?.flow_id ?? rows[0]?.flow_id ?? null,
    run_key: keyed?.run_key ?? null,
    max_passes: keyed?.max_passes ?? null,
    pending_event_id: keyed?.pending_event_id ?? null,
    events: { accepted: count('accepted'), failed: count('failed'), spawned: count('spawned') },
  };
}

const OUTCOMES: ReadonlySet<string> = new Set(['complete', 'halted', 'parked']);

/**
 * `now` is epoch seconds, the run clock. `liveness` probes the lease holder:
 * tests inject it, and a process reporting on the run it has just driven uses
 * it to leave itself out.
 */
export function buildRunStatus(
  db: ConduitDB,
  runId: string,
  now: number,
  liveness: LeaseLiveness = {},
): RunStatusJson {
  // One snapshot, so the state, the counts and the lease agree with each other.
  return db.getStateDb().transaction((): RunStatusJson => {
    const run = db.getRun(runId);
    const state = getRunState(db, runId, now, liveness);
    const holder = peekRunLeaseHolder(db, runId);
    const driven = holder !== null && isLeaseHolderAlive(holder, liveness);
    const cards = cardRows(db, runId);
    const cleanup = getRunCleanup(db, runId);
    const counts = { total: cards.length, done: 0, scrapped: 0, held: 0, unfinished: 0 };
    const stopped: StoppedCardJson[] = [];
    for (const card of cards) {
      const count = cardCount(card);
      counts[count]++;
      if (count === 'scrapped' || count === 'held') stopped.push(describeStoppedCard(db, runId, card));
    }
    return {
      schema: RUN_STATUS_SCHEMA,
      run_id: runId,
      flow_path: run?.flow ?? null,
      state: state.status,
      // The stored outcome is the previous exit's until this driver records its own.
      outcome: !driven && run?.outcome != null && OUTCOMES.has(run.outcome) ? (run.outcome as RunStatusJson['outcome']) : null,
      created_at: run === null ? null : isoSeconds(run.created_at),
      driven,
      files_removal_started_at: cleanup === null ? null : isoSeconds(cleanup.startedAt),
      files_removed_at: cleanup?.finishedAt == null ? null : isoSeconds(cleanup.finishedAt),
      release_at: state.status === 'parked' ? formatReleaseAt(state.releaseAt) : null,
      cause: getRunStopCause(db, runId, liveness),
      cards: counts,
      stopped_cards: stopped,
      fallbacks: runFallbacks(db, runId),
      host_lock_waits: (driven ? hostLockWaits(db, runId) : []).map(({ cardId, station, lock, since }) => ({
        card_id: cardId, station, lock, since: isoSeconds(since),
      })),
      passes: buildPasses(db, runId, driven, now),
      settings: (readRunSettings(db.getStateDb(), runId) ?? []).map(({ name, value, source }) => ({ name, value, source })),
      ingress: buildIngress(db, runId),
    };
  })();
}

/**
 * The run a binding's `run_key` created for these key parts. When the listener
 * has not recorded one, this is the id it would give it, so a status lookup
 * still names a run and reads 'not_found'.
 */
export function resolveKeyedRunId(db: ConduitDB, flowId: string, runKey: readonly string[]): string {
  const row = db
    .getStateDb()
    .prepare('SELECT run_id FROM ingress_keyed_runs WHERE flow_id = $flow AND run_key_json = $key')
    .get({ $flow: flowId, $key: JSON.stringify(runKey) }) as { run_id: string } | null;
  return row?.run_id ?? deriveKeyedIngressRunId(flowId, runKey);
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

export interface UsageTotalsJson {
  calls: number;
  calls_without_usage: number;
  calls_without_cache_split: number;
  calls_without_cost: number;
  /** Uncached input, cache reads and cache creation together. */
  input_tokens_total: number;
  uncached_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number;
  cost_usd: number | null;
  duration_ms: number | null;
}

export interface UsageRowJson extends UsageTotalsJson {
  run_id: string;
  station: string;
  span: string;
  adapter: string | null;
  model: string | null;
}

export interface RunUsageJson {
  schema: typeof RUN_USAGE_SCHEMA;
  run_id: string;
  /** The run's limits and its budget tokens. The cost to compare with `max_cost_usd` is `totals.cost_usd`. */
  budget: { used: number | null; max: number | null; raw: number; max_cost_usd: number | null };
  totals: UsageTotalsJson;
  rows: UsageRowJson[];
}

/** The part of a span's name after its station, or the whole name when it has no such prefix. */
function spanKind(station: string, name: string): string {
  return name.startsWith(`${station}.`) ? name.slice(station.length + 1) : name;
}

function emptyTotals(): UsageTotalsJson {
  return {
    calls: 0,
    calls_without_usage: 0,
    calls_without_cache_split: 0,
    calls_without_cost: 0,
    input_tokens_total: 0,
    uncached_input_tokens: null,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
    output_tokens: 0,
    cost_usd: null,
    duration_ms: null,
  };
}

type LeafRow = ReturnType<typeof leafRows>[number];

function addCall(sum: UsageTotalsJson, row: LeafRow): void {
  sum.calls++;
  if (row.durationMs !== null) sum.duration_ms = (sum.duration_ms ?? 0) + row.durationMs;
  if (!row.hasUsage) {
    sum.calls_without_usage++;
    return;
  }
  sum.input_tokens_total += row.inputTokens + row.cacheReadInputTokens + row.cacheCreationInputTokens;
  sum.output_tokens += row.outputTokens;
  if (row.cacheSplit) {
    sum.uncached_input_tokens = (sum.uncached_input_tokens ?? 0) + row.inputTokens;
    sum.cache_read_input_tokens = (sum.cache_read_input_tokens ?? 0) + row.cacheReadInputTokens;
    if (row.cacheCreationReported) {
      sum.cache_creation_input_tokens = (sum.cache_creation_input_tokens ?? 0) + row.cacheCreationInputTokens;
    }
  } else {
    sum.calls_without_cache_split++;
  }
  const cost = addCost({ usd: sum.cost_usd, callsWithoutCost: sum.calls_without_cost }, spanCost(costSpanOf(row)));
  sum.cost_usd = cost.usd;
  sum.calls_without_cost = cost.callsWithoutCost;
}

/** Usage per run, station, span kind, adapter and model. The run must exist. */
export function buildRunUsage(db: ConduitDB, runId: string): RunUsageJson {
  const totals = emptyTotals();
  const rows = new Map<string, UsageRowJson>();
  for (const leaf of leafRows(db, runId)) {
    if (!isModelCall(costSpanOf(leaf))) continue;
    const identity = {
      run_id: leaf.runId,
      station: leaf.station,
      span: spanKind(leaf.station, leaf.name),
      adapter: leaf.adapter,
      model: leaf.model || null,
    };
    const key = JSON.stringify(Object.values(identity));
    let row = rows.get(key);
    if (row === undefined) {
      row = { ...identity, ...emptyTotals() };
      rows.set(key, row);
    }
    addCall(row, leaf);
    addCall(totals, leaf);
  }
  // The weights and the ceiling come from the flow file as it is now, which is
  // what `--append-pass` and `conduit resume` load.
  const flow = db.getRun(runId)?.flow;
  const view = flow === undefined ? null : readFlowBudgetView(flow, readRunSettings(db.getStateDb(), runId));
  return {
    schema: RUN_USAGE_SCHEMA,
    run_id: runId,
    budget: {
      used: view === null ? null : Math.ceil(runBudgetTokens(db, runId, view.override)),
      max: view?.maxTokens ?? null,
      raw: totals.input_tokens_total + totals.output_tokens,
      max_cost_usd: view?.maxCostUsd ?? null,
    },
    totals,
    rows: [...rows.values()],
  };
}

/** The text form of `conduit run usage`: a budget line and one table row per usage row. */
export function formatRunUsage(usage: RunUsageJson): string[] {
  const { budget, totals, rows } = usage;
  const max = budget.max === null ? '' : ` of run max_tokens ${budget.max}`;
  const lines = [
    `run ${usage.run_id}: ${totals.calls} call(s), ${budget.raw} raw tokens, ` +
      (budget.used === null ? 'budget tokens unknown (flow file not readable)' : `${budget.used} budget tokens${max}`) +
      (budget.max_cost_usd === null ? '' : `, run max_cost_usd ${budget.max_cost_usd}`),
  ];
  if (rows.length === 0) return lines;
  const cell = (value: string | number | null): string => (value === null ? '-' : String(value));
  const cost = (value: number | null): string => (value === null ? '-' : value.toFixed(4));
  const figures = (r: UsageTotalsJson): string[] => [
    cell(r.calls), cell(r.input_tokens_total), cell(r.cache_read_input_tokens), cell(r.output_tokens), cost(r.cost_usd),
  ];
  const table = [
    ['RUN', 'STATION', 'SPAN', 'ADAPTER', 'MODEL', 'CALLS', 'INPUT', 'CACHE READ', 'OUTPUT', 'COST USD'],
    ...rows.map((r) => [r.run_id, r.station, r.span, cell(r.adapter), cell(r.model), ...figures(r)]),
    ['total', '', '', '', '', ...figures(totals)],
  ];
  const widths = table[0]!.map((_, col) => Math.max(...table.map((row) => row[col]!.length)));
  for (const row of table) {
    lines.push(row.map((text, col) => (col < 5 ? text.padEnd(widths[col]!) : text.padStart(widths[col]!))).join('  '));
  }
  const missing = [
    totals.calls_without_usage > 0 ? `${totals.calls_without_usage} call(s) reported no usage` : '',
    totals.calls_without_cost > 0 ? `${totals.calls_without_cost} call(s) reported no cost` : '',
  ].filter((text) => text !== '');
  if (missing.length > 0) lines.push(`not in the figures above: ${missing.join(', ')}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Prune (issue #222)
// ---------------------------------------------------------------------------

export interface PrunedRunJson {
  run_id: string;
  /** Which limit applied: `completed` or `failed`. */
  kind: 'completed' | 'failed';
  last_active_at: string;
  removed_files: number;
  kept_files: number;
  freed_bytes: number;
  /** False when kept files, or files that could not go, are still in it. */
  folder_removed: boolean;
}

export interface KeptRunJson {
  run_id: string;
  reason: PruneResult['kept'][number]['reason'];
  detail: string;
  last_active_at: string;
  past_limit: boolean;
}

export interface RunsPruneJson {
  schema: typeof RUNS_PRUNE_SCHEMA;
  flow_path: string;
  dry_run: boolean;
  /** What was removed, or on a dry run what would be. */
  removed: PrunedRunJson[];
  kept: KeptRunJson[];
  /** Folders that belong to no recorded run. Nothing removes them. */
  unknown_folders: string[];
  freed_bytes: number;
  /** Null unless the flow sets `max_size_gb`. */
  size_bytes_before: number | null;
  size_bytes_after: number | null;
  max_size_bytes: number | null;
  alert: string | null;
}

export function buildRunsPrune(result: PruneResult, flowPath: string): RunsPruneJson {
  return {
    schema: RUNS_PRUNE_SCHEMA,
    flow_path: flowPath,
    dry_run: result.dryRun,
    removed: result.removed.map(({ runId, kind, lastActiveAt, report }) => ({
      run_id: runId, kind, last_active_at: isoSeconds(lastActiveAt), removed_files: report.removedFiles, kept_files: report.keptFiles,
      freed_bytes: report.freedBytes, folder_removed: report.gone,
    })),
    kept: result.kept.map(({ runId, reason, detail, lastActiveAt, pastLimit }) => ({
      run_id: runId, reason, detail, last_active_at: isoSeconds(lastActiveAt), past_limit: pastLimit,
    })),
    unknown_folders: result.unknownFolders,
    freed_bytes: result.removed.reduce((n, { report }) => n + report.freedBytes, 0),
    size_bytes_before: result.sizeBefore,
    size_bytes_after: result.sizeAfter,
    max_size_bytes: result.maxSizeBytes,
    alert: result.alert,
  };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export interface ExportCardJson {
  card_id: string;
  parent_id: string | null;
  lane: string;
  status: string;
  attempt: number;
  rework_count: number;
}

/** Every kind of row has every field. The ones its kind does not use are null. */
export interface ExportCardLogJson {
  card_id: string;
  station: string;
  attempt: number;
  kind: StoredCardLogEntry['kind'];
  source_lane: string | null;
  dest_lane: string | null;
  reason_class: string | null;
  verdict: string | null;
  findings: string[] | null;
  return_to: string | null;
  reason: string | null;
  cause: CardStopCause | null;
}

export interface ExportSpanJson {
  card_id: string;
  station: string;
  attempt: number;
  name: string;
  span: string;
  adapter: string | null;
  model: string | null;
  usage_unknown: boolean;
  input_tokens_total: number | null;
  uncached_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  duration_ms: number | null;
  prompt_version: string | null;
  agent: string | null;
  agent_sha256: string | null;
  binding_stamp: string | null;
  invocation_id: string | null;
  child_run_id: string | null;
  created_at: string | null;
  /** As stored, and outside the version promise. */
  attributes: Record<string, unknown>;
}

export interface ExportHarnessEventJson {
  card_id: string;
  station: string;
  attempt: number;
  invocation_id: string;
  seq: number;
  kind: string;
  received_at: string;
  tool_call_id: string | null;
  tool_name: string | null;
  path: string | null;
  exit_code: number | null;
  is_error: boolean | null;
  /** Every token class together, as the harness reported it. */
  tokens_total: number | null;
  uncached_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  context_tokens: number | null;
  rate_limit_status: string | null;
  rate_limit_windows: Array<{ name: string; utilization: number; resets_at: string | null }> | null;
  phase: string | null;
  decision: string | null;
  gate_code: string | null;
  agent_id: string | null;
  reason: string | null;
}

export interface RunExportJson {
  schema: typeof RUN_EXPORT_SCHEMA;
  run_id: string;
  status: RunStatusJson;
  cards: ExportCardJson[];
  card_log: ExportCardLogJson[];
  spans: ExportSpanJson[];
  /** Present only when asked for. */
  harness_events?: ExportHarnessEventJson[];
}

function exportCardLog(entry: StoredCardLogEntry): ExportCardLogJson {
  return {
    card_id: entry.cardId,
    station: entry.station,
    attempt: entry.attempt,
    kind: entry.kind,
    source_lane: entry.kind === 'entered_lane' ? entry.sourceLane : null,
    dest_lane: entry.kind === 'entered_lane' ? entry.destLane : null,
    reason_class: entry.kind === 'entered_lane' ? entry.reasonClass : null,
    verdict: entry.kind === 'gate_verdict' ? entry.verdict : null,
    findings: entry.kind === 'gate_verdict' ? entry.findings : null,
    return_to: entry.kind === 'gate_verdict' ? entry.returnTo : null,
    reason: entry.kind === 'terminal' || entry.kind === 'skip' || entry.kind === 'fallback' ? entry.reason : null,
    cause: entry.kind === 'terminal' || entry.kind === 'fallback' ? entry.cause : null,
  };
}

function exportSpan(span: StoredJournalSpan): ExportSpanJson {
  const input = span.inputTokens ?? null;
  const cacheRead = span.cacheReadInputTokens ?? null;
  const cacheCreation = span.cacheCreationInputTokens ?? null;
  const child = span.attributes['child_run_id'];
  return {
    card_id: span.cardId,
    station: span.station,
    attempt: span.attempt,
    name: span.name,
    span: spanKind(span.station, span.name),
    adapter: span.adapter ?? null,
    model: span.model || null,
    usage_unknown: span.usageUnknown === true,
    input_tokens_total: input === null ? null : input + (cacheRead ?? 0) + (cacheCreation ?? 0),
    // input_tokens is uncached input only when the span has a cache split.
    uncached_input_tokens: cacheRead === null ? null : input,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    output_tokens: span.outputTokens ?? null,
    cost_usd: span.costUsd ?? null,
    duration_ms: span.durationMs ?? null,
    prompt_version: span.promptTemplateVersion ?? null,
    agent: span.agent ?? null,
    agent_sha256: span.agentSha256 ?? null,
    binding_stamp: span.bindingStamp ?? null,
    invocation_id: span.invocationId ?? null,
    child_run_id: typeof child === 'string' ? child : null,
    created_at: span.createdAt === undefined ? null : isoSeconds(span.createdAt),
    attributes: span.attributes,
  };
}

function exportHarnessEvent(event: StoredHarnessEvent): ExportHarnessEventJson {
  return {
    card_id: event.cardId,
    station: event.station,
    attempt: event.attempt,
    invocation_id: event.invocationId,
    seq: event.seq,
    kind: event.kind,
    received_at: new Date(event.atMs).toISOString(),
    tool_call_id: event.toolCallId,
    tool_name: event.toolName,
    path: event.path,
    exit_code: event.exitCode,
    is_error: event.isError,
    tokens_total: event.tokens,
    uncached_input_tokens: event.breakdown?.inputTokens ?? null,
    cache_read_input_tokens: event.breakdown?.cacheReadInputTokens ?? null,
    cache_creation_input_tokens: event.breakdown?.cacheCreationInputTokens ?? null,
    output_tokens: event.breakdown?.outputTokens ?? null,
    cost_usd: event.costUsd,
    context_tokens: event.contextTokens,
    rate_limit_status: event.rateLimitStatus,
    rate_limit_windows:
      event.rateLimitWindows?.map((w) => ({
        name: w.name,
        utilization: w.utilization,
        // A provider that names no reset time leaves this out or not finite.
        resets_at: Number.isFinite(w.resetsAtMs) ? new Date(w.resetsAtMs).toISOString() : null,
      })) ?? null,
    phase: event.phase,
    decision: event.decision,
    gate_code: event.gateCode,
    agent_id: event.agentId,
    reason: event.reason,
  };
}

/** Everything recorded for one run. The run must exist. */
export function buildRunExport(
  db: ConduitDB,
  runId: string,
  now: number,
  opts: { harnessEvents?: boolean; liveness?: LeaseLiveness } = {},
): RunExportJson {
  // One snapshot of the state DB, so the cards match the counts in the status.
  return db.getStateDb().transaction((): RunExportJson => ({
    schema: RUN_EXPORT_SCHEMA,
    run_id: runId,
    status: buildRunStatus(db, runId, now, opts.liveness),
    cards: cardRows(db, runId).map(({ id, stop_cause_json: _, ...card }) => ({ card_id: id, ...card })),
    card_log: db.getCardLogForRun(runId).map(exportCardLog),
    spans: db.getJournalSpansForRun(runId).map(exportSpan),
    ...(opts.harnessEvents === true && { harness_events: db.getHarnessEventsForRun(runId).map(exportHarnessEvent) }),
  }))();
}

function isoSeconds(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString();
}

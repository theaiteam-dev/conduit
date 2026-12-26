/**
 * Split persistence layer for the Conduit kernel (SPEC §11, WI-290).
 *
 * Two physical SQLite files:
 *   - STATE DB   — transactional, low-volume (cards, station_outputs, outbox,
 *                  active_workers, ingress_events). Schema versioned via
 *                  `PRAGMA user_version`.
 *   - JOURNAL DB — append-only, high-volume, on its own WAL connection so
 *                  journal writes never contend on the state write-lock at
 *                  fan-out scale (journal, work_summaries).
 */

import { Database, type Statement } from 'bun:sqlite';
import type { Card, Status } from '../types/kernel';
import { withBusyRetry } from './busy-retry';
import { assignOutboxOwners, OUTBOX_UNRESOLVED_DDL } from './outbox-owners';
import { openReadOnly } from './read-only';
import type { RateLimitWindow, UsageBreakdown } from '../worker/harness-adapter';
import type { CardStopCause } from '../run/stop-cause';

// ---------------------------------------------------------------------------
// Read-side trust boundary (finding #12)
//
// Rows coming back out of SQLite are NOT trusted: a corrupt or hand-edited row
// could carry a bogus `status` the FSM has no transition for, or malformed JSON
// in a *_json column. We validate on read and fail loud WITH the card id rather
// than returning a Card that lies to the kernel or throwing a context-free
// SyntaxError from deep inside JSON.parse.
// ---------------------------------------------------------------------------

/** The ten legal FSM sub-states (SPEC §3). Mirrors the `Status` union. */
const VALID_STATUSES: ReadonlySet<Status> = new Set<Status>([
  'waiting',
  'ready',
  'claimed',
  'working',
  'done_pending_ack',
  'interrupted',
  'held',
  'awaiting_children',
  'complete',
  'scrapped',
]);

function validateStatus(cardId: string, status: string): Status {
  if (!VALID_STATUSES.has(status as Status)) {
    throw new Error(
      `corrupt card row '${cardId}': invalid status '${status}' — not one of ` +
        `${[...VALID_STATUSES].join(', ')}`,
    );
  }
  return status as Status;
}

/**
 * `lane` is an open set (any flow.yaml station id OR a kernel terminal), so we
 * cannot match it to a closed list. We can still reject a structurally invalid
 * lane (empty/blank), which would make a card un-routable.
 */
function validateLane(cardId: string, lane: string): string {
  if (typeof lane !== 'string' || lane.trim() === '') {
    throw new Error(`corrupt card row '${cardId}': empty/invalid lane`);
  }
  return lane;
}

/**
 * JSON.parse a persisted column, rethrowing SyntaxError WITH card id + column.
 * Exported so callers that read individual card columns without a full
 * `getCard` (issue #32's `applySkipWhen` candidate scan) parse `owned_paths`
 * the same way `getCard` does, instead of duplicating the try/catch.
 */
export function parseColumn(cardId: string, column: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `corrupt card row '${cardId}': column '${column}' is not valid JSON — ${detail}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Schema version — stored as PRAGMA user_version on the state DB.
// ---------------------------------------------------------------------------

export const SCHEMA_VERSION = 21;

export const DEFAULT_RUN_ID = 'default';

// ---------------------------------------------------------------------------
// Sensitive attribute filtering (AC7, SPEC §11 L2)
//
// SPEC §11 prefers NOT logging secrets over masking. We keep a blocklist as
// defense-in-depth, but harden it on two axes the original shallow filter
// missed (findings #11):
//
//   1. RECURSION — nested objects/arrays are screened too, so a secret hiding
//      under {headers:{Authorization}} or {config:{api_key}} cannot leak.
//   2. SUBSTRING matching — the key is sensitive if it CONTAINS any known
//      sensitive token (openai_api_key, x-api-key, aws_secret_access_key,
//      gh_token, db_password, *_secret, *_token, bearer, …), not only if it
//      equals one. A vendor-prefixed key must not slip through.
//
// The raw secret value must never appear in the journal file. Non-sensitive
// keys (e.g. 'gen_ai.request.model') pass through untouched.
// ---------------------------------------------------------------------------

/**
 * Matches known-sensitive attribute key names (case-insensitive) anywhere in
 * the key — substring, not anchored — so vendor- and header-prefixed variants
 * are caught: api_key, apikey, api-key, x-api-key, openai_api_key,
 * authorization, authentication, auth, bearer, bearer_token, password, passwd,
 * db_password, secret, secret_key, client_secret, aws_secret_access_key,
 * *_secret, token, gh_token, *_token, access_key, access_key_id, private_key,
 * credential(s).
 */
const SENSITIVE_KEY_RE =
  /(api[_-]?key|auth(?:orization|entication)?|bearer|passw(?:or)?d|secret|token|access[_-]?key|private[_-]?key|credentials?)/i;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

/**
 * Recursively drop any key (at any nesting depth) whose name matches the
 * sensitive pattern. Plain objects are screened key-by-key; arrays are
 * traversed element-wise (a sensitive key nested inside an array element is
 * still dropped). Primitives are returned as-is.
 */
function filterValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(filterValue);
  }
  if (value !== null && typeof value === 'object') {
    return filterAttributes(value as Record<string, unknown>);
  }
  return value;
}

/**
 * Strip secrets out of an attribute bag before it is persisted to the journal.
 * A sensitive key drops its whole subtree, not just a scalar, so a token nested
 * under `credentials` cannot survive by being one level deeper.
 */
export function filterAttributes(attrs: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (isSensitiveKey(key)) continue; // drop the whole subtree under a sensitive key
    safe[key] = filterValue(value);
  }
  return safe;
}

// ---------------------------------------------------------------------------
// DDL
// ---------------------------------------------------------------------------

const STATE_DDL = `
CREATE TABLE IF NOT EXISTS cards (
  run_id       TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
  id           TEXT NOT NULL,
  parent_id    TEXT,
  lane         TEXT NOT NULL,
  status       TEXT NOT NULL,
  attempt      INTEGER NOT NULL DEFAULT 0,
  wave         INTEGER NOT NULL DEFAULT 0,
  owned_paths  TEXT NOT NULL DEFAULT '[]',
  rework_count INTEGER NOT NULL DEFAULT 0,
  -- v10: not-before dispatch gate (epoch seconds). NULL = dispatchable now.
  -- Used by the fan-out cache-warming stagger: siblings are stamped
  -- release_at = now + child_stagger_seconds so planTick holds them until the
  -- first child has warmed the shared prompt-prefix cache.
  release_at   INTEGER,
  -- v15 (issue #217): why the card is in scrap or held now, as a StopCause.
  -- NULL when it is in neither, and on a card stopped before v15.
  stop_cause_json TEXT,
  PRIMARY KEY (run_id, id)
);

-- v10 hot-path indexes (the (run_id, id) PK does not cover status/parent_id filters):
--   • idx_cards_dispatch — planTick's per-tick dispatch scan
--     (WHERE run_id AND status IN (...) ORDER BY id) and the release-gate MIN query
--     (release_at trailing makes it index-covered).
--   • idx_cards_parent — the fan-out MIN(id) sibling subquery + parent→children lookups.
-- (active_workers' COUNT(*) WHERE run_id is already served by its (run_id, ...) PK.)
CREATE INDEX IF NOT EXISTS idx_cards_dispatch ON cards(run_id, status, id, release_at);
CREATE INDEX IF NOT EXISTS idx_cards_parent ON cards(run_id, parent_id, id);

CREATE TABLE IF NOT EXISTS station_outputs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id         TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
  card_id        TEXT NOT NULL,
  station        TEXT NOT NULL,
  attempt        INTEGER NOT NULL,
  findings_hash  TEXT NOT NULL,
  payload_json   TEXT NOT NULL DEFAULT '{}',
  return_to      TEXT,
  binding_stamp  TEXT,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  -- One checkpointed output per (run, card, station, attempt).
  UNIQUE (run_id, card_id, station, attempt)
);

-- station_outputs is read by the checkpoint layer on (run_id, card_id, station, attempt).

CREATE TABLE IF NOT EXISTS outbox (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id           TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
  idempotency_key  TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  created_at       INTEGER NOT NULL DEFAULT (unixepoch()),
  delivered_at     INTEGER,
  UNIQUE (run_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS active_workers (
  run_id      TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
  card_id     TEXT NOT NULL,
  station     TEXT NOT NULL,
  worker_id   TEXT NOT NULL,
  started_at  INTEGER NOT NULL DEFAULT (unixepoch()),
  lease_until INTEGER NOT NULL,
  pid         INTEGER,              -- START_WORK follows the pid and start time write
  pid_start_time INTEGER,
  PRIMARY KEY (run_id, card_id, station)
);

CREATE TABLE IF NOT EXISTS runs (
  run_id            TEXT PRIMARY KEY,
  flow              TEXT NOT NULL,
  project_root      TEXT,
  input_fingerprint TEXT NOT NULL,
  status            TEXT NOT NULL,
  outcome           TEXT,
  created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
  holder_pid        INTEGER,
  lease_acquired_at INTEGER,
  -- v12 (issue #83): the lease holder's process start time, so a pid the
  -- kernel has handed to another process does not read as the holder.
  holder_start_time INTEGER,
  holder_clock TEXT,
  halt_cause TEXT,
  holder_cgroup TEXT,
  flow_version INTEGER,
  resume_attempts INTEGER NOT NULL DEFAULT 0,
  resume_stopped INTEGER NOT NULL DEFAULT 0,
  resume_claim TEXT,
  -- v15 (issue #217): why the engine last stopped driving, as a StopCause.
  -- NULL for a completed run, while a pass runs, and on a run last stopped before v15.
  stop_cause_json TEXT,
  -- v16 (issue #226): what the current allowance of the run has used, for a resume
  -- the listener starts. See src/run/run-allowance.ts.
  driven_seconds INTEGER NOT NULL DEFAULT 0,
  tokens_before_allowance REAL NOT NULL DEFAULT 0,
  -- v20 (issue #222): when a process last drove the run, in epoch seconds. NULL
  -- on a run last driven before v20.
  last_active_at INTEGER,
  -- v18 (issue #236): the same for the reported cost, in dollars. Calls that reported none are not in it.
  cost_before_allowance REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ingress_events (
  event_id       TEXT    PRIMARY KEY,
  received_at    INTEGER NOT NULL,
  spawn_state    TEXT    NOT NULL DEFAULT 'accepted',
  spawn_attempts INTEGER NOT NULL DEFAULT 0,
  -- v9 (the original ingress-attribution work): attribution persisted at accept time so re-drive can
  -- relaunch the owning flow with its original payload and derived run id.
  -- Nullable: pre-v9 rows have no attribution and stay re-drivable only via
  -- the legacy single-flow fallback.
  flow_id        TEXT,
  flow_path      TEXT,
  run_id         TEXT,
  substrate_json TEXT
);

-- Hot-path index (finding #10): the atomic-claim WIP guard counts active_workers
-- with WHERE station = ? on every dispatch. Without this it is a full table scan.
CREATE INDEX IF NOT EXISTS idx_active_workers_station ON active_workers(station);

-- Hot-path partial index (the pre-public ingress-deduplication review): getFlowPathForRun filters
-- WHERE run_id = ? AND flow_path IS NOT NULL, ordered by received_at DESC LIMIT 1.
-- The partial WHERE mirrors the query's own NULL filter so SQLite can use this
-- index for both the search and the ORDER BY, skipping a temp b-tree sort.
CREATE INDEX IF NOT EXISTS idx_ingress_events_run_id
  ON ingress_events(run_id, received_at DESC) WHERE flow_path IS NOT NULL;

-- Sweep-path partial index (the pre-public run-slot and HITL review): listRedrivable filters
-- WHERE spawn_state IN ('accepted','failed') ordered by received_at ASC.
-- ingress_events grows forever but almost every row settles to 'spawned';
-- the partial WHERE keeps the index to just the recoverable minority so the
-- boot re-drive and every periodic sweep skip the full-table scan + sort.
CREATE INDEX IF NOT EXISTS idx_ingress_events_redrivable
  ON ingress_events(spawn_state, received_at) WHERE spawn_state IN ('accepted', 'failed');

-- v11 (issue #36): per-run state for ingress runs keyed on an external
-- subject (a binding's run_key). One row per keyed run. The run id already
-- hashes the flow id, so it is the key. pending_event_id names the latest
-- event folded into the run's next pass while a pass was in flight;
-- blocked_alerted records that the channel was told the run cannot take more
-- passes, so it hears that once per run rather than once per event.
CREATE TABLE IF NOT EXISTS ingress_keyed_runs (
  run_id           TEXT PRIMARY KEY,
  flow_id          TEXT NOT NULL,
  flow_path        TEXT NOT NULL,
  run_key_json     TEXT NOT NULL,
  max_passes       INTEGER,
  pending_event_id TEXT,
  blocked_alerted  INTEGER NOT NULL DEFAULT 0
);

-- v11 (issue #36): which ingress events each pass of a run consumed. Written
-- by the kernel in the same transaction that seeds the pass's entry card
-- (conduit run --pass-event), so a row here means the pass exists. The
-- listener reads it to avoid launching an event twice, and to hand a pass
-- every event folded into it, not only the latest.
CREATE TABLE IF NOT EXISTS run_pass_events (
  event_id TEXT PRIMARY KEY,
  run_id   TEXT NOT NULL,
  pass     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_pass_events_run ON run_pass_events(run_id, pass);

-- v13 (issue #180): the stored session of each keyed agent-sdk harness
-- station, per (flow name, station, key). session_key is the resolved key
-- parts as a JSON array. session_id is the session the last invocation ended
-- in, NULL before the first. The holder_* columns are a lease, taken for the
-- length of one invocation, so two invocations never use one key at once; the
-- holder is identified as for the run lease (pid and process start time).
-- The session's files live on disk (worker/harness-session-store.ts).
-- updated_at and lease_acquired_at are epoch seconds, as the run lease's are.
CREATE TABLE IF NOT EXISTS harness_sessions (
  flow              TEXT NOT NULL,
  station           TEXT NOT NULL,
  session_key       TEXT NOT NULL,
  session_id        TEXT,
  updated_at        INTEGER,
  holder_pid        INTEGER,
  holder_start_time INTEGER,
  lease_acquired_at INTEGER,
  PRIMARY KEY (flow, station, session_key)
);
`;

const JOURNAL_DDL = `
CREATE TABLE IF NOT EXISTS journal (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id           TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
  card_id          TEXT NOT NULL,
  station          TEXT NOT NULL,
  attempt          INTEGER NOT NULL,
  name             TEXT NOT NULL,
  attributes_json  TEXT NOT NULL DEFAULT '{}',
  model            TEXT,
  input_tokens     INTEGER,
  output_tokens    INTEGER,
  cost_usd         REAL,
  -- WI-567: harness/adapter identity, measured wall-clock duration, and the
  -- explicit unknown-usage sentinel. Additive/nullable-or-defaulted so every
  -- pre-WI-567 span (transform/deterministic) reads back unchanged.
  adapter          TEXT,
  duration_ms      INTEGER,
  usage_unknown    INTEGER NOT NULL DEFAULT 0,
  -- Issue #5: the cache split, as its OWN columns rather than folded into
  -- input_tokens. Before this, the harness path summed all four token classes
  -- into input_tokens and wrote output_tokens = 0, so "how much of our spend is
  -- cache reads" was not derivable and output cost could not be compared across
  -- providers with different output:input ratios.
  --
  -- input_tokens is now UNCACHED input only. Anything summing "total tokens"
  -- must add all four columns — see getRunUsageTotals, which is the budget's
  -- source of truth and would otherwise silently under-count by the cache-read
  -- fraction (~55-70% of real traffic).
  cache_read_input_tokens      INTEGER,
  cache_creation_input_tokens  INTEGER,
  -- Provenance: which config produced this span, for a station execution that
  -- computes a binding stamp (SPEC §5). binding_stamp is the stamp the
  -- checkpoint was (or would be) written under; prompt_template_version is the
  -- effective value folded into it (prompt_version with skills or the agent
  -- folded in); agent and agent_sha256 name the effective harness agent and
  -- the SHA-256 of its definition file. The checkpoints table cannot answer
  -- this across runs: it is per-run, deleted on invalidation, and holds only
  -- the one-way stamp. All nullable: a span outside a stamped execution, and
  -- every row written before these columns existed, reads back NULL.
  binding_stamp            TEXT,
  prompt_template_version  TEXT,
  agent                    TEXT,
  agent_sha256             TEXT,
  -- Issue #71: the invocation id the executor minted for the harness call this
  -- span reports on, maker or critic. harness_events rows carry the same id,
  -- which is how an event joins to its span: the span is written after the
  -- call returns, and the events arrive while it runs. NULL on every span
  -- that is not a harness call, and on every row written before the column.
  invocation_id            TEXT,
  created_at       INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS work_summaries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
  card_id     TEXT NOT NULL,
  station     TEXT NOT NULL,
  attempt     INTEGER NOT NULL,
  summary     TEXT NOT NULL,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS card_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
  card_id       TEXT NOT NULL,
  station       TEXT NOT NULL,
  attempt       INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  -- entered_lane fields
  source_lane   TEXT,
  dest_lane     TEXT,
  reason_class  TEXT,
  -- gate_verdict fields
  verdict       TEXT,
  findings_json TEXT,
  return_to     TEXT,
  -- terminal fields
  reason        TEXT,
  -- issue #217: the typed StopCause behind a terminal row. NULL on other rows
  -- and on rows written before the column existed.
  cause_json    TEXT,
  -- Idempotency key: a replayed append with the same (card,station,attempt,kind)
  -- is a no-op via INSERT OR IGNORE (NFR-3, FR-7).
  UNIQUE(run_id, card_id, station, attempt, kind)
);

-- Hot-path indexes (finding #10): getJournalSpans filters by card_id;
-- getStationUsage aggregates by (card_id, station, attempt). Both are read on
-- every cost/observability query — without these they full-scan the journal.
CREATE INDEX IF NOT EXISTS idx_journal_card ON journal(card_id);
CREATE INDEX IF NOT EXISTS idx_journal_cqa ON journal(card_id, station, attempt);

-- getCardLog filters by card_id ordered by insertion — index makes it fast at scale.
CREATE INDEX IF NOT EXISTS idx_card_log_card ON card_log(card_id);

-- Run-scoped composite indexes (finding #10): the run-scoped getters filter
-- WHERE run_id = ? AND card_id = ?. card_id is the high-selectivity column, so a
-- (run_id, card_id) index covers those queries directly instead of falling back
-- to the single-column index plus a run_id filter. Additive — the single-column
-- indexes above are kept for any plain card_id-only lookups.
CREATE INDEX IF NOT EXISTS idx_journal_run_card ON journal(run_id, card_id);
-- CURRENT_USAGE looks for later cumulative reports of this exact child.
-- SQLite stores rowid last in this index, so the final range is ordered.
CREATE INDEX IF NOT EXISTS idx_journal_subflow_child
  ON journal(run_id, json_extract(attributes_json, '$.child_run_id'))
  WHERE adapter GLOB 'subflow:*';
CREATE INDEX IF NOT EXISTS idx_card_log_run_card ON card_log(run_id, card_id);
CREATE INDEX IF NOT EXISTS idx_card_log_hitl_reason ON card_log(reason) WHERE kind = 'terminal';
CREATE INDEX IF NOT EXISTS idx_journal_hitl_ask ON journal(name, json_extract(attributes_json, '$.ts')) WHERE name = 'hitl.ask';
-- Same shape (the pre-public ingress-deduplication review): findHitlAskByThreadTs's answered-set lookup filters
-- name = 'hitl.selection' AND json_extract(...'$.correlation_id') IN (...) — this
-- makes that a covering index search instead of a full scan of every selection span.
CREATE INDEX IF NOT EXISTS idx_journal_hitl_selection ON journal(name, json_extract(attributes_json, '$.correlation_id')) WHERE name = 'hitl.selection';

-- ingress_log: append-only observability store for every ingress event outcome
-- (accepted, duplicate, rejected_*, spawn_failed, redriven). Lives on the journal
-- connection — never blocks the state write lock (NFR-1, D5, FR-11). Secret-filtered
-- before insert. Created via IF NOT EXISTS so JOURNAL_DDL self-heals existing journals.
CREATE TABLE IF NOT EXISTS ingress_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  source          TEXT    NOT NULL,
  event_id        TEXT,            -- null when rejected before id derivation
  outcome         TEXT    NOT NULL,
  reason          TEXT,
  attributes_json TEXT    NOT NULL DEFAULT '{}'
);

-- harness_events (issue #71): the durable events of one harness invoke() call,
-- one row per event. Only tool-input-available, tool-output-available, usage,
-- rate-limit, lifecycle and gate-decision are written; text and reasoning
-- deltas never are.
-- No prompt text and no tool output bodies: a tool call is recorded by name,
-- the path it touched and, for a failed Bash call, the exit code parsed from
-- its error string. Unique per (run, card, station, attempt, invocation_id,
-- seq): invocation_id is in the key because a rate-limit park re-invokes
-- under the same attempt and a gate critic can share an attempt number with
-- a maker call, so attempt alone does not identify one call. A row's attempt
-- is the attempt of the span it joins to: attemptIndex for the maker,
-- card.attempt for the critic. seq restarts at 0 per invocation. A replayed
-- key is ignored.
-- Created via IF NOT EXISTS so JOURNAL_DDL self-heals an older journal.
CREATE TABLE IF NOT EXISTS harness_events (
  id                           INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                       TEXT    NOT NULL,
  card_id                      TEXT    NOT NULL,
  station                      TEXT    NOT NULL,
  attempt                      INTEGER NOT NULL,
  invocation_id                TEXT    NOT NULL,
  seq                          INTEGER NOT NULL,
  kind                         TEXT    NOT NULL,
  tool_call_id                 TEXT,
  tool_name                    TEXT,
  path                         TEXT,
  exit_code                    INTEGER,
  is_error                     INTEGER,
  tokens                       INTEGER,
  input_tokens                 INTEGER,
  output_tokens                INTEGER,
  cache_read_input_tokens      INTEGER,
  cache_creation_input_tokens  INTEGER,
  cost_usd                     REAL,
  -- Issue #180: on usage, the context size of the invocation's last
  -- main-thread request (uncached input + cache reads + cache writes).
  context_tokens               INTEGER,
  rate_limit_status            TEXT,
  rate_limit_windows_json      TEXT,
  phase                        TEXT,
  -- gate-decision (issue #21): the per-call tool gate's answer for one tool
  -- call. tool_name and tool_call_id name the call. This layer stores what it
  -- is given: the writer (harnessEventRow in harness-events-journal.ts)
  -- truncates reason and strips control characters, and a test pins that. It
  -- never carries a tool input body. agent_id is set only for a call made
  -- inside a subagent.
  decision                     TEXT,
  gate_code                    TEXT,
  agent_id                     TEXT,
  reason                       TEXT,
  -- When the kernel received the event, epoch milliseconds. Orders events
  -- across invocations; seq orders them within one.
  at_ms                        INTEGER NOT NULL,
  UNIQUE(run_id, card_id, station, attempt, invocation_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_harness_events_run_card ON harness_events(run_id, card_id);
`;

// ---------------------------------------------------------------------------
// card_log constants
// ---------------------------------------------------------------------------

/**
 * Per-finding text cap (NFR-4): a verbose critic cannot grow a single card_log
 * entry without bound. Each finding string is sliced to this length before
 * insert — excess bytes are discarded (prefix is kept). The exact value is an
 * implementation detail; tests pin the *behaviour* (shared cap, prefix kept,
 * short text untouched).
 */
const CARD_LOG_FINDING_MAX_LENGTH = 4096;

// ---------------------------------------------------------------------------
// card_log public types
// ---------------------------------------------------------------------------

/**
 * The reason classes that describe why a card moved to a new lane.
 *
 * 'rate_limited' is deliberately its OWN class rather than folded into 'rework'
 * or 'hold' (issue #3): countGateReworks counts 'rework' entries against a
 * gate's cap, so a provider cap classed that way would consume budget it never
 * used, and 'hold' would imply a human has to release it when the release gate
 * is automatic.
 *
 * 'skip' (issue #32) marks a move made by the SKIP event: the station's
 * skip_when predicate matched and the station did not run.
 */
export type ReasonClass = 'forward' | 'rework' | 'scrap' | 'hold' | 'rate_limited' | 'skip';

/** The two possible gate verdicts from a QC station. */
export type GateVerdict = 'pass' | 'reject';

/** Fields common to every card_log entry. */
export interface CardLogBase {
  runId: string;
  cardId: string;
  station: string;
  attempt: number;
}

/**
 * Discriminated-union input shape for appendCardLog.
 * Caller supplies one variant; extra keys are screened by the sensitive-key
 * filter before storage (NFR-5).
 */
export type CardLogEntryInput =
  | (CardLogBase & {
      kind: 'entered_lane';
      sourceLane: string;
      destLane: string;
      reasonClass: ReasonClass;
    })
  | (CardLogBase & {
      kind: 'gate_verdict';
      verdict: GateVerdict;
      findings: string[];
      returnTo: string | null;
    })
  | (CardLogBase & { kind: 'terminal'; reason: string; cause: CardStopCause })
  /**
   * Issue #32: a station's skip_when matched. `reason` names the predicate and
   * the value read, e.g. `skip_when seed.no_test_needed == true matched (read true)`.
   */
  | (CardLogBase & { kind: 'skip'; reason: string })
  /** Issue #234: the station's fallback file became its output. `cause` is the last failed attempt's. */
  | (CardLogBase & { kind: 'fallback'; reason: string; cause: CardStopCause });

/**
 * A stored card_log row as returned by getCardLog. Shape mirrors
 * CardLogEntryInput; sensitive fields were already removed on write.
 */
export type StoredCardLogEntry =
  | (CardLogBase & {
      kind: 'entered_lane';
      sourceLane: string;
      destLane: string;
      reasonClass: ReasonClass;
    })
  | (CardLogBase & {
      kind: 'gate_verdict';
      verdict: GateVerdict;
      findings: string[];
      returnTo: string | null;
    })
  | (CardLogBase & { kind: 'terminal'; reason: string; /** Null: not recorded. */ cause: CardStopCause | null })
  /**
   * Issue #32: a station's skip_when matched. `reason` names the predicate and
   * the value read, e.g. `skip_when seed.no_test_needed == true matched (read true)`.
   */
  | (CardLogBase & { kind: 'skip'; reason: string })
  /** Issue #234: the station's fallback file became its output. `cause` is the last failed attempt's. */
  | (CardLogBase & { kind: 'fallback'; reason: string; cause: CardStopCause });

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Input shape for appending a journal span. */
export interface JournalSpanInput {
  cardId: string;
  station: string;
  attempt: number;
  name: string;
  /**
   * Run that owns this span. REQUIRED (the original per-run usage-attribution work): a usage/journal span written
   * without its owning run silently collapses to DEFAULT_RUN_ID, making per-run
   * cost attribution impossible — the exact bug this field exists to prevent.
   * Making it required (rather than optional-with-default) turns a forgotten
   * run id into a compile error instead of a silent mis-attribution.
   */
  runId: string;
  /** Filtered through the sensitive-key blocklist before storage. */
  attributes?: Record<string, unknown>;
  /** Per-call token/cost for OTel-GenAI backend export. */
  usage?: {
    model: string;
    /**
     * UNCACHED input only (issue #5). Adapters that report a cache split put
     * cache reads/creations in their own fields below; anything computing a
     * TOTAL must add all four, never just input+output.
     */
    inputTokens: number;
    outputTokens: number;
    /** Null (stored NULL) when the call reported no cost (issue #235). */
    costUsd: number | null;
    /** Cache-read input, when the adapter reports it separately. */
    cacheReadInputTokens?: number;
    /** Cache-creation input, when the adapter reports it separately. */
    cacheCreationInputTokens?: number;
  };
  /** Harness/adapter identity (WI-567) — e.g. 'claude-headless', 'codex-exec'. */
  adapter?: string;
  /** Measured wall-clock duration of the attempt in milliseconds (WI-567). */
  durationMs?: number;
  /**
   * Explicit usage-unknown sentinel (WI-567, PRD NFR-2): true when the
   * harness reported no usage for this attempt. Never inferred from absent
   * usage — the caller must say so explicitly, so a genuinely-unknown cost
   * is never confused with a fabricated zero.
   */
  usageUnknown?: boolean;
  /**
   * Provenance of a stamped station execution. Written on the spans of a
   * station execution that computes a binding stamp; omitted elsewhere, which
   * stores NULL.
   */
  bindingStamp?: string;
  /** The effective prompt_template_version folded into bindingStamp. */
  promptTemplateVersion?: string;
  /** The effective harness agent name, when the execution ran one. */
  agent?: string;
  /** SHA-256 of that agent's definition file. */
  agentSha256?: string;
  /**
   * Issue #71: the invocation id of the harness call this span reports on,
   * the same id its harness_events rows carry. Omitted on non-harness spans.
   */
  invocationId?: string;
}

/**
 * The provenance fields of a JournalSpanInput, so a call site can compute them
 * once per station execution and spread them onto every span it writes.
 */
export type JournalProvenance = Pick<
  JournalSpanInput,
  'bindingStamp' | 'promptTemplateVersion' | 'agent' | 'agentSha256'
>;

/** A journal span as returned by getJournalSpans — attributes are pre-filtered. */
export interface StoredJournalSpan {
  cardId: string;
  station: string;
  attempt: number;
  name: string;
  /** Allowlist-filtered attributes — sensitive keys are absent. */
  attributes: Record<string, unknown>;
  /** Harness/adapter identity (WI-567) — null for a pre-WI-567 / non-harness span. */
  adapter?: string | null;
  /** Measured wall-clock duration in milliseconds (WI-567) — null when not recorded. */
  durationMs?: number | null;
  /** True iff this attempt's usage was explicitly reported unknown (WI-567). */
  usageUnknown?: boolean;
  /** Binding stamp of the execution that wrote this span; null when none was recorded. */
  bindingStamp?: string | null;
  /** Effective prompt_template_version folded into that stamp; null when none was recorded. */
  promptTemplateVersion?: string | null;
  /** Effective harness agent name; null when the execution ran none. */
  agent?: string | null;
  /** SHA-256 of the agent's definition file; null when the execution ran none. */
  agentSha256?: string | null;
  /** Invocation id of the harness call (issue #71); null on any other span. */
  invocationId?: string | null;
  /** Input tokens (uncached when a cache split is present); null on a span with no usage. */
  inputTokens?: number | null;
  /** Cache-read input tokens; null when the span records no cache split (issue #156). */
  cacheReadInputTokens?: number | null;
  /** Cache-creation input tokens; null when the adapter reported none. */
  cacheCreationInputTokens?: number | null;
  /** The next four are read by getJournalSpansForRun only (issue #216). */
  outputTokens?: number | null;
  model?: string | null;
  /** The reported cost; null when there is none. Rows from before issue #235 hold 0 for both. */
  costUsd?: number | null;
  /** When the row was written, epoch seconds. */
  createdAt?: number;
}

/** One journal span as the budget and usage readers see it (issues #125 and #216). */
export interface SpanBudgetRow {
  runId: string;
  station: string;
  name: string;
  adapter: string | null;
  model: string | null;
  childRunId: string | null;
  /** NULL token columns read as 0; `hasUsage` tells the two apart. */
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** `cache_read_input_tokens` is not NULL. */
  cacheSplit: boolean;
  /** `cache_creation_input_tokens` is not NULL. */
  cacheCreationReported: boolean;
  /** The span records token usage. */
  hasUsage: boolean;
  /** The call ran and reported no usage. */
  usageUnknown: boolean;
  costUsd: number | null;
  /** On a `<station>.subflow` span: the child's calls with no reported cost. 0 on any other. */
  callsWithoutCost: number;
  durationMs: number | null;
}

/** One span's token columns, as read by getSpanTokenUsageForRun (issue #156). */
export interface SpanTokenUsage {
  cardId: string;
  station: string;
  name: string;
  /** UNCACHED input when either cache column is set (issue #5). */
  inputTokens: number;
  outputTokens: number | null;
  /** NULL when the span records no cache split. */
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
}

/** The harness event kinds the journal keeps (issue #71). Deltas are not among them. */
export type PersistedHarnessEventKind =
  | 'tool-input-available'
  | 'tool-output-available'
  | 'usage'
  | 'rate-limit'
  | 'lifecycle'
  | 'gate-decision';

/** Input shape for appendHarnessEvent. Fields a kind does not carry are omitted. */
export interface HarnessEventRowInput {
  runId: string;
  cardId: string;
  station: string;
  attempt: number;
  invocationId: string;
  seq: number;
  kind: PersistedHarnessEventKind;
  /** When the kernel received the event, epoch milliseconds. */
  atMs: number;
  toolCallId?: string;
  toolName?: string;
  /** The file path a tool call touched, when its input or result names one. */
  path?: string;
  /**
   * A failed Bash call's exit code, parsed from its error string, or the
   * process exit code on a lifecycle `end`. Absent whenever neither is known.
   */
  exitCode?: number;
  /** On tool-output-available only: the harness flagged the result as an error. */
  isError?: boolean;
  /** On usage: the total across every token class. */
  tokens?: number;
  breakdown?: UsageBreakdown;
  costUsd?: number;
  /** On usage (issue #180): the context size of the last main-thread request. */
  contextTokens?: number;
  rateLimitStatus?: string;
  rateLimitWindows?: RateLimitWindow[];
  /** On lifecycle: start, end, timeout, idle-timeout, session-lost, session-not-kept, session-baseline-missing or session-totals-backwards. */
  phase?: string;
  /** On gate-decision (issue #21): the gate's answer, its code, the subagent id, and a sanitised reason. */
  decision?: string;
  gateCode?: string;
  agentId?: string;
  reason?: string;
}

/** A harness_events row as read back. Absent fields read as null. */
export interface StoredHarnessEvent {
  runId: string;
  cardId: string;
  station: string;
  attempt: number;
  invocationId: string;
  seq: number;
  kind: PersistedHarnessEventKind;
  atMs: number;
  toolCallId: string | null;
  toolName: string | null;
  path: string | null;
  exitCode: number | null;
  isError: boolean | null;
  tokens: number | null;
  breakdown: UsageBreakdown | null;
  costUsd: number | null;
  contextTokens: number | null;
  rateLimitStatus: string | null;
  rateLimitWindows: RateLimitWindow[] | null;
  phase: string | null;
  decision: string | null;
  gateCode: string | null;
  agentId: string | null;
  reason: string | null;
}

/** One harness span's timing, as read by getHarnessTimingsForRun. */
export interface HarnessSpanTiming {
  station: string;
  /** 'maker' for `<station>.harness`, 'critic' for `<station>.harness-critic`. */
  role: 'maker' | 'critic';
  durationMs: number | null;
  /** Other dispatchable cards when the call started; null when not recorded. */
  readyWaiting: number | null;
  /**
   * Issue #30, ADR-0012: epoch ms the call started, recorded only on a span
   * of an overlapped call (`started_at_ms`); null on every serial span and on
   * older journals, whose calls never overlapped another harness call.
   */
  startedAtMs: number | null;
  /** True when the span records `concurrent: true` (an overlapped call). */
  concurrent: boolean;
}

/** A run's harness span timings plus the time of its newest journal row. */
export interface HarnessTimings {
  spans: HarnessSpanTiming[];
  /** Epoch seconds of the run's newest journal row; null when there is none. */
  lastSpanAt: number | null;
}

/** The typed DB handle every caller interacts with. */
// ---------------------------------------------------------------------------
// Ingress log types (WI-404)
// ---------------------------------------------------------------------------

/** The closed set of ingress event outcomes recorded in ingress_log (D5, FR-11). */
export type IngressOutcome =
  | 'accepted'
  | 'duplicate'
  | 'rejected_auth'
  | 'rejected_unknown_flow'
  | 'rejected_malformed'
  // A bare thread reply that cannot be attributed to one of several live HITL
  // asks on the same thread root (Fix 4) — refused rather than guessed.
  | 'rejected_ambiguous'
  | 'spawn_failed'
  | 'redriven'
  // Issue #7: the launched run halted PARKED behind a provider rate limit
  // (runs.outcome = 'parked'). Not a failure — the row stays 'spawned' and the
  // listener resumes the run once its gate passes. Logged on every park; the
  // alert for it fires once per event (see ingress/parked.ts recordPark).
  | 'parked'
  // The original listener-backpressure work: accepted but no run slot free — the row stays 'accepted' in
  // ingress_events and the re-drive sweep launches it as slots free.
  | 'queued'
  // Issue #36 (webhook subject identity). 'filtered': the binding's `when`
  // conditions did not match, so the event was acked and dropped before accept.
  // 'rejected_run_key': the binding declares run_key and a part did not
  // resolve, so the event was refused (fail closed). 'coalesced': a pass of the
  // event's keyed run was in flight, so the event became the run's pending
  // pass. 'pass_limit': the keyed run already had max_passes passes.
  // 'run_not_appendable': the keyed run is halted, failed, or holding cards, so
  // a new pass was not launched.
  | 'filtered'
  | 'rejected_run_key'
  | 'coalesced'
  | 'pass_limit'
  | 'run_not_appendable'
  // 'pass_failed': a keyed pass ran and concluded unsuccessfully (its cards
  // are all in done or scrap, the run is not parked). The event stays
  // 'spawned', since it is not a launch failure to re-drive; the channel is
  // alerted and the run takes its next pass as usual.
  | 'pass_failed'
  // 'already_applied': a re-drive found that a pass had already consumed the
  // event (run_pass_events), so it was marked spawned rather than launched a
  // second time.
  | 'already_applied'
  // Issue #47: a re-drive sweep hit an error, a storage error in practice.
  // With an event id, that row threw and the sweep moved on; without one, the sweep
  // could not read its snapshot. Written only when the journal accepts it.
  | 'sweep_error'
  // Issue #219. 'skipped_overlap': a set time came while the flow's previous
  // scheduled run was still queued, running or parked. 'poll_failed': a poll
  // script failed, so its poll started nothing.
  | 'skipped_overlap'
  | 'poll_failed';

export interface IngressLogInput {
  source: string;
  /** Absent or null when the event was rejected before id derivation. */
  eventId?: string | null;
  /** Any value outside the closed set is rejected at runtime (throws before insert). */
  outcome: IngressOutcome;
  reason?: string;
  /** Filtered through filterAttributes before storage (NFR-5). */
  attributes?: Record<string, unknown>;
}

export interface StoredIngressLogEntry {
  source: string;
  eventId: string | null;
  outcome: IngressOutcome;
  reason: string | null;
  /** Already secret-filtered. */
  attributes: Record<string, unknown>;
}

export interface IngressLogFilter {
  outcome?: IngressOutcome;
  /** Only rows for this event id (issue #7: the once-per-event park alert keys on the log). */
  eventId?: string;
  /** Only return rows with id strictly greater than this cursor (keyset pagination). */
  sinceId?: number;
  /** Cap the number of rows returned. Defaults to DEFAULT_INGRESS_LOG_LIMIT. */
  limit?: number;
}

/**
 * Default page size for getIngressLog when no explicit limit is given.
 * ingress_log is append-only and unbounded; a busy listener would otherwise
 * load its entire history into memory (The original pre-public hardening work).
 */
export const DEFAULT_INGRESS_LOG_LIMIT = 1000;

/** Runtime guard for the closed IngressOutcome set — validated before every insert. */
const VALID_INGRESS_OUTCOMES: ReadonlySet<string> = new Set<IngressOutcome>([
  'accepted',
  'duplicate',
  'rejected_auth',
  'rejected_unknown_flow',
  'rejected_malformed',
  'rejected_ambiguous',
  'spawn_failed',
  'redriven',
  'parked',
  'queued',
  'filtered',
  'rejected_run_key',
  'coalesced',
  'pass_limit',
  'run_not_appendable',
  'pass_failed',
  'already_applied',
  'sweep_error',
  'skipped_overlap',
  'poll_failed',
]);

// ---------------------------------------------------------------------------
// Ingress event types (WI-401)
// ---------------------------------------------------------------------------

/**
 * 'coalesced' and 'refused' (issue #36) belong to keyed-run events: folded into
 * the run's pending pass, or declined by the keyed router. Neither is
 * re-drivable, and a redelivery of either is a duplicate.
 */
export type IngressSpawnState = 'accepted' | 'spawned' | 'failed' | 'coalesced' | 'refused';

/** Per-run state for an ingress run keyed on an external subject (issue #36). */
export interface KeyedRunRecord {
  run_id: string;
  flow_id: string;
  flow_path: string;
  /** The ordered resolved key parts the run is keyed on. */
  run_key: string[];
  /** The binding's pass ceiling as of the latest accepted event; null = unlimited. */
  max_passes: number | null;
  /** The latest event waiting to become the run's next pass, if any. */
  pending_event_id: string | null;
  /** The channel was already told this run cannot take more passes. */
  blocked_alerted: boolean;
}

export interface KeyedRunUpsert {
  runId: string;
  flowId: string;
  flowPath: string;
  runKey: string[];
  maxPasses: number | null | undefined;
}

/** snake_case fields mirroring the Card record returned by getCard. */
export interface IngressEventRecord {
  event_id: string;
  received_at: number;
  spawn_state: IngressSpawnState;
  spawn_attempts: number;
  /** Owning flow name (v9, the original ingress-attribution work) — null on pre-v9 rows. */
  flow_id: string | null;
  /** Owning flow.yaml path (v9) — null on pre-v9 rows. */
  flow_path: string | null;
  /** Derived run id (v9, deriveIngressRunId) — null on pre-v9 rows. */
  run_id: string | null;
  /** Projected substrate JSON passed as --input-inline (v9) — null on pre-v9 rows. */
  substrate_json: string | null;
}

/**
 * Attribution persisted atomically with the accept (v9, the original ingress-attribution work): everything
 * a later re-drive needs to faithfully relaunch the event — the owning flow,
 * the exact payload, and the derived run id.
 */
export interface IngressAttribution {
  flowId: string;
  flowPath: string;
  runId: string;
  substrateJson: string;
}

export interface IngressAcceptResult {
  /**
   * true  → this call won the accept (fresh insert OR re-drive of a failed row);
   *         caller should spawn.
   * false → an 'accepted'/'spawned' row already exists; suppress the spawn.
   */
  accepted: boolean;
}

/**
 * Result of resolving a Slack thread reply to a posted HITL ask (Fix 4).
 *
 * A single thread root can address SEVERAL asks at once — in a fan-out each
 * child parks its own rank+HITL under the same triggering-message ts. A bare
 * reply ("1") carries no correlation id, so when two or more asks under that
 * root are still LIVE (unanswered) there is no sound way to tell which one the
 * human meant. That is surfaced as `{ ambiguous: true }` rather than guessing
 * the newest; the listener journals `rejected_ambiguous` and leaves every card
 * held (fail-closed, never-guess). A single addressed ask — or exactly one live
 * ask among older answered ones — resolves normally as `{ ambiguous: false }`.
 */
export type HitlAskLookup =
  | { ambiguous: true; correlationIds: string[] }
  | {
      ambiguous: false;
      runId: string;
      cardId: string;
      correlationId: string;
      shortList: string[];
    };

/** Raw ingress_events row shape as returned by bun:sqlite. */
interface RawIngressEventRow {
  event_id: string;
  received_at: number;
  spawn_state: string;
  spawn_attempts: number;
  flow_id: string | null;
  flow_path: string | null;
  run_id: string | null;
  substrate_json: string | null;
}

/** Raw ingress_keyed_runs row shape as returned by bun:sqlite. */
interface RawKeyedRunRow {
  run_id: string;
  flow_id: string;
  flow_path: string;
  run_key_json: string;
  max_passes: number | null;
  pending_event_id: string | null;
  blocked_alerted: number;
}

function toKeyedRunRecord(row: RawKeyedRunRow): KeyedRunRecord {
  const parsed = parseColumn(row.run_id, 'run_key_json', row.run_key_json);
  if (!Array.isArray(parsed) || !parsed.every((p) => typeof p === 'string')) {
    throw new Error(`corrupt ingress_keyed_runs row '${row.run_id}': run_key_json is not a string array`);
  }
  return {
    run_id: row.run_id,
    flow_id: row.flow_id,
    flow_path: row.flow_path,
    run_key: parsed,
    max_passes: row.max_passes,
    pending_event_id: row.pending_event_id,
    blocked_alerted: row.blocked_alerted !== 0,
  };
}

/**
 * Project a raw ingress_events row onto the record the listener reads, naming
 * the `spawn_state` column's string as the state union. Attribution columns
 * (`flow_id`, `flow_path`, `run_id`) are nullable because a pre-v9 row predates
 * them — callers must handle the null rather than assume an owning flow.
 */
function toIngressEventRecord(row: RawIngressEventRow): IngressEventRecord {
  return {
    event_id: row.event_id,
    received_at: row.received_at,
    spawn_state: row.spawn_state as IngressSpawnState,
    spawn_attempts: row.spawn_attempts,
    flow_id: row.flow_id,
    flow_path: row.flow_path,
    run_id: row.run_id,
    substrate_json: row.substrate_json,
  };
}

// ---------------------------------------------------------------------------

/** A harness_events row as SQLite returns it. */
interface RawHarnessEventRow {
  run_id: string;
  card_id: string;
  station: string;
  attempt: number;
  invocation_id: string;
  seq: number;
  kind: string;
  tool_call_id: string | null;
  tool_name: string | null;
  path: string | null;
  exit_code: number | null;
  is_error: number | null;
  tokens: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cost_usd: number | null;
  context_tokens: number | null;
  rate_limit_status: string | null;
  rate_limit_windows_json: string | null;
  phase: string | null;
  decision: string | null;
  gate_code: string | null;
  agent_id: string | null;
  reason: string | null;
  at_ms: number;
}

export interface RunRecord {
  run_id: string;
  flow: string;
  project_root: string | null;
  input_fingerprint: string;
  status: string;
  outcome: string | null;
  created_at: number;
  /** Advisory run-lock holder (the original run-lock and busy-retry work); null when no process holds the lease. */
  holder_pid?: number | null;
  lease_acquired_at?: number | null;
  /** The holder's process start time (v12, issue #83); null when unheld or not recorded. */
  holder_start_time?: number | null;
}

export interface RunInput {
  run_id: string;
  flow: string;
  project_root?: string | null;
  input_fingerprint: string;
  status: string;
  outcome?: string;
  /**
   * The run lease holder, written in the same insert as the row (issue #83).
   * Omitted: the row is inserted unheld, as before.
   */
  holder_pid?: number | null;
  lease_acquired_at?: number | null;
  holder_start_time?: number | null;
  holder_clock?: string | null;
}

export interface ConduitDB {
  /** Insert a card row. Throws on duplicate (run_id, id). */
  insertCard(card: Card): void;
  /** Return the card with this run_id and id, or null if not found. */
  getCard(runId: string, id: string): Card | null;
  /** Insert a run record. Throws on duplicate run_id. */
  insertRun(run: RunInput): void;
  /**
   * Insert a run record unless a row with its run_id exists. Returns true when
   * a row was inserted, false when one was already recorded, which is left
   * unchanged. Same columns as insertRun (issue #48).
   */
  insertRunIfAbsent(run: RunInput): boolean;
  /** Return the run record for runId, or null if not found. */
  getRun(runId: string): RunRecord | null;
  /**
   * Record an ingress event for idempotent delivery.
   * @throws if event_id is already present (PRIMARY KEY violation).
   */
  recordIngressEvent(eventId: string, receivedAt: number): void;
  /**
   * Atomically accept an ingress event before spawning.
   *
   * Single statement — no read-then-write race (NFR-2):
   *   - Fresh event_id → INSERT with spawn_state='accepted', spawn_attempts=0 → accepted: true
   *   - event_id already 'failed' → UPDATE spawn_state='accepted' (preserve spawn_attempts) → accepted: true
   *   - event_id already 'accepted' or 'spawned' → no-op → accepted: false
   *
   * When attribution is supplied it is written in the SAME atomic statement
   * (v9, the original ingress-attribution work) — a crash after a winning accept can never leave a row
   * that re-drive cannot attribute. On the failed→accepted re-drive path,
   * supplied attribution overwrites; absent attribution preserves what exists.
   */
  acceptIngressEvent(
    eventId: string,
    receivedAt: number,
    attribution?: IngressAttribution,
  ): IngressAcceptResult;
  /** Transition an 'accepted' row to 'spawned'. */
  markIngressSpawned(eventId: string): void;
  /** Transition a row to 'failed'. Does NOT increment spawn_attempts. */
  markIngressFailed(eventId: string): void;
  /**
   * Increment spawn_attempts for eventId in-place. Caller must invoke this
   * BEFORE the spawn seam so a crash mid-spawn leaves a counted 'accepted' row
   * that boot recovery can pick up via listRedrivable.
   */
  incrementSpawnAttempts(eventId: string): void;
  /** Return the stored record for eventId, or null if not found. */
  getIngressEvent(eventId: string): IngressEventRecord | null;
  /**
   * Return the substrate_json of the EARLIEST (received_at ASC) ingress_events
   * row attributed to runId, or null when the run has no ingress event (e.g. a
   * CLI-triggered run with no triggering Slack/webhook event) or the event
   * carries no substrate (WI-599, FR-6/FR-8: thread-address resolution). A run
   * spawned from several redrive attempts of the same event may have more than
   * one row; the earliest is the originating trigger.
   */
  getIngressSubstrateForRun(runId: string): string | null;
  /**
   * Return rows in spawn_state 'accepted' or 'failed' whose spawn_attempts is
   * strictly under cap, ordered by received_at ASC so a queued burst launches
   * in arrival order (the original listener-backpressure work). Used for boot recovery (FR-3) and the
   * periodic re-drive sweep.
   */
  listRedrivable(cap: number): IngressEventRecord[];
  /** Mark an ingress event folded into its keyed run's pending pass (issue #36). */
  markIngressCoalesced(eventId: string): void;
  /** Mark an ingress event declined by the keyed router (issue #36). */
  markIngressRefused(eventId: string): void;
  /**
   * Count ingress rows for runId that a sweep would still launch: 'accepted',
   * or 'failed' under the attempt cap. With `beforeEventId`, only rows ordered
   * before that event (received_at, then event_id) count, so a queued burst
   * for one keyed run launches its oldest event and folds the rest into it.
   * Issue #36: a queued launch is a pass in flight.
   */
  countQueuedIngressForRun(runId: string, cap: number, beforeEventId: string | null): number;
  /** Keyed-run state for runId, or null when the run is not keyed (issue #36). */
  getKeyedRun(runId: string): KeyedRunRecord | null;
  /**
   * Create the keyed-run row, or refresh its flow path and max_passes from the
   * latest accepted event. The key and the pending/alert state are kept.
   */
  upsertKeyedRun(input: KeyedRunUpsert): void;
  /** Set (or clear, with null) the event waiting to become the next pass. */
  setKeyedRunPending(runId: string, eventId: string | null): void;
  /** Record whether the channel was told the run cannot take more passes. */
  setKeyedRunBlockedAlerted(runId: string, alerted: boolean): void;
  /** Every keyed run with a pending event, oldest run id first. */
  listKeyedRunsWithPending(): KeyedRunRecord[];
  /**
   * Record that pass `pass` of runId consumed these ingress events (issue
   * #36). The kernel calls it in the transaction that seeds the pass's entry
   * card. Throws if an event is already recorded against any pass.
   */
  recordPassEvents(runId: string, pass: number, eventIds: readonly string[]): void;
  /** The pass that consumed eventId, or null when no pass has (issue #36). */
  getPassForEvent(eventId: string): { run_id: string; pass: number } | null;
  /**
   * Events folded into runId's pending pass that no pass has consumed yet,
   * ordered by (received_at, event_id) and not later than `uptoEventId`
   * (issue #36). These, plus the launching event, are what the next pass covers.
   */
  listUnappliedCoalesced(runId: string, uptoEventId: string): IngressEventRecord[];
  /**
   * Append a span to the journal. Sensitive attributes are filtered first.
   * Uses the journal connection — never blocks on the state write-lock.
   */
  appendJournalSpan(span: JournalSpanInput): void;
  /**
   * Return the OTel-GenAI-aligned token/cost row for (cardId, station, attempt),
   * summed across ALL usage spans recorded for that triple, or null if none was
   * recorded.
   */
  getStationUsage(
    cardId: string,
    station: string,
    attempt: number,
  ): Record<string, unknown> | null;
  /** Return all journal spans for a card, ordered by insertion. */
  getJournalSpans(cardId: string): StoredJournalSpan[];
  /**
   * Return journal spans scoped to a specific run and card, ordered by insertion.
   * Use this instead of getJournalSpans when cross-run isolation is required.
   */
  getJournalSpansForRun(runId: string, cardId?: string): StoredJournalSpan[];
  /** The newest span with one of `names` that a card has at a station and attempt, or null (issue #230). */
  getLatestJournalSpan(
    runId: string, cardId: string, station: string, attempt: number, names: readonly string[],
  ): { name: string; attributes: Record<string, unknown> } | null;
  /**
   * Total journaled tokens for an entire run (the original multi-flow engine work): a parent
   * flow attributes a subflow child's spend into its own budgets from this. A run's cost is
   * run/run-cost.ts `runCost`, which also counts the calls that reported none.
   */
  getRunUsageTotals(runId: string): { tokens: number };
  /**
   * Issue #125: one row per journal span of the run, with the adapter that
   * billed it (null when the span records none), the child run id a
   * `<station>.subflow` span carries (null otherwise), and its four token
   * classes (NULL columns as 0), and whether it recorded a cache split
   * (`cache_read_input_tokens` not NULL). run/run-passes.ts weights each row
   * by its adapter and recurses into a subflow span's child run.
   */
  getSpanBudgetRows(runId: string): SpanBudgetRow[];
  /**
   * Issue #30: every harness maker (`<station>.harness`) and harness critic
   * (`<station>.harness-critic`) span of a run, with its duration, its
   * `ready_waiting` sample (null on spans written before that attribute
   * existed), plus the `created_at` of the run's newest journal row of any
   * kind (null when the run has none). Read by run/harness-occupancy.ts.
   */
  getHarnessTimingsForRun(runId: string): HarnessTimings;
  /**
   * Issue #156: the token columns of every span of a run that carries usage
   * (`input_tokens` not NULL), in insertion order. Read by run/cache-usage.ts.
   */
  getSpanTokenUsageForRun(runId: string): SpanTokenUsage[];
  /**
   * Issue #71: append one durable harness event. INSERT OR IGNORE on the
   * (run, card, station, attempt, invocation_id, seq) key, so a replay is a
   * no-op. Wrapped in withBusyRetry: the writer runs inside the harness
   * stdout drain, and a transient SQLITE_BUSY should not cost the row.
   */
  appendHarnessEvent(event: HarnessEventRowInput): void;
  /** Issue #71: a card's harness events in one run, in insertion order; every card's without `cardId`. */
  getHarnessEventsForRun(runId: string, cardId?: string): StoredHarnessEvent[];
  /**
   * Append an ingress event outcome to the observability log (D5, FR-11).
   *
   * Validates that `outcome` is a member of the closed IngressOutcome set —
   * throws BEFORE the insert on an unknown value, leaving no row. Attributes
   * are filtered through filterAttributes before storage (NFR-5).
   *
   * Uses the journal connection — never blocks on the state write-lock (NFR-1).
   */
  appendIngressLog(entry: IngressLogInput): void;
  /**
   * Return ingress_log rows in insertion order. When filter.outcome is set,
   * returns only rows with that outcome. Paginated (The original pre-public hardening work): filter.sinceId
   * applies a keyset cursor (id > sinceId) and filter.limit caps the page size
   * (default DEFAULT_INGRESS_LOG_LIMIT) so this never loads the unbounded
   * append-only table fully into memory. Never throws on an empty result.
   *
   * Uses the journal connection.
   */
  getIngressLog(filter?: IngressLogFilter): StoredIngressLogEntry[];
  /**
   * Append a transition entry to the per-card log.
   *
   * The full entry is run through the sensitive-key filter before storage so
   * credentials embedded in unexpected payload keys never reach the journal
   * file (NFR-5). The insert is IGNORE on the UNIQUE(card_id, station,
   * attempt, kind) key, making replay idempotent (NFR-3, FR-7).
   *
   * Uses the journal connection — never blocks on the state write-lock.
   */
  appendCardLog(entry: CardLogEntryInput): void;
  /**
   * Resolve which run a HITL correlation id belongs to (the original HITL reply-and-resume work).
   *
   * The await_selection path appends a card_log terminal entry whose `reason`
   * IS the correlation id (executeRankStation, WI-398); the correlation id
   * itself carries no run id, so an inbound Slack reply — an interactive
   * envelope or a thread reply — needs this lookup to call applyHitlReply
   * with the right run scope. Returns the MOST RECENT run that recorded the
   * correlation id, or null when unknown (the reply is then refused, mirroring
   * applyHitlReply's unknown-id posture).
   */
  findRunForHitlCorrelation(correlationId: string): string | null;
  /**
   * Resolve the flow.yaml path an ingress-spawned run was launched with
   * (the original HITL reply-and-resume work) — a successful HITL reply spawns `conduit resume` for the
   * parked run, and resume needs the flow path. Returns null for runs with
   * no ingress attribution (CLI-triggered): those resume manually, journaled.
   */
  getFlowPathForRun(runId: string): string | null;
  /** The listener's name for the flow of an ingress run, from its latest event, or null. */
  getFlowIdForRun(runId: string): string | null;
  /**
   * Look up a posted HITL ask by its Slack message ts (the original HITL reply-and-resume work thread-reply
   * routing). The await_selection path journals a `hitl.ask` span carrying
   * {correlation_id, channel, ts, short_list}; an inbound channel message whose
   * thread_ts equals a recorded ask ts is a selection reply, not a trigger.
   * Returns the resolved ask, an ambiguity sentinel when two or more asks under
   * this thread root are still live (Fix 4), or null when no ask matches.
   */
  findHitlAskByThreadTs(threadTs: string): HitlAskLookup | null;
  /**
   * Return all card_log entries for a card, ordered by insertion (id ASC).
   * Returns an empty array when the card has no entries — never throws.
   */
  getCardLog(cardId: string): StoredCardLogEntry[];
  /**
   * Return card_log entries scoped to a specific run and card, ordered by insertion (id ASC).
   * Use this instead of getCardLog when cross-run isolation is required.
   */
  getCardLogForRun(runId: string, cardId?: string): StoredCardLogEntry[];
  /**
   * Expose the raw state Database so the dispatch layer (claim.ts) can run
   * active_workers + cards writes in a single atomic `BEGIN IMMEDIATE`
   * transaction on one connection — the only safe linearisation point.
   *
   * Callers outside src/dispatch/ should not use this accessor.
   */
  getStateDb(): Database;
  /**
   * Issue #125: the ids of other runs whose journal names runId as a subflow
   * `child_run_id`, sorted. A parent's journal budget reads its child's spans
   * in place of the roll-up span, so `conduit run delete` refuses a child
   * that a parent still references. Scans the whole journal (no index covers
   * a JSON attribute), which is acceptable for `run delete`, a rare
   * operator command.
   */
  getRunsReferencingChild(runId: string): string[];
  /** Delete all rows belonging to runId across all per-run tables. Safe no-op for unknown ids. */
  deleteRun(runId: string): void;
  /** Close both database connections. */
  close(): void;
}

/**
 * SQL for countQueuedIngressForRun, hoisted so its query-plan test exercises
 * the exact string the production query runs rather than a hand-copied
 * duplicate that can drift out of sync.
 *
 * flow_path IS NOT NULL is redundant with the accept path (every keyed row
 * has full attribution), but it lets SQLite match idx_ingress_events_run_id's
 * partial WHERE, which run_id = ? alone does not imply.
 */
export const COUNT_QUEUED_INGRESS_FOR_RUN_SQL = `SELECT COUNT(*) AS n FROM ingress_events e
         WHERE e.run_id = $run_id
           AND e.flow_path IS NOT NULL
           AND (e.spawn_state = 'accepted' OR (e.spawn_state = 'failed' AND e.spawn_attempts < $cap))
           AND ($before IS NULL OR EXISTS (
             SELECT 1 FROM ingress_events b
             WHERE b.event_id = $before
               AND (e.received_at < b.received_at
                    OR (e.received_at = b.received_at AND e.event_id < b.event_id))
           ))`;

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

// The journal keeps every observation for diagnostics. A subflow observation
// reports cumulative spend, so only its latest observation contributes usage.
const CURRENT_USAGE = `(adapter IS NULL OR adapter NOT GLOB 'subflow:*' OR NOT EXISTS (
  SELECT 1 FROM journal newer
  WHERE newer.run_id = journal.run_id AND newer.rowid > journal.rowid
    AND newer.adapter GLOB 'subflow:*'
    AND json_extract(newer.attributes_json, '$.child_run_id') = json_extract(journal.attributes_json, '$.child_run_id')
))`;

/** Run-scoped reads take an optional card id: without one they read the whole run, in insertion order. */
function cardFilter(cardId: string | undefined): string {
  return cardId === undefined ? '' : ' AND card_id = $card_id';
}

function cardParams(runId: string, cardId: string | undefined): Record<string, string> {
  return cardId === undefined ? { $run_id: runId } : { $run_id: runId, $card_id: cardId };
}

class ConduitDBImpl implements ConduitDB {
  constructor(
    private readonly stateDb: Database,
    private readonly journalDb: Database,
  ) {}

  // Lazily prepared and reused across calls: harness events arrive one per
  // stdout line during a call's drain, so re-preparing the INSERT on every
  // row would recompile the same statement on the hot path.
  private harnessEventInsert: Statement | null = null;

  insertCard(card: Card): void {
    this.stateDb
      .prepare(
        `INSERT INTO cards (run_id, id, parent_id, lane, status, attempt, wave, owned_paths, rework_count)
         VALUES ($run_id, $id, $parent_id, $lane, $status, $attempt, $wave, $owned_paths, $rework_count)`,
      )
      .run({
        $run_id: card.run_id,
        $id: card.id,
        $parent_id: card.parent_id,
        $lane: card.lane,
        $status: card.status,
        $attempt: card.attempt,
        $wave: card.wave,
        $owned_paths: JSON.stringify(card.owned_paths),
        $rework_count: card.rework_count ?? 0,
      });
  }

  getCard(runId: string, id: string): Card | null {
    const row = this.stateDb
      .prepare(
        `SELECT run_id, id, parent_id, lane, status, attempt, wave, owned_paths, rework_count
         FROM cards WHERE run_id = $run_id AND id = $id`,
      )
      .get({ $run_id: runId, $id: id }) as {
        run_id: string;
        id: string;
        parent_id: string | null;
        lane: string;
        status: string;
        attempt: number;
        wave: number;
        owned_paths: string;
        rework_count: number;
      } | undefined;

    if (!row) return null;

    return {
      run_id: row.run_id,
      id: row.id,
      parent_id: row.parent_id,
      lane: validateLane(row.id, row.lane),
      status: validateStatus(row.id, row.status),
      attempt: row.attempt,
      wave: row.wave,
      owned_paths: parseColumn(row.id, 'owned_paths', row.owned_paths) as string[],
      rework_count: row.rework_count,
    };
  }

  insertRun(run: RunInput): void {
    this.runInsert(run, '');
  }

  insertRunIfAbsent(run: RunInput): boolean {
    return this.runInsert(run, ' ON CONFLICT(run_id) DO NOTHING') === 1;
  }

  /** The one runs INSERT, shared by insertRun and insertRunIfAbsent. Returns the rows changed. */
  private runInsert(run: RunInput, conflictClause: '' | ' ON CONFLICT(run_id) DO NOTHING'): number {
    return this.stateDb
      .prepare(
        `INSERT INTO runs (run_id, flow, project_root, input_fingerprint, status, outcome,
                           holder_pid, lease_acquired_at, holder_start_time, holder_clock)
         VALUES ($run_id, $flow, $project_root, $input_fingerprint, $status, $outcome,
                 $holder_pid, $lease_acquired_at, $holder_start_time, $holder_clock)${conflictClause}`,
      )
      .run({
        $run_id: run.run_id,
        $flow: run.flow,
        $project_root: run.project_root ?? null,
        $input_fingerprint: run.input_fingerprint,
        $status: run.status,
        $outcome: run.outcome ?? null,
        $holder_pid: run.holder_pid ?? null,
        $lease_acquired_at: run.lease_acquired_at ?? null,
        $holder_start_time: run.holder_start_time ?? null,
        $holder_clock: run.holder_clock ?? null,
      }).changes;
  }

  getRun(runId: string): RunRecord | null {
    const row = this.stateDb
      .prepare(
        `SELECT run_id, flow, project_root, input_fingerprint, status, outcome, created_at,
                holder_pid, lease_acquired_at, holder_start_time
         FROM runs WHERE run_id = $run_id`,
      )
      .get({ $run_id: runId }) as RunRecord | undefined;

    return row ?? null;
  }

  recordIngressEvent(eventId: string, receivedAt: number): void {
    this.stateDb
      .prepare(
        `INSERT INTO ingress_events (event_id, received_at) VALUES ($event_id, $received_at)`,
      )
      .run({ $event_id: eventId, $received_at: receivedAt });
  }

  acceptIngressEvent(
    eventId: string,
    receivedAt: number,
    attribution?: IngressAttribution,
  ): IngressAcceptResult {
    // Single atomic statement — mirrors claim.ts linearization (changes > 0 idiom).
    // ON CONFLICT DO UPDATE with a WHERE clause: the update only fires for 'failed'
    // rows, so 'accepted'/'spawned' rows keep changes === 0 (duplicate suppressed).
    // spawn_attempts is intentionally NOT reset — the cap still bites after re-drive.
    // Attribution (v9) rides the same statement: COALESCE(excluded.…, …) means a
    // caller that supplies attribution overwrites, one that doesn't preserves the
    // stored values (pre-v9 rows and legacy callers keep working unchanged).
    const result = this.stateDb
      .prepare(
        `INSERT INTO ingress_events
           (event_id, received_at, spawn_state, spawn_attempts,
            flow_id, flow_path, run_id, substrate_json)
         VALUES ($event_id, $received_at, 'accepted', 0,
                 $flow_id, $flow_path, $run_id, $substrate_json)
         ON CONFLICT(event_id) DO UPDATE SET
           spawn_state = 'accepted',
           flow_id = COALESCE(excluded.flow_id, flow_id),
           flow_path = COALESCE(excluded.flow_path, flow_path),
           run_id = COALESCE(excluded.run_id, run_id),
           substrate_json = COALESCE(excluded.substrate_json, substrate_json)
         WHERE spawn_state = 'failed'`,
      )
      .run({
        $event_id: eventId,
        $received_at: receivedAt,
        $flow_id: attribution?.flowId ?? null,
        $flow_path: attribution?.flowPath ?? null,
        $run_id: attribution?.runId ?? null,
        $substrate_json: attribution?.substrateJson ?? null,
      });

    return { accepted: result.changes > 0 };
  }

  markIngressSpawned(eventId: string): void {
    this.stateDb
      .prepare(
        `UPDATE ingress_events SET spawn_state = 'spawned' WHERE event_id = $event_id`,
      )
      .run({ $event_id: eventId });
  }

  markIngressFailed(eventId: string): void {
    this.stateDb
      .prepare(
        `UPDATE ingress_events SET spawn_state = 'failed' WHERE event_id = $event_id`,
      )
      .run({ $event_id: eventId });
  }

  incrementSpawnAttempts(eventId: string): void {
    this.stateDb
      .prepare(
        `UPDATE ingress_events SET spawn_attempts = spawn_attempts + 1 WHERE event_id = $event_id`,
      )
      .run({ $event_id: eventId });
  }

  getIngressEvent(eventId: string): IngressEventRecord | null {
    const row = this.stateDb
      .prepare(
        `SELECT event_id, received_at, spawn_state, spawn_attempts,
                flow_id, flow_path, run_id, substrate_json
         FROM ingress_events
         WHERE event_id = $event_id`,
      )
      .get({ $event_id: eventId }) as RawIngressEventRow | undefined;

    if (!row) return null;

    return toIngressEventRecord(row);
  }

  getIngressSubstrateForRun(runId: string): string | null {
    const row = this.stateDb
      .prepare(
        `SELECT substrate_json FROM ingress_events
         WHERE run_id = $run_id
         ORDER BY received_at ASC
         LIMIT 1`,
      )
      .get({ $run_id: runId }) as { substrate_json: string | null } | undefined;

    return row?.substrate_json ?? null;
  }

  listRedrivable(cap: number): IngressEventRecord[] {
    const rows = this.stateDb
      .prepare(
        `SELECT event_id, received_at, spawn_state, spawn_attempts,
                flow_id, flow_path, run_id, substrate_json
         FROM ingress_events
         WHERE spawn_state IN ('accepted', 'failed')
           AND spawn_attempts < $cap
         ORDER BY received_at ASC`,
      )
      .all({ $cap: cap }) as RawIngressEventRow[];

    return rows.map(toIngressEventRecord);
  }

  markIngressCoalesced(eventId: string): void {
    this.stateDb
      .prepare(`UPDATE ingress_events SET spawn_state = 'coalesced' WHERE event_id = $event_id`)
      .run({ $event_id: eventId });
  }

  markIngressRefused(eventId: string): void {
    this.stateDb
      .prepare(`UPDATE ingress_events SET spawn_state = 'refused' WHERE event_id = $event_id`)
      .run({ $event_id: eventId });
  }

  countQueuedIngressForRun(runId: string, cap: number, beforeEventId: string | null): number {
    const row = this.stateDb
      .prepare(COUNT_QUEUED_INGRESS_FOR_RUN_SQL)
      .get({ $run_id: runId, $cap: cap, $before: beforeEventId }) as { n: number };
    return row.n;
  }

  getKeyedRun(runId: string): KeyedRunRecord | null {
    const row = this.stateDb
      .prepare(
        `SELECT run_id, flow_id, flow_path, run_key_json, max_passes, pending_event_id, blocked_alerted
         FROM ingress_keyed_runs WHERE run_id = $run_id`,
      )
      .get({ $run_id: runId }) as RawKeyedRunRow | null;
    return row === null ? null : toKeyedRunRecord(row);
  }

  upsertKeyedRun(input: KeyedRunUpsert): void {
    this.stateDb
      .prepare(
        `INSERT INTO ingress_keyed_runs (run_id, flow_id, flow_path, run_key_json, max_passes)
         VALUES ($run_id, $flow_id, $flow_path, $run_key_json, $max_passes)
         ON CONFLICT(run_id) DO UPDATE SET
           flow_path = excluded.flow_path,
           max_passes = excluded.max_passes`,
      )
      .run({
        $run_id: input.runId,
        $flow_id: input.flowId,
        $flow_path: input.flowPath,
        $run_key_json: JSON.stringify(input.runKey),
        $max_passes: input.maxPasses ?? null,
      });
  }

  setKeyedRunPending(runId: string, eventId: string | null): void {
    this.stateDb
      .prepare(`UPDATE ingress_keyed_runs SET pending_event_id = $event_id WHERE run_id = $run_id`)
      .run({ $event_id: eventId, $run_id: runId });
  }

  setKeyedRunBlockedAlerted(runId: string, alerted: boolean): void {
    this.stateDb
      .prepare(`UPDATE ingress_keyed_runs SET blocked_alerted = $alerted WHERE run_id = $run_id`)
      .run({ $alerted: alerted ? 1 : 0, $run_id: runId });
  }

  recordPassEvents(runId: string, pass: number, eventIds: readonly string[]): void {
    const insert = this.stateDb.prepare(
      'INSERT INTO run_pass_events (event_id, run_id, pass) VALUES ($event_id, $run_id, $pass)',
    );
    // Atomic on its own: a duplicate later in the list must not
    // leave an earlier insert recorded. bun:sqlite nests this as a savepoint
    // when the sole caller (src/cli/main.ts) already holds an outer transaction.
    this.stateDb.transaction(() => {
      for (const eventId of eventIds) insert.run({ $event_id: eventId, $run_id: runId, $pass: pass });
    })();
  }

  getPassForEvent(eventId: string): { run_id: string; pass: number } | null {
    return this.stateDb
      .prepare('SELECT run_id, pass FROM run_pass_events WHERE event_id = $event_id')
      .get({ $event_id: eventId }) as { run_id: string; pass: number } | null;
  }

  listUnappliedCoalesced(runId: string, uptoEventId: string): IngressEventRecord[] {
    const rows = this.stateDb
      .prepare(
        `SELECT e.event_id, e.received_at, e.spawn_state, e.spawn_attempts,
                e.flow_id, e.flow_path, e.run_id, e.substrate_json
         FROM ingress_events e, ingress_events u
         WHERE u.event_id = $upto
           AND e.run_id = $run_id
           AND e.spawn_state = 'coalesced'
           AND NOT EXISTS (SELECT 1 FROM run_pass_events p WHERE p.event_id = e.event_id)
           AND (e.received_at < u.received_at
                OR (e.received_at = u.received_at AND e.event_id <= u.event_id))
         ORDER BY e.received_at, e.event_id`,
      )
      .all({ $run_id: runId, $upto: uptoEventId }) as RawIngressEventRow[];
    return rows.map(toIngressEventRecord);
  }

  listKeyedRunsWithPending(): KeyedRunRecord[] {
    const rows = this.stateDb
      .prepare(
        `SELECT run_id, flow_id, flow_path, run_key_json, max_passes, pending_event_id, blocked_alerted
         FROM ingress_keyed_runs WHERE pending_event_id IS NOT NULL ORDER BY run_id`,
      )
      .all() as RawKeyedRunRow[];
    return rows.map(toKeyedRunRecord);
  }

  appendJournalSpan(span: JournalSpanInput): void {
    const safeAttrs = filterAttributes(span.attributes ?? {});
    this.journalDb
      .prepare(
        `INSERT INTO journal
           (run_id, card_id, station, attempt, name, attributes_json,
            model, input_tokens, output_tokens, cost_usd,
            adapter, duration_ms, usage_unknown,
            cache_read_input_tokens, cache_creation_input_tokens,
            binding_stamp, prompt_template_version, agent, agent_sha256, invocation_id)
         VALUES
           ($run_id, $card_id, $station, $attempt, $name, $attributes_json,
            $model, $input_tokens, $output_tokens, $cost_usd,
            $adapter, $duration_ms, $usage_unknown,
            $cache_read_input_tokens, $cache_creation_input_tokens,
            $binding_stamp, $prompt_template_version, $agent, $agent_sha256, $invocation_id)`,
      )
      .run({
        $run_id: span.runId,
        $card_id: span.cardId,
        $station: span.station,
        $attempt: span.attempt,
        $name: span.name,
        $attributes_json: JSON.stringify(safeAttrs),
        $model: span.usage?.model ?? null,
        $input_tokens: span.usage?.inputTokens ?? null,
        $output_tokens: span.usage?.outputTokens ?? null,
        $cost_usd: span.usage?.costUsd ?? null,
        $adapter: span.adapter ?? null,
        $duration_ms: span.durationMs ?? null,
        $usage_unknown: span.usageUnknown === true ? 1 : 0,
        $cache_read_input_tokens: span.usage?.cacheReadInputTokens ?? null,
        $cache_creation_input_tokens: span.usage?.cacheCreationInputTokens ?? null,
        $binding_stamp: span.bindingStamp ?? null,
        $prompt_template_version: span.promptTemplateVersion ?? null,
        $agent: span.agent ?? null,
        $agent_sha256: span.agentSha256 ?? null,
        $invocation_id: span.invocationId ?? null,
      });
  }

  appendHarnessEvent(event: HarnessEventRowInput): void {
    const insert =
      this.harnessEventInsert ??
      (this.harnessEventInsert = this.journalDb.prepare(
        `INSERT OR IGNORE INTO harness_events
           (run_id, card_id, station, attempt, invocation_id, seq, kind,
            tool_call_id, tool_name, path, exit_code, is_error,
            tokens, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd,
            context_tokens, rate_limit_status, rate_limit_windows_json, phase, decision, gate_code, agent_id, reason, at_ms)
         VALUES
           ($run_id, $card_id, $station, $attempt, $invocation_id, $seq, $kind,
            $tool_call_id, $tool_name, $path, $exit_code, $is_error,
            $tokens, $input_tokens, $output_tokens, $cache_read_input_tokens, $cache_creation_input_tokens, $cost_usd,
            $context_tokens, $rate_limit_status, $rate_limit_windows_json, $phase, $decision, $gate_code, $agent_id, $reason, $at_ms)`,
      ));
    const params = {
      $run_id: event.runId,
      $card_id: event.cardId,
      $station: event.station,
      $attempt: event.attempt,
      $invocation_id: event.invocationId,
      $seq: event.seq,
      $kind: event.kind,
      $tool_call_id: event.toolCallId ?? null,
      $tool_name: event.toolName ?? null,
      $path: event.path ?? null,
      $exit_code: event.exitCode ?? null,
      $is_error: event.isError === undefined ? null : event.isError ? 1 : 0,
      $tokens: event.tokens ?? null,
      $input_tokens: event.breakdown?.inputTokens ?? null,
      $output_tokens: event.breakdown?.outputTokens ?? null,
      $cache_read_input_tokens: event.breakdown?.cacheReadInputTokens ?? null,
      $cache_creation_input_tokens: event.breakdown?.cacheCreationInputTokens ?? null,
      $cost_usd: event.costUsd ?? null,
      $context_tokens: event.contextTokens ?? null,
      $rate_limit_status: event.rateLimitStatus ?? null,
      $rate_limit_windows_json: event.rateLimitWindows === undefined ? null : JSON.stringify(event.rateLimitWindows),
      $phase: event.phase ?? null,
      $decision: event.decision ?? null,
      $gate_code: event.gateCode ?? null,
      $agent_id: event.agentId ?? null,
      $reason: event.reason ?? null,
      $at_ms: event.atMs,
    };
    withBusyRetry(() => insert.run(params));
  }

  getHarnessEventsForRun(runId: string, cardId?: string): StoredHarnessEvent[] {
    const rows = this.journalDb
      .prepare(
        `SELECT run_id, card_id, station, attempt, invocation_id, seq, kind,
                tool_call_id, tool_name, path, exit_code, is_error,
                tokens, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd,
                context_tokens, rate_limit_status, rate_limit_windows_json, phase, decision, gate_code, agent_id, reason, at_ms
         FROM harness_events
         WHERE run_id = $run_id${cardFilter(cardId)}
         ORDER BY id ASC`,
      )
      .all(cardParams(runId, cardId)) as RawHarnessEventRow[];
    return rows.map((r) => ({
      runId: r.run_id,
      cardId: r.card_id,
      station: r.station,
      attempt: r.attempt,
      invocationId: r.invocation_id,
      seq: r.seq,
      kind: r.kind as PersistedHarnessEventKind,
      atMs: r.at_ms,
      toolCallId: r.tool_call_id,
      toolName: r.tool_name,
      path: r.path,
      exitCode: r.exit_code,
      isError: r.is_error === null ? null : r.is_error === 1,
      tokens: r.tokens,
      breakdown:
        r.input_tokens === null
          ? null
          : {
              inputTokens: r.input_tokens,
              outputTokens: r.output_tokens ?? 0,
              cacheReadInputTokens: r.cache_read_input_tokens ?? 0,
              cacheCreationInputTokens: r.cache_creation_input_tokens ?? 0,
            },
      costUsd: r.cost_usd,
      contextTokens: r.context_tokens,
      rateLimitStatus: r.rate_limit_status,
      rateLimitWindows:
        r.rate_limit_windows_json === null
          ? null
          : (parseColumn(r.card_id, 'rate_limit_windows_json', r.rate_limit_windows_json) as RateLimitWindow[]),
      phase: r.phase,
      decision: r.decision,
      gateCode: r.gate_code,
      agentId: r.agent_id,
      reason: r.reason,
    }));
  }

  getStationUsage(
    cardId: string,
    station: string,
    attempt: number,
  ): Record<string, unknown> | null {
    // Cost is the SUM across every usage span for the (card, station, attempt)
    // triple (finding #9). A single attempt can make multiple billed calls
    // (e.g. a tool-loop turn); the previous LIMIT-1-with-no-ORDER-BY picked one
    // non-deterministic row and under-counted. MAX(model) yields a stable model
    // label for the triple; this assumes all spans within one attempt share the
    // same model (the common case — multi-model attempts are not yet supported).
    // n counts the rows that actually carried usage so we can return null when
    // none did (SUM over zero rows is NULL).
    const row = this.journalDb
      .prepare(
        `SELECT
           COUNT(*)             AS n,
           MAX(model)           AS model,
           SUM(input_tokens)    AS input_tokens,
           SUM(output_tokens)   AS output_tokens,
           SUM(cache_read_input_tokens)     AS cache_read_input_tokens,
           SUM(cache_creation_input_tokens) AS cache_creation_input_tokens,
           SUM(cost_usd)        AS cost_usd,
           -- A subflow row stands for its child's calls and carries how many of them have no cost.
           SUM(MAX(COALESCE(json_extract(attributes_json, '$.calls_without_cost'), 0), cost_usd IS NULL)) AS calls_without_cost
         FROM journal
         WHERE card_id = $card_id
           AND station = $station
           AND attempt = $attempt
           AND input_tokens IS NOT NULL AND ${CURRENT_USAGE}`,
      )
      .get({ $card_id: cardId, $station: station, $attempt: attempt }) as {
        n: number;
        model: string | null;
        input_tokens: number | null;
        output_tokens: number | null;
        cache_read_input_tokens: number | null;
        cache_creation_input_tokens: number | null;
        cost_usd: number | null;
        calls_without_cost: number;
      } | undefined;

    // No usage rows for this triple → no cost attribution.
    if (!row || row.n === 0) return null;

    return {
      'gen_ai.usage.input_tokens': row.input_tokens ?? 0,
      'gen_ai.usage.output_tokens': row.output_tokens ?? 0,
      // Not OTel-GenAI standard names, but the cache split is the whole point
      // of issue #5: without it "what fraction of spend is cache reads" is not
      // answerable, and neither is a cross-provider output-cost comparison.
      'gen_ai.usage.cache_read_input_tokens': row.cache_read_input_tokens ?? 0,
      'gen_ai.usage.cache_creation_input_tokens': row.cache_creation_input_tokens ?? 0,
      'gen_ai.request.model': row.model,
      cost_usd: row.cost_usd,
      calls_without_cost: row.calls_without_cost,
    };
  }

  getJournalSpans(cardId: string): StoredJournalSpan[] {
    const rows = this.journalDb
      .prepare(
        `SELECT card_id, station, attempt, name, attributes_json,
                adapter, duration_ms, usage_unknown,
                binding_stamp, prompt_template_version, agent, agent_sha256, invocation_id
         FROM journal
         WHERE card_id = $card_id
         ORDER BY id ASC`,
      )
      .all({ $card_id: cardId }) as {
        card_id: string;
        station: string;
        attempt: number;
        name: string;
        attributes_json: string;
        adapter: string | null;
        duration_ms: number | null;
        usage_unknown: number;
        binding_stamp: string | null;
        prompt_template_version: string | null;
        agent: string | null;
        agent_sha256: string | null;
        invocation_id: string | null;
      }[];

    return rows.map((row) => ({
      cardId: row.card_id,
      station: row.station,
      attempt: row.attempt,
      name: row.name,
      attributes: parseColumn(
        row.card_id,
        'attributes_json',
        row.attributes_json,
      ) as Record<string, unknown>,
      adapter: row.adapter,
      durationMs: row.duration_ms,
      usageUnknown: row.usage_unknown === 1,
      bindingStamp: row.binding_stamp,
      promptTemplateVersion: row.prompt_template_version,
      agent: row.agent,
      agentSha256: row.agent_sha256,
      invocationId: row.invocation_id,
    }));
  }

  getRunUsageTotals(runId: string): { tokens: number } {
    const row = this.journalDb
      .prepare(
        // ALL FOUR token columns. input_tokens is uncached input only (issue
        // #5), so summing just input+output would drop cache reads — the
        // majority of real traffic — and the run budget would stop tripping.
        // Pre-#5 rows carry the old summed total in input_tokens with the two
        // cache columns NULL, so COALESCE keeps them counted exactly once.
        `SELECT
           COALESCE(SUM(
             COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
             + COALESCE(cache_read_input_tokens, 0)
             + COALESCE(cache_creation_input_tokens, 0)
           ), 0) AS tokens
         FROM journal
         WHERE run_id = $run_id AND ${CURRENT_USAGE}`,
      )
      .get({ $run_id: runId }) as { tokens: number };
    return { tokens: row.tokens };
  }

  getSpanBudgetRows(runId: string): SpanBudgetRow[] {
    const rows = this.journalDb
      .prepare(
        `SELECT run_id, station, name, adapter, model, cost_usd, duration_ms, usage_unknown,
                input_tokens IS NOT NULL AS has_usage,
                cache_creation_input_tokens IS NOT NULL AS creation_reported,
                json_extract(attributes_json, '$.child_run_id') AS child_run_id,
                json_extract(attributes_json, '$.calls_without_cost') AS calls_without_cost,
                COALESCE(input_tokens, 0) AS input_tokens,
                COALESCE(output_tokens, 0) AS output_tokens,
                COALESCE(cache_read_input_tokens, 0) AS cache_read,
                COALESCE(cache_creation_input_tokens, 0) AS cache_creation,
                cache_read_input_tokens IS NOT NULL AS cache_split
         FROM journal
         WHERE run_id = $run_id AND ${CURRENT_USAGE}
         ORDER BY rowid`,
      )
      .all({ $run_id: runId }) as Array<{
        run_id: string;
        station: string;
        name: string;
        adapter: string | null;
        model: string | null;
        cost_usd: number | null;
        duration_ms: number | null;
        usage_unknown: number;
        has_usage: number;
        creation_reported: number;
        child_run_id: unknown;
        calls_without_cost: unknown;
        input_tokens: number;
        output_tokens: number;
        cache_read: number;
        cache_creation: number;
        cache_split: number;
      }>;
    return rows.map((r) => ({
      runId: r.run_id,
      station: r.station,
      name: r.name,
      model: r.model,
      costUsd: r.cost_usd,
      durationMs: r.duration_ms,
      usageUnknown: r.usage_unknown === 1,
      hasUsage: r.has_usage === 1,
      cacheCreationReported: r.creation_reported === 1,
      adapter: r.adapter,
      childRunId: typeof r.child_run_id === 'string' ? r.child_run_id : null,
      callsWithoutCost: typeof r.calls_without_cost === 'number' ? r.calls_without_cost : 0,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadInputTokens: r.cache_read,
      cacheCreationInputTokens: r.cache_creation,
      cacheSplit: r.cache_split === 1,
    }));
  }

  getHarnessTimingsForRun(runId: string): HarnessTimings {
    const rows = this.journalDb
      .prepare(
        `SELECT station, name, duration_ms,
                json_extract(attributes_json, '$.ready_waiting') AS ready_waiting,
                json_extract(attributes_json, '$.started_at_ms') AS started_at_ms,
                json_extract(attributes_json, '$.concurrent') AS concurrent
         FROM journal
         WHERE run_id = $run_id
           AND (name = station || '.harness' OR name = station || '.harness-critic')
         ORDER BY id ASC`,
      )
      .all({ $run_id: runId }) as {
        station: string;
        name: string;
        duration_ms: number | null;
        ready_waiting: number | null;
        started_at_ms: number | null;
        concurrent: number | null;
      }[];
    const last = this.journalDb
      .prepare('SELECT MAX(created_at) AS last FROM journal WHERE run_id = $run_id')
      .get({ $run_id: runId }) as { last: number | null };
    return {
      spans: rows.map((row) => ({
        station: row.station,
        role: row.name.endsWith('.harness-critic') ? ('critic' as const) : ('maker' as const),
        durationMs: row.duration_ms,
        readyWaiting: typeof row.ready_waiting === 'number' ? row.ready_waiting : null,
        startedAtMs: typeof row.started_at_ms === 'number' ? row.started_at_ms : null,
        // json_extract returns SQLite's 1 for a JSON true.
        concurrent: row.concurrent === 1,
      })),
      lastSpanAt: last.last,
    };
  }

  getSpanTokenUsageForRun(runId: string): SpanTokenUsage[] {
    const rows = this.journalDb
      .prepare(
        `SELECT card_id, station, name, input_tokens, output_tokens,
                cache_read_input_tokens, cache_creation_input_tokens
         FROM journal
         WHERE run_id = $run_id AND input_tokens IS NOT NULL AND ${CURRENT_USAGE}
         ORDER BY id ASC`,
      )
      .all({ $run_id: runId }) as {
        card_id: string;
        station: string;
        name: string;
        input_tokens: number;
        output_tokens: number | null;
        cache_read_input_tokens: number | null;
        cache_creation_input_tokens: number | null;
      }[];
    return rows.map((row) => ({
      cardId: row.card_id,
      station: row.station,
      name: row.name,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadInputTokens: row.cache_read_input_tokens,
      cacheCreationInputTokens: row.cache_creation_input_tokens,
    }));
  }

  getLatestJournalSpan(runId: string, cardId: string, station: string, attempt: number, names: readonly string[]) {
    const row = this.journalDb
      .prepare(
        `SELECT name, attributes_json FROM journal
         WHERE run_id = ? AND card_id = ? AND station = ? AND attempt = ? AND name IN (${names.map(() => '?').join(', ')})
         ORDER BY id DESC LIMIT 1`,
      )
      .get(runId, cardId, station, attempt, ...names) as { name: string; attributes_json: string } | null;
    return row === null ? null : { name: row.name, attributes: parseColumn(cardId, 'attributes_json', row.attributes_json) as Record<string, unknown> };
  }

  getJournalSpansForRun(runId: string, cardId?: string): StoredJournalSpan[] {
    const rows = this.journalDb
      .prepare(
        `SELECT card_id, station, attempt, name, attributes_json,
                adapter, duration_ms, usage_unknown,
                binding_stamp, prompt_template_version, agent, agent_sha256, invocation_id,
                input_tokens, cache_read_input_tokens, cache_creation_input_tokens,
                output_tokens, model, cost_usd, created_at
         FROM journal
         WHERE run_id = $run_id${cardFilter(cardId)}
         ORDER BY id ASC`,
      )
      .all(cardParams(runId, cardId)) as {
        card_id: string;
        station: string;
        attempt: number;
        name: string;
        attributes_json: string;
        adapter: string | null;
        duration_ms: number | null;
        usage_unknown: number;
        binding_stamp: string | null;
        prompt_template_version: string | null;
        agent: string | null;
        agent_sha256: string | null;
        invocation_id: string | null;
        input_tokens: number | null;
        cache_read_input_tokens: number | null;
        cache_creation_input_tokens: number | null;
        output_tokens: number | null;
        model: string | null;
        cost_usd: number | null;
        created_at: number;
      }[];

    return rows.map((row) => ({
      cardId: row.card_id,
      station: row.station,
      attempt: row.attempt,
      name: row.name,
      attributes: parseColumn(
        row.card_id,
        'attributes_json',
        row.attributes_json,
      ) as Record<string, unknown>,
      adapter: row.adapter,
      durationMs: row.duration_ms,
      usageUnknown: row.usage_unknown === 1,
      bindingStamp: row.binding_stamp,
      promptTemplateVersion: row.prompt_template_version,
      agent: row.agent,
      agentSha256: row.agent_sha256,
      invocationId: row.invocation_id,
      inputTokens: row.input_tokens,
      cacheReadInputTokens: row.cache_read_input_tokens,
      cacheCreationInputTokens: row.cache_creation_input_tokens,
      outputTokens: row.output_tokens,
      model: row.model,
      costUsd: row.cost_usd,
      createdAt: row.created_at,
    }));
  }

  appendIngressLog(entry: IngressLogInput): void {
    // Validate outcome before touching the DB — a bad value leaves no row.
    if (!VALID_INGRESS_OUTCOMES.has(entry.outcome)) {
      throw new Error(
        `invalid IngressOutcome '${entry.outcome}' — must be one of: ${[...VALID_INGRESS_OUTCOMES].join(', ')}`,
      );
    }

    const safeAttrs = filterAttributes(entry.attributes ?? {});

    this.journalDb
      .prepare(
        `INSERT INTO ingress_log (source, event_id, outcome, reason, attributes_json)
         VALUES ($source, $event_id, $outcome, $reason, $attributes_json)`,
      )
      .run({
        $source: entry.source,
        $event_id: entry.eventId ?? null,
        $outcome: entry.outcome,
        $reason: entry.reason ?? null,
        $attributes_json: JSON.stringify(safeAttrs),
      });
  }

  getIngressLog(filter?: IngressLogFilter): StoredIngressLogEntry[] {
    // Bound the result set (The original pre-public hardening work): ingress_log is append-only and unbounded,
    // so a full SELECT would grow without limit. Apply an optional outcome
    // filter, an optional keyset cursor (id > sinceId), and always a LIMIT.
    const conditions: string[] = [];
    const params: Record<string, string | number> = {};

    if (filter?.outcome) {
      conditions.push('outcome = $outcome');
      params.$outcome = filter.outcome;
    }
    if (filter?.eventId !== undefined) {
      conditions.push('event_id = $eventId');
      params.$eventId = filter.eventId;
    }
    if (filter?.sinceId !== undefined) {
      conditions.push('id > $sinceId');
      params.$sinceId = filter.sinceId;
    }
    params.$limit = filter?.limit ?? DEFAULT_INGRESS_LOG_LIMIT;

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = this.journalDb
      .prepare(
        `SELECT source, event_id, outcome, reason, attributes_json
         FROM ingress_log
         ${whereClause}
         ORDER BY id ASC
         LIMIT $limit`,
      )
      .all(params) as {
      source: string;
      event_id: string | null;
      outcome: string;
      reason: string | null;
      attributes_json: string;
    }[];

    return rows.map((row) => ({
      source: row.source,
      eventId: row.event_id,
      outcome: row.outcome as IngressOutcome,
      reason: row.reason,
      attributes: JSON.parse(row.attributes_json) as Record<string, unknown>,
    }));
  }

  getFlowPathForRun(runId: string): string | null {
    const row = this.stateDb
      .prepare(
        `SELECT flow_path FROM ingress_events
         WHERE run_id = $run_id AND flow_path IS NOT NULL
         ORDER BY received_at DESC, rowid DESC LIMIT 1`,
      )
      .get({ $run_id: runId }) as { flow_path: string } | null;
    return row?.flow_path ?? null;
  }

  getFlowIdForRun(runId: string): string | null {
    // Same filter as getFlowPathForRun, whose index covers only rows with a flow_path.
    const row = this.stateDb
      .prepare(
        `SELECT flow_id FROM ingress_events
         WHERE run_id = $run_id AND flow_path IS NOT NULL
         ORDER BY received_at DESC, rowid DESC LIMIT 1`,
      )
      .get({ $run_id: runId }) as { flow_id: string | null } | null;
    return row?.flow_id ?? null;
  }

  findRunForHitlCorrelation(correlationId: string): string | null {
    // card_log rows are append-only; the newest row for this correlation id is
    // the live hold (a re-ask on a later attempt appends a fresh row).
    const row = this.journalDb
      .prepare(
        `SELECT run_id FROM card_log
         WHERE kind = 'terminal' AND reason = $reason
         ORDER BY id DESC LIMIT 1`,
      )
      .get({ $reason: correlationId }) as { run_id: string } | null;
    return row?.run_id ?? null;
  }

  findHitlAskByThreadTs(threadTs: string): HitlAskLookup | null {
    // json_extract over the filtered attributes — the ask span is written by
    // the kernel itself (executeRankStation), so the shape is trusted here;
    // malformed attributes yield null fields and are skipped below. Fetch ALL
    // asks under this thread root, newest first: a fan-out parks several asks
    // on one triggering-message ts, and a bare reply must be disambiguated
    // across them (Fix 4).
    const rows = this.journalDb
      .prepare(
        `SELECT run_id, card_id, attributes_json FROM journal
         WHERE name = 'hitl.ask'
           AND json_extract(attributes_json, '$.ts') = $ts
         ORDER BY id DESC`,
      )
      .all({ $ts: threadTs }) as {
      run_id: string;
      card_id: string;
      attributes_json: string;
    }[];
    if (rows.length === 0) return null;

    type Ask = { runId: string; cardId: string; correlationId: string; shortList: string[] };
    const asks: Ask[] = [];
    for (const row of rows) {
      let attrs: Record<string, unknown>;
      try {
        attrs = JSON.parse(row.attributes_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const correlationId = attrs['correlation_id'];
      if (typeof correlationId !== 'string' || correlationId.length === 0) continue;
      const shortList = Array.isArray(attrs['short_list'])
        ? (attrs['short_list'] as unknown[]).filter((x): x is string => typeof x === 'string')
        : [];
      asks.push({ runId: row.run_id, cardId: row.card_id, correlationId, shortList });
    }
    if (asks.length === 0) return null;

    // Collapse to distinct correlation ids, newest-first (first occurrence wins
    // — a re-ask replaying the same correlation id is one logical ask).
    const distinct: Ask[] = [];
    const seen = new Set<string>();
    for (const ask of asks) {
      if (seen.has(ask.correlationId)) continue;
      seen.add(ask.correlationId);
      distinct.push(ask);
    }

    // A single addressed ask resolves normally — even once answered, so a late
    // bare reply is still journaled 'duplicate' downstream rather than dropped.
    if (distinct.length === 1) {
      return { ambiguous: false, ...distinct[0]! };
    }

    // Several asks share this thread root. A bare reply carries no correlation
    // id, so disambiguate by liveness: an ask is ANSWERED once a hitl.selection
    // span records its correlation id (the same journal signal applyHitlReply
    // writes on a successful pick). Restrict to the correlation ids already
    // fetched for THIS thread root (the pre-public ingress-deduplication review) — there are only ever a
    // handful (one fan-out's worth), so this is a bounded lookup rather than an
    // unfiltered scan of every hitl.selection span ever journaled.
    const answered = new Set<string>();
    const correlationIds = distinct.map((ask) => ask.correlationId);
    const placeholders = correlationIds.map(() => '?').join(', ');
    const selRows = this.journalDb
      .prepare(
        `SELECT DISTINCT json_extract(attributes_json, '$.correlation_id') AS cid
         FROM journal
         WHERE name = 'hitl.selection'
           AND json_extract(attributes_json, '$.correlation_id') IN (${placeholders})`,
      )
      .all(...correlationIds) as { cid: string | null }[];
    for (const sel of selRows) {
      if (typeof sel.cid === 'string' && sel.cid.length > 0) answered.add(sel.cid);
    }
    const live = distinct.filter((ask) => !answered.has(ask.correlationId));

    if (live.length >= 2) {
      // Genuinely ambiguous — refuse and hold, never guess (SPEC never-guess).
      return { ambiguous: true, correlationIds: live.map((a) => a.correlationId) };
    }
    if (live.length === 1) {
      // Exactly one ask is still open; a reply unambiguously targets it.
      return { ambiguous: false, ...live[0]! };
    }
    // Every addressed ask is answered — resolve to the newest so a late reply is
    // journaled 'duplicate' downstream rather than silently dropped.
    return { ambiguous: false, ...distinct[0]! };
  }

  appendCardLog(entry: CardLogEntryInput): void {
    // Screen the entire entry through the sensitive-key filter before binding
    // any column — drops credential keys (api_key, authorization, …) that a
    // caller might inject as forward-compat payload (NFR-5).
    const safe = filterAttributes(entry as unknown as Record<string, unknown>);

    const kind = entry.kind;
    let sourceLane: string | null = null;
    let destLane: string | null = null;
    let reasonClass: string | null = null;
    let verdict: string | null = null;
    let findingsJson: string | null = null;
    let returnTo: string | null = null;
    let reason: string | null = null;
    let causeJson: string | null = null;

    if (kind === 'entered_lane') {
      sourceLane = safe.sourceLane as string;
      destLane = safe.destLane as string;
      reasonClass = safe.reasonClass as string;
    } else if (kind === 'gate_verdict') {
      verdict = safe.verdict as string;
      const rawFindings = (safe.findings as unknown[]) ?? [];
      // Truncate each finding to the shared cap before serialising (NFR-4).
      // Short text is stored verbatim; only strings beyond the cap are sliced.
      findingsJson = JSON.stringify(
        rawFindings.map((f) =>
          typeof f === 'string' ? f.slice(0, CARD_LOG_FINDING_MAX_LENGTH) : String(f),
        ),
      );
      returnTo = (safe.returnTo as string | null) ?? null;
    } else if (kind === 'terminal' || kind === 'skip' || kind === 'fallback') {
      reason = safe.reason as string;
      if (kind !== 'skip') causeJson = JSON.stringify(safe.cause);
    }

    // INSERT OR IGNORE implements idempotency: a duplicate (run_id,card,station,attempt,kind)
    // from a crash/resume replay silently leaves the existing row unchanged (NFR-3).
    this.journalDb
      .prepare(
        `INSERT OR IGNORE INTO card_log
           (run_id, card_id, station, attempt, kind,
            source_lane, dest_lane, reason_class,
            verdict, findings_json, return_to,
            reason, cause_json)
         VALUES
           ($run_id, $card_id, $station, $attempt, $kind,
            $source_lane, $dest_lane, $reason_class,
            $verdict, $findings_json, $return_to,
            $reason, $cause_json)`,
      )
      .run({
        $run_id: entry.runId ?? DEFAULT_RUN_ID,
        $card_id: entry.cardId,
        $station: entry.station,
        $attempt: entry.attempt,
        $kind: kind,
        $source_lane: sourceLane,
        $dest_lane: destLane,
        $reason_class: reasonClass,
        $verdict: verdict,
        $findings_json: findingsJson,
        $return_to: returnTo,
        $reason: reason,
        $cause_json: causeJson,
      });
  }

  getCardLog(cardId: string): StoredCardLogEntry[] {
    const rows = this.journalDb
      .prepare(
        `SELECT run_id, card_id, station, attempt, kind,
                source_lane, dest_lane, reason_class,
                verdict, findings_json, return_to,
                reason, cause_json
         FROM card_log
         WHERE card_id = $card_id
         ORDER BY id ASC`,
      )
      .all({ $card_id: cardId }) as {
        run_id: string;
        card_id: string;
        station: string;
        attempt: number;
        kind: string;
        source_lane: string | null;
        dest_lane: string | null;
        reason_class: string | null;
        verdict: string | null;
        findings_json: string | null;
        return_to: string | null;
        reason: string | null;
        cause_json: string | null;
      }[];

    return rows.map((row): StoredCardLogEntry => {
      const base: CardLogBase = {
        runId: row.run_id,
        cardId: row.card_id,
        station: row.station,
        attempt: row.attempt,
      };

      if (row.kind === 'entered_lane') {
        return {
          ...base,
          kind: 'entered_lane',
          sourceLane: row.source_lane ?? '',
          destLane: row.dest_lane ?? '',
          reasonClass: (row.reason_class ?? 'forward') as ReasonClass,
        };
      }

      if (row.kind === 'gate_verdict') {
        const findings =
          row.findings_json !== null
            ? (parseColumn(row.card_id, 'findings_json', row.findings_json) as string[])
            : [];
        return {
          ...base,
          kind: 'gate_verdict',
          verdict: (row.verdict ?? 'pass') as GateVerdict,
          findings,
          returnTo: row.return_to,
        };
      }

      if (row.kind === 'terminal') {
        return {
          ...base,
          kind: 'terminal',
          reason: row.reason ?? '',
          cause:
            row.cause_json === null ? null : (parseColumn(row.card_id, 'cause_json', row.cause_json) as CardStopCause),
        };
      }

      if (row.kind === 'skip') {
        return {
          ...base,
          kind: 'skip',
          reason: row.reason ?? '',
        };
      }

      if (row.kind === 'fallback' && row.cause_json !== null) {
        return {
          ...base,
          kind: 'fallback',
          reason: row.reason ?? '',
          cause: parseColumn(row.card_id, 'cause_json', row.cause_json) as CardStopCause,
        };
      }

      throw new Error(
        `corrupt card_log row for card '${row.card_id}': unknown kind '${row.kind}'`,
      );
    });
  }

  getCardLogForRun(runId: string, cardId?: string): StoredCardLogEntry[] {
    const rows = this.journalDb
      .prepare(
        `SELECT run_id, card_id, station, attempt, kind,
                source_lane, dest_lane, reason_class,
                verdict, findings_json, return_to,
                reason, cause_json
         FROM card_log
         WHERE run_id = $run_id${cardFilter(cardId)}
         ORDER BY id ASC`,
      )
      .all(cardParams(runId, cardId)) as {
        run_id: string;
        card_id: string;
        station: string;
        attempt: number;
        kind: string;
        source_lane: string | null;
        dest_lane: string | null;
        reason_class: string | null;
        verdict: string | null;
        findings_json: string | null;
        return_to: string | null;
        reason: string | null;
        cause_json: string | null;
      }[];

    return rows.map((row): StoredCardLogEntry => {
      const base: CardLogBase = {
        runId: row.run_id,
        cardId: row.card_id,
        station: row.station,
        attempt: row.attempt,
      };

      if (row.kind === 'entered_lane') {
        return {
          ...base,
          kind: 'entered_lane',
          sourceLane: row.source_lane ?? '',
          destLane: row.dest_lane ?? '',
          reasonClass: (row.reason_class ?? 'forward') as ReasonClass,
        };
      }

      if (row.kind === 'gate_verdict') {
        const findings =
          row.findings_json !== null
            ? (parseColumn(row.card_id, 'findings_json', row.findings_json) as string[])
            : [];
        return {
          ...base,
          kind: 'gate_verdict',
          verdict: (row.verdict ?? 'pass') as GateVerdict,
          findings,
          returnTo: row.return_to,
        };
      }

      if (row.kind === 'terminal') {
        return {
          ...base,
          kind: 'terminal',
          reason: row.reason ?? '',
          cause:
            row.cause_json === null ? null : (parseColumn(row.card_id, 'cause_json', row.cause_json) as CardStopCause),
        };
      }

      if (row.kind === 'skip') {
        return {
          ...base,
          kind: 'skip',
          reason: row.reason ?? '',
        };
      }

      if (row.kind === 'fallback' && row.cause_json !== null) {
        return {
          ...base,
          kind: 'fallback',
          reason: row.reason ?? '',
          cause: parseColumn(row.card_id, 'cause_json', row.cause_json) as CardStopCause,
        };
      }

      throw new Error(
        `corrupt card_log row for card '${row.card_id}': unknown kind '${row.kind}'`,
      );
    });
  }

  getStateDb(): Database {
    return this.stateDb;
  }

  /** Whether a table exists in the state DB (sqlite_master lookup). */
  private stateTableExists(name: string): boolean {
    const row = this.stateDb
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $n`)
      .get({ $n: name });
    return row != null;
  }

  /**
   * Delete every row belonging to `runId` across both physical databases.
   *
   * Idempotent — safe to re-run. Every statement is an unconditional
   * `DELETE ... WHERE run_id = ?`, so a second call after a complete or partial
   * delete simply removes whatever rows survived and is a no-op once clean.
   *
   * Split-DB atomicity (finding #9): a transaction cannot span the two SQLite
   * files, so a crash *between* them would leave a run half-deleted with no
   * engine-level reconciliation. We therefore delete the JOURNAL db FIRST and the
   * STATE db (which holds the authoritative `runs` and `cards` rows) SECOND. An
   * interrupted delete thus leaves the authoritative state rows intact as the
   * recoverable source of truth; re-running deleteRun (idempotent, above) then
   * cleans up the remainder. Ordering it the other way would orphan journal rows
   * under a run_id whose authoritative rows are already gone.
   */
  getRunsReferencingChild(runId: string): string[] {
    const rows = this.journalDb
      .prepare(
        `SELECT DISTINCT run_id FROM journal
         WHERE run_id != $r AND json_extract(attributes_json, '$.child_run_id') = $r
         ORDER BY run_id`,
      )
      .all({ $r: runId }) as Array<{ run_id: string }>;
    return rows.map((r) => r.run_id);
  }

  deleteRun(runId: string): void {
    // Journal DB first (append-only, non-authoritative).
    this.journalDb.transaction(() => {
      this.journalDb.prepare('DELETE FROM journal WHERE run_id = $r').run({ $r: runId });
      this.journalDb.prepare('DELETE FROM card_log WHERE run_id = $r').run({ $r: runId });
      this.journalDb.prepare('DELETE FROM work_summaries WHERE run_id = $r').run({ $r: runId });
      this.journalDb.prepare('DELETE FROM harness_events WHERE run_id = $r').run({ $r: runId });
    })();

    // State DB second (authoritative — recoverable source of truth if interrupted).
    this.stateDb.transaction(() => {
      this.stateDb.prepare('DELETE FROM cards WHERE run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM station_outputs WHERE run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM outbox WHERE run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM outbox_unresolved WHERE run_id = $r').run({ $r: runId });
      // checkpoints lives in the state DB but is owned by the checkpoint layer
      // (ensureCheckpointSchema runs against stateDb), NOT by STATE_DDL — so a
      // state DB whose executor never ran has no checkpoints table yet. Guard
      // the delete on existence so deleteRun stays a safe no-op (AC-4) on such a
      // DB. Without this delete a later run reusing the same
      // (run_id, flow, card, station, attempt) reads a stale binding stamp and
      // could skip-on-resume over deleted work (finding #3).
      if (this.stateTableExists('checkpoints')) {
        this.stateDb.prepare('DELETE FROM checkpoints WHERE run_id = $r').run({ $r: runId });
      }
      this.stateDb.prepare('DELETE FROM active_workers WHERE run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM pending_hitl_resumes WHERE run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM resume_notices WHERE run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM run_settings WHERE run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM run_cleanups WHERE run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM subflow_holds WHERE run_id = $r OR child_run_id = $r').run({ $r: runId });
      this.stateDb.prepare('DELETE FROM runs WHERE run_id = $r').run({ $r: runId });
    })();
  }

  close(): void {
    this.stateDb.close();
    this.journalDb.close();
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Retry a bootstrap pragma on a SQLITE_BUSY ("database is locked") thrown
 * during the COLD-START race: `docs/single-host-concurrency.md` documents N
 * concurrent `conduit run`/`resume` processes against ONE shared DB file pair
 * as a supported deployment pattern, and the very first time two such
 * processes race to create/initialize a brand-new DB file, one can hit
 * SQLITE_BUSY on the connection's OWN bootstrap pragma — before `PRAGMA
 * busy_timeout` has taken effect FOR THAT CONNECTION (busy_timeout governs how
 * a connection waits on FUTURE lock contention, not this initial establishment
 * moment). Once the pragma succeeds, SQLite's own busy_timeout handles every
 * subsequent statement automatically — this wrapper exists ONLY to get a fresh
 * connection through that one unprotected bootstrap window.
 *
 * Uses the shared `withBusyRetry` (busy-retry.ts) so the busy-detection and
 * bounded-backoff logic lives in one tested place. The cold-start throw can
 * arrive WITHOUT a populated `.code`, so `isBusyError`'s message fallback is
 * load-bearing here. A generous 20-attempt budget with a small, tight backoff
 * mirrors the original bootstrap loop that stabilised the cold-start race
 * (harness-projectroot-binding.test.ts AC1): react fast, but keep retrying long
 * enough for the racing process to finish its own bootstrap.
 */
const COLD_START_RETRY: Parameters<typeof withBusyRetry>[1] = {
  attempts: 20,
  baseDelayMs: 10,
  maxDelayMs: 150,
};

/** The oldest state DB version the migration ladder in openConduitDB accepts. */
const OLDEST_MIGRATABLE_SCHEMA_VERSION = 2;

/** The databases have a schema this binary cannot read. */
export class SchemaMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaMismatchError';
  }
}

/**
 * The error for a state DB this binary cannot open (issue #50). It names which
 * side is newer and what to do. The path is deliberately unquoted: the CLI's
 * buildProductionDeps appends a bare-metal CONDUIT_STATE_DB hint to any open
 * error containing the path in single quotes, which is wrong for this case.
 */
function stateSchemaMismatchMessage(stateDbPath: string, found: number): string {
  const head = `conduit state DB schema mismatch: the state DB at ${stateDbPath} is at schema version ${found}, `;
  if (found > SCHEMA_VERSION) {
    return (
      head +
      `and this conduit binary supports up to version ${SCHEMA_VERSION}. ` +
      `The DB was written by a newer Conduit: upgrade the conduit binary or engine image ` +
      `to that version or later. Migrations run forward only, so rolling back past a ` +
      `schema migration is not supported. The DB's version was left unchanged.`
    );
  }
  return (
    head +
    `and this conduit binary migrates versions ${OLDEST_MIGRATABLE_SCHEMA_VERSION} through ` +
    `${SCHEMA_VERSION - 1} to ${SCHEMA_VERSION} automatically on open. Version ${found} is ` +
    `older than the oldest version this binary can migrate, so no migration ran. ` +
    `Point conduit at a new file to start a new state DB; the old DB's version was left unchanged.`
  );
}

/**
 * Open (or create) the split Conduit persistence layer.
 *
 * Fresh state DB (user_version = 0): initialise schema and stamp SCHEMA_VERSION.
 * Existing state DB (user_version = SCHEMA_VERSION): connect as-is.
 * Migratable state DBs (user_version = 2..SCHEMA_VERSION - 1): apply the
 * migration ladder and stamp SCHEMA_VERSION. Additive ALTER TABLE steps are
 * safe to re-run when guarded against "duplicate column" errors.
 * Incompatible state DB (user_version < 2 or > SCHEMA_VERSION): throw the
 *   stateSchemaMismatchMessage error, which says which side is newer; the
 *   version is left untouched.
 *
 * Journal DB: JOURNAL_DDL is always executed — every statement uses
 * CREATE TABLE/INDEX IF NOT EXISTS so it is fully idempotent and self-heals
 * existing journals that pre-date a new table (e.g. card_log added in v3).
 */
export function openConduitDB({
  stateDbPath,
  journalDbPath,
}: {
  stateDbPath: string;
  journalDbPath: string;
}): ConduitDB {
  // ── State DB ─────────────────────────────────────────────────────────────
  // (a pre-public engine review finding 4a): bun:sqlite's open failure ("unable to open database
  // file") names neither the path nor which of the two DBs it was. Wrap the
  // open so every caller of openConduitDB — not just the production binary —
  // gets a message that at least identifies the file it tried. The env-var
  // hint (CONDUIT_STATE_DB) is added one layer up, in buildProductionDeps,
  // which is the only caller that knows which env var supplied the path.
  let stateDb: Database;
  try {
    stateDb = new Database(stateDbPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`unable to open state database file '${stateDbPath}': ${msg}`);
  }
  withBusyRetry(() => stateDb.exec('PRAGMA busy_timeout = 5000'), COLD_START_RETRY);
  // WAL mode before any transaction: concurrent state-DB readers (tick planner)
  // must not be blocked by BEGIN IMMEDIATE writers (atomic claim). SPEC §11.
  withBusyRetry(() => stateDb.exec('PRAGMA journal_mode = WAL'), COLD_START_RETRY);
  // NOTE (finding #30): we deliberately do NOT enable `PRAGMA foreign_keys`.
  // The schema declares no REFERENCES constraints — the natural parent for
  // journal/work_summaries rows is `cards`, which lives in a SEPARATE physical
  // database file (the journal DB). SQLite foreign keys cannot span database
  // files, so a referential constraint here would be impossible to express and
  // turning the pragma on would only be misleading (it would enforce nothing).
  // Cross-store integrity is maintained by the kernel, not the engine.

  const { user_version } = stateDb.query('PRAGMA user_version').get() as {
    user_version: number;
  };

  // Track which migrations need to run.
  let needsV3ToV4Migration = false;
  let needsV4ToV5Migration = false;
  let needsV5ToV6Migration = false;
  let needsV6ToV7Migration = false;
  let needsV7ToV8Migration = false;
  let needsV8ToV9Migration = false;
  let needsV9ToV10Migration = false;
  let needsV10ToV11Migration = false;
  let needsV11ToV12Migration = false;
  let needsV12ToV13Migration = false;

  const tableExists = (name: string): boolean => {
    const row = stateDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(name);
    return row !== undefined && row !== null;
  };
  const colExists = (table: string, col: string): boolean => {
    const cols = stateDb.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return cols.some((c) => c.name === col);
  };

  if (user_version === 0) {
    // Fresh DB — create schema then stamp version.
    stateDb.exec(STATE_DDL);
    stateDb.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  } else if (user_version === 2) {
    // Additive v2→v3 migration: add rework_count column to existing cards table.
    // SQLite does not support IF NOT EXISTS on ALTER TABLE ADD COLUMN, so we catch
    // the "duplicate column name" error and treat it as a no-op (idempotent).
    try {
      stateDb.exec(
        'ALTER TABLE cards ADD COLUMN rework_count INTEGER NOT NULL DEFAULT 0',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name')) throw err;
    }
    needsV3ToV4Migration = true;
    needsV4ToV5Migration = true;
    needsV5ToV6Migration = true;
    needsV6ToV7Migration = true;
    needsV7ToV8Migration = true;
    needsV8ToV9Migration = true;
    needsV9ToV10Migration = true;
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 3) {
    needsV3ToV4Migration = true;
    needsV4ToV5Migration = true;
    needsV5ToV6Migration = true;
    needsV6ToV7Migration = true;
    needsV7ToV8Migration = true;
    needsV8ToV9Migration = true;
    needsV9ToV10Migration = true;
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 4) {
    needsV4ToV5Migration = true;
    needsV5ToV6Migration = true;
    needsV6ToV7Migration = true;
    needsV7ToV8Migration = true;
    needsV8ToV9Migration = true;
    needsV9ToV10Migration = true;
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 5) {
    needsV5ToV6Migration = true;
    needsV6ToV7Migration = true;
    needsV7ToV8Migration = true;
    needsV8ToV9Migration = true;
    needsV9ToV10Migration = true;
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 6) {
    needsV6ToV7Migration = true;
    needsV7ToV8Migration = true;
    needsV8ToV9Migration = true;
    needsV9ToV10Migration = true;
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 7) {
    needsV7ToV8Migration = true;
    needsV8ToV9Migration = true;
    needsV9ToV10Migration = true;
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 8) {
    needsV8ToV9Migration = true;
    needsV9ToV10Migration = true;
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 9) {
    needsV9ToV10Migration = true;
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 10) {
    needsV10ToV11Migration = true;
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 11) {
    needsV11ToV12Migration = true;
    needsV12ToV13Migration = true;
  } else if (user_version === 12) {
    needsV12ToV13Migration = true;
  } else if (user_version < 13 || user_version > SCHEMA_VERSION) {
    stateDb.close();
    throw new SchemaMismatchError(stateSchemaMismatchMessage(stateDbPath, user_version));
  }

  if (needsV3ToV4Migration) {
    // Each ALTER in its own try/catch — wrapping both in one would fail the
    // idempotency test when only the first column is already present.
    try {
      stateDb.exec(
        "ALTER TABLE ingress_events ADD COLUMN spawn_state TEXT NOT NULL DEFAULT 'accepted'",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name')) throw err;
    }
    try {
      stateDb.exec(
        'ALTER TABLE ingress_events ADD COLUMN spawn_attempts INTEGER NOT NULL DEFAULT 0',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name')) throw err;
    }
  }

  if (needsV4ToV5Migration) {
    // Additive v4→v5 migration: add pid column to active_workers for dead-PID detection.
    // Two non-fatal cases: column already exists (idempotency), or the table
    // doesn't exist yet (legacy DB fixtures from before active_workers was added).
    try {
      stateDb.exec('ALTER TABLE active_workers ADD COLUMN pid INTEGER');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
    }
  }

  if (needsV5ToV6Migration) {
    // v5→v6: add run_id to all per-run tables. Tables that need a composite PK
    // or composite UNIQUE change require TABLE-RECREATE (SQLite cannot ALTER
    // those in place). Each recreate is guarded: if the table doesn't exist yet
    // (legacy partial fixtures), we skip the copy and let STATE_DDL create it
    // fresh. If run_id is already present (idempotent re-run), we skip too.

    // TABLE-RECREATE for cards (PK: id → (run_id, id)):
    if (tableExists('cards') && !colExists('cards', 'run_id')) {
      stateDb.exec(`
        CREATE TABLE IF NOT EXISTS cards_v6 (
          run_id       TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
          id           TEXT NOT NULL,
          parent_id    TEXT,
          lane         TEXT NOT NULL,
          status       TEXT NOT NULL,
          attempt      INTEGER NOT NULL DEFAULT 0,
          wave         INTEGER NOT NULL DEFAULT 0,
          owned_paths  TEXT NOT NULL DEFAULT '[]',
          rework_count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (run_id, id)
        )
      `);
      stateDb.exec(`
        INSERT OR IGNORE INTO cards_v6 (run_id, id, parent_id, lane, status, attempt, wave, owned_paths, rework_count)
        SELECT '${DEFAULT_RUN_ID}', id, parent_id, lane, status, attempt, wave, owned_paths, rework_count
        FROM cards
      `);
      stateDb.exec('DROP TABLE IF EXISTS cards');
      stateDb.exec('ALTER TABLE cards_v6 RENAME TO cards');
    }

    // TABLE-RECREATE for active_workers (PK: (card_id, station) → (run_id, card_id, station)):
    if (tableExists('active_workers') && !colExists('active_workers', 'run_id')) {
      stateDb.exec(`
        CREATE TABLE IF NOT EXISTS active_workers_v6 (
          run_id      TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
          card_id     TEXT NOT NULL,
          station     TEXT NOT NULL,
          worker_id   TEXT NOT NULL,
          started_at  INTEGER NOT NULL DEFAULT (unixepoch()),
          lease_until INTEGER NOT NULL,
          pid         INTEGER,
          PRIMARY KEY (run_id, card_id, station)
        )
      `);
      stateDb.exec(`
        INSERT OR IGNORE INTO active_workers_v6 (run_id, card_id, station, worker_id, started_at, lease_until, pid)
        SELECT '${DEFAULT_RUN_ID}', card_id, station, worker_id, started_at, lease_until, pid
        FROM active_workers
      `);
      stateDb.exec('DROP TABLE IF EXISTS active_workers');
      stateDb.exec('ALTER TABLE active_workers_v6 RENAME TO active_workers');
      stateDb.exec(`CREATE INDEX IF NOT EXISTS idx_active_workers_station ON active_workers(station)`);
    }

    // TABLE-RECREATE for outbox (UNIQUE: idempotency_key → (run_id, idempotency_key)):
    if (tableExists('outbox') && !colExists('outbox', 'run_id')) {
      stateDb.exec(`
        CREATE TABLE IF NOT EXISTS outbox_v6 (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id           TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
          idempotency_key  TEXT NOT NULL,
          payload_json     TEXT NOT NULL,
          created_at       INTEGER NOT NULL DEFAULT (unixepoch()),
          delivered_at     INTEGER,
          UNIQUE (run_id, idempotency_key)
        )
      `);
      stateDb.exec(`
        INSERT OR IGNORE INTO outbox_v6 (run_id, idempotency_key, payload_json, created_at, delivered_at)
        SELECT '${DEFAULT_RUN_ID}', idempotency_key, payload_json, created_at, delivered_at
        FROM outbox
      `);
      stateDb.exec('DROP TABLE IF EXISTS outbox');
      stateDb.exec('ALTER TABLE outbox_v6 RENAME TO outbox');
    }

    // TABLE-RECREATE for station_outputs (UNIQUE: (card_id, station, attempt) → (run_id, card_id, station, attempt)):
    if (tableExists('station_outputs') && !colExists('station_outputs', 'run_id')) {
      stateDb.exec(`
        CREATE TABLE IF NOT EXISTS station_outputs_v6 (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id         TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
          card_id        TEXT NOT NULL,
          station        TEXT NOT NULL,
          attempt        INTEGER NOT NULL,
          findings_hash  TEXT NOT NULL,
          payload_json   TEXT NOT NULL DEFAULT '{}',
          return_to      TEXT,
          binding_stamp  TEXT,
          created_at     INTEGER NOT NULL DEFAULT (unixepoch()),
          UNIQUE (run_id, card_id, station, attempt)
        )
      `);
      stateDb.exec(`
        INSERT OR IGNORE INTO station_outputs_v6 (run_id, card_id, station, attempt, findings_hash, payload_json, return_to, binding_stamp, created_at)
        SELECT '${DEFAULT_RUN_ID}', card_id, station, attempt, findings_hash, payload_json, return_to, binding_stamp, created_at
        FROM station_outputs
      `);
      stateDb.exec('DROP TABLE IF EXISTS station_outputs');
      stateDb.exec('ALTER TABLE station_outputs_v6 RENAME TO station_outputs');
    }

    // Create runs table (additive — idempotent via IF NOT EXISTS):
    stateDb.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id            TEXT PRIMARY KEY,
        flow              TEXT NOT NULL,
        project_root      TEXT,
        input_fingerprint TEXT NOT NULL,
        status            TEXT NOT NULL,
        outcome           TEXT,
        created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
        holder_pid        INTEGER,
        lease_acquired_at INTEGER
      )
    `);

  }

  if (needsV6ToV7Migration) {
    stateDb.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id            TEXT PRIMARY KEY,
        flow              TEXT NOT NULL,
        project_root      TEXT,
        input_fingerprint TEXT NOT NULL,
        status            TEXT NOT NULL,
        outcome           TEXT,
        created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
        holder_pid        INTEGER,
        lease_acquired_at INTEGER
      )
    `);
    if (!colExists('runs', 'project_root')) {
      try {
        stateDb.exec('ALTER TABLE runs ADD COLUMN project_root TEXT');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('duplicate column name')) throw err;
      }
    }
  }

  if (needsV7ToV8Migration) {
    // Additive v7→v8 migration: add holder_pid/lease_acquired_at to runs for the
    // per-run advisory lease lock (the original run-lock and busy-retry work). Both nullable — a run with no
    // recorded holder is simply unlocked. Guarded the same way as every other
    // additive ALTER above: a "duplicate column name" means a fresh CREATE TABLE
    // (above) already had the column, so the ALTER is a harmless no-op.
    try {
      stateDb.exec('ALTER TABLE runs ADD COLUMN holder_pid INTEGER');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name')) throw err;
    }
    try {
      stateDb.exec('ALTER TABLE runs ADD COLUMN lease_acquired_at INTEGER');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name')) throw err;
    }
  }

  if (needsV8ToV9Migration) {
    // Additive v8→v9 migration (the original ingress-attribution work): attribution columns on
    // ingress_events so re-drive can relaunch the owning flow with its original
    // payload and derived run id. All nullable — pre-v9 rows simply have no
    // attribution. Guarded per-column like every other additive ALTER above;
    // 'no such table' covers legacy fixtures from before ingress_events existed
    // (STATE_DDL is not re-run on migrated DBs, matching active_workers in v5).
    for (const column of [
      'flow_id TEXT',
      'flow_path TEXT',
      'run_id TEXT',
      'substrate_json TEXT',
    ]) {
      try {
        stateDb.exec(`ALTER TABLE ingress_events ADD COLUMN ${column}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
      }
    }
  }

  if (needsV9ToV10Migration) {
    // Additive v9→v10 migration: add release_at to cards for the fan-out
    // cache-warming stagger. Nullable — pre-v10 rows (and non-staggered children)
    // simply have no dispatch gate and run immediately. Guarded per-column like
    // every other additive ALTER above.
    try {
      stateDb.exec('ALTER TABLE cards ADD COLUMN release_at INTEGER');
    } catch (err) {
      // 'duplicate column name' = a fresh CREATE TABLE already had it (idempotent).
      // 'no such table' = a legacy fixture predating the cards table (matches the
      // v4→v5 active_workers guard); STATE_DDL is not re-run on migrated DBs.
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
    }
    // Hot-path indexes for the dispatch/gate/fan-out queries (idempotent; guarded
    // against the legacy no-cards-table fixtures the ALTER above tolerates). Must
    // run AFTER the release_at ALTER — idx_cards_dispatch references that column.
    try {
      stateDb.exec('CREATE INDEX IF NOT EXISTS idx_cards_dispatch ON cards(run_id, status, id, release_at)');
      stateDb.exec('CREATE INDEX IF NOT EXISTS idx_cards_parent ON cards(run_id, parent_id, id)');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('no such table')) throw err;
    }
  }

  if (needsV10ToV11Migration) {
    // Additive v10→v11 migration (issue #36): the keyed-run state table. A new
    // table rather than new columns, so IF NOT EXISTS makes it idempotent.
    stateDb.exec(`
      CREATE TABLE IF NOT EXISTS ingress_keyed_runs (
        run_id           TEXT PRIMARY KEY,
        flow_id          TEXT NOT NULL,
        flow_path        TEXT NOT NULL,
        run_key_json     TEXT NOT NULL,
        max_passes       INTEGER,
        pending_event_id TEXT,
        blocked_alerted  INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS run_pass_events (
        event_id TEXT PRIMARY KEY,
        run_id   TEXT NOT NULL,
        pass     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_pass_events_run ON run_pass_events(run_id, pass);
    `);
  }

  if (needsV11ToV12Migration) {
    // Additive v11→v12 migration (issue #83): the run lease holder's process
    // start time. Nullable: a lease taken before v12 has none, and the liveness
    // check falls back to the pid probe for it. Guarded like the v7→v8 ALTERs.
    try {
      stateDb.exec('ALTER TABLE runs ADD COLUMN holder_start_time INTEGER');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name')) throw err;
    }
  }

  if (needsV12ToV13Migration) {
    // Additive v12→v13 migration (issue #180): the keyed harness session table.
    // A new table, so IF NOT EXISTS makes it idempotent.
    stateDb.exec(`
      CREATE TABLE IF NOT EXISTS harness_sessions (
        flow              TEXT NOT NULL,
        station           TEXT NOT NULL,
        session_key       TEXT NOT NULL,
        session_id        TEXT,
        updated_at        INTEGER,
        holder_pid        INTEGER,
        holder_start_time INTEGER,
        lease_acquired_at INTEGER,
        PRIMARY KEY (flow, station, session_key)
      );
    `);
  }

  // Early v14 databases can also lack this evidence. Never infer it for an old lease.
  if (tableExists('active_workers') && !colExists('active_workers', 'pid_start_time')) {
    try {
      stateDb.exec('ALTER TABLE active_workers ADD COLUMN pid_start_time INTEGER');
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('duplicate column name'))) throw err;
    }
  }
  for (const column of ['holder_clock', 'holder_cgroup', 'halt_cause']) {
    if (colExists('runs', column)) continue;
    try {
      stateDb.exec(`ALTER TABLE runs ADD COLUMN ${column} TEXT`);
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('duplicate column name'))) throw err;
    }
  }

  if (user_version >= 2 && user_version < 14) {
    // v14 (#221). Only manual resumes can use the old shared run_meta version pin.
    for (const column of [
      'flow_version INTEGER',
      'resume_attempts INTEGER NOT NULL DEFAULT 0',
      'resume_stopped INTEGER NOT NULL DEFAULT 0',
      'resume_claim TEXT',
    ]) {
      try {
        stateDb.exec(`ALTER TABLE runs ADD COLUMN ${column}`);
      } catch (err) {
        if (!(err instanceof Error && err.message.includes('duplicate column name'))) throw err;
      }
    }
  }

  if (user_version >= 2 && user_version < 15) {
    // v15 (issue #217): the typed stop causes. Nullable, no backfill: NULL means "not recorded".
    for (const table of ['cards', 'runs']) {
      if (!tableExists(table) || colExists(table, 'stop_cause_json')) continue;
      try {
        stateDb.exec(`ALTER TABLE ${table} ADD COLUMN stop_cause_json TEXT`);
      } catch (err) {
        if (!(err instanceof Error && err.message.includes('duplicate column name'))) throw err;
      }
    }
  }

  if (user_version >= 2 && user_version < 16) {
    // v16 (issue #226). Time driven before the upgrade was never recorded, so it counts as 0.
    for (const column of ['driven_seconds INTEGER NOT NULL DEFAULT 0', 'tokens_before_allowance REAL NOT NULL DEFAULT 0']) {
      try {
        stateDb.exec(`ALTER TABLE runs ADD COLUMN ${column}`);
      } catch (err) {
        if (!(err instanceof Error && err.message.includes('duplicate column name'))) throw err;
      }
    }
  }

  if (user_version >= 2 && user_version < 18) {
    // v18 (issue #236).
    try {
      stateDb.exec('ALTER TABLE runs ADD COLUMN cost_before_allowance REAL NOT NULL DEFAULT 0');
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('duplicate column name'))) throw err;
    }
  }

  // v17 (issue #220): setting values per run and pass. No backfill: a run without a row resolves on its first resume.
  stateDb.exec(`
    CREATE TABLE IF NOT EXISTS run_settings (
      run_id TEXT NOT NULL, pass INTEGER NOT NULL, settings_json TEXT NOT NULL,
      PRIMARY KEY (run_id, pass)
    )
  `);

  // v19 (issue #219): one row per flow with a schedule binding, written by src/ingress/scheduler.ts. Times are unix
  // milliseconds. last_due_at is NULL for a poll, which does not catch up on missed times.
  stateDb.exec(`
    CREATE TABLE IF NOT EXISTS ingress_schedules (
      flow_id TEXT PRIMARY KEY, cron TEXT NOT NULL, timezone TEXT NOT NULL, last_due_at INTEGER,
      last_poll_at INTEGER, last_poll_outcome TEXT, last_poll_items INTEGER, poll_failing INTEGER NOT NULL DEFAULT 0
    )
  `);

  if (user_version >= 2 && user_version < 20) {
    // v20 (issue #222). No backfill: src/run/retention.ts reads the journal's times for an older run.
    try {
      stateDb.exec('ALTER TABLE runs ADD COLUMN last_active_at INTEGER');
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('duplicate column name'))) throw err;
    }
  }

  // v20 (issue #222), on new and upgraded databases alike.
  // run_cleanups: a run whose folder was cleaned. The row is written before the
  // first file goes. folder_run_id is the run the folder is named after, which
  // differs for a subflow child, whose files are in its parent's folder.
  // finished_at is NULL while files that should go are left.
  // prior_lease_json is the lease the run had before the cleanup took it.
  // retention_passes: one row per flow, with when the listener last started a
  // pass and the lease of the process cleaning that flow now.
  stateDb.exec(`
    CREATE TABLE IF NOT EXISTS run_cleanups (
      run_id TEXT PRIMARY KEY, folder_run_id TEXT NOT NULL, started_at INTEGER NOT NULL,
      finished_at INTEGER, keep_json TEXT NOT NULL, prior_lease_json TEXT
    );
    CREATE TABLE IF NOT EXISTS retention_passes (
      flow TEXT PRIMARY KEY, last_pass_at INTEGER,
      holder_pid INTEGER, holder_start_time INTEGER, holder_clock TEXT
    );
  `);

  // v21 (issue #9): the outbox keys of a run whose effects an older version did not record as its own.
  stateDb.exec(OUTBOX_UNRESOLVED_DDL);

  if (user_version >= 2 && user_version < SCHEMA_VERSION) {
    // The only stamp on the migration ladder. Every migratable DB passes through this branch, and stamping in an
    // earlier branch would mark the DB current before the later migrations ran, so an interrupted upgrade would
    // never be retried. The v21 rows change in the same transaction as the stamp, and the version is read again
    // under the write lock: a second process must not take the rows this one has moved for old ones.
    withBusyRetry(() => stateDb.transaction(() => {
      const now = stateDb.query('PRAGMA user_version').get() as { user_version: number };
      if (now.user_version < 21 && ['outbox', 'cards', 'runs'].every(tableExists)) assignOutboxOwners(stateDb);
      stateDb.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }).immediate());
  }

  // v14. Install these on both new and upgraded databases. A hold must
  // remember the exact child attempt, and a stop must survive a journal outage.
  stateDb.exec(`
    CREATE TABLE IF NOT EXISTS subflow_holds (
      run_id TEXT NOT NULL, card_id TEXT NOT NULL, station TEXT NOT NULL,
      child_run_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      PRIMARY KEY (run_id, card_id)
    );
    CREATE TABLE IF NOT EXISTS pending_hitl_resumes (
      run_id TEXT NOT NULL, card_id TEXT NOT NULL, station TEXT NOT NULL, attempt INTEGER NOT NULL,
      PRIMARY KEY (run_id, card_id)
    );
    CREATE TABLE IF NOT EXISTS resume_notices (
      run_id TEXT PRIMARY KEY, source TEXT NOT NULL, event_id TEXT NOT NULL,
      flow_id TEXT, reason TEXT NOT NULL
    );
  `);

  // Hot-path partial index (the pre-public ingress-deduplication review), run UNCONDITIONALLY: STATE_DDL only
  // executes on a fresh DB (v0), so an index added there never reaches an
  // already-migrated state DB (same gap idx_active_workers_station had, worked
  // around above by adding it inside the v5→v6 branch). This one has no single
  // migration branch to hang off, so self-heal it here instead, on every open.
  // Guarded like the v8→v9 ALTERs: 'no such table'/'no such column' cover legacy
  // fixtures that pre-date ingress_events or its run_id column.
  try {
    stateDb.exec(
      `CREATE INDEX IF NOT EXISTS idx_ingress_events_run_id
       ON ingress_events(run_id, received_at DESC) WHERE flow_path IS NOT NULL`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('no such table') && !msg.includes('no such column')) throw err;
  }

  // Sweep-path partial index (the pre-public run-slot and HITL review) — same unconditional self-heal
  // rationale and guards as idx_ingress_events_run_id above.
  try {
    stateDb.exec(
      `CREATE INDEX IF NOT EXISTS idx_ingress_events_redrivable
       ON ingress_events(spawn_state, received_at) WHERE spawn_state IN ('accepted', 'failed')`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('no such table') && !msg.includes('no such column')) throw err;
  }

  // ── Journal DB ───────────────────────────────────────────────────────────
  // Same wrap as the state DB above (a pre-public engine review finding 4a).
  let journalDb: Database;
  try {
    journalDb = new Database(journalDbPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`unable to open journal database file '${journalDbPath}': ${msg}`);
  }
  // WAL mode first — this persists to the file so concurrent state-DB locks
  // never block journal appends.
  withBusyRetry(() => journalDb.exec('PRAGMA journal_mode = WAL'), COLD_START_RETRY);
  withBusyRetry(() => journalDb.exec('PRAGMA busy_timeout = 5000'), COLD_START_RETRY);

  // Journal DB — v5→v6 migrations (MUST run before JOURNAL_DDL):
  //
  // JOURNAL_DDL contains two composite indexes that reference run_id on both
  // `journal` and `card_log`:
  //   CREATE INDEX … idx_journal_run_card ON journal(run_id, card_id)
  //   CREATE INDEX … idx_card_log_run_card ON card_log(run_id, card_id)
  // On an existing v5 journal DB neither table has run_id yet, so those index
  // statements would fail with "no such column: run_id". Both migrations must
  // complete BEFORE the JOURNAL_DDL exec below.

  // (a) journal — ADDITIVE ALTER: the journal table is a plain append log with
  // id AUTOINCREMENT; it has no UNIQUE/PK constraint involving run_id, so an
  // ALTER ADD COLUMN is sufficient (no table-recreate needed).
  try {
    journalDb.exec(`ALTER TABLE journal ADD COLUMN run_id TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}'`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 'duplicate column name' → already migrated or JOURNAL_DDL created it fresh; idempotent.
    // 'no such table'        → journal doesn't exist yet; JOURNAL_DDL will create it with run_id.
    if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
  }

  // (a') work_summaries — ADDITIVE ALTER (v7 follow-up to the v6 run-namespacing
  // work): same plain-append-log shape as journal, so the same idempotent ALTER
  // applies. Without this, deleteRun's work_summaries delete would leak rows
  // written by pre-v7 DBs under no run_id.
  try {
    journalDb.exec(`ALTER TABLE work_summaries ADD COLUMN run_id TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}'`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
  }

  // (a'') journal — WI-567 ADDITIVE ALTERs: harness/adapter identity, measured
  // wall-clock duration, and the explicit unknown-usage sentinel. Nullable (or
  // defaulted, for usage_unknown) and no backfill, so every pre-WI-567 span
  // (transform/deterministic) stays readable and its new columns simply read
  // back null/false rather than being masked.
  try {
    journalDb.exec('ALTER TABLE journal ADD COLUMN adapter TEXT');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
  }
  try {
    journalDb.exec('ALTER TABLE journal ADD COLUMN duration_ms INTEGER');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
  }
  try {
    journalDb.exec('ALTER TABLE journal ADD COLUMN usage_unknown INTEGER NOT NULL DEFAULT 0');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
  }

  // (a''') journal — issue #5 ADDITIVE ALTERs: the cache split. Nullable with no
  // backfill, so a pre-existing row (whose input_tokens is a SUMMED total) reads
  // back null here rather than being silently reinterpreted as uncached input.
  // A query spanning the migration boundary can tell the two eras apart by
  // exactly that null.
  for (const column of [
    'ALTER TABLE journal ADD COLUMN cache_read_input_tokens INTEGER',
    'ALTER TABLE journal ADD COLUMN cache_creation_input_tokens INTEGER',
  ]) {
    try {
      journalDb.exec(column);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
    }
  }

  // (a'''') journal — provenance ADDITIVE ALTERs: binding stamp, effective
  // prompt_template_version, and the effective agent with its definition hash.
  // Nullable with no backfill: a row written before these columns existed has
  // no recorded provenance, and NULL says exactly that.
  for (const column of [
    'ALTER TABLE journal ADD COLUMN binding_stamp TEXT',
    'ALTER TABLE journal ADD COLUMN prompt_template_version TEXT',
    'ALTER TABLE journal ADD COLUMN agent TEXT',
    'ALTER TABLE journal ADD COLUMN agent_sha256 TEXT',
    // Issue #71: the harness span's invocation id. Nullable, no backfill: a
    // span written before it has no recorded invocation. The harness_events
    // table itself needs no step here; JOURNAL_DDL below creates it.
    'ALTER TABLE journal ADD COLUMN invocation_id TEXT',
    // Issue #21: the gate-decision columns of harness_events. Nullable, no
    // backfill: a row written before them is not a gate-decision row. A fresh
    // journal has no table yet ('no such table' is tolerated) and JOURNAL_DDL
    // below creates it with the columns. The journal DB carries no version
    // number, so this ladder is its migration; SCHEMA_VERSION is the state DB's.
    'ALTER TABLE harness_events ADD COLUMN decision TEXT',
    'ALTER TABLE harness_events ADD COLUMN gate_code TEXT',
    'ALTER TABLE harness_events ADD COLUMN agent_id TEXT',
    'ALTER TABLE harness_events ADD COLUMN reason TEXT',
    // Issue #180: the usage event's context size. Nullable, no backfill.
    'ALTER TABLE harness_events ADD COLUMN context_tokens INTEGER',
  ]) {
    try {
      journalDb.exec(column);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
    }
  }

  // (b) card_log — TABLE-RECREATE: the UNIQUE changed from
  // (card_id, station, attempt, kind) to (run_id, card_id, station, attempt, kind).
  // SQLite cannot ALTER a UNIQUE constraint in place, so we recreate.
  // Guard: only recreate if the table exists but is still on the old schema.
  {
    const tableExistsJ = (name: string): boolean => {
      const row = journalDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(name);
      return row !== undefined && row !== null;
    };
    const colExistsJ = (table: string, col: string): boolean => {
      const cols = journalDb.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      return cols.some((c) => c.name === col);
    };
    // Only recreate if card_log exists but is missing run_id (old schema).
    if (tableExistsJ('card_log') && !colExistsJ('card_log', 'run_id')) {
      journalDb.exec(`
        CREATE TABLE IF NOT EXISTS card_log_v6 (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id        TEXT NOT NULL DEFAULT '${DEFAULT_RUN_ID}',
          card_id       TEXT NOT NULL,
          station       TEXT NOT NULL,
          attempt       INTEGER NOT NULL,
          kind          TEXT NOT NULL,
          source_lane   TEXT,
          dest_lane     TEXT,
          reason_class  TEXT,
          verdict       TEXT,
          findings_json TEXT,
          return_to     TEXT,
          reason        TEXT,
          UNIQUE(run_id, card_id, station, attempt, kind)
        )
      `);
      journalDb.exec(`
        INSERT OR IGNORE INTO card_log_v6
          (run_id, card_id, station, attempt, kind, source_lane, dest_lane, reason_class,
           verdict, findings_json, return_to, reason)
        SELECT '${DEFAULT_RUN_ID}', card_id, station, attempt, kind, source_lane, dest_lane,
               reason_class, verdict, findings_json, return_to, reason
        FROM card_log
      `);
      journalDb.exec('DROP TABLE IF EXISTS card_log');
      journalDb.exec('ALTER TABLE card_log_v6 RENAME TO card_log');
      journalDb.exec('CREATE INDEX IF NOT EXISTS idx_card_log_card ON card_log(card_id)');
    }
  }

  // (c) card_log — issue #217 ADDITIVE ALTER: the typed cause of a terminal
  // row. After (b), whose recreated table lacks it. Nullable, no backfill.
  try {
    journalDb.exec('ALTER TABLE card_log ADD COLUMN cause_json TEXT');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('duplicate column name') && !msg.includes('no such table')) throw err;
  }

  // Always run JOURNAL_DDL — every statement is CREATE TABLE/INDEX IF NOT EXISTS,
  // making this fully idempotent. Running it unconditionally self-heals existing
  // journals that pre-date a new table added in a later version (e.g. card_log).
  // The v5→v6 migrations above ensure both journal and card_log already have
  // run_id before the composite indexes in this DDL reference that column.
  journalDb.exec(JOURNAL_DDL);

  return new ConduitDBImpl(stateDb, journalDb);
}

/** Does this journal have every table and column a new one has? */
function hasJournalSchema(journalDb: Database): boolean {
  const columns = (db: Database): string[] =>
    (
      db
        .query("SELECT m.name || '.' || c.name AS id FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table'")
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
  const fresh = new Database(':memory:');
  try {
    fresh.exec(JOURNAL_DDL);
    const found = new Set(columns(journalDb));
    return columns(fresh).every((id) => found.has(id));
  } finally {
    fresh.close();
  }
}

/** Longer than the watcher's wait: a one-shot read has no next poll to fall back on. */
const READ_ONLY_BUSY_TIMEOUT_MS = 5000;

/**
 * Read both databases without writing to either (issue #216): run `read`
 * against one snapshot of each, then close them.
 *
 * `openConduitDB` migrates and creates, so a reader from a newer image would
 * upgrade a state DB that an older engine then refuses to open. This opens
 * existing files with SQLite's read-only flag, and refuses a state DB whose
 * version is not this binary's rather than migrating it. The journal has no
 * version of its own, so one missing a column or table this binary reads is
 * reported the same way. The state snapshot is taken first: the kernel writes
 * a card's journal rows before it moves the card, so the journal snapshot
 * holds at least the rows behind every state row read here.
 *
 * Calling a write method of the ConduitDB passed to `read` throws.
 */
export function withReadOnlyConduitDB<T>(paths: DatabasePaths, read: (db: ConduitDB) => T): T {
  return readOnly(paths, (db) => ({ db, result: read(db) }), true).result;
}

/**
 * The same read-only opening for a command that awaits something between its
 * reads, such as `conduit runs prune --dry-run` running `confirm`. It takes no
 * snapshot, which would stop the engine's WAL from being checkpointed for that
 * long. So two reads can see different states, as in a pass that is not a dry
 * run. The caller closes the databases.
 */
export function openReadOnlyConduitDB(paths: DatabasePaths): ConduitDB {
  return readOnly(paths, (db) => ({ db }), false).db;
}

interface DatabasePaths { stateDbPath: string; journalDbPath: string }

function readOnly<T>({ stateDbPath, journalDbPath }: DatabasePaths, read: (db: ConduitDB) => T, once: boolean): T {
  let keepOpen = false;
  const opened: Database[] = [];
  const open = (path: string, label: string): Database => {
    const db = openReadOnly(path, label, READ_ONLY_BUSY_TIMEOUT_MS);
    opened.push(db);
    return db;
  };
  let journalDb: Database | undefined;
  try {
    const stateDb = open(stateDbPath, 'state database');
    journalDb = open(journalDbPath, 'journal database');
    // A deferred transaction takes its snapshot at its first read of a page.
    if (once) stateDb.exec('BEGIN');
    const { user_version: found } = stateDb.query('PRAGMA user_version').get() as { user_version: number };
    stateDb.query('SELECT COUNT(*) FROM sqlite_master').get();
    if (found !== SCHEMA_VERSION) {
      throw new SchemaMismatchError(
        `the state database at ${stateDbPath} is at schema version ${found} and this conduit binary reads version ` +
          `${SCHEMA_VERSION}. Read it with the image that runs the engine. Nothing was changed.`,
      );
    }
    if (once) journalDb.exec('BEGIN');
    journalDb.query('SELECT COUNT(*) FROM sqlite_master').get();
    const result = read(new ConduitDBImpl(stateDb, journalDb));
    keepOpen = !once;
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Only a journal that does lack something is a mismatch. Otherwise the query is wrong.
    if (journalDb !== undefined && /no such (table|column)/.test(message) && !hasJournalSchema(journalDb)) {
      throw new SchemaMismatchError(
        `the journal database at ${journalDbPath} lacks something this conduit binary reads (${message}). ` +
          `Read it with the image that runs the engine. Nothing was changed.`,
      );
    }
    throw err;
  } finally {
    if (!keepOpen) for (const db of opened) db.close();
  }
}

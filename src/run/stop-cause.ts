/**
 * Why a card or a run stopped (issues #217 and #208).
 *
 * Every path that moves a card to scrap or to a hold, and every path that ends
 * a run without completing it, records one of these. `code` and `detail` are a
 * published contract (docs/run-json.md lists every code); `message` is prose
 * for a person and may change.
 *
 * Do not add an "unknown" or "other" code. A stop that fits none of these needs
 * its own code here and its own row in docs/run-json.md.
 *
 * Detail keys must not match `isSensitiveKey` (persistence/db.ts): the journal
 * drops such a key and everything under it.
 */

import type { RunBudgetKind } from '../control/watchdog';
import { isSensitiveKey } from '../persistence/db';
import { sanitizeStderrTail } from '../worker/ipc-protocol';

/** A code with nothing to add. */
type NoDetail = Record<never, never>;

/** Why a card is in scrap or held, by code. */
export interface CardStopDetails {
  /** A command or harness call was killed for running too long. */
  timeout: { bound: 'wall_clock' | 'idle'; limit_seconds: number | null; exit_code: number | null };
  /** A command or harness process exited non-zero. */
  nonzero_exit: { exit_code: number | null };
  /** A harness call failed any other way. */
  invoke_failed: { adapter: string; adapter_code: string | null };
  /** A declared output was not written. */
  output_missing: { files: string[] };
  /** Output was unparseable, broke its schema or was truncated. */
  output_invalid: { problem: 'unparseable' | 'schema' | 'truncated'; file: string | null };
  /** The model cannot take the input. */
  model_unsupported: { model: string | null };
  /** A write landed outside the owned paths. */
  integrity_violation: { paths: string[] };
  /** An output held the call's private service binding, or could not be checked for it. */
  service_binding_exposed: { check: 'found' | 'failed' };
  /** The station's own `next` is a terminal lane other than `done`. */
  flow_routed: { lane: string };
  /** The gate rejected the card up to its cap. */
  rework_cap: { gate: string; cap: number };
  /** The gate repeated the same findings. */
  no_progress: { gate: string };
  /** The gate critic gave no usable verdict. */
  critic_failed: { gate: string; critic_reason: string };
  /** A rank check picked nothing. */
  no_selection: NoDetail;
  /** Held for a person's choice. */
  awaiting_human: { correlation_id: string };
  /** Nobody answered in time. */
  hold_timed_out: { applied: 'scrap' | 'escalate' };
  /** The per-call tool gate asked for a person. */
  tool_gate_hold: { role: 'maker' | 'critic' };
  /** Too many rate-limit parks in a row. */
  rate_limit_not_clearing: { parks: number };
  /** A side effect may or may not have happened. */
  effect_unresolved: { idempotency_key: string };
  /** Sending a file failed. */
  delivery_failed: { file: string };
  /** The kernel could not prepare the station. */
  setup_failed: { what: SetupStep };
  /** The fan-out proposal failed validation. */
  fan_out_rejected: { validation_code: string };
  /** Children did not meet the merge rule. */
  fan_in_failed: { rule: 'child_scrapped' | 'child_held' | 'quorum_unmet' };
  /** The child run did not finish. */
  subflow_failed: { child_run_id: string; child_cause: RunStopCause | null };
  /** The card's subtree went over budget. */
  wave_budget: { parent_id: string; budget: 'tokens' | 'dispatches'; limit: number; used: number };
  /** A pooled worker could not start. */
  worker_spawn_failed: NoDetail;
  /** `worker.host_lock.wait_seconds` ran out while another holder had the lock. */
  host_lock_timeout: { lock: string; waited_seconds: number };
  /** Illegal transition or contradictory state. */
  kernel_error: NoDetail;
}

/** What the kernel was preparing when a station could not start. */
export type SetupStep =
  | 'prompt'
  | 'inputs'
  | 'outputs'
  | 'adapter'
  | 'agent'
  | 'login'
  | 'capabilities'
  | 'containment'
  | 'host_lock'
  | 'session'
  | 'fallback'
  | 'rank'
  | 'delivery'
  | 'gate'
  | 'subflow'
  | 'worker'
  | 'skip_when';

/** Why the engine stopped driving a run, by code. */
export interface RunStopDetails {
  /** The engine finished with cards in scrap or held. */
  cards_stopped: { scrapped: number; held: number };
  /** Every card not done is held for a person's choice, or waits on one that is. */
  awaiting_human: { card_ids: string[] };
  /** The run parked behind a provider's rate limit until `release_at` (ISO-8601 UTC). */
  rate_limited: { release_at: string; budget?: RunBudgetKind };
  /** The consumption andon tripped. `limit` and `used` are budget tokens, seconds or dollars. */
  budget_exceeded: { budget: RunBudgetKind; limit: number; used: number };
  /** The liveness watchdog tripped, or cards were left with no legal action. */
  stalled: { blocking_reason: string };
  /** The engine threw. */
  engine_error: { http_status?: number };
  /** Launch failed before any card was seeded. */
  launch_failed: NoDetail;
  /** Never stored: derived on read when the driving process died. */
  driver_died: NoDetail;
}

export type CardStopCode = keyof CardStopDetails;
export type RunStopCode = keyof RunStopDetails;
export type StopCauseCode = CardStopCode | RunStopCode;

/** `attempts` is set when retries ran out: the code is the last attempt's. */
export type CardStopCause<C extends CardStopCode = CardStopCode> = {
  [K in C]: { code: K; detail: CardStopDetails[K] & { attempts?: number }; message: string };
}[C];

export type RunStopCause<C extends RunStopCode = RunStopCode> = {
  [K in C]: { code: K; detail: RunStopDetails[K]; message: string };
}[C];

export type StopCause = CardStopCause | RunStopCause;

/** Build a card's cause, its message masked. The compiler checks `detail` against `code`. */
export function cardStop<K extends CardStopCode>(
  code: K,
  detail: CardStopDetails[K],
  message: string,
): CardStopCause {
  return { code, detail, message: redactEnvSecrets(message) } as CardStopCause;
}

/** Build a run's cause, its message masked. The compiler checks `detail` against `code`. */
export function runStop<K extends RunStopCode>(
  code: K,
  detail: RunStopDetails[K],
  message: string,
): RunStopCause {
  return { code, detail, message: redactEnvSecrets(message) } as RunStopCause;
}

/** The last attempt's cause, with the number of attempts that were made. */
export function afterAttempts(cause: CardStopCause, attempts: number): CardStopCause {
  return { ...cause, detail: { ...cause.detail, attempts } } as CardStopCause;
}

/** Read a stored `stop_cause_json` or `cause_json`. NULL means "not recorded". */
export function parseStopCause<T extends StopCause = StopCause>(json: string | null): T | null {
  return json === null ? null : (JSON.parse(json) as T);
}

const MAX_HARNESS_MESSAGE = 500;

/**
 * Values shorter than this are settings, not secrets (`..._TOKENS=32`). Masking
 * them would blank out unrelated digits and words in the message.
 */
const MIN_SECRET_LENGTH = 6;

/**
 * Replace the value of every environment variable whose name looks like a
 * credential's with `[REDACTED]`. `filterAttributes` checks key names only, so
 * it does not catch a secret inside a message. Longer values go first, so one
 * that contains another is masked whole.
 *
 * Adapters cut stderr to a fixed length, which can cut a secret in two, so a
 * secret's leading part at the very end of the text is masked as well.
 */
export function redactEnvSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const secrets = Object.entries(env)
    .filter(([name, value]) => isSensitiveKey(name) && value !== undefined && value.length >= MIN_SECRET_LENGTH)
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length);
  let safe = text;
  for (const secret of secrets) {
    safe = safe.replaceAll(secret, '[REDACTED]');
    for (let length = Math.min(secret.length - 1, safe.length); length >= MIN_SECRET_LENGTH; length--) {
      if (!safe.endsWith(secret.slice(0, length))) continue;
      safe = `${safe.slice(0, -length)}[REDACTED]`;
      break;
    }
  }
  return safe;
}

/** A harness adapter's error text, safe to store: masked, one line, 500 characters at most. */
export function safeErrorText(err: unknown): string {
  return sanitizeStderrTail(redactEnvSecrets(err instanceof Error ? err.message : String(err)), MAX_HARNESS_MESSAGE);
}

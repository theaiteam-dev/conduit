// Kernel<->worker IPC message protocol (SPEC §10A, FR-2/NFR-4).
// Pure functions only — no I/O, no process spawning.

// Serialized-size ceiling for what a worker reports: references only, never artifact bytes.
export const MAX_IPC_MESSAGE_BYTES = 64 * 1024; // 64 KiB

/**
 * Ceiling for START_WORK, which carries the station's whole argument list
 * (issue #240). Linux never accepts more than 6 MiB of arguments and
 * environment for one program, so a command this limit refuses could not start.
 */
export const MAX_START_WORK_BYTES = 8 * 1024 * 1024; // 8 MiB

/**
 * What a pooled worker runs, taken from the flow the kernel validated when the
 * run started (issue #240). The worker has no other source for it: it is not
 * told where flow.yaml is and never opens it.
 */
export interface StartWorkCommand {
  command: string;
  args: string[];
  /**
   * Every command the flow's deterministic stations declare: the allowlist the
   * worker checks `command` against before it spawns, as the in-process path does.
   */
  allowlist: string[];
  /** Wall-clock limit. Absent: no limit. */
  timeoutMs?: number;
  /** The worker was started with the station's host lock on HOST_LOCK_CHILD_FD (issue #230). */
  hostLock?: true;
  /** The run's settings as CONDUIT_SETTING_<NAME> variables (issue #220). Absent: the flow declares none. */
  settings?: Record<string, string>;
}

export interface StartWorkMessage {
  type: 'START_WORK';
  cardId: string;
  station: string;
  /**
   * The card's current execution attempt. Echoed back verbatim in MARK_DONE so
   * the kernel's idempotency guard can drop a stale completion from a worker that
   * was reclaimed and re-dispatched (a duplicate carries the prior attempt).
   */
  attempt: number;
  /**
   * The card's rework count, surfaced to a pooled deterministic station as
   * CONDUIT_REWORK_COUNT (market-flow parity PATCH 2). Optional: absent → the
   * consumer coalesces to 0, so an old/synthetic message without it is safe. The
   * production dispatch path always populates it, so a pool-eligible deterministic
   * station sees the same env it would on the synchronous path.
   */
  reworkCount?: number;
  inputRefs: string[];
  run: StartWorkCommand;
}

/** Token/cost spend a worker attributes to its station run (NFR-4: counts only, never bytes). */
export interface WorkerUsage {
  tokens: number;
  cost?: number;
}

/**
 * Diagnostic detail for a 'failed' outcome (the original deterministic failure-reporting work / the pre-public deterministic failure-reporting review): what
 * the command did, so the kernel's retry journal and eventual scrap reason can
 * name the failure. Counts and short text only — never artifact bytes (NFR-4);
 * the stderr tail is hard-capped at MAX_STDERR_TAIL chars by the codec.
 */
export interface WorkerFailureDetail {
  exitCode: number;
  timedOut?: boolean;
  stderrTail?: string;
}

/**
 * Why a worker could not run the station, for a 'hold' outcome (issue #244).
 * `what` becomes the `setup_failed` cause's own `what` (run/stop-cause.ts).
 */
export interface WorkerHoldDetail {
  /** `containment`: the worker or its command could not use the kernel's cgroup. `worker`: anything else. */
  what: 'containment' | 'worker';
  /** One line, MAX_STDERR_TAIL characters at most. */
  reason: string;
}

/** Codec cap for WorkerFailureDetail.stderrTail (diagnostic tail, not a byte channel). */
export const MAX_STDERR_TAIL = 500;

/**
 * Collapse control characters (C0/C1, DEL — newlines, ANSI escape leads, bells)
 * to single spaces and take the LAST `max` chars. Failure tails end up inside
 * human-readable reason strings, journal attributes, and card_log rows; raw
 * control characters there are a log-injection vector (a hostile command could
 * forge extra "lines" or corrupt terminal/UI rendering). Sanitize-then-slice
 * so control chars never eat the diagnostic budget either.
 */
export function sanitizeStderrTail(text: string, max: number = MAX_STDERR_TAIL): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(-max);
}

export interface MarkDoneMessage {
  type: 'MARK_DONE';
  cardId: string;
  station: string;
  attempt: number;
  /**
   * 'failed' (the original deterministic failure-reporting work): the deterministic command exited nonzero / timed out.
   * It asks the KERNEL to apply the attempt-cap accounting — retry below
   * per_card.max_execution_attempts, named scrap at it — so pooled stations
   * get the same flaky-command tolerance as the synchronous path.
   *
   * 'hold' (issue #244): the worker could not run the station. The kernel holds
   * the card and spends no attempt. A worker has no outcome that scraps a card.
   */
  outcome: 'success' | 'rework' | 'failed' | 'hold';
  /**
   * Model spend the worker incurred, folded into the run/wave token budget by the
   * kernel. Absent (or 0) for deterministic stations, which never call the model.
   */
  usage?: WorkerUsage;
  /** Present iff outcome === 'failed' — the codec rejects any other pairing. */
  failure?: WorkerFailureDetail;
  /** Present iff outcome === 'hold' — the codec rejects any other pairing. */
  hold?: WorkerHoldDetail;
}

export interface HeartbeatMessage {
  type: 'HEARTBEAT';
  cardId: string;
  station: string;
}

export type WorkerMessage = StartWorkMessage | MarkDoneMessage | HeartbeatMessage;

export type ParseResult =
  | { ok: true; message: WorkerMessage }
  | { ok: false; error: string };

export function serializeWorkerMessage(msg: WorkerMessage): string {
  return JSON.stringify(msg);
}

export function parseWorkerMessage(raw: string): ParseResult {
  try {
    const byteLen = Buffer.byteLength(raw, 'utf8');
    const tooLarge = (limit: number) => ({
      ok: false as const,
      error: `Message size ${byteLen} exceeds limit of ${limit} bytes`,
    });
    if (byteLen > MAX_START_WORK_BYTES) return tooLarge(MAX_START_WORK_BYTES);

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'Invalid JSON payload' };
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Payload must be a JSON object' };
    }

    const obj = parsed as Record<string, unknown>;

    if (!('type' in obj) || typeof obj['type'] !== 'string') {
      return { ok: false, error: 'Missing or invalid type discriminator' };
    }

    const type = obj['type'];
    if (type !== 'START_WORK' && byteLen > MAX_IPC_MESSAGE_BYTES) return tooLarge(MAX_IPC_MESSAGE_BYTES);

    if (type === 'START_WORK') {
      return validateStartWork(obj);
    } else if (type === 'MARK_DONE') {
      return validateMarkDone(obj);
    } else if (type === 'HEARTBEAT') {
      return validateHeartbeat(obj);
    } else {
      return { ok: false, error: `Unknown type discriminator: ${type}` };
    }
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/** Validate START_WORK's `run`. An error names the field and never its value: it may be logged. */
function validateStartWorkCommand(raw: unknown): { ok: true; run: StartWorkCommand } | { ok: false; error: string } {
  const bad = (what: string) => ({ ok: false as const, error: `START_WORK: ${what}` });
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return bad('run must be an object');
  const { command, args, allowlist, timeoutMs, hostLock, settings, ...rest } = raw as Record<string, unknown>;
  const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string');

  if (typeof command !== 'string' || !command) return bad('run.command must be a non-empty string');
  if (!isStrings(args)) return bad('run.args must be an array of strings');
  if (!isStrings(allowlist)) return bad('run.allowlist must be an array of strings');
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    return bad('run.timeoutMs must be a positive number');
  }
  if (hostLock !== undefined && hostLock !== true) return bad('run.hostLock must be true when present');
  if (settings !== undefined) {
    // Only setting variables: this field must not become a way to change PATH or HOME.
    if (settings === null || typeof settings !== 'object' || Array.isArray(settings) ||
        Object.entries(settings).some(([name, value]) => !/^CONDUIT_SETTING_[A-Z][A-Z0-9_]*$/.test(name) || typeof value !== 'string')) {
      return bad('run.settings must map CONDUIT_SETTING_<NAME> to strings');
    }
  }
  const extra = Object.keys(rest)[0];
  if (extra !== undefined) return bad(`run has unexpected field "${extra}"`);
  return {
    ok: true,
    run: {
      command, args, allowlist,
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(hostLock === true && { hostLock }),
      ...(settings !== undefined && { settings: settings as Record<string, string> }),
    },
  };
}

function validateStartWork(obj: Record<string, unknown>): ParseResult {
  if (typeof obj['cardId'] !== 'string' || !obj['cardId']) {
    return { ok: false, error: 'START_WORK: missing or invalid cardId' };
  }
  if (typeof obj['station'] !== 'string' || !obj['station']) {
    return { ok: false, error: 'START_WORK: missing or invalid station' };
  }
  if (
    typeof obj['attempt'] !== 'number' ||
    !Number.isInteger(obj['attempt']) ||
    (obj['attempt'] as number) < 0
  ) {
    return { ok: false, error: 'START_WORK: attempt must be a non-negative integer' };
  }
  // reworkCount is optional; when present it must be a non-negative integer.
  if (
    obj['reworkCount'] !== undefined &&
    (typeof obj['reworkCount'] !== 'number' ||
      !Number.isInteger(obj['reworkCount']) ||
      (obj['reworkCount'] as number) < 0)
  ) {
    return { ok: false, error: 'START_WORK: reworkCount must be a non-negative integer' };
  }
  if (!Array.isArray(obj['inputRefs'])) {
    return { ok: false, error: 'START_WORK: inputRefs must be an array' };
  }

  const inputRefs = obj['inputRefs'] as unknown[];
  for (const ref of inputRefs) {
    if (typeof ref !== 'string') {
      return { ok: false, error: 'START_WORK: inputRefs must be strings' };
    }
    // Reject data: and blob: URIs — artifact bytes masquerading as references
    const lower = (ref as string).toLowerCase();
    if (lower.startsWith('data:') || lower.startsWith('blob:')) {
      return {
        ok: false,
        error: 'START_WORK: inputRefs must be filesystem paths, not inline data: or blob: artifact URIs',
      };
    }
  }

  const command = validateStartWorkCommand(obj['run']);
  if (!command.ok) return command;

  // Reject unknown fields — no smuggling artifact bytes via extra properties
  const allowed = new Set(['type', 'cardId', 'station', 'attempt', 'reworkCount', 'inputRefs', 'run']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        error: `START_WORK: unexpected field "${key}" — artifact bytes must go through owned_paths, not IPC`,
      };
    }
  }

  return {
    ok: true,
    message: {
      type: 'START_WORK',
      cardId: obj['cardId'] as string,
      station: obj['station'] as string,
      attempt: obj['attempt'] as number,
      ...(obj['reworkCount'] !== undefined ? { reworkCount: obj['reworkCount'] as number } : {}),
      inputRefs: obj['inputRefs'] as string[],
      run: command.run,
    },
  };
}

const MARK_DONE_OUTCOMES = new Set(['success', 'rework', 'failed', 'hold']);

function validateMarkDone(obj: Record<string, unknown>): ParseResult {
  if (typeof obj['cardId'] !== 'string' || !obj['cardId']) {
    return { ok: false, error: 'MARK_DONE: missing or invalid cardId' };
  }
  if (typeof obj['station'] !== 'string' || !obj['station']) {
    return { ok: false, error: 'MARK_DONE: missing or invalid station' };
  }
  if (
    typeof obj['attempt'] !== 'number' ||
    !Number.isInteger(obj['attempt']) ||
    (obj['attempt'] as number) < 0
  ) {
    return { ok: false, error: 'MARK_DONE: attempt must be a non-negative integer' };
  }
  if (typeof obj['outcome'] !== 'string' || !MARK_DONE_OUTCOMES.has(obj['outcome'] as string)) {
    return {
      ok: false,
      error: `MARK_DONE: outcome must be one of success|rework|failed|hold, got "${obj['outcome']}"`,
    };
  }

  // Optional usage: a typed counts-only record. Validated strictly so a worker
  // cannot fold an arbitrary object (or smuggle bytes) into the budget surface.
  let usage: WorkerUsage | undefined;
  if ('usage' in obj && obj['usage'] !== undefined) {
    const raw = obj['usage'];
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'MARK_DONE: usage must be an object' };
    }
    const u = raw as Record<string, unknown>;
    if (typeof u['tokens'] !== 'number' || !Number.isFinite(u['tokens']) || (u['tokens'] as number) < 0) {
      return { ok: false, error: 'MARK_DONE: usage.tokens must be a non-negative number' };
    }
    if ('cost' in u && u['cost'] !== undefined) {
      if (typeof u['cost'] !== 'number' || !Number.isFinite(u['cost']) || (u['cost'] as number) < 0) {
        return { ok: false, error: 'MARK_DONE: usage.cost must be a non-negative number' };
      }
    }
    const usageAllowed = new Set(['tokens', 'cost']);
    for (const key of Object.keys(u)) {
      if (!usageAllowed.has(key)) {
        return { ok: false, error: `MARK_DONE: usage has unexpected field "${key}"` };
      }
    }
    usage = { tokens: u['tokens'] as number };
    if (u['cost'] !== undefined) usage.cost = u['cost'] as number;
  }

  // Failure detail (the original deterministic failure-reporting work): REQUIRED on a 'failed' outcome (the kernel's
  // journal and scrap reasons need the exit code), valid ONLY there, and
  // validated strictly — a bounded diagnostic record, never a byte channel.
  if (obj['outcome'] === 'failed' && (!('failure' in obj) || obj['failure'] === undefined)) {
    return { ok: false, error: "MARK_DONE: outcome 'failed' requires failure detail (exitCode at minimum)" };
  }
  let failure: WorkerFailureDetail | undefined;
  if ('failure' in obj && obj['failure'] !== undefined) {
    if (obj['outcome'] !== 'failed') {
      return { ok: false, error: `MARK_DONE: failure detail is only valid with outcome "failed", got "${obj['outcome']}"` };
    }
    const raw = obj['failure'];
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'MARK_DONE: failure must be an object' };
    }
    const f = raw as Record<string, unknown>;
    if (typeof f['exitCode'] !== 'number' || !Number.isInteger(f['exitCode'])) {
      return { ok: false, error: 'MARK_DONE: failure.exitCode must be an integer' };
    }
    if ('timedOut' in f && f['timedOut'] !== undefined && typeof f['timedOut'] !== 'boolean') {
      return { ok: false, error: 'MARK_DONE: failure.timedOut must be a boolean' };
    }
    if ('stderrTail' in f && f['stderrTail'] !== undefined) {
      if (typeof f['stderrTail'] !== 'string') {
        return { ok: false, error: 'MARK_DONE: failure.stderrTail must be a string' };
      }
      if ((f['stderrTail'] as string).length > MAX_STDERR_TAIL) {
        return { ok: false, error: `MARK_DONE: failure.stderrTail exceeds ${MAX_STDERR_TAIL} chars — a diagnostic tail, not a byte channel` };
      }
    }
    const failureAllowed = new Set(['exitCode', 'timedOut', 'stderrTail']);
    for (const key of Object.keys(f)) {
      if (!failureAllowed.has(key)) {
        return { ok: false, error: `MARK_DONE: failure has unexpected field "${key}"` };
      }
    }
    failure = { exitCode: f['exitCode'] as number };
    if (f['timedOut'] !== undefined) failure.timedOut = f['timedOut'] as boolean;
    if (f['stderrTail'] !== undefined) failure.stderrTail = f['stderrTail'] as string;
  }

  let hold: WorkerHoldDetail | undefined;
  if ((obj['outcome'] === 'hold') !== (obj['hold'] !== undefined)) {
    return { ok: false, error: `MARK_DONE: hold detail is required with outcome "hold" and only valid there, got "${obj['outcome']}"` };
  }
  if (obj['hold'] !== undefined) {
    const { what, reason, ...rest } = (obj['hold'] ?? {}) as Record<string, unknown>;
    if (what !== 'containment' && what !== 'worker') {
      return { ok: false, error: 'MARK_DONE: hold.what must be containment or worker' };
    }
    // eslint-disable-next-line no-control-regex
    if (typeof reason !== 'string' || reason === '' || reason.length > MAX_STDERR_TAIL || /[\x00-\x1f\x7f-\x9f]/.test(reason)) {
      return { ok: false, error: `MARK_DONE: hold.reason must be one line of 1 to ${MAX_STDERR_TAIL} characters, with no control characters` };
    }
    const [unexpected] = Object.keys(rest);
    if (unexpected !== undefined) return { ok: false, error: `MARK_DONE: hold has unexpected field "${unexpected}"` };
    hold = { what, reason };
  }

  // Reject unknown fields — no smuggling artifact bytes via extra properties
  const allowed = new Set(['type', 'cardId', 'station', 'attempt', 'outcome', 'usage', 'failure', 'hold']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        error: `MARK_DONE: unexpected field "${key}" — artifact bytes must go through owned_paths, not IPC`,
      };
    }
  }

  const message: MarkDoneMessage = {
    type: 'MARK_DONE',
    cardId: obj['cardId'] as string,
    station: obj['station'] as string,
    attempt: obj['attempt'] as number,
    outcome: obj['outcome'] as MarkDoneMessage['outcome'],
  };
  if (usage !== undefined) message.usage = usage;
  if (failure !== undefined) message.failure = failure;
  if (hold !== undefined) message.hold = hold;

  return { ok: true, message };
}

function validateHeartbeat(obj: Record<string, unknown>): ParseResult {
  if (typeof obj['cardId'] !== 'string' || !obj['cardId']) {
    return { ok: false, error: 'HEARTBEAT: missing or invalid cardId' };
  }
  if (typeof obj['station'] !== 'string' || !obj['station']) {
    return { ok: false, error: 'HEARTBEAT: missing or invalid station' };
  }

  // Reject unknown fields — no smuggling artifact bytes via extra properties
  const allowed = new Set(['type', 'cardId', 'station']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        error: `HEARTBEAT: unexpected field "${key}" — artifact bytes must go through owned_paths, not IPC`,
      };
    }
  }

  return {
    ok: true,
    message: {
      type: 'HEARTBEAT',
      cardId: obj['cardId'] as string,
      station: obj['station'] as string,
    },
  };
}

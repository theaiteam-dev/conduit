/**
 * WI-406 — Atomic accept-dedup-spawn orchestration (SPEC §9 / NFR-2, NFR-3, FR-1, FR-7).
 *
 * runSpawnPath is the listener's core path for a valid event. It:
 *   1. Builds and projects the substrate envelope (WI-403 composition) and
 *      derives the event's run id (the original ingress-attribution work) — pure, so it happens first.
 *   2. Atomically records the event_id as 'accepted' before spawning (NFR-2),
 *      with attribution (flow, payload, run id) in the same statement so any
 *      later re-drive can relaunch the event faithfully — then claims a run
 *      slot (the original listener-backpressure work): if all slots are busy the row STAYS 'accepted' and the
 *      re-drive sweep launches it when a slot frees ('queued' outcome).
 *   3. Counts the spawn attempt before calling the spawn seam — crash recovery
 *      leaves a countable 'accepted' row for boot re-drive (FR-1, AC8).
 *   4. Calls the spawn seam (Bun.spawn abstracted for testability) with the
 *      flow path, inline substrate, and derived run id.
 *   5. On a successful LAUNCH: marks 'spawned' + appends an 'accepted' log entry
 *      and returns — the caller acks here (the original acknowledgement-on-accept work).
 *   6. On a failed launch: marks 'failed' (no double-count), resolves the alert
 *      channel, fires the alert seam, and appends a 'spawn_failed' log entry.
 *   7. After a successful launch the child's EXIT is handled off the request
 *      path (watchChildExit): a non-zero exit gets the same FR-7 treatment as a
 *      failed launch unless the run parked or was interrupted with work
 *      left. In both cases the sweep resumes it. The watcher frees the slot.
 *
 * Launch vs exit (the original acknowledgement-on-accept work). The seam resolves when the child is LAUNCHED, not
 * when it finishes; it reports the child's terminal state through the optional
 * `exited` promise. Before this split the production seam awaited `proc.exited`,
 * so runSpawnPath — and with it the webhook's HTTP response — stayed pending for
 * the entire run (hours, for a render). Consequently:
 *
 *   - spawn_state 'spawned' now means LAUNCHED, not "ran to a clean exit". A
 *     listener crash mid-run leaves the row 'spawned'. The next listener
 *     checks for a dead lease and starts `conduit resume` (interrupted.ts).
 *   - the run slot is held from launch to child exit, so max_concurrent_runs
 *     keeps meaning concurrent RUNS rather than concurrent webhook responses.
 *
 * Only the two outermost I/O effects — spawn and alert — are seamed. All
 * persistence and envelope logic uses the real modules (WI-401, WI-403, WI-404).
 */
import { buildEnvelope, projectSubstrate } from './envelope';
import { exitFailure } from './interrupted';
import { interruptedRun, skipFailedRelaunch } from '../run/interruption';
import { resumeInFlight } from './gated-resume';
import { inspectParkedRun, recordPark } from './parked';
import { routeKeyedEvent, type KeyedRunDeps } from './keyed-runs';
import { deriveIngressRunId, deriveKeyedIngressRunId } from './run-id';
import { createRunSlots, type RunSlots } from './run-slots';
import type { ConduitDB } from '../persistence/db';
import type { FlowConfig } from '../types/kernel';

// ---------------------------------------------------------------------------
// Public types (pinned by spawn.test.ts)
// ---------------------------------------------------------------------------

export interface SpawnInvocation {
  flowPath: string;
  inputInline: string;
  /**
   * Run id derived from the event id (the original ingress-attribution work) — passed as `--run-id` so
   * concurrent events never collide on the default run, and a re-drive of the
   * same event resumes its own run instead of forking a duplicate. For a
   * binding with `run_key` (issue #36) it is the keyed run id instead.
   */
  runId: string;
  /**
   * Issue #36: launch the next pass of an existing keyed run
   * (`conduit run --append-pass`) rather than a new run. Absent for every
   * unkeyed launch and for a keyed run's first pass.
   */
  appendPass?: boolean;
  /**
   * Issue #36: the ingress events this keyed pass covers, passed as
   * `--pass-event` so the kernel records them with the pass's entry card.
   * Absent for every unkeyed launch.
   */
  passEvents?: string[];
}

/** Terminal state of a launched `conduit run` child (the original acknowledgement-on-accept work). */
export interface SpawnExit {
  /** Child process exit code — non-zero is a run failure. */
  code: number;
}

export interface SpawnSeamResult {
  /** True once the child has been LAUNCHED — not run to completion (the original acknowledgement-on-accept work). */
  ok: boolean;
  /** Why the launch itself failed (only meaningful when ok is false). */
  error?: string;
  /**
   * Resolves when the launched child reaches its terminal state (the original acknowledgement-on-accept work).
   * The production seam supplies it; a seam with no observable child (test
   * doubles, callers that do not track their children) omits it, and the launch
   * is then treated as complete when the seam resolves — the before acknowledgement-on-accept shape,
   * which keeps single-seam callers and their tests behaving exactly as before.
   */
  exited?: Promise<SpawnExit>;
}

export type SpawnSeam = (invocation: SpawnInvocation) => Promise<SpawnSeamResult>;

export interface SpawnFailedAlert {
  flowId: string;
  channel: string;
  eventId: string;
  reason: string;
}

export type AlertSeam = (alert: SpawnFailedAlert) => Promise<void>;

export interface SpawnPathDeps {
  canResume?: boolean;
  db: ConduitDB;
  spawn: SpawnSeam;
  alert: AlertSeam;
  /** Listener-global fallback alert target when the failing flow declares no egress. */
  globalAlertChannel: string;
  /**
   * Total-attempt cap (first spawn + all re-drives), shared with redriveOnBoot.
   * A live redelivery of a 'failed' event whose spawn_attempts has reached this
   * cap is suppressed instead of re-spawned — mirrors listRedrivable(cap) so the
   * hot path cannot re-launch a permanently-failed event on every provider retry.
   */
  redriveCap: number;
  /**
   * Run-slot gate (the original listener-backpressure work): bounds concurrent spawned runs listener-wide.
   * When absent, spawning is ungated (single-seam tests, legacy callers).
   * An accepted event that finds no free slot is left 'accepted' in
   * ingress_events and logged 'queued' — the re-drive sweep launches it when
   * a slot frees.
   */
  slots?: RunSlots;
  /**
   * Listener clock, unix MILLISECONDS (issue #7): the exit watcher reads it to
   * confirm a parked run against its cards. Defaults to Date.now.
   */
  now?: () => number;
  /**
   * Keyed-run routing (issue #36), shared with the re-drive sweeps. The
   * listener always wires it; when absent (unit-level callers) a keyed event
   * gets one built from these deps, with the flow's own alert channel.
   */
  keyed?: KeyedRunDeps;
}

/** A keyed event's resolved subject (issue #36). */
export interface SpawnRunKey {
  /** Ordered resolved key parts (resolveRunKey). */
  parts: string[];
  /** The binding's pass ceiling; absent = unlimited. */
  maxPasses?: number;
}

export interface SpawnPathInput {
  source: string;
  eventId: string;
  receivedAt: number;
  authVerified: boolean;
  headers: Record<string, unknown>;
  body: unknown;
  attachments?: unknown[];
  flowId: string;
  flowPath: string;
  flow: FlowConfig;
  /** Binding's JSON-path projection (WI-402). When absent, the full envelope is passed. */
  substrateMapping?: Record<string, string>;
  /**
   * Issue #36: the event's subject, when its binding declares `run_key`. The
   * run id is then keyed on flow + subject, and routing goes through
   * keyed-runs.ts. Absent keeps the per-delivery path byte-identical.
   */
  runKey?: SpawnRunKey;
}

export type SpawnPathResult =
  /** Accepted and LAUNCHED — the run is executing (the original acknowledgement-on-accept work), not finished. */
  | { outcome: 'accepted'; runId: string }
  /**
   * Already handled. `runId` is the run the original delivery started or
   * joined, read from its stored row (issue #52, duplicateRunId); absent when
   * the event is not bound to a run.
   */
  | { outcome: 'duplicate'; runId?: string }
  | { outcome: 'spawn_failed' }
  /** Accepted and recorded, but all run slots are busy — spawns via the sweep. */
  | { outcome: 'queued'; runId: string }
  /** Issue #36: folded into the keyed run's pending pass. */
  | { outcome: 'coalesced'; runId: string }
  /** Issue #36: the keyed run already had max_passes passes. */
  | { outcome: 'pass_limit'; runId: string }
  /** Issue #36: the keyed run is halted, held, or crashed mid-pass. */
  | { outcome: 'run_not_appendable'; runId: string };

// ---------------------------------------------------------------------------
// Duplicate answer (issue #52)
// ---------------------------------------------------------------------------

/**
 * The run a duplicate delivery of eventId names: the run its original
 * delivery started or joined, or undefined when the event is not bound to
 * one. It reads only what is stored, never this delivery's own derivation: a
 * redelivery with the same event id may carry a different body, and so a
 * different run key.
 *
 *   - A row with no run id (accepted before v9 attribution) names none.
 *   - An event a pass consumed (run_pass_events) names that pass's run.
 *   - An unkeyed event names its row's run id in every state a duplicate can
 *     find it in. The id is written with the accept, before the launch, and
 *     the event is only ever launched under it, so a redelivery that arrives
 *     while the first is still launching names it too.
 *   - A keyed event names its run once it is launched as a pass ('spawned')
 *     or folded into the run's pending pass ('coalesced'). While it is still
 *     'accepted' (being routed, or queued behind busy slots) the router may
 *     yet refuse it, and a 'refused' event never joined the run, so neither
 *     names one.
 *
 * The answer describes the event at the moment of the duplicate. When the run
 * later refuses the pending pass an event was folded into, every event of that
 * pass is refused (keyed-runs.ts refusePass), so a later duplicate of any of
 * them names no run.
 */
function duplicateRunId(db: ConduitDB, eventId: string): string | undefined {
  const row = db.getIngressEvent(eventId);
  if (row === null || row.run_id === null) return undefined;
  const applied = db.getPassForEvent(eventId);
  if (applied !== null) return applied.run_id;
  if (db.getKeyedRun(row.run_id) === null) return row.run_id;
  return row.spawn_state === 'spawned' || row.spawn_state === 'coalesced' ? row.run_id : undefined;
}

/** The duplicate result for eventId, with its run id when it has one. */
function duplicateResult(db: ConduitDB, eventId: string): SpawnPathResult {
  const runId = duplicateRunId(db, eventId);
  return runId === undefined ? { outcome: 'duplicate' } : { outcome: 'duplicate', runId };
}

// ---------------------------------------------------------------------------
// Core path
// ---------------------------------------------------------------------------

/**
 * Runs the accept → count → build → spawn → mark → log sequence for one event.
 *
 * Exactly-once guarantee: `acceptIngressEvent` is the atomic gate. If the row
 * is already 'accepted' or 'spawned', we log 'duplicate' and return without
 * spawning. If the row is 'failed' (re-drive), `acceptIngressEvent` transitions
 * it back to 'accepted' and preserves the accumulated spawn_attempts count.
 */
export async function runSpawnPath(
  deps: SpawnPathDeps,
  input: SpawnPathInput,
): Promise<SpawnPathResult> {
  const { db, spawn, alert, globalAlertChannel, redriveCap, slots, now = Date.now } = deps;
  const {
    source,
    eventId,
    receivedAt,
    authVerified,
    headers,
    body,
    attachments,
    flowId,
    flowPath,
    flow,
    substrateMapping,
    runKey,
  } = input;

  // ── Step 0: Cap the live re-drive path (The original input-validation work) ───────────────────────
  // A provider that retries on failure (GitHub, Stripe, …) re-delivers the same
  // event_id. acceptIngressEvent would transition a 'failed' row back to
  // 'accepted' and we would re-spawn on EVERY redelivery, forever. Mirror the
  // redriveOnBoot cap: if a previously-failed event has already reached
  // redriveCap attempts, suppress it here without accepting or spawning.
  const existing = db.getIngressEvent(eventId);
  if (existing?.spawn_state === 'failed' && existing.run_id &&
      ((slots && resumeInFlight(slots, existing.run_id)) ||
        (!db.getKeyedRun(existing.run_id) && skipFailedRelaunch(db, existing.run_id)) ||
        interruptedRun(db, existing.run_id)?.eventId === eventId)) {
    db.appendIngressLog({ source, eventId, outcome: 'duplicate' });
    return duplicateResult(db, eventId);
  }
  if (
    existing !== null &&
    existing.spawn_state === 'failed' &&
    existing.spawn_attempts >= redriveCap
  ) {
    db.appendIngressLog({
      source,
      eventId,
      outcome: 'spawn_failed',
      reason: 'redrive cap exhausted',
    });
    return { outcome: 'spawn_failed' };
  }

  // ── Step 1: Build and project the substrate envelope (WI-403) ───────────
  // Pure computation, hoisted ABOVE the accept (the original ingress-attribution work): the projected
  // substrate is part of the attribution written atomically with the accept,
  // so a crash after a winning accept still leaves a faithfully re-drivable row.
  const envelope = buildEnvelope({ source, eventId, receivedAt, authVerified, headers, body, attachments });
  const substrate = projectSubstrate(envelope, substrateMapping);
  const inputInline = JSON.stringify(substrate);
  const runId =
    runKey !== undefined ? deriveKeyedIngressRunId(flowId, runKey.parts) : deriveIngressRunId(eventId);

  if (runKey !== undefined) {
    return runKeyedSpawnPath(deps, input, runKey, runId, inputInline);
  }

  // ── Step 2: Atomic accept-before-spawn (NFR-2) ──────────────────────────
  // Attribution (owning flow, payload, derived run id) rides the same atomic
  // statement — everything a later re-drive needs to relaunch this event.
  const acceptResult = db.acceptIngressEvent(eventId, receivedAt, {
    flowId,
    flowPath,
    runId,
    substrateJson: inputInline,
  });
  if (!acceptResult.accepted) {
    db.appendIngressLog({ source, eventId, outcome: 'duplicate' });
    return duplicateResult(db, eventId);
  }

  // ── Step 2b: Claim a run slot (the original listener-backpressure work) ────────────────────────────────
  // Synchronous with the accept above (no await between) so the sweep can
  // never observe a won-accept row without its in-flight registration.
  //   'full'      → all slots busy: leave the row 'accepted' (attempts NOT
  //                 counted — queueing is not a spawn attempt) and let the
  //                 re-drive sweep launch it when a slot frees.
  //   'duplicate' → this event is ALREADY being launched by the sweep (a
  //                 provider redelivery re-accepted a 'failed' row mid-redrive):
  //                 suppress the second spawn; the in-flight launch will mark
  //                 the row's final state.
  const acquisition = slots?.tryAcquire(eventId) ?? 'acquired';
  if (acquisition === 'full') {
    db.appendIngressLog({
      source,
      eventId,
      outcome: 'queued',
      reason: 'all run slots busy — will spawn when a slot frees',
    });
    return { outcome: 'queued', runId };
  }
  if (acquisition === 'duplicate') {
    db.appendIngressLog({
      source,
      eventId,
      outcome: 'duplicate',
      reason: 'a launch for this event is already in flight',
    });
    return duplicateResult(db, eventId);
  }

  // Slot ownership (the original acknowledgement-on-accept work): the gate bounds concurrent RUNS, so once a
  // child is live the release belongs to its exit watcher, not to this call.
  let slotHandedOff = false;
  try {
    // ── Step 3: Count attempt before spawning (FR-1 / AC8) ──────────────────
    // Incrementing here means a crash mid-spawn leaves a countable 'accepted'
    // row — boot recovery via listRedrivable can re-drive it safely.
    db.incrementSpawnAttempts(eventId);

    // ── Step 4: Launch conduit run via the injected seam ────────────────────
    // Guard: the seam may throw (e.g. ENOENT, network error). Treat a throw as
    // { ok: false } and fall through to the existing FR-7 failure path below so
    // the row is never left silently in 'accepted' state with no alert.
    let spawnResult: SpawnSeamResult;
    try {
      spawnResult = await spawn({ flowPath, inputInline, runId });
    } catch (err) {
      spawnResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (spawnResult.ok) {
      // ── Step 5a: Launched ─────────────────────────────────────────────────
      // Hand the live child to its exit watcher BEFORE the marks below, which
      // can throw on a storage error (issue #47 review). A throw after the
      // launch must not free the slot of a running child, or the sweep would
      // launch a second process for the row, and the child's exit must still
      // be recorded. The marks are synchronous, so the watcher cannot act on
      // the exit before this call has finished writing the row.
      if (spawnResult.exited !== undefined) {
        slotHandedOff = true;
        void watchChildExit(
          { db, alert, globalAlertChannel, now, canResume: !!deps.canResume, ...(slots !== undefined && { slots }) },
          { source, eventId, runId, flowId, flow },
          spawnResult.exited,
        );
      }

      // 'spawned' means LAUNCHED from here on (the original acknowledgement-on-accept work) — see the header.
      db.markIngressSpawned(eventId);
      db.appendIngressLog({ source, eventId, outcome: 'accepted' });

      return { outcome: 'accepted', runId };
    }

    // ── Step 5b: Launch failure — mark, alert, log (FR-7) ──────────────────
    // markIngressFailed only transitions spawn_state; attempts are already counted
    // by incrementSpawnAttempts above — no double-count.
    db.markIngressFailed(eventId);

    const alertChannel = flow.channels?.egress?.[0]?.target ?? globalAlertChannel;
    await alert({
      flowId,
      channel: alertChannel,
      eventId,
      reason: spawnResult.error ?? 'spawn failed',
    });

    db.appendIngressLog({
      source,
      eventId,
      outcome: 'spawn_failed',
      reason: spawnResult.error,
    });

    return { outcome: 'spawn_failed' };
  } finally {
    // Release AFTER the row's final state is marked, so the kicked sweep never
    // sees a freed slot alongside a still-'accepted' row for a finished launch.
    // A handed-off slot stays held: its child is still running.
    if (!slotHandedOff) slots?.release(eventId);
  }
}

// ---------------------------------------------------------------------------
// Keyed accept path (issue #36)
// ---------------------------------------------------------------------------

/** Per-deps fallback keyed routing for callers that do not wire `deps.keyed`. */
const fallbackKeyedDeps = new WeakMap<SpawnPathDeps, KeyedRunDeps>();

function keyedDepsFor(deps: SpawnPathDeps, flowId: string, flow: FlowConfig): KeyedRunDeps {
  if (deps.keyed !== undefined) return deps.keyed;
  let built = fallbackKeyedDeps.get(deps);
  if (built === undefined) {
    built = {
      db: deps.db,
      spawn: deps.spawn,
      alerts: { alert: deps.alert, channels: {}, globalAlertChannel: deps.globalAlertChannel },
      slots: deps.slots ?? createRunSlots(),
      redriveCap: deps.redriveCap,
      canResume: deps.canResume === true,
      now: deps.now ?? Date.now,
      launching: new Set<string>(),
    };
    fallbackKeyedDeps.set(deps, built);
  }
  built.alerts.channels[flowId] ??= flow.channels?.egress?.[0]?.target ?? deps.globalAlertChannel;
  return built;
}

/**
 * The accept path for an event whose binding declares `run_key`. Delivery
 * dedup is the same atomic accept as the unkeyed path; each ACCEPTED event
 * creates the keyed-run row, or refreshes it with the binding's current
 * max_passes, in the SAME transaction, so a crash can never leave an accepted
 * keyed event whose run the sweep would not recognise as keyed. A duplicate
 * delivery is the same event and changes nothing. Routing then belongs to
 * keyed-runs.ts.
 */
async function runKeyedSpawnPath(
  deps: SpawnPathDeps,
  input: SpawnPathInput,
  runKey: SpawnRunKey,
  runId: string,
  inputInline: string,
): Promise<SpawnPathResult> {
  const { db } = deps;
  const { source, eventId, receivedAt, flowId, flowPath, flow } = input;

  const accepted = db.getStateDb().transaction(() => {
    const result = db.acceptIngressEvent(eventId, receivedAt, { flowId, flowPath, runId, substrateJson: inputInline });
    if (result.accepted) {
      db.upsertKeyedRun({ runId, flowId, flowPath, runKey: runKey.parts, maxPasses: runKey.maxPasses });
    }
    return result.accepted;
  })();
  if (!accepted) {
    db.appendIngressLog({ source, eventId, outcome: 'duplicate' });
    return duplicateResult(db, eventId);
  }

  const routed = await routeKeyedEvent(
    keyedDepsFor(deps, flowId, flow),
    { eventId, runId, flowId, flowPath, substrateJson: inputInline, source },
    'hot',
  );
  switch (routed.outcome) {
    case 'spawn_failed':
      return { outcome: 'spawn_failed' };
    case 'deferred':
      // Unreachable on the hot path: this call just won the accept, so no
      // launch of this event can already be in progress.
      return { outcome: 'queued', runId };
    case 'accepted':
      return { outcome: 'accepted', runId };
    case 'already_applied':
      // Unreachable on the hot path too: a pass can only have consumed an
      // event that was accepted before this call.
      return duplicateResult(db, eventId);
    default:
      return { outcome: routed.outcome, runId };
  }
}

// ---------------------------------------------------------------------------
// Post-launch child supervision (the original acknowledgement-on-accept work)
// ---------------------------------------------------------------------------

interface ChildExitDeps {
  canResume: boolean;
  db: ConduitDB;
  alert: AlertSeam;
  globalAlertChannel: string;
  now: () => number;
  slots?: RunSlots;
}

interface ChildExitContext {
  source: string;
  eventId: string;
  runId: string;
  flowId: string;
  flow: FlowConfig;
}

/** Tell the channel a launch died — best effort, and never rejects on its caller. */
async function fireSpawnFailedAlert(alert: AlertSeam, notice: SpawnFailedAlert): Promise<void> {
  try {
    await alert(notice);
  } catch {
    // Alerting is best effort once the ack is gone; the 'spawn_failed' log
    // entry is the durable record.
  }
}

/**
 * Supervise a launched child off the request path.
 *
 * A non-zero exit gets exactly the FR-7 treatment the before acknowledgement-on-accept synchronous path
 * gave it — markIngressFailed (attempts already counted at launch), alert, and a
 * 'spawn_failed' ingress_log entry — only now the webhook has already acked, so
 * the failure surfaces through the alert and the log rather than the response.
 * A clean exit leaves the row 'spawned' and writes nothing further.
 *
 * A PARKED run also exits non-zero (issue #7): it did not complete, but
 * nothing failed — it is waiting on a provider reset and the listener resumes
 * it (ingress/parked.ts). The row stays 'spawned' (its launch succeeded, and
 * a 'failed' row would be re-driven with a `conduit run` that is a no-op for
 * an existing run), the log records 'parked', and the channel is told once.
 *
 * The run slot is released here: that is what keeps max_concurrent_runs meaning
 * concurrent RUNS. Release happens after the row's final state is marked, so a
 * sweep kicked by the release never sees a freed slot next to a stale row.
 *
 * Never rejects — it runs detached, so an escaping throw would be an unhandled
 * rejection with no caller to report to (same discipline as the post-ack Slack
 * pipeline).
 *
 * Awaits `exited` before it reads or writes anything (issue #47 review): the
 * launch path starts this watcher before it writes the row, and relies on
 * that await to run the watcher after those writes. The already-exited child
 * test in spawn.test.ts pins the order.
 */
async function watchChildExit(
  deps: ChildExitDeps,
  ctx: ChildExitContext,
  exited: Promise<SpawnExit>,
): Promise<void> {
  const { db, alert, globalAlertChannel, now, slots } = deps;
  const { source, eventId, runId, flowId, flow } = ctx;

  try {
    let reason: string | null = null;
    try {
      const exit = await exited;
      if (exit.code !== 0) reason = `conduit run exited with code ${exit.code}`;
    } catch (err) {
      // The seam could not observe the child's exit at all — treat the run as
      // failed rather than leaving the row permanently 'spawned'.
      reason = err instanceof Error ? err.message : String(err);
    }

    if (reason === null) return; // clean exit — the row stays 'spawned'

    const alertChannel = flow.channels?.egress?.[0]?.target ?? globalAlertChannel;

    reason = exitFailure(reason, interruptedRun(db, runId), deps.canResume);
    if (reason === null) return;
    const parked = inspectParkedRun(db, runId, Math.floor(now() / 1000));
    if (parked !== null) {
      await recordPark(db, alert, { source, eventId, flowId, channel: alertChannel, runId, releaseAt: parked.releaseAt });
      return;
    }

    // Mark -> start alert -> log, and the alert is NOT awaited. A transport
    // that never SETTLES (not merely one that throws) would otherwise block the
    // durable ingress_log entry below AND the slot release in the finally,
    // pinning a run slot for the life of the listener — at max_concurrent_runs
    // 1, one hung post is a listener that never launches again, with nothing in
    // the log to say why. Same rule as watchRedrivenChildExit and recordPark.
    db.markIngressFailed(eventId);
    void fireSpawnFailedAlert(alert, { flowId, channel: alertChannel, eventId, reason });
    db.appendIngressLog({ source, eventId, outcome: 'spawn_failed', reason });
  } catch {
    // Persistence itself failed (disk error on the state/journal db). Nothing
    // left to report to — swallow so the detached watcher cannot crash the
    // listener, and still free the slot below.
  } finally {
    slots?.release(eventId);
  }
}

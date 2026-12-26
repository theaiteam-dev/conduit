/**
 * The listener's own triggers (issue #219): flows with a `type: schedule`
 * binding, started at a set time or for each new item a poll script prints.
 *
 * Both end in `runSpawnPath`, so the event row, run id, launch cap, re-drive
 * and alerts are those of any other event. What differs is when an event may
 * be saved:
 *
 *   - A set time is saved like a delivery. With every slot busy it waits as
 *     'accepted'. It is skipped when the flow's previous scheduled run has not
 *     ended, and of the times missed while the listener was down only the
 *     latest runs.
 *   - A poll item is saved only when its run starts. The script prints the
 *     current work each time, most important first, so a saved backlog would
 *     go stale. An item that finds no free slot is dropped and polled again as
 *     soon as a slot frees.
 *
 * One timer wakes at the next due time and compares the clock with what each
 * flow last ran. A late wake, a suspended host and a restart are therefore all
 * the same case.
 *
 * Polls start only at the end of a recovery sweep, when saved work has had the
 * free slots first. A slot release, a due time and a finished poll all ask for
 * that sweep.
 */
import type { ConduitDB, IngressEventRecord } from '../persistence/db';
import { settingsEnv } from '../flow/settings';
import { hasLiveDriver } from '../run/interruption';
import { getRunState } from '../run/run-state';
import { safeErrorText } from '../run/stop-cause';
import type { FlowConfig } from '../types/kernel';
import { runDeterministic } from '../worker/deterministic';
import { resolveAlertChannel, type RedriveAlerting } from './alert-channel';
import type { PollBinding, ScheduleBinding } from './binding';
import { deriveEventId } from './event-id';
import { resolveJsonPath } from './json-path';
import { keyedRunIsBusy, type KeyedRunDeps } from './keyed-runs';
import { deriveKeyedIngressRunId } from './run-id';
import { MAX_RUN_KEY_PART_LENGTH, resolveRunKey } from './run-key';
import type { RunSlots } from './run-slots';
import { runSpawnPath, type SpawnPathDeps, type SpawnRunKey } from './spawn';

/** The longest wait between two looks at the clock, which can jump while a timer sleeps. */
const MAX_SLEEP_MS = 60_000;
const MAX_POLL_STDOUT_BYTES = 1024 * 1024;

export interface ScheduledFlow {
  flowId: string;
  flowPath: string;
  flow: FlowConfig;
  binding: ScheduleBinding;
  /** The flow's own project root, where its poll script runs. */
  projectRoot: string;
}

export interface SchedulerDeps {
  db: ConduitDB;
  slots: RunSlots;
  spawnDeps: SpawnPathDeps;
  keyed: KeyedRunDeps;
  alerts: RedriveAlerting;
  redriveCap: number;
  /** Unix milliseconds. */
  now: () => number;
  /** Run a recovery sweep, which ends in `startPolls`. */
  requestSweep: () => void;
  /** One-shot timer. Defaults to setTimeout. */
  timer?: (wake: () => void, ms: number) => { cancel(): void };
}

export interface Scheduler {
  /** Run what is due, poll every poll flow once, and wake at each due time from here on. */
  start(): void;
  /** Start nothing more, and kill the poll scripts that are running. */
  stop(): void;
  /** Start the waiting polls that have a free slot, longest-waiting first. */
  startPolls(): void;
}

interface ScheduleRow {
  cron: string;
  timezone: string;
  last_due_at: number | null;
}

/** A poll flow's state while the listener runs. A restart polls again, so none of it is stored. */
interface PollState {
  /** The place in the queue of a poll that has been asked for and has not started. The lowest starts first. */
  place: number | null;
  running: boolean;
  /** The latest due time seen. */
  lastDue: number;
}

const realTimer: NonNullable<SchedulerDeps['timer']> = (wake, ms) => {
  const id = setTimeout(wake, ms);
  return { cancel: () => clearTimeout(id) };
};

/** `--flows` takes any name, so it is encoded: a ':' in it could otherwise make two flows share an id. */
const eventIdFor = (flowId: string, id: string): string => `schedule:${encodeURIComponent(flowId)}:${id}`;

export function createScheduler(deps: SchedulerDeps, flows: readonly ScheduledFlow[]): Scheduler {
  const { db, slots, now } = deps;
  const state = db.getStateDb();
  const polls = new Map<string, PollState>();
  const stopping = new AbortController();
  let started = false;
  let lastPlace = 0;
  let timer: { cancel(): void } | null = null;

  // ── Storage ──────────────────────────────────────────────────────────────

  const saveSchedule = ({ flowId, binding: { schedule } }: ScheduledFlow, lastDue: number | null): void => {
    state.query(`
      INSERT INTO ingress_schedules (flow_id, cron, timezone, last_due_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (flow_id) DO UPDATE SET cron = excluded.cron, timezone = excluded.timezone, last_due_at = excluded.last_due_at
    `).run(flowId, schedule.cron, schedule.timezone, lastDue);
  };

  /**
   * Save a poll's result. True when the flow's failing state changed. It clears
   * the last set time, so a flow that stops polling starts as a new schedule.
   */
  const savePoll = (flow: ScheduledFlow, items: number | null): boolean => state.transaction(() => {
    const failing = items === null ? 1 : 0;
    const before = state.query('SELECT poll_failing FROM ingress_schedules WHERE flow_id = ?')
      .get(flow.flowId) as { poll_failing: number } | null;
    saveSchedule(flow, null);
    state.query(`
      UPDATE ingress_schedules SET last_poll_at = ?, last_poll_outcome = ?, last_poll_items = ?, poll_failing = ? WHERE flow_id = ?
    `).run(now(), failing ? 'failed' : 'ok', items, failing, flow.flowId);
    return (before?.poll_failing ?? 0) !== failing;
  }).immediate();

  // ── Set times ────────────────────────────────────────────────────────────

  /** Why the flow's previous scheduled run still blocks a new one, or null. Held and halted runs wait for a person. */
  const previousRunBlocks = (flowId: string): string | null => {
    const prefix = eventIdFor(flowId, '');
    const end = `${prefix.slice(0, -1)};`; // ';' follows ':', so the range is every id with the prefix.
    const event = state.query(`
      SELECT * FROM ingress_events WHERE flow_id = ? AND event_id >= ? AND event_id < ?
      ORDER BY received_at DESC, event_id DESC LIMIT 1
    `).get(flowId, prefix, end) as IngressEventRecord | null;
    if (event === null || event.run_id === null) return null;
    const previous = `the previous scheduled run '${event.run_id}'`;
    if (slots.holdsRun(event.run_id) || hasLiveDriver(db, event.run_id)) return `${previous} is still running`;
    if (event.spawn_state === 'accepted') return `${previous} is still queued`;

    const run = getRunState(db, event.run_id, Math.floor(now() / 1000));
    switch (run.status) {
      case 'running':
        return `${previous} is still running`;
      case 'held':
      case 'terminal':
        return null;
      case 'not_found':
      case 'launch_failed':
        // The re-drive sweep launches it again until the cap. It needs a run row or a failed event to find it by.
        return (run.status === 'launch_failed' || event.spawn_state === 'failed') && event.spawn_attempts < deps.redriveCap
          ? `${previous} will be launched again` : null;
      default:
        // A parked run whose gate has passed reads as halted until the listener resumes it.
        if (run.status === 'parked' || db.getRun(event.run_id)?.outcome === 'parked') return `${previous} is parked`;
        return run.recovery === 'pending' ? `${previous} was interrupted and will be resumed` : null;
    }
  };

  const runSetTime = (flow: ScheduledFlow, due: number): void => {
    const { flowId, flowPath, binding } = flow;
    const scheduledFor = new Date(due).toISOString().replace('.000Z', 'Z');
    const eventId = eventIdFor(flowId, scheduledFor);
    // A row means an earlier listener died between saving the event and saving the due time.
    if (db.getIngressEvent(eventId) === null) {
      const blocked = previousRunBlocks(flowId);
      if (blocked !== null) {
        db.appendIngressLog({ source: flowId, eventId, outcome: 'skipped_overlap', reason: `skipped the run due at ${scheduledFor}: ${blocked}` });
      } else {
        // It saves the event before it returns.
        const launch = runSpawnPath(deps.spawnDeps, {
          source: flowId, eventId, receivedAt: now(), authVerified: true, headers: {},
          body: { scheduled_for: scheduledFor },
          flowId, flowPath, flow: flow.flow, substrateMapping: binding.substrate,
        });
        void launch.catch((err) => console.error(`Failed to start the scheduled run '${eventId}': ${safeErrorText(err)}`));
        // Not saved: the state DB refused the write. The next wake tries again.
        if (db.getIngressEvent(eventId) === null) return;
      }
    }
    saveSchedule(flow, due);
  };

  const checkSetTime = (flow: ScheduledFlow): void => {
    const { schedule } = flow.binding;
    const row = state.query('SELECT cron, timezone, last_due_at FROM ingress_schedules WHERE flow_id = ?')
      .get(flow.flowId) as ScheduleRow | null;
    if (row === null || row.last_due_at === null || row.cron !== schedule.cron || row.timezone !== schedule.timezone) {
      saveSchedule(flow, now());
      return;
    }
    const due = schedule.latest(now());
    if (due !== null && due > row.last_due_at) runSetTime(flow, due);
  };

  // ── Polls ────────────────────────────────────────────────────────────────

  const checkPoll = (flow: ScheduledFlow): boolean => {
    const poll = polls.get(flow.flowId)!;
    const due = flow.binding.schedule.latest(now());
    if (due === null || due <= poll.lastDue) return false;
    poll.lastDue = due;
    if (poll.running || poll.place !== null) return false;
    poll.place = ++lastPlace;
    return true;
  };

  /** Run the script. The items it printed, or why the poll failed. */
  const runScript = async (flow: ScheduledFlow, poll: PollBinding): Promise<Record<string, unknown>[] | string> => {
    try {
      const result = await runDeterministic({ command: poll.command, args: poll.args }, {
        allowlist: [poll.command], // The loader checked it against security.bash.allow.
        cwd: flow.projectRoot,
        timeoutMs: poll.timeoutSeconds * 1000,
        env: settingsEnv(flow.flow.settings),
        maxStdoutBytes: MAX_POLL_STDOUT_BYTES,
        signal: stopping.signal,
      });
      if (result.stdoutTooLong) return 'the script printed more than 1 MiB to stdout';
      if (!result.ok) {
        const why = result.timedOut ? `took longer than ${poll.timeoutSeconds} seconds` : `exited with code ${result.exitCode}`;
        const stderr = safeErrorText(result.stderr);
        return `the script ${why}${stderr === '' ? '' : `: ${stderr}`}`;
      }
      let items: unknown;
      try {
        items = JSON.parse(result.stdout);
      } catch {
        return 'the script did not print a JSON array to stdout';
      }
      const isItem = (item: unknown) => typeof item === 'object' && item !== null && !Array.isArray(item);
      return Array.isArray(items) && items.every(isItem) ? items : 'the script did not print a JSON array of objects';
    } catch (err) {
      return `the script could not run: ${safeErrorText(err)}`;
    }
  };

  const itemEventId = ({ flowId }: ScheduledFlow, source: PollBinding['event_id'], item: Record<string, unknown>): string | null => {
    if (source.from === 'content_hash') {
      const hash = deriveEventId({ type: 'schedule', event_id: source }, { body: item });
      return hash.ok ? eventIdFor(flowId, hash.eventId) : null;
    }
    const value = resolveJsonPath(item, source.path);
    const id = typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) ? String(value) : '';
    return id.trim() === '' || id.length > MAX_RUN_KEY_PART_LENGTH ? null : eventIdFor(flowId, id);
  };

  /**
   * Start a run for each new item while a slot is free. Returns whether an
   * item was left because no slot was, and whether any run started.
   */
  const startItems = async (flow: ScheduledFlow, poll: PollBinding, items: Record<string, unknown>[]) => {
    const { flowId, flowPath, binding } = flow;
    const noId: number[] = [];
    const noKey: string[] = [];
    let launched = 0;
    let left = false;
    for (const [index, item] of items.entries()) {
      if (stopping.signal.aborted) break;
      const eventId = itemEventId(flow, poll.event_id, item);
      if (eventId === null) {
        noId.push(index);
        continue;
      }
      if (db.getIngressEvent(eventId) !== null) continue;
      let runKey: SpawnRunKey | undefined;
      if (poll.run_key !== undefined) {
        const key = resolveRunKey(poll.run_key, { headers: {}, body: item });
        if (!key.ok) {
          noKey.push(`item ${index}: ${key.reason}`);
          continue;
        }
        if (keyedRunIsBusy(deps.keyed, deriveKeyedIngressRunId(flowId, key.parts))) continue;
        runKey = { parts: key.parts, ...(poll.max_passes !== undefined && { maxPasses: poll.max_passes }) };
      }
      if (slots.free() === 0) {
        left = true;
        break;
      }
      // runSpawnPath takes the slot in this same tick, so the item is never saved without one.
      const { outcome } = await runSpawnPath(deps.spawnDeps, {
        source: flowId, eventId, receivedAt: now(), authVerified: true, headers: {}, body: item,
        flowId, flowPath, flow: flow.flow, substrateMapping: binding.substrate, ...(runKey !== undefined && { runKey }),
      });
      if (outcome === 'accepted') launched++;
      // The next item would most likely fail too. The scheduled poll, not an immediate one, finds it again.
      if (outcome === 'spawn_failed') break;
    }
    const reject = (outcome: 'rejected_malformed' | 'rejected_run_key', reason: string) =>
      db.appendIngressLog({ source: flowId, eventId: null, outcome, reason: reason.slice(0, 500) });
    if (noId.length > 0) {
      reject('rejected_malformed', `skipped ${noId.length} poll item(s) without a usable id at event_id, first at index ${noId[0]}`);
    }
    if (noKey.length > 0) reject('rejected_run_key', `skipped ${noKey.length} poll item(s) without a run key, first ${noKey[0]}`);
    return { left, launched };
  };

  const alert = (flowId: string, reason: string): void => {
    void Promise.resolve()
      .then(() => deps.alerts.alert({
        flowId, channel: resolveAlertChannel(deps.alerts, flowId), eventId: eventIdFor(flowId, 'poll'), reason,
      }))
      .catch(() => {}); // The ingress_log row is the lasting record.
  };

  const runPoll = async (flow: ScheduledFlow, poll: PollBinding, pollState: PollState, place: number): Promise<void> => {
    const { flowId } = flow;
    const items = await runScript(flow, poll);
    if (stopping.signal.aborted) return;
    if (typeof items === 'string') {
      const changed = savePoll(flow, null);
      db.appendIngressLog({ source: flowId, eventId: null, outcome: 'poll_failed', reason: items });
      if (changed) alert(flowId, `poll_failed: ${items}. The poll started nothing and runs again at its next time. Later failures are logged, not alerted`);
      return;
    }
    if (savePoll(flow, items.length)) alert(flowId, 'the poll works again');
    const { left, launched } = await startItems(flow, poll, items);
    // A flow that got nothing keeps its place in the queue.
    if (left) pollState.place = launched > 0 ? ++lastPlace : place;
  };

  const startPolls = (): void => {
    if (!started || stopping.signal.aborted) return;
    const waiting = flows
      .flatMap((flow) => {
        const pollState = polls.get(flow.flowId);
        const { poll } = flow.binding;
        const place = pollState?.place ?? null;
        return poll !== undefined && pollState !== undefined && place !== null && !pollState.running
          ? [{ flow, poll, pollState, place }] : [];
      })
      .sort((a, b) => a.place - b.place);
    let running = [...polls.values()].filter((p) => p.running).length;
    for (const { flow, poll, pollState, place } of waiting) {
      // Each running poll may need a slot for its first item.
      if (running >= slots.free()) return;
      running++;
      pollState.running = true;
      pollState.place = null;
      void runPoll(flow, poll, pollState, place)
        .catch((err) => console.error(`Poll of flow '${flow.flowId}' failed: ${safeErrorText(err)}`))
        .finally(() => {
          pollState.running = false;
          if ([...polls.values()].some((p) => p.place !== null)) deps.requestSweep();
        });
    }
  };

  // ── Clock ────────────────────────────────────────────────────────────────

  const wake = (): void => {
    let pollDue = false;
    let next = now() + MAX_SLEEP_MS;
    for (const flow of flows) {
      try {
        if (flow.binding.poll === undefined) checkSetTime(flow);
        else if (checkPoll(flow)) pollDue = true;
        const due = flow.binding.schedule.next(now());
        if (due < next) next = due;
      } catch (err) {
        console.error(`Failed to check the schedule of flow '${flow.flowId}': ${safeErrorText(err)}`);
      }
    }
    if (pollDue) deps.requestSweep();
    timer = (deps.timer ?? realTimer)(wake, Math.min(MAX_SLEEP_MS, Math.max(1, next - now())));
  };

  return {
    start() {
      if (started || flows.length === 0 || stopping.signal.aborted) return;
      started = true;
      for (const { flowId, binding } of flows) {
        if (binding.poll !== undefined) polls.set(flowId, { place: ++lastPlace, running: false, lastDue: now() });
      }
      wake();
      if (polls.size > 0) deps.requestSweep();
    },
    stop() {
      timer?.cancel();
      stopping.abort();
    },
    startPolls,
  };
}

/**
 * Once a day, `conduit listen` runs `conduit runs prune` for each flow with a
 * `retention` block (issue #222).
 *
 * The pass runs in its own process, so that walking large folders never delays
 * a delivery. It takes no run slot and starts no run. The state DB records the
 * day's pass before it starts, so a restart does not repeat it, and neither
 * does its alert.
 */
import { resolve } from 'node:path';
import type { ConduitDB } from '../persistence/db';
import { claimDailyPass, forgetDailyPass } from '../run/retention';
import { safeErrorText } from '../run/stop-cause';
import type { FlowConfig } from '../types/kernel';
import { resolveAlertChannel, type RedriveAlerting } from './alert-channel';
import type { SpawnFailedAlert } from './spawn';

/** `alert` is the text the pass wants a person to see. `busy`: another process is pruning the same flow. */
export type PruneOutcome = { alert: string | null } | { busy: true } | { error: string };

/** Run one pass. Aborting the signal must end the process. */
export type PruneSeam = (flow: { flowId: string; flowPath: string }, signal: AbortSignal) => Promise<PruneOutcome>;

export interface DailyRetentionDeps {
  db: ConduitDB;
  prune: PruneSeam;
  alerts: RedriveAlerting;
  /** Unix milliseconds. */
  now: () => number;
}

export interface DailyRetention {
  /** Start the passes that are due, one flow after the other. Returns at once. */
  tick(): void;
  /** Start nothing more, and end the pass that is running. The next start runs it again. */
  stop(): void;
}

export function createDailyRetention(
  { db, prune, alerts, now }: DailyRetentionDeps,
  flows: ReadonlyArray<{ flowName: string; flowPath: string; flow: FlowConfig }>,
): DailyRetention {
  const served = flows.filter(({ flow }) => flow.retention !== undefined)
    .map(({ flowName, flowPath }) => ({ flowName, flowPath: resolve(flowPath) }));
  const stopping = new AbortController();
  let running = false;
  let current: string | null = null;

  const sendAlert = async (notice: SpawnFailedAlert): Promise<void> => {
    try {
      await alerts.alert(notice);
    } catch (err) {
      console.error(`[ingress] the alert about flow '${notice.flowId}' could not be sent: ${safeErrorText(err)}`);
    }
  };

  const runPass = async (flowId: string, flowPath: string): Promise<void> => {
    let outcome: PruneOutcome;
    current = flowPath;
    try {
      outcome = await prune({ flowId, flowPath }, stopping.signal);
    } catch (err) {
      outcome = { error: safeErrorText(err) };
    }
    if (stopping.signal.aborted) return;
    current = null;
    // Often the pass of the listener before this one, still ending. The next sweep tries again.
    if ('busy' in outcome) return forgetDailyPass(db, flowPath);
    const reason = 'error' in outcome ? `the daily cleanup of run folders failed: ${outcome.error}` : outcome.alert;
    if (reason === null) return;
    console.error(`[ingress] retention of flow '${flowId}': ${reason}`);
    // Not awaited: a stalled channel must not hold back the other flows' passes.
    void sendAlert({
      flowId, channel: resolveAlertChannel(alerts, flowId), eventId: `retention:${encodeURIComponent(flowId)}`, reason: `retention: ${reason}`,
    });
  };

  const runDue = async (): Promise<void> => {
    for (const { flowName, flowPath } of served) {
      if (stopping.signal.aborted) return;
      try {
        if (claimDailyPass(db, flowPath, Math.floor(now() / 1000))) await runPass(flowName, flowPath);
      } catch (err) {
        console.error(`[ingress] retention of flow '${flowName}' failed: ${safeErrorText(err)}`);
      }
    }
  };

  return {
    tick() {
      if (running || served.length === 0 || stopping.signal.aborted) return;
      running = true;
      void runDue().finally(() => { running = false; });
    },
    stop() {
      if (stopping.signal.aborted) return;
      stopping.abort();
      // Here and not when the pass ends, which the listener does not wait for.
      if (current !== null) forgetDailyPass(db, current);
    },
  };
}

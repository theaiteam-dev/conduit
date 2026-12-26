/**
 * The one gate every launch passes (issue #223).
 *
 * The listener starts runs from several places: an accepted event, the
 * re-drive sweeps, a keyed run's next pass, and the parked, interrupted and
 * human-reply resumes. Each takes a run slot first, and closing the slot gate
 * is how a graceful shutdown starts nothing new.
 *
 * `gateLaunches` wraps the seams that start a process, and startListener keeps
 * only the wrapped ones. A start path that forgets to take a slot therefore
 * fails on its first launch, in any test that exercises it, and not only
 * during a shutdown.
 *
 * Take the slot and launch in the same tick, with no `await` between them, as
 * every path does. The gate closes in a signal handler, which cannot run inside
 * a tick, so a launch then either has its slot and starts, or gets 'full' and
 * leaves its event for the next start. The closed check below is the backstop
 * for a path that breaks this rule. Its caller records a failed launch.
 */
import type { HitlResumeSpawn } from './adapters/slack-events';
import type { RespawnSeam } from './recovery';
import type { RunSlots } from './run-slots';
import type { SpawnSeam } from './spawn';

export interface LaunchSeams {
  spawn: SpawnSeam;
  respawn: RespawnSeam;
  resumeSpawn?: HitlResumeSpawn;
}

export function gateLaunches(slots: RunSlots, seams: LaunchSeams): LaunchSeams {
  const { spawn, respawn, resumeSpawn } = seams;
  const check = (what: string, held: boolean): void => {
    if (!held) throw new Error(`${what} was launched without a run slot. Every start path must take one first.`);
    // The slot was taken before the gate closed, but the caller waited before launching.
    if (slots.closed) throw new Error(`${what} was not launched: the listener is shutting down.`);
  };
  return {
    spawn: async (invocation) => {
      check(`run '${invocation.runId}'`, slots.holdsRun(invocation.runId));
      return spawn(invocation);
    },
    // Keyed on the event: a pre-v9 row has no run id.
    respawn: async (event) => {
      check(`event '${event.event_id}'`, slots.inFlight(event.event_id));
      return respawn(event);
    },
    ...(resumeSpawn && {
      resumeSpawn: async (request) => {
        check(`resume of run '${request.runId}'`, slots.holdsRun(request.runId));
        return resumeSpawn(request);
      },
    }),
  };
}

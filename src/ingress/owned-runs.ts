/**
 * The runs a listener with a shutdown grace started (issue #223).
 *
 * Each runs in its own session (`detached`), so a Ctrl-C in the listener's
 * terminal reaches the listener alone and the run can finish. The listener
 * then has to end what is left itself, or a run would outlive it. It signals
 * the whole process group, because a run's subflow children and pooled workers
 * share it. Station commands have groups and cgroups of their own, which each
 * kernel kills when it gets the signal (worker/process-group.ts). A run is never
 * sent SIGKILL: it could not kill its station commands, and they would run on.
 *
 * This cannot stop a signal a service manager sends to every process in a
 * cgroup, as systemd's default KillMode=control-group does. Station commands
 * get that signal directly too, so the setting needs KillMode=mixed there.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';

/** Signals a terminal or a service manager ends the listener with. */
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

/** `nohup` starts a program with SIGHUP ignored. A handler would undo that. */
function isIgnored(signal: NodeJS.Signals): boolean {
  try {
    const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))![1]!;
    return (BigInt(`0x${mask}`) >> BigInt(constants.signals[signal] - 1) & 1n) === 1n;
  } catch {
    return false; // No /proc: assume the default action.
  }
}

/**
 * Whether a process of the group still runs. A zombie does not count: in a
 * container nothing may ever reap it, and it can no longer do any work.
 */
export function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  let pids: string[];
  try {
    pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return true; // No /proc: the signal check is all there is.
  }
  return pids.some((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // The command name before these fields can hold spaces and parentheses.
      const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return Number(group) === pgid && !/[ZX]/i.test(state!);
    } catch {
      return false; // It has exited.
    }
  });
}

export interface OwnedRuns {
  /** Record a run just spawned with `detached: true`, until it exits. */
  add(run: { pid: number; exited: Promise<unknown> }): void;
  /** SIGTERM the process group of every run that has not exited. */
  end(): void;
  /**
   * The groups `end` signalled that still have a process. A run's subflow child
   * can outlive the run for a moment, while it kills its station commands.
   * `runExited` is false while the run itself is still there.
   */
  ending(): Array<{ pgid: number; runExited: boolean }>;
}

export function createOwnedRuns(): OwnedRuns {
  const live = new Set<number>();
  const signalled = new Set<number>();
  const end = (): void => {
    for (const pid of live) {
      try {
        process.kill(-pid, 'SIGTERM');
        signalled.add(pid);
      } catch {
        // The group is already gone.
      }
    }
  };
  let installed = false;
  /**
   * Before the listener serves (the boot re-drive starts runs too), and for
   * the signals it does not handle, a signal would end the listener alone.
   * End the runs, then let the signal take its default action. When the
   * listener's own handler is installed, the shutdown is its job.
   */
  const install = (): void => {
    if (installed) return;
    installed = true;
    for (const signal of SIGNALS) {
      if (isIgnored(signal)) continue;
      const handler = (): void => {
        if (process.listenerCount(signal) > 1) return;
        end();
        process.off(signal, handler);
        process.kill(process.pid, signal);
      };
      process.on(signal, handler);
    }
  };
  return {
    add({ pid, exited }) {
      install();
      live.add(pid);
      const forget = (): void => void live.delete(pid);
      exited.then(forget, forget);
    },
    end,
    ending: () => [...signalled].filter(isGroupAlive).map((pgid) => ({ pgid, runExited: !live.has(pgid) })),
  };
}

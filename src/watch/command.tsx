/** @jsxRuntime automatic @jsxImportSource @opentui/react */
/**
 * `conduit watch` (issue #89): open the run's DBs read-only, follow the
 * journal, and render the War Room in the terminal until the user quits.
 *
 * Loaded with a dynamic import from the CLI, so the native renderer is only
 * loaded by this command.
 */

import { createCliRenderer } from '@opentui/core';
import { createRoot } from '@opentui/react';
import { WatchApp } from './app';
import { loadWatchContext } from './context';
import { createLiveSession } from './live';
import { guardedTick, resolveWatchStart } from './startup';
import { formatGapReport } from './schema-gaps';

/** Poll interval. The PRD's live-lag target is 2 seconds. */
export const POLL_INTERVAL_MS = 500;

export interface RunWatchOptions {
  stateDbPath: string;
  journalDbPath: string;
  /** The run to watch; null watches the newest run in the state DB. */
  runId: string | null;
  err: (line: string) => void;
}

const defaultDeps = { resolveWatchStart, createCliRenderer, createRoot };

export async function runWatch(opts: RunWatchOptions, overrides: Partial<typeof defaultDeps> = {}): Promise<number> {
  const deps = { ...defaultDeps, ...overrides };
  const start = await deps.resolveWatchStart(opts);
  if (!start.ok) {
    opts.err(start.message);
    return 1;
  }
  const { runId, reader, run } = start;

  try {
    const session = createLiveSession(reader, loadWatchContext(run.flow, run.settings), () => Math.floor(Date.now() / 1000));
    const renderer = await deps.createCliRenderer({ exitOnCtrlC: false });
    type Exit = { code: 0 } | { code: 1; failure: unknown };
    let exit: Exit;
    try {
      const root = deps.createRoot(renderer);
      const { promise, resolve } = Promise.withResolvers<Exit>();
      const timer = setInterval(
        () => guardedTick(() => session.tick(), (failure) => resolve({ code: 1, failure })),
        POLL_INTERVAL_MS,
      );
      try {
        root.render(<WatchApp store={session.store} onQuit={() => resolve({ code: 0 })} />);
        exit = await promise;
      } finally {
        clearInterval(timer);
        root.unmount();
      }
    } finally {
      renderer.destroy();
    }
    if (exit.code === 1) {
      const { failure } = exit;
      opts.err(`error: ${failure instanceof Error ? failure.message : String(failure)}`);
    }
    for (const line of formatGapReport(runId, session.gapsSeen())) opts.err(line);
    return exit.code;
  } finally {
    reader.close();
  }
}

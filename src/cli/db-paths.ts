/** Where the two databases are: the environment, else the engine image's volume. */

export const DEFAULT_STATE_DB = '/data/conduit.sqlite';
export const DEFAULT_JOURNAL_DB = '/data/conduit.journal.sqlite';

export function databasePaths(env: Record<string, string | undefined> = process.env): {
  stateDbPath: string;
  journalDbPath: string;
} {
  return {
    stateDbPath: env.CONDUIT_STATE_DB ?? env.CONDUIT_DB ?? DEFAULT_STATE_DB,
    journalDbPath: env.CONDUIT_JOURNAL_DB ?? DEFAULT_JOURNAL_DB,
  };
}

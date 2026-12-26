export const DEFAULT_REDRIVE_CAP = 3;

/**
 * How often one ingress event may be launched (`CONDUIT_REDRIVE_CAP`).
 * parseInt returns NaN for an unparseable value, and every comparison with NaN
 * is false, which would switch boot re-drive off. So that value warns and is
 * replaced by the default.
 */
export function redriveCapFromEnv(warn: (line: string) => void, env: Record<string, string | undefined> = process.env): number {
  const raw = env.CONDUIT_REDRIVE_CAP;
  const cap = parseInt(raw ?? String(DEFAULT_REDRIVE_CAP), 10);
  if (!Number.isNaN(cap)) return cap;
  warn(`warning: CONDUIT_REDRIVE_CAP='${raw}' is not an integer — falling back to the default re-drive cap of ${DEFAULT_REDRIVE_CAP}`);
  return DEFAULT_REDRIVE_CAP;
}

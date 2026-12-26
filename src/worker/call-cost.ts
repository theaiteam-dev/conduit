/**
 * What one model call cost, or null when nobody said (issue #235).
 *
 * A call can report tokens and no cost: Codex never reports one, and a gateway
 * may send no cost header. That is null, never 0, so a total can say how many
 * calls it is missing. An explicit 0 is a figure and stays 0. Conduit has no
 * price table and never works out a cost from tokens.
 */

/** A cost figure from a provider's JSON: a finite number, 0 or more. Anything else is null. */
export function parseCost(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A cost figure from an HTTP header. An empty header is not a 0. */
export function parseCostHeader(value: string | null): number | null {
  return value === null || value.trim() === '' ? null : parseCost(Number(value));
}

/** Engine-config variable listing the models that cost nothing, for every adapter. */
export const FREE_MODELS_ENV = 'CONDUIT_FREE_MODELS';

/** The exact model names in `CONDUIT_FREE_MODELS`, comma-separated. */
export function parseFreeModels(env: Record<string, string | undefined>): string[] {
  return (env[FREE_MODELS_ENV] ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '');
}

/**
 * The cost of a call to `model`. The operator's free list only fills in a
 * missing figure: what the provider reports wins.
 */
export function callCost(reported: number | null, model: string | undefined, freeModels: readonly string[] = []): number | null {
  return reported === null && model !== undefined && freeModels.includes(model) ? 0 : reported;
}

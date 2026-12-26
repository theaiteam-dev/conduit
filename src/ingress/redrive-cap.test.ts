import { expect, it } from 'bun:test';
import { DEFAULT_REDRIVE_CAP, redriveCapFromEnv } from './redrive-cap';

it.each([
  [undefined, DEFAULT_REDRIVE_CAP, 0],
  ['5', 5, 0],
  ['0', 0, 0],
  ['many', DEFAULT_REDRIVE_CAP, 1],
] as Array<[string | undefined, number, number]>)('CONDUIT_REDRIVE_CAP=%s gives %i with %i warnings', (raw, cap, warnings) => {
  const said: string[] = [];
  expect(redriveCapFromEnv((line) => said.push(line), { CONDUIT_REDRIVE_CAP: raw })).toBe(cap);
  expect(said).toHaveLength(warnings);
});

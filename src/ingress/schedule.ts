/**
 * Cron times for a `type: schedule` ingress binding (issue #219).
 *
 * `croner` parses the pattern and finds the matching minutes. The clock-change
 * rules are ours, because croner's differ from one pattern to the next (it
 * skips `0,30 2 * * *` on the day 02:xx does not exist, and runs `0,30 1 * * *`
 * in both 01:xx hours):
 *
 *   - An hour field that starts with `*` asks for an interval. It runs at every
 *     real minute whose local time matches, so a quarter-hour schedule keeps its pace
 *     through both clock changes.
 *   - Any other hour field names times of day. A time that does not exist runs
 *     at the first minute after the gap, together with any other time that
 *     falls there. A time that occurs twice runs the first time only.
 *
 * Named times are found on the wall clock: croner runs in UTC over local times
 * written as if they were UTC, and `instantOf` turns each into a real time.
 */
import { Cron } from 'croner';

const MINUTE = 60_000;
/** Longer than any clock change (30 minutes to 2 hours). */
const WINDOW = 3 * 60 * MINUTE;

const NICKNAMES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

export interface Schedule {
  cron: string;
  timezone: string;
  /** The first due time after `after`. Unix milliseconds. */
  next(after: number): number;
  /** The latest due time at or before `now`, or null when there is none. */
  latest(now: number): number | null;
}

export type ParseScheduleResult =
  | { ok: true; schedule: Schedule }
  | { ok: false; code: 'INVALID_CRON' | 'INVALID_TIMEZONE'; message: string };

interface Zone {
  /** Local time at `ms`, written as if it were UTC. */
  wall(ms: number): number;
}

const zones = new Map<string, Zone>();

/** Throws on a timezone this runtime does not know. */
function openZone(timezone: string): Zone {
  const known = zones.get(timezone);
  if (known !== undefined) return known;
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  });
  const zone: Zone = {
    wall(ms) {
      const part: Record<string, number> = {};
      for (const { type, value } of format.formatToParts(ms)) part[type] = Number(value);
      const inMinute = ((ms % MINUTE) + MINUTE) % MINUTE;
      return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!) + inMinute;
    },
  };
  zones.set(timezone, zone);
  return zone;
}

/** The real time of a local time: its first occurrence, or the end of the gap it falls in. */
function instantOf(zone: Zone, wall: number): number {
  const offset = (ms: number) => zone.wall(ms) - ms;
  const near = wall - offset(wall);
  const before = offset(near - WINDOW);
  const after = offset(near + WINDOW);
  for (const candidate of [wall - before, wall - after]) {
    if (zone.wall(candidate) === wall) return candidate;
  }
  let [low, high] = [near - WINDOW, near + WINDOW];
  while (high - low > MINUTE) {
    const middle = low + Math.floor((high - low) / 2 / MINUTE) * MINUTE;
    if (offset(middle) === after) high = middle;
    else low = middle;
  }
  return high;
}

/** An IANA name. `Intl` also takes offsets such as `+05:00`. They are refused, because they ignore clock changes. */
function isTimezone(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !/^[A-Za-z]/.test(raw)) return false;
  try {
    openZone(raw);
    return true;
  } catch {
    return false;
  }
}

export function parseSchedule(cron: unknown, timezone: unknown): ParseScheduleResult {
  const invalidCron = (why: string): ParseScheduleResult => ({ ok: false, code: 'INVALID_CRON', message: `'cron' ${why}` });
  if (typeof cron !== 'string' || cron.trim() === '') {
    return invalidCron('is required: five fields such as "30 7 * * *", or a nickname such as "@daily"');
  }
  const text = cron.trim();
  const pattern = text.startsWith('@') ? NICKNAMES[text.toLowerCase()] : text;
  if (pattern === undefined) {
    return invalidCron(`has the unknown nickname ${JSON.stringify(text)}. Use one of: ${Object.keys(NICKNAMES).join(', ')}`);
  }
  // croner also reads an ISO date here, as a schedule that runs once.
  const fields = pattern.split(/\s+/);
  if (fields.length !== 5) {
    return invalidCron(`${JSON.stringify(text)} has ${fields.length} field(s). It must have five: minute, hour, day of month, month, day of week`);
  }
  if (!isTimezone(timezone)) {
    return {
      ok: false,
      code: 'INVALID_TIMEZONE',
      message: timezone === undefined
        ? "'timezone' is required: an IANA name such as America/New_York"
        : `'timezone' ${JSON.stringify(timezone)} is not a known IANA name such as America/New_York`,
    };
  }

  const interval = fields[1]!.startsWith('*');
  let times: Cron;
  try {
    times = new Cron(pattern, { mode: '5-part', paused: true, timezone: interval ? timezone : 'UTC' });
  } catch (err) {
    return invalidCron(`${JSON.stringify(text)} does not parse: ${err instanceof Error ? err.message : String(err)}`);
  }
  const nextMatch = (after: number) => times.nextRun(new Date(after))?.getTime() ?? null;
  // croner leaves out a match at the reference itself, and ignores its milliseconds.
  const lastMatch = (now: number) =>
    times.previousRuns(1, new Date(Math.floor(now / 1000) * 1000 + 1000))[0]?.getTime() ?? null;
  if (nextMatch(Date.UTC(2000, 0, 1)) === null) return invalidCron(`${JSON.stringify(text)} never matches a date`);

  // A pattern with a match has another one (29 February at the latest), so `next` always finds one.
  const required = (ms: number | null): number => {
    if (ms === null) throw new Error(`cron ${JSON.stringify(text)} has no next time`);
    return ms;
  };
  const base = { cron: text, timezone };
  if (interval) return { ok: true, schedule: { ...base, next: (after) => required(nextMatch(after)), latest: lastMatch } };

  const zone = openZone(timezone);
  return {
    ok: true,
    schedule: {
      ...base,
      next(after) {
        let wall = zone.wall(after);
        for (;;) {
          wall = required(nextMatch(wall));
          const at = instantOf(zone, wall);
          if (at > after) return at;
        }
      },
      latest(now) {
        // After the clocks go back, a named time later than the local time has already passed.
        let wall: number | null = Math.max(zone.wall(now), now + zone.wall(now - WINDOW) - (now - WINDOW));
        for (;;) {
          wall = lastMatch(wall);
          if (wall === null) return null;
          const at = instantOf(zone, wall);
          if (at <= now) return at;
          wall -= 1000;
        }
      },
    },
  };
}

/** A due time in the schedule's own timezone, with its UTC offset: `2026-01-15 07:30 -05:00`. */
export function formatScheduled(schedule: Schedule, ms: number): string {
  const wall = openZone(schedule.timezone).wall(ms);
  const offset = Math.round((wall - ms) / MINUTE);
  const two = (n: number) => String(n).padStart(2, '0');
  const size = Math.abs(offset);
  return `${new Date(wall).toISOString().slice(0, 16).replace('T', ' ')} ` +
    `${offset < 0 ? '-' : '+'}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}

/** The schedule and its next `count` times, for the listener's output. */
export function describeSchedule(schedule: Schedule, now: number, count: number): string {
  const times: string[] = [];
  for (let at = schedule.next(now); times.length < count; at = schedule.next(at)) times.push(formatScheduled(schedule, at));
  return `cron "${schedule.cron}" ${schedule.timezone}, next ${times.join(', ')}`;
}

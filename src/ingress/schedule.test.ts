/** Due times of a schedule binding (issue #219), above all around clock changes. */
import { describe, expect, it } from 'bun:test';
import { describeSchedule, formatScheduled, parseSchedule, type Schedule } from './schedule';

const NY = 'America/New_York';
const open = (cron: string, timezone = NY): Schedule => {
  const parsed = parseSchedule(cron, timezone);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.schedule;
};
/** Every due time in [from, to), in local time with its offset. */
const between = (schedule: Schedule, from: string, to: string): string[] => {
  const end = Date.parse(to);
  const found: string[] = [];
  for (let at = schedule.next(Date.parse(from) - 1); at < end; at = schedule.next(at)) {
    found.push(formatScheduled(schedule, at).slice(5));
  }
  return found;
};

describe('clock changes', () => {
  // New York 2026: 02:00 -05:00 becomes 03:00 -04:00 on 8 March, and 02:00 -04:00 becomes 01:00 -05:00 on 1 November.
  const spring = (cron: string) => between(open(cron), '2026-03-08T05:00Z', '2026-03-08T09:00Z');
  const autumn = (cron: string) => between(open(cron), '2026-11-01T04:00Z', '2026-11-01T08:00Z');

  it('runs a time that does not exist at the first minute after the gap, once', () => {
    for (const cron of ['30 2 * * *', '0,30 2 * * *', '*/15 2 * * *', '0 2,3 * * *', '30 2 8 3 *', '30 2 * * 0']) {
      expect([cron, spring(cron)]).toEqual([cron, ['03-08 03:00 -04:00']]);
    }
    expect(spring('30 2,3 * * *')).toEqual(['03-08 03:00 -04:00', '03-08 03:30 -04:00']);
  });

  it('runs a time that occurs twice only the first time', () => {
    expect(autumn('30 1 * * *')).toEqual(['11-01 01:30 -04:00']);
    expect(autumn('0,30 1 * * *')).toEqual(['11-01 01:00 -04:00', '11-01 01:30 -04:00']);
    expect(autumn('0 1-2 * * *')).toEqual(['11-01 01:00 -04:00', '11-01 02:00 -05:00']);
  });

  it('keeps an interval at its pace through both', () => {
    expect(spring('30 * * * *')).toEqual(['03-08 00:30 -05:00', '03-08 01:30 -05:00', '03-08 03:30 -04:00', '03-08 04:30 -04:00']);
    expect(autumn('@hourly')).toEqual(['11-01 00:00 -04:00', '11-01 01:00 -04:00', '11-01 01:00 -05:00', '11-01 02:00 -05:00']);
  });

  it.each(['America/New_York', 'Europe/Berlin', 'Australia/Lord_Howe', 'Antarctica/Troll', 'Asia/Kolkata'])(
    'finds the same times backwards as forwards in %s', (timezone) => {
      // Both of the zone's changes, wherever they fall, in steps that miss no minute-aligned due time.
      const changes: number[] = [];
      const wallOffset = (ms: number) => formatScheduled(open('0 0 * * *', timezone), ms).slice(-6);
      for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 3_600_000) {
        if (wallOffset(t) !== wallOffset(t + 3_600_000)) changes.push(t);
      }
      if (changes.length === 0) changes.push(Date.UTC(2026, 5, 1));
      for (const cron of ['*/20 * * * *', '10,40 1-2 * * *', '0 0-3 * * *', '15 2 * * 0']) {
        const schedule = open(cron, timezone);
        for (const change of changes) {
          let due = schedule.latest(change - 5 * 3_600_000);
          for (let t = change - 5 * 3_600_000; t < change + 5 * 3_600_000; t += 5 * 60_000) {
            while (schedule.next(due!) <= t) due = schedule.next(due!);
            expect([cron, t, schedule.latest(t)]).toEqual([cron, t, due]);
          }
        }
      }
    });
});

describe('due times', () => {
  it('uses the binding timezone, not the host one', () => {
    const noon = Date.parse('2026-01-15T12:00Z');
    expect(new Date(open('30 7 * * *').next(noon)).toISOString()).toBe('2026-01-15T12:30:00.000Z');
    expect(new Date(open('30 7 * * *', 'Asia/Tokyo').next(noon)).toISOString()).toBe('2026-01-15T22:30:00.000Z');
  });

  it('counts a due time from its first millisecond', () => {
    const schedule = open('30 7 * * *');
    const due = Date.parse('2026-01-15T12:30Z');
    expect(schedule.latest(due)).toBe(due);
    expect(schedule.latest(due + 999)).toBe(due);
    expect(schedule.latest(due - 1)).toBe(due - 86_400_000);
    expect(schedule.next(due)).toBe(due + 86_400_000);
    expect(schedule.next(due - 1)).toBe(due);
  });

  it('lists its next times in its own timezone', () => {
    expect(describeSchedule(open('30 7 * * *'), Date.parse('2026-03-06T20:00Z'), 3))
      .toBe('cron "30 7 * * *" America/New_York, next 2026-03-07 07:30 -05:00, 2026-03-08 07:30 -04:00, 2026-03-09 07:30 -04:00');
  });

  it('finds a leap day', () => {
    expect(new Date(open('0 0 29 2 *', 'UTC').next(Date.parse('2026-01-01T00:00Z'))).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
});

describe('validation', () => {
  it.each([
    [undefined], [5], [''], ['* * * *'], ['0 0 0 * * *'], ['60 * * * *'], ['x * * * *'], ['@reboot'], ['0 0 30 2 *'],
    ['2027-01-01T00:00:00'],
  ])('refuses cron %p', (cron) => {
    expect(parseSchedule(cron, NY)).toMatchObject({ ok: false, code: 'INVALID_CRON' });
  });

  it.each([[undefined], [5], [''], ['Mars/Base'], ['+05:00'], ['local']])('refuses timezone %p', (timezone) => {
    expect(parseSchedule('@daily', timezone)).toMatchObject({ ok: false, code: 'INVALID_TIMEZONE' });
  });
});

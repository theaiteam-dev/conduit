/** The listener's daily cleanup of run folders (issue #222). */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import type { FlowConfig } from '../types/kernel';
import { createDailyRetention, type PruneOutcome, type PruneSeam } from './daily-retention';
import type { SpawnFailedAlert } from './spawn';

const DAY_MS = 86_400_000;
let db: ConduitDB;
let clock: number;
let alerts: SpawnFailedAlert[];
beforeEach(() => {
  db = openConduitDB({ stateDbPath: ':memory:', journalDbPath: ':memory:' });
  clock = 1_800_000_000_000;
  alerts = [];
});
afterEach(() => db.close());

const WITH = { retention: { failedDays: 1, keep: [] } } as unknown as FlowConfig;
const served = (...names: string[]) => names.map((flowName) => ({ flowName, flowPath: `flows/${flowName}.yaml`, flow: WITH }));
const create = (prune: PruneSeam, flows = served('a')) => createDailyRetention({
  db, prune, now: () => clock, alerts: { alert: async (a) => { alerts.push(a); }, channels: { a: '#a' }, globalAlertChannel: '#ops' },
}, flows);
/** Everything here is chained promises, which all run before the next timer. */
const settle = () => new Promise((done) => setTimeout(done, 0));

describe('the daily pass', () => {
  it('runs once a day per flow, one flow after the other, across restarts', async () => {
    const ran: string[] = [];
    let active = 0;
    const prune: PruneSeam = async ({ flowPath }) => {
      expect(++active).toBe(1);
      ran.push(flowPath);
      await Promise.resolve();
      active--;
      return { alert: null };
    };
    const daily = create(prune, served('a', 'b'));
    daily.tick();
    daily.tick();
    await settle();
    daily.tick();
    await settle();
    expect(ran).toEqual([resolve('flows/a.yaml'), resolve('flows/b.yaml')]);
    clock += DAY_MS - 1000;
    create(prune, served('a', 'b')).tick();
    await settle();
    expect(ran).toHaveLength(2);
    clock += 1000;
    daily.tick();
    await settle();
    expect(ran).toHaveLength(4);
    expect(alerts).toEqual([]);
  });

  it('never starts a pass for a flow without the block', async () => {
    let ran = 0;
    create(async () => { ran++; return { alert: null }; }, [{ flowName: 'a', flowPath: 'a.yaml', flow: {} as FlowConfig }]).tick();
    await settle();
    expect(ran).toBe(0);
    expect(db.getStateDb().query('SELECT * FROM retention_passes').all()).toEqual([]);
  });

  it.each([
    [{ alert: 'run folders still use 21.0 GB' }, 'retention: run folders still use 21.0 GB'],
    [{ error: 'exited with 1' }, 'retention: the daily cleanup of run folders failed: exited with 1'],
  ] as Array<[PruneOutcome, string]>)('sends one alert for %j', async (outcome, reason) => {
    const daily = create(async () => outcome);
    daily.tick();
    await settle();
    daily.tick();
    await settle();
    expect(alerts).toEqual([{ flowId: 'a', channel: '#a', eventId: 'retention:a', reason }]);
  });

  it.each([
    ['stalls', () => new Promise<void>(() => {})],
    ['fails', async () => { throw new Error('channel down'); }],
  ] as Array<[string, () => Promise<void>]>)('an alert that %s does not hold back the next flow', async (_how, alert) => {
    const ran: string[] = [];
    createDailyRetention({
      db, now: () => clock, alerts: { alert, channels: {}, globalAlertChannel: '#ops' },
      prune: async ({ flowId }) => { ran.push(flowId); return { alert: 'full' }; },
    }, served('a', 'b')).tick();
    await settle();
    expect(ran).toEqual(['a', 'b']);
  });

  it('a pass that throws is an alert, and one that found another process at work is not', async () => {
    create(async () => { throw new Error('no such file'); }).tick();
    await settle();
    expect(alerts.map((a) => a.reason)).toEqual([expect.stringContaining('no such file')]);
    create(async () => ({ busy: true }), served('b')).tick();
    await settle();
    expect(alerts).toHaveLength(1);
  });

  it('a pass that found another process at work is due again at the next sweep', async () => {
    const outcomes: PruneOutcome[] = [{ busy: true }, { alert: null }];
    let ran = 0;
    const daily = create(async () => { ran++; return outcomes.shift()!; });
    for (let i = 0; i < 3; i++) {
      daily.tick();
      await settle();
    }
    expect(ran).toBe(2);
  });

  it('stop ends the running pass without an alert, starts no other, and the next start runs it again', async () => {
    const ran: string[] = [];
    const prune: PruneSeam = ({ flowId }, signal) => new Promise((done) => {
      ran.push(flowId);
      signal.addEventListener('abort', () => done({ error: 'killed' }));
    });
    const daily = create(prune, served('a', 'b'));
    daily.tick();
    await settle();
    daily.stop();
    await settle();
    daily.tick();
    await settle();
    expect([ran, alerts]).toEqual([['a'], []]);
    create(prune).tick();
    await settle();
    expect(ran).toEqual(['a', 'a']);
  });
});

import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConduitDB, type ConduitDB } from '../persistence/db';
import { drivenSeconds, trackDriveTime } from './run-allowance';

let dir: string;
let db: ConduitDB;
const paths = () => ({ stateDbPath: join(dir, 'state.db'), journalDbPath: join(dir, 'journal.db') });
const RUN = 'r';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-drive-time-'));
  db = openConduitDB(paths());
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it('saves while the engine runs, and only for the holder of the lease', async () => {
  db.insertRun({ run_id: RUN, flow: '/f.yaml', input_fingerprint: 'fp', status: 'running', holder_pid: process.pid });
  let clock = 1_000;
  const stop = trackDriveTime(db, RUN, () => clock, (err) => { throw err; }, 1);
  clock += 30;
  while (drivenSeconds(db, RUN) === 0) await Bun.sleep(1);
  expect(drivenSeconds(db, RUN)).toBe(30);
  // A clock set back gives nothing back.
  clock -= 20;
  await Bun.sleep(5);
  expect(drivenSeconds(db, RUN)).toBe(30);
  db.getStateDb().query('UPDATE runs SET holder_pid = 2147483647').run();
  clock += 100;
  stop();
  expect(drivenSeconds(db, RUN)).toBe(30);
  expect(process.listenerCount('SIGTERM')).toBe(0);
});

// A listener that shuts down ends its runs this way (issue #223).
it.each([false, true])('a SIGTERM saves the time and still ends the process (station running: %p)', async (station) => {
  db.insertRun({ run_id: RUN, flow: '/f.yaml', input_fingerprint: 'fp', status: 'running' });
  const script = join(dir, 'driver.ts');
  writeFileSync(script, `
    import { openConduitDB } from ${JSON.stringify(join(import.meta.dir, '../persistence/db'))};
    import { trackDriveTime } from ${JSON.stringify(join(import.meta.dir, 'run-allowance'))};
    import { trackProcessGroup } from ${JSON.stringify(join(import.meta.dir, '../worker/process-group'))};
    const db = openConduitDB(${JSON.stringify(paths())});
    db.getStateDb().query('UPDATE runs SET holder_pid = ?').run(process.pid);
    let clock = 0;
    trackDriveTime(db, ${JSON.stringify(RUN)}, () => clock, () => {});
    clock = 42;
    if (${station}) trackProcessGroup(Bun.spawn(['sleep', '60'], { detached: true }).pid);
    console.log('driving');
    await Bun.sleep(60_000);
  `);
  const driver = Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'inherit' });
  await driver.stdout.getReader().read();
  driver.kill('SIGTERM');
  await driver.exited;
  expect(driver.signalCode).toBe('SIGTERM');
  expect(drivenSeconds(db, RUN)).toBe(42);
});

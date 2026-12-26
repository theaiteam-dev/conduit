/** Issue #230: the host lock file itself, against real files, processes and flock(1). */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHostLockProbe, flowHostLockStations } from '../cli/main';
import type { FlowConfig } from '../types/kernel';
import { runDeterministic } from './deterministic';
import { HOST_LOCK_CHILD_FD, HostLockHold, resolveHostLockDir, tryHostLock } from './host-lock';

let dir: string;
let env: Record<string, string>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conduit-host-lock-'));
  env = { CONDUIT_HOST_LOCK_DIR: dir };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = () => join(dir, 'gpu.lock');
/** Can /usr/bin/flock take the lock now? */
const free = () => Bun.spawnSync(['flock', '-n', file(), 'true']).exitCode === 0;

describe('resolveHostLockDir', () => {
  const reason = (value?: string, platform = 'linux') => {
    const result = resolveHostLockDir({ CONDUIT_HOST_LOCK_DIR: value }, platform);
    return result.ok ? 'ok' : result.reason;
  };

  it('accepts a writable folder', () => expect(resolveHostLockDir(env, 'linux')).toEqual({ ok: true, dir }));

  it('names what is wrong with any other value', () => {
    writeFileSync(join(dir, 'file'), '');
    expect(reason(undefined)).toBe('CONDUIT_HOST_LOCK_DIR is not set');
    expect(reason('')).toBe('CONDUIT_HOST_LOCK_DIR is not set');
    expect(reason('locks')).toContain('must be an absolute path');
    expect(reason(join(dir, 'missing'))).toContain('does not exist');
    expect(reason(join(dir, 'file'))).toContain('is not a folder');
    expect(reason(dir, 'darwin')).toContain('needs Linux');
  });

  it.skipIf(process.getuid?.() === 0)('refuses a folder it cannot write to', () => {
    chmodSync(dir, 0o555);
    const refused = reason(dir);
    chmodSync(dir, 0o755);
    expect(refused).toContain('is not writable (EACCES)');
  });
});

describe('tryHostLock', () => {
  it('has one holder, and leaves the file in place', () => {
    const first = tryHostLock('gpu', env)!;
    expect(first).toBeNumber();
    expect(tryHostLock('gpu', env)).toBeNull();
    closeSync(tryHostLock('other', env)!);
    closeSync(first);
    expect(existsSync(file())).toBe(true);
    closeSync(tryHostLock('gpu', env)!);
  });

  it('excludes flock(1), and is excluded by it', async () => {
    const fd = tryHostLock('gpu', env)!;
    expect(free()).toBe(false);
    closeSync(fd);
    const other = Bun.spawn(['flock', file(), 'sh', '-c', 'echo held; read -r _'], { stdin: 'pipe', stdout: 'pipe' });
    await other.stdout.getReader().read();
    expect(tryHostLock('gpu', env)).toBeNull();
    other.stdin.end();
    await other.exited;
    closeSync(tryHostLock('gpu', env)!);
  });

  it('refuses a symlink, a folder and a FIFO in place of the file', () => {
    writeFileSync(join(dir, 'target'), '');
    symlinkSync(join(dir, 'target'), join(dir, 'link.lock'));
    symlinkSync(join(dir, 'created'), join(dir, 'dangling.lock'));
    mkdirSync(join(dir, 'folder.lock'));
    Bun.spawnSync(['mkfifo', join(dir, 'fifo.lock')]);
    expect(() => tryHostLock('link', env)).toThrow('is a symlink');
    expect(() => tryHostLock('dangling', env)).toThrow('is a symlink');
    expect(existsSync(join(dir, 'created'))).toBe(false);
    expect(() => tryHostLock('folder', env)).toThrow('is not a regular file');
    expect(() => tryHostLock('fifo', env)).toThrow('is not a regular file');
  });

  it('throws when the folder is gone', () => {
    expect(() => tryHostLock('gpu', { CONDUIT_HOST_LOCK_DIR: join(dir, 'missing') })).toThrow('does not exist');
  });
});

describe('the command holds the lock', () => {
  const run = (args: string[], hostLockFd?: number) =>
    runDeterministic({ command: 'sh', args }, { allowlist: ['sh'], station: 's', cwd: dir, hostLockFd });

  it('until it ends, though the kernel closed its own copy', async () => {
    writeFileSync(join(dir, 'hold.sh'), 'touch started\nwhile [ ! -e release ]; do sleep 0.02; done\n');
    const hold = new HostLockHold(tryHostLock('gpu', env)!);
    const command = run(['hold.sh'], hold.fd);
    for (let n = 0; n < 400 && !existsSync(join(dir, 'started')); n++) await Bun.sleep(10);
    expect(existsSync(join(dir, 'started'))).toBe(true);
    hold.release();
    hold.release();
    expect(free()).toBe(false);
    writeFileSync(join(dir, 'release'), '');
    expect((await command).ok).toBe(true);
    expect(free()).toBe(true);
  });

  it('on a fixed descriptor, and a command without a lock does not see an open one', async () => {
    writeFileSync(join(dir, 'fd.sh'), `readlink /proc/$$/fd/${HOST_LOCK_CHILD_FD}; ls -l /proc/$$/fd | grep -c gpu.lock\n`);
    const fd = tryHostLock('gpu', env)!;
    expect(readlinkSync(`/proc/self/fd/${fd}`)).toBe(file());
    expect((await run(['fd.sh'], fd)).stdout).toBe(`${file()}\n1\n`);
    expect((await run(['fd.sh'])).stdout).not.toContain('gpu.lock');
    closeSync(fd);
  });
});

describe('the doctor probe', () => {
  it('covers the stations with a lock, and reports the folder or the reason', async () => {
    const flow = { stations: { a: { host_lock: { name: 'gpu' } }, b: {} } } as unknown as FlowConfig;
    expect(flowHostLockStations(flow)).toEqual(['a']);
    expect(await buildHostLockProbe(['a'], () => resolveHostLockDir(env)).check()).toEqual({
      ok: true, detail: `lock files in '${dir}', needed by station(s) 'a'`,
    });
    expect(await buildHostLockProbe(['a', 'b'], () => resolveHostLockDir({})).check()).toEqual({
      ok: false, detail: "CONDUIT_HOST_LOCK_DIR is not set, needed by station(s) 'a', 'b'",
    });
  });
});

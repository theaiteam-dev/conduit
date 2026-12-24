import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { prepareContainedCommand, removeCgroup, type Containment } from './cgroup-containment';
import type { HarnessService } from './harness-config';
import { killContained, trackProcessGroup, untrackProcessGroup } from './process-group';
import { createRunAsTempDir, removeRunAsOwnedTree, type RunAsSpec } from './run-as';
import { CALL_TMP_PREFIX } from './stale-temp-dirs';

export interface ServiceBinding {
  env: Record<string, string>;
  contains(value: unknown): boolean;
  signal: AbortSignal;
  stop(): Promise<void>;
}

// The provider stays in the foreground. Only the first line is a protocol
// message. Drain later output without ever routing it to a diagnostic sink.
function ready(child: ChildProcessWithoutNullStreams, keys: string[], timeoutMs: number): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    let line = Buffer.alloc(0);
    const timer = setTimeout(() => {
      finish();
      reject(Object.assign(new Error('service startup timeout'), { code: 'harness-timeout' }));
    }, timeoutMs);
    function finish() {
      clearTimeout(timer);
      child.stdout.off('data', read);
      child.stdout.resume();
      child.stdout.off('end', fail);
      child.off('exit', fail);
    }
    function fail() {
      finish();
      reject(new Error('service readiness failed'));
    }
    function read(chunk: Buffer) {
      const end = chunk.indexOf(10);
      line = Buffer.concat([line, end < 0 ? chunk : chunk.subarray(0, end)]);
      if (line.length > 65536) return fail();
      if (end < 0) return;
      try {
        const env = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(line));
        if (!env || typeof env !== 'object' || Array.isArray(env) || Object.keys(env).length !== keys.length ||
            keys.some(k => !Object.hasOwn(env, k) || typeof env[k] !== 'string' || !env[k] || env[k].includes('\0'))) return fail();
        finish();
        resolve(env);
      } catch {
        fail();
      }
    }
    child.stdout.on('data', read);
    child.stdout.once('end', fail);
    child.once('exit', fail);
    child.once('error', fail);
    child.stdout.on('error', fail);
  });
}

// removeCgroup is best-effort: it resolves even if its retry budget expired.
// A missing events file alone does not prove the cgroup itself is gone.
function cgroupEmpty(dir: string): boolean {
  try {
    return !statSync(dir, { throwIfNoEntry: false }) ||
      /^populated 0$/m.test(readFileSync(join(dir, 'cgroup.events'), 'utf8'));
  } catch {
    return false;
  }
}

export async function startHarnessService(
  def: HarnessService, runAs: RunAsSpec, containment: Containment, timeoutMs: number, confinementHelper?: string,
): Promise<ServiceBinding> {
  const dir = createRunAsTempDir(runAs, CALL_TMP_PREFIX);
  const env = { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir };
  let child: ChildProcessWithoutNullStreams | undefined;
  let cgroup: string | undefined;
  const lost = new AbortController();
  // A ChildProcess error cancels the invocation but does not prove exit.
  const exited = new AbortController();
  async function waitForExit(ms: number) {
    if (exited.signal.aborted) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      exited.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
  async function cleanup() {
    try {
      if (cgroup !== undefined) await removeCgroup(cgroup);
    } finally {
      if (child?.pid !== undefined) {
        if (!exited.signal.aborted) {
          // Leave the group tracked. Report failure now, then try once more
          // if the provider eventually exits. The operator handles leftovers.
          exited.signal.addEventListener('abort', () => { void cleanup().catch(() => {}); }, { once: true });
          throw new Error('service did not stop');
        }
        if (cgroup !== undefined && !cgroupEmpty(cgroup)) throw new Error('service cgroup could still be populated');
      }
      removeRunAsOwnedTree(runAs, dir);
    }
  }
  async function stop() {
    try {
      if (child?.pid !== undefined) {
        const pid = child.pid;
        try {
          // Give the helper a bounded opportunity to shut down cleanly on EOF.
          child.stdin.end();
          await waitForExit(1000);
        } finally {
          // After exit the pid may be reused. removeCgroup still drains
          // descendants in the invocation's mandatory run_as cgroup.
          if (!exited.signal.aborted) {
            killContained(pid, cgroup);
            await waitForExit(1000);
          }
        }
      }
    } finally {
      await cleanup();
    }
  }
  try {
    // The kernel cannot chdir into a login-owned 0700 directory before setpriv.
    // Serial calls use the trusted provider's login permissions. Overlap
    // supplies a Landlock helper, with only the provider directory writable.
    const confinement = confinementHelper !== undefined ? { helper: confinementHelper, writable: [dir] } : undefined;
    // The executor already granted this RunAsSpec via prepareRunAsCall.
    // Passing it here selects switchingSpawn (withSwitchCapabilities) for
    // cmd.spawn and requires a cgroup. No additional project grant is needed.
    const cmd = prepareContainedCommand(containment, [def.command], { cwd: '/', env }, confinement, runAs);
    cgroup = cmd.cgroup;
    child = cmd.spawn(() => spawn(cmd.argv[0]!, cmd.argv.slice(1), { cwd: '/', env, detached: true }));
    child.stdin.on('error', () => {}); // EPIPE if the helper exited first
    child.stderr.on('error', () => {});
    child.stderr.resume();
    const pid = child.pid;
    child.once('exit', () => {
      if (pid !== undefined) untrackProcessGroup(pid);
      exited.abort();
      lost.abort();
    });
    child.once('error', () => lost.abort());
    if (pid !== undefined) trackProcessGroup(pid, cgroup);
    const values = await ready(child, def.env, timeoutMs);
    // Match whole bindings and common serializations within one string. This
    // cannot catch arbitrary transformations or values split across events.
    const literals = [...new Set(Object.values(values).flatMap(value => [
      value, JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64'),
      encodeURIComponent(value.toWellFormed()),
    ]))];
    const shortest = Math.min(...literals.map(s => s.length));
    function contains(value: unknown): boolean {
      if (typeof value === 'string') return value.length >= shortest && literals.some(secret => value.includes(secret));
      return !!value && typeof value === 'object' && Object.entries(value).some(([k, v]) => contains(k) || contains(v));
    }
    return { env: values, contains, signal: lost.signal, stop };
  } catch (error) {
    const timedOut = (error as NodeJS.ErrnoException)?.code === 'harness-timeout';
    try {
      await stop();
    } catch {
      // Preserve the caller's timeout classification without exposing raw
      // provider or run_as helper errors through a nested cause.
      if (timedOut) {
        throw Object.assign(new Error('agent-sdk: service startup timed out and cleanup failed'), {
          code: 'harness-timeout',
        });
      }
      throw new Error('agent-sdk: service startup and cleanup failed');
    }
    if (timedOut) throw error;
    throw new Error('agent-sdk: service failed to start');
  }
}

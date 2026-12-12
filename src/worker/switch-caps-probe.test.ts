/**
 * Issue #191: `conduit doctor`'s switch-caps check, for a flow whose
 * deterministic stations declare `worker.switch_caps: keep`. Host facts are
 * injected so each sentence is the one a real host would print; the container
 * suite runs the real check in the engine image.
 */
import { describe, it, expect } from 'bun:test';
import { checkSwitchCaps, childFailure } from './run-as-probe';
import { SWITCH_CAPS_MISSING } from './run-as';
import { buildSwitchCapsProbe, flowSwitchCapsStations, SWITCH_CAPS_NO_CGROUP_NOTICE } from '../cli/main';
import type { Containment } from './cgroup-containment';
import type { FlowConfig } from '../types/kernel';

const cgroup: Containment = { mechanism: 'cgroup', parent: '/sys/fs/cgroup/conduit' };
const held = () => ({ permitted: 0xc0n, inheritable: 0xc0n });

describe('checkSwitchCaps (issue #191)', () => {
  it('names the platform off Linux', () => {
    expect(checkSwitchCaps({ platform: 'darwin', capabilities: held })).toEqual({
      ok: false,
      reason: 'worker.switch_caps needs Linux (platform darwin)',
    });
  });

  it('names the capabilities when the kernel does not hold them', () => {
    for (const caps of [undefined, { permitted: 0n, inheritable: 0n }, { permitted: 0xc0n, inheritable: 0x80n }]) {
      expect(checkSwitchCaps({ platform: 'linux', capabilities: () => caps })).toEqual({ ok: false, reason: SWITCH_CAPS_MISSING });
    }
  });

  it('reports a raise that fails at the spawn', () => {
    const result = checkSwitchCaps({
      platform: 'linux',
      capabilities: held,
      childStatus: () => {
        throw new Error(`switch_caps: ${SWITCH_CAPS_MISSING}`);
      },
    });
    expect(result).toEqual({ ok: false, reason: SWITCH_CAPS_MISSING });
  });

  it('fails when the child does not hold both in its ambient set', () => {
    const result = checkSwitchCaps({ platform: 'linux', capabilities: held, childStatus: () => 'CapAmb:\t0000000000000080\n' });
    expect(result).toEqual({
      ok: false,
      reason:
        'a child started with the switch capabilities raised does not hold CAP_SETUID and CAP_SETGID in its ambient set (CapAmb 0000000000000080)',
    });
  });

  it('says the ambient set is unreadable when the status has no CapAmb line', () => {
    const result = checkSwitchCaps({ platform: 'linux', capabilities: held, childStatus: () => 'Name:\tcat\nUid:\t0\t0\t0\t0\n' });
    expect(result).toMatchObject({ ok: false });
    expect((result as { reason: string }).reason).toContain('unreadable');
  });

  it('passes when the child holds both', () => {
    const result = checkSwitchCaps({ platform: 'linux', capabilities: held, childStatus: () => 'CapAmb:\t00000000000000c0\n' });
    expect(result.ok).toBe(true);
  });
});

describe('the doctor probe for switch_caps (issue #191)', () => {
  it('lists the stations that keep the capabilities', () => {
    const flow = { stations: { a: { switch_caps: 'keep' }, b: {}, c: { switch_caps: 'keep' } } } as unknown as FlowConfig;
    expect(flowSwitchCapsStations(flow)).toEqual(['a', 'c']);
  });

  it('fails with a sentence naming the stations and the reason', async () => {
    const probe = buildSwitchCapsProbe(['a', 'c'], () => ({ ok: false, reason: SWITCH_CAPS_MISSING }));
    expect(probe.name).toBe('switch-caps');
    expect(await probe.check()).toEqual({
      ok: false,
      detail: `stations 'a', 'c' keep the switch capabilities (worker.switch_caps: keep), and ${SWITCH_CAPS_MISSING}`,
    });
  });

  it('passes with the check detail', async () => {
    const probe = buildSwitchCapsProbe(['a'], () => ({ ok: true, detail: 'fine' }), async () => cgroup);
    expect(await probe.check()).toEqual({ ok: true, detail: "station 'a' keeps the switch capabilities: fine" });
  });

  it('stays ok but adds the notice without cgroup containment', async () => {
    const noCgroup: Containment = { mechanism: 'process-group', reason: '/sys/fs/cgroup is read-only' };
    const result = await buildSwitchCapsProbe(['a'], () => ({ ok: true, detail: 'fine' }), async () => noCgroup).check();
    expect(result.ok).toBe(true);
    expect(result.detail).toContain(SWITCH_CAPS_NO_CGROUP_NOTICE);
    expect(result.detail).toContain('/sys/fs/cgroup is read-only');
  });

  it('adds no notice with cgroup containment, and none to a failure', async () => {
    const noCgroup: Containment = { mechanism: 'process-group', reason: 'x' };
    const ok = await buildSwitchCapsProbe(['a'], () => ({ ok: true, detail: 'fine' }), async () => cgroup).check();
    expect(ok.detail).not.toContain('Notice');
    const failed = await buildSwitchCapsProbe(['a'], () => ({ ok: false, reason: 'r' }), async () => noCgroup).check();
    expect(failed.ok).toBe(false);
    expect(failed.detail).not.toContain('Notice');
  });
});

describe('childFailure (issue #191)', () => {
  it('keeps the stderr the child wrote', () => {
    expect(childFailure({ stderr: Buffer.from('boom\n'), error: new Error('ETIMEDOUT') })).toBe('boom');
  });
  it('names the spawn error when stderr is empty, as for a timeout', () => {
    expect(childFailure({ stderr: Buffer.from(''), error: new Error('spawnSync /bin/cat ETIMEDOUT') })).toContain('ETIMEDOUT');
  });
  it('falls back to the signal or the exit status', () => {
    expect(childFailure({ stderr: Buffer.from(''), signal: 'SIGKILL' })).toBe('killed by SIGKILL');
    expect(childFailure({ stderr: null, status: 2 })).toBe('exit 2');
  });
});

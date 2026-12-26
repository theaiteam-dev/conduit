/** Issue #234: which adapter failures are the agent's, and which are the setup's. */
import { describe, expect, it } from 'bun:test';
import { exitFailureCode } from './harness-failure';

describe('exitFailureCode', () => {
  it.each([
    'conduit: could not join containment cgroup /sys/fs/cgroup/x\n',
    '/bin/sh: 1: cannot create /sys/fs/cgroup/x: Permission denied\nconduit: could not join containment cgroup /sys/fs/cgroup/x\n',
    'setpriv: setresuid failed: Operation not permitted',
    'llexec: landlock_restrict_self: Operation not permitted',
  ])('%s means the CLI never ran', (stderr) => {
    expect(exitFailureCode(stderr, 1)).toBe('harness-launch-failed');
  });
  it.each([126, 127])('exit %d means a program could not be started', (exitCode) => {
    expect(exitFailureCode('', exitCode)).toBe('harness-launch-failed');
  });
  it.each(['', 'auth error', 'error: see setpriv: man page'])('%p is the CLI failing', (stderr) => {
    expect(exitFailureCode(stderr, 1)).toBe('harness-nonzero-exit');
    expect(exitFailureCode(stderr, undefined)).toBe('harness-nonzero-exit');
  });
});

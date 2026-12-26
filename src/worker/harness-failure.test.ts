/** Issue #234: which adapter failures are the agent's, and which are the setup's. */
import { describe, expect, it } from 'bun:test';
import { exitFailureCode } from './harness-failure';

describe('exitFailureCode', () => {
  it.each([
    'conduit: could not join containment cgroup /sys/fs/cgroup/x\n',
    'setpriv: setresuid failed: Operation not permitted',
    'llexec: landlock_restrict_self: Operation not permitted',
  ])('%s means the CLI never ran', (stderr) => {
    expect(exitFailureCode(stderr)).toBe('harness-launch-failed');
  });
  it.each(['', 'auth error', 'warning\nsetpriv: later in the output'])('%p is the CLI failing', (stderr) => {
    expect(exitFailureCode(stderr)).toBe('harness-nonzero-exit');
  });
});

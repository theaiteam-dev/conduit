/**
 * Issue #181: the sentences `conduit doctor` prints for run_as, one per
 * missing prerequisite, from checkRunAs with each host fact injected. The
 * end-to-end step (a real switch and cgroup kill) runs in the engine image:
 * run-as.container.test.ts.
 */
import { describe, it, expect } from 'bun:test';
import { checkRunAs, credentialCopyNotice, parseProbePid, printable, procAlive, type RunAsProbeDeps } from './run-as-probe';
import { SWITCH_CAPS_MISSING } from './run-as';

const CAPS = 0xc0n; // CAP_SETGID (6) and CAP_SETUID (7)

/** A host where every check passes, with the end-to-end step stubbed. */
function host(over: Partial<RunAsProbeDeps> = {}): RunAsProbeDeps {
  return {
    platform: 'linux',
    lookup: (name) => (name === 'conduit-agent' ? 'conduit-agent:x:1001:1001::/home/conduit-agent:/bin/false' : undefined),
    kernelUid: 1000,
    findSetpriv: () => '/usr/bin/setpriv',
    capabilities: () => ({ permitted: CAPS, inheritable: CAPS }),
    containment: async () => ({ mechanism: 'cgroup', root: '/sys/fs/cgroup/conduit' }) as never,
    groups: () => [1000, 1001],
    endToEnd: async () => ({ ok: true }),
    ...over,
  };
}

describe('checkRunAs: what conduit doctor says (issue #181)', () => {
  it('passes, naming the login, uid and gid, when every check passes', async () => {
    expect(await checkRunAs('conduit-agent', host())).toEqual({
      ok: true,
      detail: 'conduit-agent (uid 1001, gid 1001): switch and cgroup kill verified',
    });
  });

  it('names a missing login', async () => {
    expect(await checkRunAs('nobody-here', host())).toEqual({
      ok: false,
      reason: "no login named 'nobody-here' exists on this host (run_as names a user from the passwd database)",
    });
  });

  it.each([
    ['no capabilities', { permitted: 0n, inheritable: 0n }],
    ['permitted only', { permitted: CAPS, inheritable: 0n }],
    ['CAP_SETUID only', { permitted: 0x80n, inheritable: 0x80n }],
  ])('names the missing capabilities (%s)', async (_label, sets) => {
    expect(await checkRunAs('conduit-agent', host({ capabilities: () => sets }))).toEqual({ ok: false, reason: SWITCH_CAPS_MISSING });
  });

  it('names the missing capabilities when /proc cannot be read', async () => {
    expect(await checkRunAs('conduit-agent', host({ capabilities: () => undefined }))).toEqual({ ok: false, reason: SWITCH_CAPS_MISSING });
  });

  it('says the kernel cannot kill the child when only the process-group kill is available', async () => {
    const result = await checkRunAs(
      'conduit-agent',
      host({ containment: async () => ({ mechanism: 'process-group', reason: 'cannot create a cgroup under /sys/fs/cgroup (EROFS)' }) }),
    );
    expect(result).toEqual({
      ok: false,
      reason:
        "the kernel cannot end a process it starts as 'conduit-agent': run_as needs cgroup containment, and this host " +
        'has only the process-group kill (cannot create a cgroup under /sys/fs/cgroup (EROFS))',
    });
  });

  it("names the group the kernel's user is missing from", async () => {
    expect(await checkRunAs('conduit-agent', host({ groups: () => [1000] }))).toEqual({
      ok: false,
      reason:
        "the kernel's user is not a member of group 1001, the primary group of 'conduit-agent', so it cannot make a " +
        "card's owned paths writable by that user",
    });
  });

  it('reports the end-to-end failure as given', async () => {
    const reason = "a process started as 'conduit-agent' survived the cgroup kill";
    expect(await checkRunAs('conduit-agent', host({ endToEnd: async () => ({ ok: false, reason }) }))).toEqual({ ok: false, reason });
  });

  it('runs no later check once one fails', async () => {
    let ran = false;
    await checkRunAs(
      'conduit-agent',
      host({
        capabilities: () => ({ permitted: 0n, inheritable: 0n }),
        endToEnd: async () => {
          ran = true;
          return { ok: true };
        },
      }),
    );
    expect(ran).toBe(false);
  });
});

describe('credentialCopyNotice: the doctor notice for copied credentials (issue #181)', () => {
  const claude = { name: 'claude-headless', envAllowlist: ['HOME'] };
  const codexApp = { name: 'codex-app-server', envAllowlist: ['HOME'] };

  it('names each adapter that would authenticate from a copy, its file and the variables to allowlist', () => {
    const notice = credentialCopyNotice([claude, codexApp, { name: 'codex-exec', envAllowlist: [] }], {});
    expect(notice).toBe(
      "notice: under run_as, claude-headless (.credentials.json; allowlist CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY), " +
        "codex-app-server (auth.json; allowlist OPENAI_API_KEY or CODEX_API_KEY) authenticate from a copy of the operator's " +
        'credentials file. A token the child refreshes is lost with the copy, and if the provider rotates refresh tokens ' +
        "on use, a refresh made from the copy could leave the operator's stored login unable to refresh. Authenticate " +
        'with an allowlisted token or key variable instead',
    );
  });

  it('says nothing for an adapter with an allowlisted, set token or key', () => {
    expect(
      credentialCopyNotice(
        [
          { name: 'claude-headless', envAllowlist: ['CLAUDE_CODE_OAUTH_TOKEN'] },
          { name: 'codex-app-server', envAllowlist: ['OPENAI_API_KEY'] },
        ],
        { CLAUDE_CODE_OAUTH_TOKEN: 't', OPENAI_API_KEY: 'k' },
      ),
    ).toBeUndefined();
    // Allowlisted but unset still copies.
    expect(credentialCopyNotice([{ name: 'agent-sdk', envAllowlist: ['ANTHROPIC_API_KEY'] }], {})).toContain('agent-sdk');
  });

  it('limits itself to the adapters named', () => {
    expect(credentialCopyNotice([claude, codexApp], {}, ['codex-app-server'])).not.toContain('claude-headless');
    expect(credentialCopyNotice([claude], {}, ['opencode'])).toBeUndefined();
  });
});

describe('checkRunAs on a host without /proc (issue #181)', () => {
  it('fails closed, naming why, rather than reporting a switch it could not check', async () => {
    expect(await checkRunAs('conduit-agent', host({ endToEnd: undefined, procPresent: () => false }))).toEqual({
      ok: false,
      reason: 'no /proc to check the probe process against',
    });
  });
});

describe('the end-to-end probe helpers (issue #181)', () => {
  it('reads the pid only from a complete first line, so a chunk that ends inside the digits is not a pid', () => {
    expect(parseProbePid('1234\n')).toBe(1234);
    expect(parseProbePid('12')).toBeNaN();
    expect(parseProbePid('')).toBeNaN();
    expect(parseProbePid('garbage\n')).toBeNaN();
    expect(parseProbePid('-5\n')).toBeNaN();
  });
  it('replaces control characters in what the child printed, ESC included', () => {
    expect(printable('  bad \u001b[2K\u001b]0;x\u0007 line\n')).toBe('bad ?[2K?]0;x? line');
    expect(printable('x'.repeat(400))).toHaveLength(300);
  });
  it('treats a zombie and a missing entry as gone, and anything else, an unreadable entry included, as alive', () => {
    const status = (state: string) => () => `Name:\tsh\nState:\t${state}\n`;
    expect(procAlive(1, status('S (sleeping)'))).toBe(true);
    expect(procAlive(1, status('Z (zombie)'))).toBe(false);
    expect(procAlive(1, () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); })).toBe(false);
    expect(procAlive(1, () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); })).toBe(true);
  });
});

describe('checkRunAs: the session directory a keyed station needs (issue #182)', () => {
  it('passes, saying the session directory was verified, when a store root is given and works', async () => {
    const seen: Array<{ root: string; uid: number }> = [];
    const result = await checkRunAs('conduit-agent', host({
      sessionsRoot: '/data/harness-sessions',
      sessionStore: (root, spec) => {
        seen.push({ root, uid: spec.user.uid });
        return undefined;
      },
    }));
    expect(result).toEqual({ ok: true, detail: 'conduit-agent (uid 1001, gid 1001): switch, cgroup kill and session directory verified' });
    expect(seen).toEqual([{ root: '/data/harness-sessions', uid: 1001 }]);
  });

  it('names the login, the store and the reason when the session directory cannot be set up', async () => {
    const result = await checkRunAs('conduit-agent', host({
      sessionsRoot: '/data/harness-sessions',
      sessionStore: () => "could not use the session directory as 'conduit-agent' (exit 1: permission denied)",
    }));
    expect(result).toEqual({
      ok: false,
      reason:
        "a keyed session (worker.session.key) cannot be kept for 'conduit-agent' in /data/harness-sessions: " +
        "could not use the session directory as 'conduit-agent' (exit 1: permission denied)",
    });
  });

  it('does not check the session directory without a store root (an in-memory state DB)', async () => {
    let called = false;
    const result = await checkRunAs('conduit-agent', host({ sessionStore: () => ((called = true), undefined) }));
    expect(result.ok).toBe(true);
    expect(called).toBe(false);
  });
});

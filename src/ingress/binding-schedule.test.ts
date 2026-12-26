/** Load errors of a `type: schedule` binding (issue #219), through the parser and the flow loader. */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFlow } from '../flow/load';
import { parseIngressBinding } from './binding';

const set = { type: 'schedule', cron: '30 7 * * *', timezone: 'America/New_York' };
const poll = { ...set, poll: { command: 'bun', args: ['sweep.ts'] }, event_id: { from: 'json_path', path: '$.id' } };

describe('a schedule binding', () => {
  it('needs only cron and timezone for a set time', () => {
    const result = parseIngressBinding(set);
    expect(result).toMatchObject({ ok: true, binding: { type: 'schedule', schedule: { cron: '30 7 * * *' } } });
    expect(result.ok && 'poll' in result.binding).toBe(false);
  });

  it('reads a poll, with a 60 second default', () => {
    expect(parseIngressBinding({
      ...poll, run_key: [{ json_path: '$.repo' }], max_passes: 3, substrate: { repo: '$.body.repo' },
    })).toMatchObject({
      ok: true,
      binding: {
        substrate: { repo: '$.body.repo' },
        poll: {
          command: 'bun', args: ['sweep.ts'], timeoutSeconds: 60, event_id: { from: 'json_path', path: '$.id' },
          run_key: [{ json_path: ['$.repo'] }], max_passes: 3,
        },
      },
    });
    expect(parseIngressBinding({ ...poll, event_id: { from: 'content_hash' } }).ok).toBe(true);
  });

  it.each<[string, object]>([
    ['INVALID_CRON', { ...set, cron: undefined }],
    ['INVALID_CRON', { ...set, cron: '0 0 30 2 *' }],
    ['INVALID_TIMEZONE', { ...set, timezone: undefined }],
    ['INVALID_TIMEZONE', { ...set, timezone: 'EST5EDT4' }],
    ['INVALID_POLL', { ...poll, poll: 'sweep.ts' }],
    ['INVALID_POLL', { ...poll, poll: null }],
    ['INVALID_POLL', { ...poll, poll: {} }],
    ['INVALID_POLL', { ...poll, poll: { command: 'bun', args: 'sweep.ts' } }],
    ['INVALID_POLL', { ...poll, poll: { command: 'bun', args: [5] } }],
    ['INVALID_POLL', { ...poll, poll: { command: 'bun', args: ['a;b'] } }],
    ['INVALID_POLL', { ...poll, poll: { command: 'bun', timeout_seconds: 0 } }],
    ['INVALID_POLL', { ...poll, poll: { command: 'bun', timeout_seconds: 2_147_484 } }],
    ['MISSING_EVENT_ID_SOURCE', { ...poll, event_id: undefined }],
    ['INVALID_EVENT_ID_SOURCE', { ...poll, event_id: { from: 'require' } }],
    ['INVALID_EVENT_ID_SOURCE', { ...poll, event_id: { from: 'json_path', path: 'id' } }],
    ['SCHEDULE_FIELD_WITHOUT_POLL', { ...poll, poll: undefined }],
    ['SCHEDULE_FIELD_WITHOUT_POLL', { ...set, run_key: [{ json_path: '$.id' }] }],
    ['SCHEDULE_FIELD_WITHOUT_POLL', { ...set, max_passes: 1 }],
    ['SCHEDULE_UNSUPPORTED_FIELD', { ...set, route: '/x' }],
    ['SCHEDULE_UNSUPPORTED_FIELD', { ...set, auth: { type: 'hmac', secret_env: 'S' } }],
    ['SCHEDULE_UNSUPPORTED_FIELD', { ...set, when: [{ header: 'a', present: true }] }],
    ['SCHEDULE_UNSUPPORTED_FIELD', { ...set, channel: 'C1' }],
    ['SCHEDULE_UNSUPPORTED_FIELD', { ...poll, event_id: { from: 'header', name: 'x-id' } }],
    ['SCHEDULE_UNSUPPORTED_FIELD', { ...poll, run_key: [{ header: 'x-id' }] }],
    ['INVALID_RUN_KEY', { ...poll, run_key: [] }],
    ['INVALID_MAX_PASSES', { ...poll, max_passes: 1 }],
    ['INVALID_MAX_PASSES', { ...poll, run_key: [{ json_path: '$.id' }], max_passes: 0 }],
    ['RESERVED_SUBSTRATE_FIELD', { ...poll, run_key: [{ json_path: '$.id' }], substrate: { pass: '$.body.pass' } }],
    ['INVALID_SUBSTRATE_MAPPING', { ...set, substrate: { at: 1 } }],
    ['SCHEDULE_FIELD_UNSUPPORTED_TYPE', { type: 'cli', event_id: { from: 'content_hash' }, cron: '@daily' }],
  ])('%s: %j', (code, raw) => {
    expect(parseIngressBinding(raw)).toMatchObject({ ok: false, error: { code } });
  });
});

describe('loadFlow', () => {
  const load = (ingress: object, allow = '[bun]') => {
    const dir = mkdtempSync(join(tmpdir(), 'conduit-schedule-load-'));
    try {
      const path = join(dir, 'flow.yaml');
      writeFileSync(path, `flow: f
flow_version: 1
terminal_lanes: [done, scrap, hold]
${allow === '' ? '' : `security: { bash: { allow: ${allow} } }`}
stations:
  - { id: a, next: done, worker: { kind: deterministic, command: bun, args: [a.ts] } }
channels: { ingress: ${JSON.stringify(ingress)} }
`);
      const result = loadFlow(path);
      return result.ok ? [] : result.errors.map(({ code }) => code);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('accepts both kinds and reports a bad one, so `conduit run` and `explain` see it too', () => {
    expect(load(set)).toEqual([]);
    expect(load(poll)).toEqual([]);
    expect(load({ ...set, cron: 'daily' })).toEqual(['INVALID_CRON']);
  });

  it('refuses a poll command outside the allowlist, and an unknown key', () => {
    expect(load({ ...poll, poll: { command: 'python3' } })).toEqual(['INVALID_POLL']);
    expect(load(poll, '')).toEqual(['INVALID_POLL']);
    expect(load(poll, '5')).toEqual(expect.arrayContaining(['INVALID_POLL', 'COMMAND_NOT_ALLOWLISTED']));
    expect(load({ ...poll, poll: { command: 'bun', retries: 2 } })).toEqual(['UNKNOWN_KEY']);
  });
});

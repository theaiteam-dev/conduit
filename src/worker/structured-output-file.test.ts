import { expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setRunAsHelperForTesting, type RunAsSpec } from './run-as';
import { checkStructuredOutputHost, publishStructuredOutput } from './structured-output-file';

it('refuses an outside parent even when the caller allows publication', () => {
  const base = mkdtempSync(join(tmpdir(), 'structured-boundary-'));
  try {
    const root = join(base, 'root');
    mkdirSync(root);
    const original = statSync(root, { bigint: true });
    const outside = join(base, 'sibling', 'result.json');
    expect(() => publishStructuredOutput(root, original, outside, {}, () => {})).toThrow('outside the project root');
    expect(readdirSync(base)).toEqual(['root']);
    expect(readdirSync(root)).toEqual([]);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

it('refuses a substituted project root before creating a nested directory', () => {
  const base = mkdtempSync(join(tmpdir(), 'structured-identity-'));
  try {
    const root = join(base, 'root');
    const moved = join(base, 'original');
    mkdirSync(root);
    const original = statSync(root, { bigint: true });
    renameSync(root, moved);
    mkdirSync(root);
    const destination = join(root, 'nested', 'result.json');
    expect(() => publishStructuredOutput(root, original, destination, {}, () => {})).toThrow('directory changed');
    expect(readdirSync(root)).toEqual([]);
    expect(readdirSync(moved)).toEqual([]);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

it('checks descriptor traversal before publication and refuses missing or misdirected paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'structured-preflight-'));
  try {
    const original = statSync(root, { bigint: true });
    expect(() => checkStructuredOutputHost(root, original, () => join(root, 'missing'))).toThrow();
    expect(() => checkStructuredOutputHost(root, original, () => tmpdir())).toThrow('directory changed');
    expect(readdirSync(root)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('rejects a failed login helper or changed output without retrying as the engine', () => {
  const root = mkdtempSync(join(tmpdir(), 'structured-helper-'));
  const original = statSync(root, { bigint: true });
  const path = join(root, 'result.json');
  const spec: RunAsSpec = { user: { name: 'login', uid: 1001, gid: 1001, home: tmpdir() }, setpriv: '/bin/false' };
  const publish = () => publishStructuredOutput(root, original, path, { answer: 'approved' }, () => {}, spec);
  try {
    setRunAsHelperForTesting(() => ({ status: 1, stderr: 'permission denied' }));
    expect(publish).toThrow('run_as publication failed');
    expect(readdirSync(root)).toEqual([]);
    setRunAsHelperForTesting((_spec, argv, input) => {
      expect(input?.toString()).toBe('{"answer":"approved"}\n');
      expect(argv.join(' ')).not.toContain('approved');
      writeFileSync(path, '{"answer":"changed"}\n');
      return { status: 0, stderr: '' };
    });
    expect(publish).toThrow('differs from the approved result');
  } finally {
    setRunAsHelperForTesting();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const existing of [false, true]) {
  it(`removes the private temporary file on post-write denial (${existing ? 'existing' : 'new'} destination)`, () => {
    const root = mkdtempSync(join(tmpdir(), 'structured-denied-'));
    try {
      const destination = join(root, 'result.json');
      if (existing) writeFileSync(destination, 'original');
      const original = statSync(root, { bigint: true });
      let checks = 0;
      const gate = () => {
        if (++checks === 1) return;
        const temps = readdirSync(root).filter((name) => name.endsWith('.tmp'));
        expect(temps).toHaveLength(1);
        const temp = join(root, temps[0]!);
        expect(statSync(temp).mode & 0o777).toBe(0o600);
        expect(readFileSync(temp, 'utf8')).toBe('{"answer":"clean"}\n');
        throw new Error('publication revoked');
      };
      expect(() => publishStructuredOutput(root, original, destination, { answer: 'clean' }, gate)).toThrow('publication revoked');
      expect(checks).toBe(2);
      expect(readdirSync(root)).toEqual(existing ? ['result.json'] : []);
      if (existing) expect(readFileSync(destination, 'utf8')).toBe('original');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

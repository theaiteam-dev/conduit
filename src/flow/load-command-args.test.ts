/**
 * Issue #229: an unsafe deterministic command or argument is a load error, by
 * the same rule the spawn check applies.
 */
import { describe, it, expect } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadFlow, type FlowValidationError } from './load';
import { checkCommandAllowed } from '../worker/deterministic';

/** Load a one-station flow whose worker block carries `worker`, as YAML flow text. */
function load(worker: string, station = 'next: done'): FlowValidationError[] {
  const dir = mkdtempSync(join(tmpdir(), 'conduit-command-args-'));
  try {
    writeFileSync(join(dir, 'flow.yaml'), `
flow: command-args
flow_version: 1
terminal_lanes: [done, scrap, hold]
security: { bash: { allow: [tool] } }
stations:
  - id: render
    worker: { kind: deterministic, ${worker} }
    ${station}
`);
    const result = loadFlow(join(dir, 'flow.yaml'));
    return result.ok ? [] : result.errors;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ALLOWED = 'Allowed: letters, digits and _ . / : = @ , + -';

describe('deterministic command and args at load (issue #229)', () => {
  it('names the station, the position, the value and the characters of a bad argument', () => {
    expect(load('command: tool, args: [ok, "--x=1", "a b*"]')).toEqual([{
      code: 'UNSAFE_COMMAND_ARG',
      message: `station 'render' args[2] "a b*" contains characters a command argument may not have: ' ', '*'. ${ALLOWED}`,
    }]);
  });

  it('refuses a bad command, once, without also asking for it to be allowlisted', () => {
    expect(load('command: "tool;rm"')).toEqual([{
      code: 'UNSAFE_COMMAND_ARG',
      message: `station 'render' command "tool;rm" contains characters a command argument may not have: ';'. ${ALLOWED}`,
    }]);
  });

  it('reports every bad entry', () => {
    const errors = load('command: "to ol", args: ["$HOME", fine, 5, "a|b"]');
    expect(errors.map((e) => [e.code, e.message.split(' ')[2]])).toEqual([
      ['INVALID_COMMAND_ARG', 'args[2]'],
      ['UNSAFE_COMMAND_ARG', 'command'],
      ['UNSAFE_COMMAND_ARG', 'args[0]'],
      ['UNSAFE_COMMAND_ARG', 'args[3]'],
    ]);
  });

  it('prints control and invisible characters escaped', () => {
    const [error] = load(String.raw`command: tool, args: ["a\n\e[31m\x7f\u202e\u00a0\u034fb"]`);
    expect(error!.message).toContain(String.raw`args[0] "a\n\u001b[31m\u007f\u202e\u00a0\u034fb"`);
    expect(error!.message).toContain(String.raw`'\n', '\u001b', '[', '\u007f', '\u202e', '\u00a0', '\u034f'.`);
    expect(error!.message).not.toMatch(/[\u0000-\u001f\u007f-\u00a0\u202e\u034f]/);
  });

  it('prints quotes and backslashes so each stays readable', () => {
    const [error] = load(String.raw`command: tool, args: ["'\"\\"]`);
    expect(error!.message).toContain(String.raw`: "'", '"', '\'. Allowed`);
  });

  it('reports an unlisted command as well as its bad argument, since both need fixing', () => {
    expect(load('command: other, args: ["a b"]').map((e) => e.code)).toEqual(['UNSAFE_COMMAND_ARG', 'COMMAND_NOT_ALLOWLISTED']);
  });

  it('checks a station that declares no next', () => {
    expect(load('command: tool, args: ["a b"]', 'inputs: [r.json]').map((e) => e.code)).toEqual(['UNSAFE_COMMAND_ARG']);
  });

  it.each([
    ['5', 'a number'], ['1.50', 'a number'], ['true', 'a boolean'], ['null', 'null'],
    ['[x]', 'a list'], ['{ a: 1 }', 'a mapping'],
  ])('refuses the unquoted argument %s', (value, type) => {
    expect(load(`command: tool, args: [${value}]`)).toEqual([{
      code: 'INVALID_COMMAND_ARG',
      message: `station 'render' args[0] must be a string, but YAML reads it as ${type}. Put the value in quotes`,
    }]);
  });

  it('refuses an empty command: on a station that declares no next', () => {
    expect(load('command: ', 'inputs: [r.json]')).toEqual([{
      code: 'INVALID_COMMAND_ARG',
      message: "station 'render' command must be a string, but YAML reads it as null. Put the value in quotes",
    }]);
  });

  it.each(['foo', '5', '{ a: b }'])('refuses args: %s, which is not a list', (value) => {
    expect(load(`command: tool, args: ${value}`)).toEqual([{
      code: 'INVALID_COMMAND_ARG', message: "station 'render' args must be a list of strings",
    }]);
  });

  it.each(['args: []', 'args: ["", "5", "1.50", "--a=b,c@d:e+f/g_h.i"]', 'args: null'])('accepts %s', (args) => {
    expect(load(`command: tool, ${args}`)).toEqual([]);
  });

  it('refuses exactly the characters the spawn check refuses', () => {
    // One argument per character: all of Latin-1 and a few beyond it.
    const chars = [...Array(0x100).keys(), 0x2028, 0x202e, 0xff0d, 0x1f600].map((cp) => String.fromCodePoint(cp));
    const quoted = chars.map((c) => `"${[...c].map((ch) => `\\U${ch.codePointAt(0)!.toString(16).padStart(8, '0')}`).join('')}"`);
    const refusedAtLoad = load(`command: tool, args: [${quoted.join(', ')}]`)
      .map((e) => Number(/args\[(\d+)\]/.exec(e.message)![1]));
    const refusedAtSpawn = chars.flatMap((c, i) =>
      checkCommandAllowed({ command: 'tool', args: [c] }, { allowlist: ['tool'] }).allowed ? [] : [i]);
    expect(refusedAtLoad).toEqual(refusedAtSpawn);
    expect(chars.length - refusedAtSpawn.length).toBe(26 + 26 + 10 + 9);
  });
});

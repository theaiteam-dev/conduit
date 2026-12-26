/**
 * The file a harness station's `worker.fallback` names (issue #234). The loader
 * and the executor read it through this one function, so a file that loads is
 * judged by the same rules when it is used: it is a regular file inside the
 * flow's folder, symlinks resolved, it is JSON, and it passes the station's
 * `output_schema`.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import type { StationOutputField } from '../types/kernel';
import { validateAgainstFields } from './schema';

export type FallbackFile =
  | { ok: true; bytes: Buffer; value: Record<string, unknown>; sha256: string }
  | { ok: false; error: string };

export function readFallbackFile(flowDir: string, file: string, fields: StationOutputField[]): FallbackFile {
  const bad = (why: string): FallbackFile => ({ ok: false, error: `fallback file '${file}' ${why}` });
  if (isAbsolute(file)) return bad("must be a path relative to the flow's folder");
  const inside = (path: string, root: string): boolean => path.startsWith(root.endsWith(sep) ? root : root + sep);
  const lexical = resolve(flowDir, file);
  if (!inside(lexical, resolve(flowDir))) return bad("is outside the flow's folder");
  let bytes: Buffer;
  try {
    const real = realpathSync(lexical);
    if (!inside(real, realpathSync(flowDir))) return bad("resolves outside the flow's folder");
    if (!statSync(real).isFile()) return bad('is not a regular file');
    bytes = readFileSync(real);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? bad('does not exist') : bad(`cannot be read: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf-8'));
  } catch (err) {
    return bad(`is not valid JSON: ${(err as Error).message}`);
  }
  const checked = validateAgainstFields(parsed, fields);
  if (!checked.ok) return bad(`does not pass the station's output_schema: ${checked.error}`);
  return { ok: true, bytes, value: checked.value, sha256: createHash('sha256').update(bytes).digest('hex') };
}

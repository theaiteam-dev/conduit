/**
 * Output schema validator builder (WI-353).
 *
 * FR-4 — a transform/agentic station declares its output shape in config
 * (`output_schema.fields = [{name, type, required}]`, parsed by WI-351).
 * This module turns that declared shape into an `OutputSchema<T>` matching
 * the transform worker's validate() contract, so a station validates REAL
 * model output against the config-declared shape at runtime.
 *
 * The executor (WI-356) calls `buildOutputSchema` and passes the result as
 * `TransformContext.schema`, and validates a harness station's output file with
 * it. The agent-sdk StructuredOutput path (worker/structured-output.ts) calls
 * `validateAgainstFields` too, so one declaration means one thing (issue #228).
 * `outputSchemaProblems` is the loader's check of the declaration itself.
 *
 * Invariants enforced by `validate`:
 *   - Non-object inputs (null, array, primitives, undefined) → ok:false.
 *   - Missing REQUIRED field → ok:false naming the specific absent field.
 *   - Present field with wrong runtime type → ok:false naming the field. A
 *     list or null is not an object, and NaN and infinities are not numbers.
 *     Deprecated: a caller that passes `onObjectMismatch` accepts a list or null
 *     in a `type: object` field and is told about it. Station answers are read
 *     that way until the next major version, because 2.x always accepted them.
 *   - Present field that breaks a declared rule (min_items, max_items, unique,
 *     items, min_length, item_min_length) → ok:false naming field and rule.
 *   - Absent OPTIONAL field → ok:true (field is simply not in the output).
 *   - Present OPTIONAL field with wrong runtime type → ok:false naming it.
 *   - Presence check is on own keys (not truthiness), so falsy-but-valid values
 *     (false, 0, '') are correctly recognised as present.
 */

import type { StationOutputField } from '../types/kernel';
import type { OutputSchema } from '../worker/transform';

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * Build an `OutputSchema` from a station's declared `output_schema.fields`.
 *
 * The returned schema's `validate` method accepts an unknown runtime value
 * and returns a discriminated-union result:
 *   - `{ ok: true,  value: Record<string, unknown> }` — all declared fields
 *     are present and type-correct; value is the narrowed object.
 *   - `{ ok: false, error: string }` — descriptive error naming the
 *     offending field (or describing the non-object input).
 *
 * @param fields - Declared output fields from the station's config.
 * @param onObjectMismatch - See `validateAgainstFields`.
 */
export function buildOutputSchema(
  fields: StationOutputField[],
  onObjectMismatch?: OnObjectMismatch,
): OutputSchema<Record<string, unknown>> {
  return { validate: (value) => validateAgainstFields(value, fields, onObjectMismatch) };
}

/** Told about each `type: object` field of an accepted value that holds a list or null. */
export type OnObjectMismatch = (field: string, got: 'array' | 'null') => void;

/** The deprecation warning for one such field (issue #228). */
export function objectMismatchWarning(station: string, field: string, got: 'array' | 'null'): string {
  const [what, fix] = got === 'array'
    ? ['a list', 'Declare a list as type: array']
    : ['null', 'Set required: false and let the station leave the field out, or have it answer with an object. A list needs type: array'];
  return `warning: station '${station}' output_schema field '${field}' is declared type: object, and the answer has ${what}. ` +
    `The next major version of Conduit refuses this. ${fix}`;
}

// ---------------------------------------------------------------------------
// Declaration check (flow load)
// ---------------------------------------------------------------------------

const ITEM_TYPES = ['string', 'number', 'boolean', 'object'];
const FIELD_TYPES = [...ITEM_TYPES, 'array'];

/** The optional rules of a field, copied from flow.yaml as declared. */
export const OUTPUT_FIELD_RULES = ['items', 'min_items', 'max_items', 'unique', 'min_length', 'item_min_length'] as const;

const show = (value: unknown): string => (typeof value === 'number' ? String(value) : JSON.stringify(value));

/** Every mistake in an `output_schema.fields` declaration, each naming its field. */
export function outputSchemaProblems(fields: unknown): string[] {
  if (!Array.isArray(fields)) return ['fields must be a list of mappings'];
  return fields.flatMap((raw: unknown, i) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [`fields[${i}] must be a mapping`];
    const field = raw as Record<string, unknown>;
    const named = typeof field.name === 'string' && field.name !== '';
    const label = named ? `field '${field.name}'` : `fields[${i}]`;
    return [...(named ? [] : ['needs a name']), ...fieldRuleProblems(field)].map((problem) => `${label} ${problem}`);
  });
}

function fieldRuleProblems(field: Record<string, unknown>): string[] {
  const { type, items, unique, min_items: min, max_items: max } = field;
  if (!FIELD_TYPES.includes(type as string)) {
    return [type === undefined ? `needs a type: ${FIELD_TYPES.join(', ')}` : `has unknown type ${show(type)}. Use ${FIELD_TYPES.join(', ')}`];
  }
  const problems: string[] = [];
  const has = (rule: string): boolean => field[rule] !== undefined;

  for (const rule of ['items', 'min_items', 'max_items', 'unique']) {
    if (has(rule) && type !== 'array') problems.push(`sets ${rule}, which needs type: array`);
  }
  if (has('min_length') && type !== 'string') {
    problems.push(`sets min_length, which needs type: string${type === 'array' && items === 'string' ? '. Use item_min_length for the items' : ''}`);
  }
  if (has('item_min_length') && !(type === 'array' && items === 'string')) {
    problems.push('sets item_min_length, which needs type: array and items: string');
  }
  if (has('items') && !ITEM_TYPES.includes(items as string)) {
    problems.push(`has unknown items type ${show(items)}. Use ${ITEM_TYPES.join(', ')}`);
  }
  if (has('unique') && typeof unique !== 'boolean') problems.push('unique must be true or false');
  if (unique === true && type === 'array' && items !== 'string' && items !== 'number') {
    problems.push('sets unique, which needs items: string or items: number');
  }
  for (const rule of ['min_items', 'max_items', 'min_length', 'item_min_length']) {
    if (has(rule) && !isCount(field[rule])) problems.push(`${rule} must be a whole number of 0 or more, got ${show(field[rule])}`);
  }
  if (isCount(min) && isCount(max) && min > max) problems.push(`min_items ${min} is above max_items ${max}`);
  return problems;
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

// ---------------------------------------------------------------------------
// Validation logic (pure, no I/O, no process.env)
// ---------------------------------------------------------------------------

type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

/** What a JSON value is, in the words flow.yaml uses for types. */
function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number' && !Number.isFinite(value)) return 'a number that is not finite';
  return typeof value;
}

/** Characters (code points) in the string, not counting leading and trailing whitespace. */
function visibleLength(value: string): number {
  return [...value.trim()].length;
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** What is wrong with a value of a declared type, or undefined. */
function valueProblem(value: unknown, type: string | undefined, minLength: number | undefined): string | undefined {
  if (type !== undefined && typeName(value) !== type) {
    const hint = type === 'object' && Array.isArray(value) ? '. Declare a list as type: array' : '';
    return `has wrong type: expected ${type} but got ${typeName(value)}${hint}`;
  }
  if (minLength !== undefined && visibleLength(value as string) < minLength) {
    return `has ${count(visibleLength(value as string), 'character')} not counting surrounding whitespace, needs at least ${minLength}`;
  }
  return undefined;
}

function fieldProblem(value: unknown, field: StationOutputField): string | undefined {
  const name = `Field "${field.name}"`;
  const problem = valueProblem(value, field.type, field.min_length);
  if (problem !== undefined) return `${name} ${problem}`;
  if (field.type !== 'array') return undefined;

  const list = value as unknown[];
  if (field.min_items !== undefined && list.length < field.min_items) {
    return `${name} has ${count(list.length, 'item')}, needs at least ${field.min_items}`;
  }
  if (field.max_items !== undefined && list.length > field.max_items) {
    return `${name} has ${count(list.length, 'item')}, allows at most ${field.max_items}`;
  }
  const firstIndex = new Map<unknown, number>();
  for (const [i, item] of list.entries()) {
    const itemProblem = valueProblem(item, field.items, field.item_min_length);
    if (itemProblem !== undefined) return `${name} item [${i}] ${itemProblem}`;
    if (field.unique !== true) continue;
    const first = firstIndex.get(item);
    if (first !== undefined) return `${name} item [${i}] repeats item [${first}], and items must be unique`;
    firstIndex.set(item, i);
  }
  return undefined;
}

/**
 * Validate `value` against the declared field list. The one validator for
 * transform stations, harness output files and agent-sdk StructuredOutput.
 * Reports the first problem. With `onObjectMismatch`, a list or null in a
 * `type: object` field is no problem, and is reported once the whole value passes.
 */
export function validateAgainstFields(value: unknown, fields: StationOutputField[], onObjectMismatch?: OnObjectMismatch): ValidationResult {
  if (typeName(value) !== 'object') {
    const got = Array.isArray(value) ? 'an array' : typeName(value);
    return { ok: false, error: `Expected a plain object but received ${got}` };
  }
  const obj = value as Record<string, unknown>;
  const mismatches: Array<[string, 'array' | 'null']> = [];

  for (const field of fields) {
    if (!Object.hasOwn(obj, field.name)) {
      if (field.required) return { ok: false, error: `Required field "${field.name}" is missing from the output` };
      continue;
    }
    const got = typeName(obj[field.name]);
    if (onObjectMismatch !== undefined && field.type === 'object' && (got === 'array' || got === 'null')) {
      mismatches.push([field.name, got]);
      continue;
    }
    const error = fieldProblem(obj[field.name], field);
    if (error !== undefined) return { ok: false, error };
  }
  for (const [name, got] of mismatches) onObjectMismatch?.(name, got);
  return { ok: true, value: obj };
}

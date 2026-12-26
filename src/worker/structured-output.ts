/** The Agent SDK's terminal result contract, shared by the adapter and normal tool gate. */
import type { StationOutputField } from '../types/kernel';
import { outputSchemaProblems, validateAgainstFields } from '../flow/schema';

export interface StructuredOutputSpec {
  fields: StationOutputField[];
  path: string;
}

function minLengthSchema(n: number | undefined): Record<string, unknown> {
  if (n === undefined) return {};
  return { minLength: n, description: `At least ${n} character${n === 1 ? '' : 's'}, not counting whitespace at the start and end` };
}

/**
 * The JSON Schema given to the SDK as `outputFormat`. The pinned CLI validates
 * each StructuredOutput call against it and sends it to the model as the tool's
 * input schema. It supports every keyword used here. minLength counts
 * surrounding whitespace, which min_length does not, so the CLI can pass a
 * padded string that the tool gate then denies through
 * validateStructuredOutput. The description tells the model the exact rule.
 */
export function structuredOutputSchema(fields: StationOutputField[]): Record<string, unknown> {
  if (fields.length === 0) throw new Error('StructuredOutput requires output_schema.fields');
  const [problem] = outputSchemaProblems(fields);
  if (problem !== undefined) throw new Error(`StructuredOutput: ${problem}`);
  const properties: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    if (Object.hasOwn(properties, field.name)) throw new Error(`StructuredOutput has a duplicate field: ${field.name}`);
    properties[field.name] = {
      type: field.type,
      ...minLengthSchema(field.min_length),
      ...(field.items !== undefined && {
        items: { type: field.items, ...minLengthSchema(field.item_min_length) },
      }),
      ...(field.min_items !== undefined && { minItems: field.min_items }),
      ...(field.max_items !== undefined && { maxItems: field.max_items }),
      ...(field.unique === true && { uniqueItems: true }),
    };
  }
  return { type: 'object', properties, required: fields.filter((f) => f.required).map((f) => f.name), additionalProperties: false };
}

/** The station's output validator, plus the rule that every key is declared. */
export function validateStructuredOutput(value: unknown, fields: StationOutputField[]): string | undefined {
  structuredOutputSchema(fields);
  const result = validateAgainstFields(value, fields);
  if (!result.ok) return `StructuredOutput: ${result.error}`;
  if (Object.keys(result.value).some((key) => !fields.some((f) => f.name === key))) return 'StructuredOutput has undeclared fields';
  return undefined;
}

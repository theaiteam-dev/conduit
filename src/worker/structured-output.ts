/** The Agent SDK's terminal result contract, shared by the adapter and normal tool gate. */
import type { StationOutputField } from '../types/kernel';

export interface StructuredOutputSpec {
  fields: StationOutputField[];
  path: string;
}

const TYPES = new Set(['string', 'number', 'boolean', 'object']);

export function structuredOutputSchema(fields: StationOutputField[]): Record<string, unknown> {
  if (fields.length === 0) throw new Error('StructuredOutput requires output_schema.fields');
  const properties: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    if (!field.name || !TYPES.has(field.type) || Object.hasOwn(properties, field.name)) {
      throw new Error(`StructuredOutput has an invalid or duplicate field: ${field.name}`);
    }
    properties[field.name] = { type: field.type };
  }
  return { type: 'object', properties, required: fields.filter((f) => f.required).map((f) => f.name), additionalProperties: false };
}

export function validateStructuredOutput(value: unknown, fields: StationOutputField[]): string | undefined {
  structuredOutputSchema(fields);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'StructuredOutput must be an object';
  const obj = value as Record<string, unknown>;
  if (Object.keys(obj).some((key) => !fields.some((f) => f.name === key))) return 'StructuredOutput has undeclared fields';
  for (const field of fields) {
    if (!Object.hasOwn(obj, field.name)) {
      if (field.required) return `StructuredOutput is missing ${field.name}`;
      continue;
    }
    const v = obj[field.name];
    if (typeof v !== field.type || (field.type === 'object' && (v === null || Array.isArray(v))) ||
        (field.type === 'number' && !Number.isFinite(v))) return `StructuredOutput has invalid ${field.name}`;
  }
  return undefined;
}

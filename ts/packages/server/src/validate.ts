import { canonicalize } from '@subzerodevelopment/mcp-contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Compiles a schema that is inside the profile. Nothing is coerced and no default is applied. */
export function compileProfile(schema: unknown): (value: unknown) => boolean {
  const validate = new Ajv2020({ strict: false, ownProperties: true }).compile(schema as object);
  return (value) =>
    representable(value) && validate(value) === true && integersInRange(schema, value);
}

// A number too large for a double parses as Infinity, which `type: "number"` alone lets through.
function representable(value: unknown): boolean {
  try {
    canonicalize(value);
    return true;
  } catch {
    return false;
  }
}

// The one rule of contract/spec/schema-profile.md that JSON Schema does not state.
function integersInRange(schema: unknown, value: unknown): boolean {
  if (!isObject(schema)) return true;
  if (schema.type === 'integer' && typeof value === 'number') return Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.every((item) => integersInRange(schema.items, item));
  const properties = schema.properties;
  if (!isObject(value) || !isObject(properties)) return true;
  return Object.keys(properties).every(
    (name) => !Object.hasOwn(value, name) || integersInRange(properties[name], value[name]),
  );
}

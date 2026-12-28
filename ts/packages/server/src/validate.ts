import { canonicalize } from '@subzerodevelopment/mcp-contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Where a value fails its schema, as the JSON Pointers of contract/spec/requests.md, or `undefined`
 * when it is valid. The list is empty when there are no paths to send.
 */
export type Check = (value: unknown) => string[] | undefined;

const maxPaths = 16;

/** Compiles a schema that is inside the profile. Nothing is coerced and no default is applied. */
export function compileProfile(schema: unknown): Check {
  // The validator stops at its first error: one that reports all of them keeps an object for each,
  // without limit. `collect` finds the paths, and the integer range, which JSON Schema does not have.
  const validate = new Ajv2020({ strict: false, ownProperties: true }).compile(schema as object);
  return (value) => {
    if (!representable(value)) return [];
    const matches = validate(value) === true;
    const failed = new Set<string>();
    collect(schema, value, '', failed);
    if (matches && failed.size === 0) return undefined;
    return failed.size > maxPaths ? [] : [...failed].sort();
  };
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

const step = (path: string, name: string) =>
  `${path}/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;

// Adds the paths where a value fails, and stops once there are too many to send.
function collect(schema: unknown, value: unknown, path: string, failed: Set<string>): void {
  if (!isObject(schema)) return;
  if (!fits(schema, value)) failed.add(path);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length && failed.size <= maxPaths; index++) {
      collect(schema.items, value[index], `${path}/${index}`, failed);
    }
  } else if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    // A member that is not allowed is answered with the object that holds it, so that no path holds
    // a name the caller chose.
    const closed = schema.additionalProperties === false;
    if (closed && Object.keys(value).some((name) => !Object.hasOwn(properties, name))) {
      failed.add(path);
    }
    for (const name of (schema.required ?? []) as string[]) {
      if (failed.size > maxPaths) return;
      if (!Object.hasOwn(value, name)) failed.add(step(path, name));
    }
    for (const [name, child] of Object.entries(properties)) {
      if (failed.size > maxPaths) return;
      if (Object.hasOwn(value, name)) collect(child, value[name], step(path, name), failed);
    }
  }
}

const isType: Record<string, (value: unknown) => boolean> = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number',
  integer: Number.isInteger,
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};

const within = (size: number, least: unknown, most: unknown) =>
  (least === undefined || size >= (least as number)) &&
  (most === undefined || size <= (most as number));

// Whether a value passes the keywords that concern it and not its members.
function fits(schema: Record<string, unknown>, value: unknown): boolean {
  const types = schema.type === undefined ? [] : [schema.type as string | string[]].flat();
  if (types.length > 0 && !types.some((type) => isType[type]!(value))) return false;
  if (schema.enum !== undefined && !(schema.enum as unknown[]).includes(value)) return false;
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
  if (typeof value === 'string') return within([...value].length, schema.minLength, schema.maxLength);
  if (Array.isArray(value)) return within(value.length, schema.minItems, schema.maxItems);
  if (typeof value !== 'number') return true;
  // The one rule of contract/spec/schema-profile.md that JSON Schema does not state.
  if (types.includes('integer') && !Number.isSafeInteger(value)) return false;
  return within(value, schema.minimum, schema.maximum);
}

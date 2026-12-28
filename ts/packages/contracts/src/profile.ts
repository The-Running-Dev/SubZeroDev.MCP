// The schema profile of contract/spec/schema-profile.md, checked without a schema library so that
// this package has no runtime dependency. The shared vectors keep it in step with
// contract/schema/v1/profile.schema.json.

const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
const isScalar = (value: unknown) =>
  value === null || typeof value === 'string' || typeof value === 'boolean' || isNumber(value);
const isUnique = (values: unknown[]) => new Set(values).size === values.length;

// One type name, or a name and then "null".
const isType = (value: unknown) =>
  types.has(value as string) ||
  (Array.isArray(value) &&
    value.length === 2 &&
    value[1] === 'null' &&
    value[0] !== 'null' &&
    types.has(value[0]));

// `properties` and `items` hold schemas and are checked in `visit`.
const keywords = new Map<string, (value: unknown) => boolean>([
  ['type', isType],
  [
    'required',
    (value) =>
      Array.isArray(value) && value.every((item) => typeof item === 'string') && isUnique(value),
  ],
  ['additionalProperties', (value) => value === false],
  [
    'enum',
    (value) =>
      Array.isArray(value) && value.length > 0 && value.every(isScalar) && isUnique(value),
  ],
  ['const', isScalar],
  ['minimum', isNumber],
  ['maximum', isNumber],
  ['minLength', isCount],
  ['maxLength', isCount],
  ['minItems', isCount],
  ['maxItems', isCount],
  ['description', (value) => typeof value === 'string'],
  ['default', () => true],
]);

/** Where a schema leaves the profile, as JSON Pointers. Empty when it stays inside. */
export function profileViolations(schema: unknown): string[] {
  const found: string[] = [];
  visit(schema, '', found);
  return found;
}

const step = (path: string, token: string) =>
  `${path}/${token.replaceAll('~', '~0').replaceAll('/', '~1')}`;

function visit(schema: unknown, path: string, found: string[]): void {
  if (!isObject(schema)) {
    found.push(path);
    return;
  }
  for (const [keyword, value] of Object.entries(schema)) {
    const at = step(path, keyword);
    if (keyword === 'items') {
      visit(value, at, found);
    } else if (keyword === 'properties') {
      if (!isObject(value)) {
        found.push(at);
        continue;
      }
      for (const [name, child] of Object.entries(value)) {
        if (name === '__proto__') found.push(step(at, name));
        else visit(child, step(at, name), found);
      }
    } else if (!keywords.get(keyword)?.(value)) {
      found.push(at);
    }
  }
}

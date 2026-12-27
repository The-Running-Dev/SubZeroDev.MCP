// RFC 8785, the JSON Canonicalization Scheme. ECMAScript's own JSON.stringify already prints
// numbers and strings as the RFC asks, so what is left is member order and refusing what is not JSON.

const loneSurrogate = /\p{Surrogate}/u;

/** The canonical form of a JSON value. Throws on anything JSON cannot carry unchanged. */
export function canonicalize(value: unknown): string {
  return write(value, new Set());
}

function text(value: string): string {
  if (loneSurrogate.test(value)) throw new TypeError('A string holds a lone surrogate');
  return JSON.stringify(value);
}

function write(value: unknown, open: Set<object>): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return text(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('A number is not finite');
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') throw new TypeError(`A ${typeof value} is not a JSON value`);
  if (open.has(value)) throw new TypeError('A value contains itself');

  open.add(value);
  let result: string;
  if (Array.isArray(value)) {
    // Array.from reads a hole as undefined, which is then refused.
    result = `[${Array.from(value, (item) => write(item, open)).join(',')}]`;
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Only plain objects are JSON objects');
    }
    const object = value as Record<string, unknown>;
    // The default sort compares UTF-16 code units, which is the order the RFC asks for.
    const members = Object.keys(object)
      .sort()
      .map((key) => `${text(key)}:${write(object[key], open)}`);
    result = `{${members.join(',')}}`;
  }
  open.delete(value);
  return result;
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  canonicalize,
  canonicalToolSet,
  contractDigest,
  profileViolations,
  visibleTool,
  type ToolDescriptor,
} from './index.ts';

const vectors = <T>(name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../../contract/vectors/${name}.json`, import.meta.url), 'utf8'),
  ) as T[];

test('profile vectors', () => {
  for (const item of vectors<{ name: string; schema: unknown; valid: boolean }>('profile')) {
    assert.equal(profileViolations(item.schema).length === 0, item.valid, item.name);
  }
});

test('a violation names where the schema leaves the profile', () => {
  const schema = { type: 'object', properties: { 'a/b': { type: 'string', pattern: 'x' } } };
  assert.deepEqual(profileViolations(schema), ['/properties/a~1b/pattern']);
});

test('canonicalization vectors', () => {
  type Case = { name: string; input: string; canonical: string };
  for (const item of vectors<Case>('canonicalization')) {
    assert.equal(canonicalize(JSON.parse(item.input)), item.canonical, item.name);
  }
});

test('refuses what JSON cannot carry unchanged', () => {
  const self: unknown[] = [];
  self.push(self);
  const holes: unknown[] = [];
  holes.length = 1;
  const refused: [string, unknown][] = [
    ['lone surrogate in a value', '\ud800'],
    ['lone surrogate in a key', { '\udc00': 1 }],
    ['NaN', NaN],
    ['infinity', Infinity],
    ['undefined member', { a: undefined }],
    ['function', () => 1],
    ['bigint', 1n],
    ['date', new Date(0)],
    ['hole', holes],
    ['cycle', self],
  ];
  for (const [name, value] of refused) assert.throws(() => canonicalize(value), TypeError, name);
});

test('a value used twice is not a cycle', () => {
  const shared = { a: 1 };
  assert.equal(canonicalize([shared, shared]), '[{"a":1},{"a":1}]');
});

test('digest vectors', () => {
  type Case = { name: string; tools: ToolDescriptor[]; canonical: string; digest: string };
  for (const item of vectors<Case>('digest')) {
    const tools = item.tools.map(visibleTool);
    assert.equal(canonicalToolSet(tools), item.canonical, item.name);
    assert.equal(contractDigest(tools), item.digest, item.name);
  }
});

test('digest ignores other members and refuses a repeated name', () => {
  const [item] = vectors<{ tools: ToolDescriptor[] }>('digest').slice(1);
  const tools = item!.tools.map(visibleTool);
  const extra = tools.map((tool) => ({ ...tool, permission: 'x' }));
  assert.equal(contractDigest(extra), contractDigest(tools));
  assert.throws(() => contractDigest([...tools, ...tools]), TypeError);
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDependencies } from './check-dependencies.ts';

const contracts = '@subzerodevelopment/mcp-contracts';

function repository(t: TestContext, files: Record<string, string | object>): string[] {
  const root = mkdtempSync(join(tmpdir(), 'deps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const all = { 'package.json': { workspaces: ['ts/packages/*', 'hosts/*'] }, ...files };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return checkDependencies(root);
}

const server = (manifest: object, source = 'export {};') => ({
  'ts/packages/server/package.json': { name: '@subzerodevelopment/mcp-server', ...manifest },
  'ts/packages/server/src/index.ts': source,
});

test('this repository follows its rules', () => {
  assert.deepEqual(checkDependencies(resolve(dirname(fileURLToPath(import.meta.url)), '..')), []);
});

test('accepts allowed dependencies, builtins and imports inside the package', (t) => {
  const source = `import { a } from '${contracts}';\nimport 'node:fs';\nexport * from './other.ts';`;
  assert.deepEqual(repository(t, server({ dependencies: { [contracts]: '0.0.0' } }, source)), []);
});

test('refuses a dependency the rule does not allow', (t) => {
  const found = repository(t, server({ dependencies: { fastify: '1.0.0' } }));
  assert.deepEqual(found, ['ts/packages/server: dependencies may not include fastify']);
});

test('refuses any runtime dependency of the contracts package', (t) => {
  const found = repository(t, {
    'ts/packages/contracts/package.json': { name: contracts, peerDependencies: { ajv: '8.20.0' } },
  });
  assert.deepEqual(found, ['ts/packages/contracts: peerDependencies may not include ajv']);
});

test('refuses an import the package does not declare, however it is written', (t) => {
  for (const source of [
    "import x from 'ajv';",
    "export * from 'ajv/dist/2020.js';",
    "const x = await import('ajv');",
    "type X = import('ajv').Options;",
  ]) {
    assert.equal(repository(t, server({}, source)).length, 1, source);
  }
});

test('allows a development dependency in tests only', (t) => {
  const manifest = { devDependencies: { fastify: '1.0.0' } };
  const found = repository(t, {
    ...server(manifest, "import 'fastify';"),
    'ts/packages/server/src/index.test.ts': "import 'fastify';",
  });
  assert.deepEqual(found, [
    'ts/packages/server/src/index.ts: imports fastify, which ts/packages/server/package.json does not declare',
  ]);
});

test('refuses a relative import that leaves the package', (t) => {
  const found = repository(t, server({}, "import '../../contracts/src/index.ts';"));
  assert.equal(found.length, 1);
  assert.match(found[0]!, /outside its package/);
});

test('requires an exact MCP SDK version', (t) => {
  const found = repository(t, server({ dependencies: { '@modelcontextprotocol/server': '^2.6.0' } }));
  assert.equal(found.length, 1);
  assert.match(found[0]!, /must pin @modelcontextprotocol\/server/);
});

test('refuses a package with no rule', (t) => {
  const found = repository(t, { 'hosts/surprise/package.json': { name: 'surprise' } });
  assert.deepEqual(found, ['hosts/surprise: has no dependency rule in scripts/check-dependencies.ts']);
});

test('refuses a changed workspace list', (t) => {
  const found = repository(t, { 'package.json': { workspaces: ['elsewhere/*'] } });
  assert.equal(found.length, 1);
});

const project = (body: string, sdk = 'Microsoft.NET.Sdk') => ({
  'dotnet/src/SubZeroDev.MCP.Contracts/SubZeroDev.MCP.Contracts.csproj': `<Project Sdk="${sdk}">${body}</Project>`,
});

test('refuses any reference of the .NET contracts project', (t) => {
  const found = repository(t, {
    ...project(
      '<!-- <PackageReference Include="Commented" /> -->' +
        '<ItemGroup><PackageReference Version="1.0.0" Include="Serilog" />' +
        '<FrameworkReference Include="Microsoft.AspNetCore.App" />' +
        "<ProjectReference Include='..\\Other\\Other.csproj' /></ItemGroup>",
    ),
  });
  const where = 'dotnet/src/SubZeroDev.MCP.Contracts/SubZeroDev.MCP.Contracts.csproj';
  assert.deepEqual(found, [
    `${where}: may not reference Serilog`,
    `${where}: may not reference Microsoft.AspNetCore.App`,
    `${where}: may not reference Other`,
  ]);
});

test('refuses a .NET reference that comes in another way', (t) => {
  assert.equal(repository(t, project('', 'Microsoft.NET.Sdk.Web')).length, 1);
  assert.equal(repository(t, project('<Import Project="x.props" />')).length, 1);
  const shared = '<Project><ItemGroup><PackageReference Include="Serilog" /></ItemGroup></Project>';
  assert.deepEqual(repository(t, { 'dotnet/Directory.Build.props': shared }), [
    'dotnet/Directory.Build.props: may not reference Serilog',
  ]);
});

test('refuses a shared .NET reference wherever MSBuild would pick it up', (t) => {
  const reference = (element: string, extra = '') =>
    `<Project><ItemGroup><${element} ${extra}Include="Serilog" /></ItemGroup></Project>`;
  for (const [file, content] of [
    ['Directory.Build.targets', reference('PackageReference')],
    ['dotnet/src/Directory.Build.props', reference('PackageReference')],
    ['dotnet/src/Directory.Build.targets', reference('PackageReference')],
    ['dotnet/Directory.Packages.props', reference('GlobalPackageReference')],
    ['dotnet/Directory.Build.props', reference('PackageReference', `Condition="'$(A.Length)' > '0'" `)],
  ] as const) {
    assert.deepEqual(repository(t, { [file]: content }), [`${file}: may not reference Serilog`], file);
  }
});

test('refuses a .NET project with no rule', (t) => {
  const found = repository(t, { 'dotnet/src/Surprise/Surprise.csproj': '<Project />' });
  assert.deepEqual(found, ['dotnet/src/Surprise: has no dependency rule in scripts/check-dependencies.ts']);
});

// Enforces which package may depend on which. A package with no rule here is refused, so
// adding one means stating its rule in the same change.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

interface Rule {
  name: string;
  /** Allowed in `dependencies`, `optionalDependencies` and `peerDependencies`. */
  runtime: string[];
  /** Also allowed, in `peerDependencies` only. A trailing `*` matches a prefix. */
  peer?: string[];
}

const scope = '@subzerodevelopment/';
const contracts = `${scope}mcp-contracts`;

export const rules: Record<string, Rule> = {
  'ts/packages/contracts': { name: contracts, runtime: [] },
  'ts/packages/content': { name: `${scope}mcp-content`, runtime: [contracts] },
  'ts/packages/docusaurus-plugin': {
    name: `${scope}docusaurus-plugin-mcp-content`,
    // parse5 reads the built HTML.
    runtime: [contracts, 'parse5'],
    peer: ['@docusaurus/*'],
  },
  'ts/packages/server': {
    name: `${scope}mcp-server`,
    runtime: [contracts, '@modelcontextprotocol/server', 'ajv'],
  },
  'ts/packages/client': {
    name: `${scope}mcp-client`,
    runtime: [contracts, '@modelcontextprotocol/client'],
  },
  'hosts/content-host': {
    name: `${scope}mcp-content-host`,
    runtime: [`${scope}mcp-server`, `${scope}mcp-content`],
  },
};

/** The same for the .NET projects of dotnet/src: what each may reference, by package or project name. */
export const dotnetRules: Record<string, string[]> = {
  'SubZeroDev.MCP.Contracts': [],
  // Content reads bundles and answers tools. A server installs it; it needs none.
  'SubZeroDev.MCP.Content': ['SubZeroDev.MCP.Contracts'],
  // The adapter reaches the SDK and ASP.NET Core. Neither Platform nor a client belongs here.
  'SubZeroDev.MCP.Server': ['SubZeroDev.MCP.Contracts', 'ModelContextProtocol.AspNetCore', 'Microsoft.AspNetCore.App'],
  // A caller's side of the contract. It never reaches the server package.
  'SubZeroDev.MCP.Client': ['SubZeroDev.MCP.Contracts', 'ModelContextProtocol.Core'],
};

const workspaces = ['ts/packages/*', 'hosts/*'];
const fields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'] as const;
type Manifest = { name?: string; workspaces?: string[] } & {
  [field in (typeof fields)[number]]?: Record<string, string>;
};

const readManifest = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Manifest;
const exactVersion = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const matches = (name: string, pattern: string) =>
  pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
const packageOf = (specifier: string) =>
  specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');

function sourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

function checkPackage(root: string, directory: string, rule: Rule): string[] {
  const home = resolve(root, directory);
  const manifest = readManifest(join(home, 'package.json'));
  const violations: string[] = [];
  if (manifest.name !== rule.name) {
    violations.push(`${directory}: is named ${manifest.name}, expected ${rule.name}`);
  }

  for (const field of fields) {
    for (const [name, version] of Object.entries(manifest[field] ?? {})) {
      if (name.startsWith('@modelcontextprotocol/') && !exactVersion.test(version)) {
        violations.push(`${directory}: ${field} must pin ${name} to one version, not "${version}"`);
      }
      if (field === 'devDependencies') continue;
      const allowed =
        rule.runtime.includes(name) ||
        (field === 'peerDependencies' && (rule.peer ?? []).some((pattern) => matches(name, pattern)));
      if (!allowed) violations.push(`${directory}: ${field} may not include ${name}`);
    }
  }

  const declared = (list: readonly (typeof fields)[number][]) =>
    new Set(list.flatMap((field) => Object.keys(manifest[field] ?? {})));
  const forSource = declared(['dependencies', 'optionalDependencies', 'peerDependencies']);
  const forTests = declared(fields);

  for (const file of sourceFiles(join(home, 'src'))) {
    const where = relative(root, file).split(sep).join('/');
    const usable = /\.test\.[cm]?[jt]sx?$/.test(file) ? forTests : forSource;
    for (const { fileName } of ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
      if (isBuiltin(fileName)) continue;
      if (fileName.startsWith('.') || fileName.startsWith('/')) {
        if (!resolve(dirname(file), fileName).startsWith(home + sep)) {
          violations.push(`${where}: imports ${fileName}, which is outside its package`);
        }
      } else if (!usable.has(packageOf(fileName))) {
        violations.push(`${where}: imports ${fileName}, which ${directory}/package.json does not declare`);
      }
    }
  }
  return violations;
}

// A reference in a shared props or targets file would reach every project, so none is allowed there.
function checkDotnet(root: string): string[] {
  const violations: string[] = [];
  const check = (file: string, allowed: string[]) => {
    const xml = readFileSync(join(root, file), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    for (const [, sdk] of xml.matchAll(/<Project\b[^>]*?\bSdk\s*=\s*["']([^"']*)["']/g)) {
      if (sdk !== 'Microsoft.NET.Sdk') violations.push(`${file}: may not use the SDK ${sdk}`);
    }
    if (/<(Import|Sdk)\b/.test(xml)) violations.push(`${file}: may not import another project file or SDK`);
    // An attribute value may hold ">", as a Condition often does, so quoted text is passed over whole.
    const references =
      /<(?:GlobalPackageReference|PackageReference|ProjectReference|FrameworkReference|Reference)\b(?:[^>"']|"[^"]*"|'[^']*')*?\sInclude\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    for (const [, double, single] of xml.matchAll(references)) {
      const include = double ?? single;
      const name = include!.split(/[\\/]/).at(-1)!.replace(/\.csproj$/, '');
      if (!allowed.includes(name)) violations.push(`${file}: may not reference ${name}`);
    }
  };

  for (const directory of ['.', 'dotnet', 'dotnet/src']) {
    if (!existsSync(join(root, directory))) continue;
    for (const file of readdirSync(join(root, directory))) {
      if (/\.(props|targets)$/.test(file)) check(directory === '.' ? file : `${directory}/${file}`, []);
    }
  }
  const source = join(root, 'dotnet/src');
  if (!existsSync(source)) return violations;
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const allowed = dotnetRules[entry.name];
    if (!allowed) {
      violations.push(`dotnet/src/${entry.name}: has no dependency rule in scripts/check-dependencies.ts`);
      continue;
    }
    for (const file of readdirSync(join(source, entry.name))) {
      if (/\.(csproj|props|targets)$/.test(file)) check(`dotnet/src/${entry.name}/${file}`, allowed);
    }
  }
  return violations;
}

export function checkDependencies(root: string): string[] {
  const violations: string[] = [];
  const listed = readManifest(join(root, 'package.json')).workspaces ?? [];
  if (listed.join() !== workspaces.join()) {
    violations.push(`package.json: workspaces must be exactly ${JSON.stringify(workspaces)}`);
  }
  for (const pattern of workspaces) {
    const parent = pattern.slice(0, -'/*'.length);
    if (!existsSync(join(root, parent))) continue;
    for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
      const directory = `${parent}/${entry.name}`;
      if (!entry.isDirectory() || !existsSync(join(root, directory, 'package.json'))) continue;
      const rule = rules[directory];
      if (rule) violations.push(...checkPackage(root, directory, rule));
      else violations.push(`${directory}: has no dependency rule in scripts/check-dependencies.ts`);
    }
  }
  return [...violations, ...checkDotnet(root)];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const violations = checkDependencies(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  for (const violation of violations) console.error(violation);
  if (violations.length) process.exitCode = 1;
  else console.log('check-dependencies: OK');
}

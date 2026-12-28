// The startup checks of contract/spec/configuration.md, in its order. Each one covers every
// endpoint and every installed provider before the next one starts.

import {
  canonicalize,
  profileViolations,
  type ToolDescriptor,
} from '@subzerodevelopment/mcp-contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { configSchema, providerSchema } from './schemas.ts';
import type { EndpointConfig, Provider, Resources, ServerConfig, ToolHandler } from './types.ts';
import { compileProfile, isObject } from './validate.ts';

export type StartupCode =
  | 'access_mode_missing'
  | 'config_invalid'
  | 'duplicate_endpoint'
  | 'permission_missing'
  | 'schema_outside_profile'
  | 'descriptor_invalid'
  | 'duplicate_provider'
  | 'unknown_provider'
  | 'duplicate_tool_name'
  | 'unknown_tool'
  | 'write_tool_on_public_endpoint'
  | 'write_not_enabled'
  | 'handler_missing';

export class StartupError extends Error {
  readonly code: StartupCode;

  constructor(code: StartupCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'StartupError';
    this.code = code;
  }
}

export interface ExposedTool {
  descriptor: ToolDescriptor;
  handler: ToolHandler;
  validInput: (value: unknown) => boolean;
  validOutput: (value: unknown) => boolean;
}

export interface Endpoint {
  id: string;
  path: string;
  access: EndpointConfig['access'];
  /** The exposed tools, sorted by name. */
  tools: Map<string, ExposedTool>;
  /** Present when a provider has resources and the endpoint exposes both tools behind them. */
  resources?: Resources;
}

export interface Setup {
  http: NonNullable<ServerConfig['http']>;
  endpoints: Map<string, Endpoint>;
}

const fail = (code: StartupCode, detail: string): never => {
  throw new StartupError(code, detail);
};

const repeated = (values: string[]) =>
  values.find((value, index) => values.indexOf(value) !== index);

const succeeds = (check: () => boolean) => {
  try {
    return check();
  } catch {
    return false;
  }
};

/** Checks a configuration against the installed providers and returns what the server serves. */
export function checkStartup(config: ServerConfig, providers: readonly Provider[]): Setup {
  const declared: unknown = isObject(config) ? config.endpoints : undefined;
  for (const endpoint of Array.isArray(declared) ? declared : []) {
    if (!isObject(endpoint)) continue;
    const access = endpoint.access;
    if (access === undefined || (isObject(access) && access.mode === undefined)) {
      fail('access_mode_missing', String(endpoint.id));
    }
  }

  const ajv = new Ajv2020({ strict: false, ownProperties: true });
  const validDescriptor = ajv.compile(providerSchema);
  const validConfig = ajv.compile(configSchema);
  if (!validConfig(config)) fail('config_invalid', ajv.errorsText(validConfig.errors));

  const { endpoints } = config;
  const shared =
    repeated(endpoints.map((endpoint) => endpoint.id)) ??
    repeated(endpoints.map((endpoint) => endpoint.path));
  if (shared !== undefined) fail('duplicate_endpoint', shared);

  const tools = providers.flatMap((provider) => {
    const list: unknown = provider.descriptor?.tools;
    return Array.isArray(list) ? list.filter(isObject) : [];
  });
  for (const tool of tools) {
    if (!Object.hasOwn(tool, 'permission')) fail('permission_missing', String(tool.name));
  }
  for (const tool of tools) {
    for (const member of ['inputSchema', 'outputSchema']) {
      if (!Object.hasOwn(tool, member)) continue;
      const schema = tool[member];
      const inside = succeeds(
        () => profileViolations(schema).length === 0 && isObject(schema) && schema.type === 'object',
      );
      if (!inside) fail('schema_outside_profile', `${String(tool.name)} ${member}`);
    }
  }
  for (const { descriptor } of providers) {
    const wellFormed = succeeds(() => {
      canonicalize(descriptor);
      return validDescriptor(descriptor) === true;
    });
    if (!wellFormed) fail('descriptor_invalid', String(descriptor?.provider?.id));
  }

  const ids = providers.map((provider) => provider.descriptor.provider.id);
  const twice = repeated(ids);
  if (twice !== undefined) fail('duplicate_provider', twice);
  const installed = new Map(providers.map((provider, index) => [ids[index], provider]));

  for (const endpoint of endpoints) {
    for (const id of endpoint.providers) {
      if (!installed.has(id)) fail('unknown_provider', id);
    }
  }

  // Every name each endpoint's providers offer, once.
  const offered = endpoints.map((endpoint) => {
    const found = endpoint.providers.flatMap((id) => {
      const { descriptor, handlers } = installed.get(id) as Provider;
      return descriptor.tools.map((tool) => ({
        tool,
        handler:
          handlers !== undefined && Object.hasOwn(handlers, tool.name)
            ? handlers[tool.name]
            : undefined,
      }));
    });
    const name = repeated(found.map(({ tool }) => tool.name));
    if (name !== undefined) fail('duplicate_tool_name', `${endpoint.id} ${name}`);
    return new Map(found.map((entry) => [entry.tool.name, entry]));
  });

  const exposed = endpoints.map((endpoint, index) => {
    const names = offered[index] as (typeof offered)[number];
    for (const name of [...endpoint.expose, ...(endpoint.allowWrites ?? [])]) {
      if (!names.has(name)) fail('unknown_tool', `${endpoint.id} ${name}`);
    }
    return [...endpoint.expose]
      .sort()
      .map((name) => names.get(name) as NonNullable<ReturnType<typeof names.get>>);
  });

  endpoints.forEach((endpoint, index) => {
    const write = exposed[index]?.find(({ tool }) => tool.effect === 'write');
    if (endpoint.access.mode === 'public' && write) {
      fail('write_tool_on_public_endpoint', `${endpoint.id} ${write.tool.name}`);
    }
  });
  endpoints.forEach((endpoint, index) => {
    for (const { tool } of exposed[index] ?? []) {
      if (tool.effect === 'write' && !endpoint.allowWrites?.includes(tool.name)) {
        fail('write_not_enabled', `${endpoint.id} ${tool.name}`);
      }
    }
  });
  endpoints.forEach((endpoint, index) => {
    for (const { tool, handler } of exposed[index] ?? []) {
      if (typeof handler !== 'function') fail('handler_missing', `${endpoint.id} ${tool.name}`);
    }
  });

  // Resources are code, not configuration, so a mistake in them has no code of the contract.
  for (const { descriptor, resources } of providers) {
    if (!resources) continue;
    for (const name of [resources.list.tool, resources.read.tool]) {
      if (descriptor.tools.find((tool) => tool.name === name)?.effect !== 'read') {
        throw new Error(`Resources of ${descriptor.provider.id}: ${name} is not its read tool`);
      }
    }
  }
  const behind = endpoints.map((endpoint) => {
    const found = endpoint.providers.flatMap((id) => installed.get(id)?.resources ?? []);
    if (found.length > 1) {
      throw new Error(`Endpoint ${endpoint.id}: only one provider may have resources`);
    }
    const [resources] = found;
    const exposes = (name: string) => endpoint.expose.includes(name);
    if (!resources || !exposes(resources.list.tool) || !exposes(resources.read.tool)) return {};
    const { list, read } = resources;
    // Bound, so that methods of a class instance keep working.
    return {
      resources: {
        list: { tool: list.tool, args: list.args.bind(list), page: list.page.bind(list) },
        read: { tool: read.tool, args: read.args.bind(read) },
      },
    };
  });

  // Copied, so that changing what was passed in afterwards changes nothing that is served.
  return {
    http: structuredClone(config.http ?? {}),
    endpoints: new Map(
      endpoints.map((endpoint, index) => [
        endpoint.path,
        {
          id: endpoint.id,
          path: endpoint.path,
          access: structuredClone(endpoint.access),
          ...behind[index],
          tools: new Map(
            (exposed[index] ?? []).map(({ tool, handler }) => {
              const descriptor = structuredClone(tool);
              return [
                descriptor.name,
                {
                  descriptor,
                  handler: handler as ToolHandler,
                  validInput: compileProfile(descriptor.inputSchema),
                  validOutput: compileProfile(descriptor.outputSchema),
                },
              ];
            }),
          ),
        },
      ]),
    ),
  };
}

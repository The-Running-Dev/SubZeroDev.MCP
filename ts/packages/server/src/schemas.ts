// The contract's configuration and descriptor schemas, carried here because a package ships
// only its own files. A test compares them with contract/schema/v1. A tool's `inputSchema` and
// `outputSchema` are `true` here: startup checks them against the profile before this.

const provider = 'urn:subzerodev:mcp:v1:provider';
const nameEnd = '(?![\\s\\S])';

export const providerSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: provider,
  title: 'Provider descriptor',
  type: 'object',
  additionalProperties: false,
  required: ['contractVersion', 'provider', 'tools'],
  properties: {
    contractVersion: { const: '1.0' },
    provider: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title'],
      properties: {
        id: { type: 'string', pattern: `^[a-z][a-z0-9-]{0,63}${nameEnd}` },
        title: { type: 'string', minLength: 1 },
      },
    },
    tools: { type: 'array', items: { $ref: '#/$defs/tool' } },
  },
  $defs: {
    toolName: {
      type: 'string',
      pattern: `^[a-z][a-z0-9_]{0,63}${nameEnd}`,
      not: { type: 'string', pattern: '__' },
    },
    permission: { type: 'string', pattern: `^[!-~]{1,128}${nameEnd}` },
    rootSchema: true,
    tool: {
      type: 'object',
      additionalProperties: false,
      required: [
        'name',
        'title',
        'description',
        'inputSchema',
        'outputSchema',
        'effect',
        'permission',
        'output',
        'limits',
      ],
      properties: {
        name: { $ref: '#/$defs/toolName' },
        title: { type: 'string', minLength: 1 },
        description: { type: 'string', minLength: 1 },
        inputSchema: { $ref: '#/$defs/rootSchema' },
        outputSchema: { $ref: '#/$defs/rootSchema' },
        effect: { enum: ['read', 'write'] },
        permission: { $ref: '#/$defs/permission' },
        output: {
          type: 'object',
          additionalProperties: false,
          required: ['untrusted'],
          properties: { untrusted: { type: 'boolean' } },
        },
        limits: {
          type: 'object',
          additionalProperties: false,
          required: ['timeoutMs', 'maxResultBytes'],
          properties: {
            timeoutMs: { type: 'integer', minimum: 1 },
            maxResultBytes: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
  },
};

export const configSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'urn:subzerodev:mcp:v1:endpoint-config',
  title: 'Server configuration',
  type: 'object',
  additionalProperties: false,
  required: ['endpoints'],
  properties: {
    http: {
      type: 'object',
      additionalProperties: false,
      properties: {
        allowedHosts: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', pattern: `^([a-z0-9.-]+|\\[[0-9a-f:.]+\\])${nameEnd}` },
        },
        allowedOrigins: {
          type: 'array',
          items: {
            type: 'string',
            pattern: `^https?://([a-z0-9.-]+|\\[[0-9a-f:.]+\\])(:[0-9]{1,5})?${nameEnd}`,
          },
        },
        maxRequestBytes: { type: 'integer', minimum: 1 },
      },
    },
    endpoints: { type: 'array', minItems: 1, items: { $ref: '#/$defs/endpoint' } },
  },
  $defs: {
    names: { type: 'array', uniqueItems: true, items: { $ref: `${provider}#/$defs/toolName` } },
    access: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['mode', 'anonymousPermissions'],
          properties: {
            mode: { const: 'public' },
            anonymousPermissions: {
              type: 'array',
              uniqueItems: true,
              items: { $ref: `${provider}#/$defs/permission` },
            },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['mode'],
          properties: { mode: { const: 'authenticated' } },
        },
      ],
    },
    endpoint: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'path', 'access', 'providers', 'expose'],
      properties: {
        id: { type: 'string', pattern: `^[a-z][a-z0-9-]{0,63}${nameEnd}` },
        path: { type: 'string', pattern: `^(/|(/[a-z0-9_~-][a-z0-9._~-]*)+)${nameEnd}` },
        access: { $ref: '#/$defs/access' },
        providers: { type: 'array', uniqueItems: true, items: { type: 'string' } },
        expose: { $ref: '#/$defs/names' },
        allowWrites: { $ref: '#/$defs/names' },
      },
    },
  },
};

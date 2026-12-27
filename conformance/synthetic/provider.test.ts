import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpServer, toNodeListener } from '@subzerodevelopment/mcp-server';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { syntheticProvider } from './provider.ts';

for (const mode of ['legacy', 'auto'] as const) {
  test(`the synthetic tool is listed and called over node:http (${mode} client)`, async (t) => {
    const server = createMcpServer({
      config: {
        endpoints: [
          {
            id: 'synthetic',
            path: '/mcp',
            access: { mode: 'public', anonymousPermissions: ['synthetic.read'] },
            providers: ['synthetic'],
            expose: ['synthetic_echo'],
          },
        ],
      },
      providers: [syntheticProvider],
      audit: () => {},
    });
    const http = createServer(toNodeListener(server)).listen(0, '127.0.0.1');
    await once(http, 'listening');
    const client = new Client(
      { name: 'test', version: '0.0.0' },
      { versionNegotiation: { mode } },
    );
    t.after(async () => {
      await client.close();
      await server.close();
      http.closeAllConnections();
      http.close();
    });
    const { port } = http.address() as AddressInfo;
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));

    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint]),
      [['synthetic_echo', true]],
    );
    assert.equal(tools[0]?._meta?.['subzerodev/untrusted'], true);

    const result = await client.callTool({ name: 'synthetic_echo', arguments: { text: 'héllo' } });
    assert.deepEqual(result.structuredContent, { text: 'héllo' });
    assert.deepEqual(result.content, [{ type: 'text', text: '{"text":"héllo"}' }]);
  });
}

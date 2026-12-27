export type Effect = 'read' | 'write';

/** A tool schema. `profileViolations` says whether it stays inside the profile. */
export type JsonSchema = Record<string, unknown>;

export interface ToolDescriptor {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  effect: Effect;
  permission: string;
  output: { untrusted: boolean };
  limits: { timeoutMs: number; maxResultBytes: number };
}

export interface ProviderDescriptor {
  contractVersion: '1.0';
  provider: { id: string; title: string };
  tools: ToolDescriptor[];
}

/** What a client can see of a tool: the fields that enter the contract digest. */
export type VisibleTool = Pick<
  ToolDescriptor,
  'name' | 'title' | 'description' | 'inputSchema' | 'outputSchema' | 'effect'
> & { untrusted: boolean };

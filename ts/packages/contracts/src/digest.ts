import { createHash } from 'node:crypto';
import { canonicalize } from './canonical.ts';
import type { ToolDescriptor, VisibleTool } from './types.ts';

export function visibleTool(tool: ToolDescriptor): VisibleTool {
  const { name, title, description, inputSchema, outputSchema, effect, output } = tool;
  return {
    name,
    title,
    description,
    inputSchema,
    outputSchema,
    effect,
    untrusted: output.untrusted,
  };
}

/** The text that is hashed: the seven visible fields of each tool, sorted by name. */
export function canonicalToolSet(tools: readonly VisibleTool[]): string {
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length) {
    throw new TypeError('Two tools share a name');
  }
  const fields = tools.map(
    ({ name, title, description, inputSchema, outputSchema, effect, untrusted }) => ({
      name,
      title,
      description,
      inputSchema,
      outputSchema,
      effect,
      untrusted,
    }),
  );
  return canonicalize(fields.sort((a, b) => (a.name < b.name ? -1 : 1)));
}

export function contractDigest(tools: readonly VisibleTool[]): string {
  const hash = createHash('sha256').update(canonicalToolSet(tools), 'utf8').digest('hex');
  return `sha256:${hash}`;
}

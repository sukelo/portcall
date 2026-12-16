import type { CallToolResult } from '@modelcontextprotocol/server';
import type { z } from 'zod';

export type ToolResult = CallToolResult;

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** A tool this project adds alongside the ones an upstream server already serves. */
export interface RegisteredTool {
  name: string;
  title: string;
  description: string;
  schema: z.ZodType;
  run: (args: never) => Promise<ToolResult>;
  annotations: ToolAnnotations;
}

export interface ExtraTool<Args> extends RegisteredTool {
  schema: z.ZodType<Args>;
  run: (args: Args) => Promise<ToolResult>;
}

// A mixed list loses the argument type. Only the tool's own schema may supply it.
export function invoke(tool: RegisteredTool, input: unknown) {
  return tool.run(tool.schema.parse(input) as never);
}

export function result(summary: string, data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }],
    structuredContent: data,
  };
}

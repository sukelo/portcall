import { z } from 'zod';
import type { RegisteredTool, ToolResult } from '../shared/tools.js';
import type { Approvals } from './service.js';

export function approvalResponse(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function approvalQueries(service: Approvals): RegisteredTool[] {
  return [
    {
      name: 'approval_status',
      title: 'Approval status',
      description: 'Get one request and its state changes.',
      schema: z.object({ id: z.string().uuid() }),
      annotations: { readOnlyHint: true },
      run: async ({ id }: { id: string }) => approvalResponse(service.status(id)),
    },
    {
      name: 'approval_list',
      title: 'Recent approvals',
      description: 'List recent approval requests, newest first.',
      schema: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
      annotations: { readOnlyHint: true },
      run: async ({ limit }: { limit: number }) => approvalResponse(service.list(limit)),
    },
  ];
}

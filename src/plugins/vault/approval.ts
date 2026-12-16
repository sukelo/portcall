import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { relative } from 'node:path';
import { createServer } from '@bitbonsai/mcpvault';
import { z } from 'zod';
import { openUpstream } from '../../adapters/upstream.js';
import { approvalQueries, approvalResponse } from '../../approval/tools.js';
import type { Approvals } from '../../approval/service.js';
import { writeImageTool, deleteImageTool } from './image-write.js';
import { imageTools, type ImageToolOptions } from './image.js';
import { insideVault } from './paths.js';
import { invoke, type ExtraTool, type RegisteredTool, type ToolResult } from '../../shared/tools.js';

const operations = {
  delete_note: (options: ImageToolOptions, gate: Gate) => deleteNote(options.vaultPath, gate),
  delete_image: (options: ImageToolOptions, gate: Gate) => deleteImageTool({ ...options, gate, replay: true }),
  write_image: (options: ImageToolOptions, gate: Gate) => writeImageTool({ ...options, gate, replay: true }),
};
type Operation = keyof typeof operations;

export type Gate = (
  action: Operation,
  args: { path: string; [key: string]: unknown },
  summary: string,
  commit: () => Promise<ToolResult>,
) => Promise<ToolResult>;

async function fingerprint(root: string, path: string) {
  if (
    path !== path.trim() ||
    path.split('/').some((part) => part.startsWith('.')) ||
    path.startsWith('~') ||
    /[\p{Cc}\p{Cf}\\]/u.test(path)
  )
    throw new Error('Invalid path');
  const target = insideVault(root, path);
  const vault = await realpath(root);
  if (relative(vault, await realpath(target)).normalize() !== path.normalize())
    throw new Error('Use the exact vault-relative file path');
  const info = await stat(target);
  if (!info.isFile()) throw new Error('Expected a file');
  const hash = createHash('sha256');
  hash.update(JSON.stringify([vault, path, info.ino, info.mtimeMs]));
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return hash.digest('hex');
}

const noteSchema = z.object({
  path: z.string().min(1),
  confirmPath: z.string(),
  trashMode: z.enum(['none', 'local', 'system']).default('none'),
});

function deleteNote(vaultPath: string, gate: Gate): ExtraTool<z.infer<typeof noteSchema>> {
  return {
    name: 'delete_note',
    title: 'Request note deletion',
    description: 'Request Telegram approval to delete a Markdown note. Repeat its exact path in confirmPath.',
    schema: noteSchema,
    annotations: { destructiveHint: true, readOnlyHint: false },
    async run(args) {
      if (args.path !== args.confirmPath || !/\.md$/i.test(args.path)) throw new Error('Confirm the exact .md path');
      const mode = { none: '영구 삭제', local: 'Vault 휴지통', system: '시스템 휴지통' }[args.trashMode];
      return gate('delete_note', args, `문서 삭제 · ${mode}`, async () => {
        const link = await openUpstream(createServer(vaultPath, { readOnly: false }));
        try {
          return (await link.call('tools/call', { name: 'delete_note', arguments: args })) as ToolResult;
        } finally {
          await link.close();
        }
      });
    },
  };
}

export function approvalTools(options: ImageToolOptions, service: Approvals): RegisteredTool[] {
  const root = options.vaultPath;
  const request: Gate = async (action, args, summary) => {
    const before = await fingerprint(root, args.path);
    return approvalResponse(service.request(action, `${summary}\n${args.path}`, { args, before, summary }));
  };

  // A fresh invocation repeats path, reference and format checks after any wait or restart.
  for (const [action, build] of Object.entries(operations)) {
    service.register(action, async (payload, expires) => {
      const saved = z
        .object({ before: z.string(), summary: z.string(), args: z.record(z.string(), z.unknown()) })
        .parse(payload);
      let started = false;
      const execute: Gate = async (name, args, summary, commit) => {
        if (
          action !== name ||
          started ||
          summary !== saved.summary ||
          saved.before !== (await fingerprint(root, args.path)) ||
          Date.now() >= expires
        ) {
          throw new Error('Approval no longer matches the file');
        }
        started = true;
        return commit();
      };
      const tool = build(options, execute);
      try {
        const result = await invoke(tool, saved.args);
        return started && !result.isError ? 'SUCCEEDED' : 'FAILED';
      } catch {
        return started ? 'UNKNOWN' : 'FAILED';
      }
    });
  }

  return [
    ...imageTools({ ...options, gate: request }),
    deleteNote(root, request),
    ...approvalQueries(service),
  ];
}

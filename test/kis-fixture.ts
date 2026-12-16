import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';

import type { Endpoint, KisClient } from '../src/plugins/kis/client.js';
import type { HistoryStore } from '../src/plugins/kis/history.js';
import { registerTools } from '../src/plugins/kis/tools.js';

interface Call {
  endpoint: Endpoint;
  params: Record<string, string>;
}

/** Drive the registered tools with a client that records rather than calls. */
export async function openTools(
  body: Record<string, unknown> = { rt_cd: '0', output: {}, output1: [], output2: {} },
  options: { account?: boolean; history?: HistoryStore } = {},
) {
  const calls: Call[] = [];
  const client: KisClient = {
    get: async (endpoint, params) => {
      calls.push({ endpoint, params });
      return body;
    },
    getAll: async (endpoint, params) => {
      calls.push({ endpoint, params });
      return [body];
    },
  };

  const server = new McpServer({ name: 'kis-test', version: '0' });
  const account = options.account === false ? undefined : { cano: '12345678', productCode: '01' };
  registerTools(server, client, account, options.history);

  const [near, far] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (message: Record<string, any>) => void>();
  near.onmessage = (message: any) => {
    const settle = pending.get(message.id);
    if (settle !== undefined) {
      pending.delete(message.id);
      settle(message);
    }
  };
  await server.connect(far);
  await near.start();

  let id = 0;
  const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, any>> =>
    new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      void near.send({ jsonrpc: '2.0', id, method, params } as any);
    });

  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  await near.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as any);

  return {
    calls,
    names: async () => ((await rpc('tools/list', {}))['result'].tools as { name: string }[]).map((t) => t.name),
    listed: async () => (await rpc('tools/list', {}))['result'].tools as Record<string, any>[],
    call: async (name: string, args: Record<string, unknown> = {}) => rpc('tools/call', { name, arguments: args }),
    close: async () => {
      await near.close();
      await server.close();
    },
  };
}

/** The date in Seoul `daysFromNow` days away, worked out independently of the code under test. */
export function seoulDate(daysFromNow = 0): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000))
    .replaceAll('-', '');
}

/** The date in Seoul right now. */
export function seoulToday(): string {
  return seoulDate();
}

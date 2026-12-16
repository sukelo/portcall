import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { result } from '../../shared/tools.js';
import { ENDPOINTS, type KisClient } from './client.js';
import { quoteExchange, symbol, READ_ONLY } from './schema.js';
import { rename } from './response.js';

const BOOK_FIELDS = {
  rsym: 'realtimeSymbol',
  zdiv: 'decimals',
  curr: 'currency',
  base: 'previousClose',
  open: 'open',
  high: 'high',
  low: 'low',
  last: 'last',
  dymd: 'quoteDate',
  dhms: 'quoteTime',
  bvol: 'totalBidSize',
  avol: 'totalAskSize',
  bdvl: 'totalBidSizeChange',
  advl: 'totalAskSizeChange',
  code: 'symbol',
  // Percent change against `previousClose`, not a fifth set of prices. Checked
  // against the live API: with base 337.0000, open 337.9050 comes back as
  // ropen "+0.27" — (337.905 - 337) / 337, to two places. All four agree.
  ropen: 'openPercent',
  rhigh: 'highPercent',
  rlow: 'lowPercent',
  rclose: 'closePercent',
} as const;

/**
 * Pre- and post-session indicative figures, in KIS's `output3`.
 *
 * `iep` and `iev` are the standard indicative equilibrium price and volume.
 * The other five arrive blank whenever the venue is closed, which is the only
 * state they could be observed in here, so they keep KIS's own names rather
 * than being given invented ones.
 */
const BOOK_INDICATIVE_FIELDS = {
  iep: 'indicativePrice',
  iev: 'indicativeVolume',
} as const;

/** One rung of the ten-deep book. A side is omitted when it is not quoted. */
interface BookLevel {
  level: number;
  bid?: string | undefined;
  bidSize?: string | undefined;
  bidChange?: string | undefined;
  ask?: string | undefined;
  askSize?: string | undefined;
  askChange?: string | undefined;
}

function quoted(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // A price of zero is KIS saying "nothing here", not a resting order at zero.
  return trimmed === '' || Number(trimmed) === 0 ? undefined : trimmed;
}

function sized(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * The ten-deep ladder KIS returns as flat `pbid1`…`dask10` keys.
 *
 * Outside session hours every rung comes back as a literal `0.0000` rather
 * than being left out, and ten rows of zero read as a real book priced at
 * zero. An unquoted rung is dropped instead, so an empty list means exactly
 * what it says.
 */
function ladder(source: unknown): BookLevel[] {
  if (typeof source !== 'object' || source === null) return [];
  const row = source as Record<string, unknown>;

  const levels: BookLevel[] = [];
  for (let level = 1; level <= 10; level += 1) {
    const bid = quoted(row[`pbid${level}`]);
    const ask = quoted(row[`pask${level}`]);
    if (bid === undefined && ask === undefined) continue;
    levels.push({
      level,
      ...(bid === undefined ? {} : { bid, bidSize: sized(row[`vbid${level}`]), bidChange: sized(row[`dbid${level}`]) }),
      ...(ask === undefined ? {} : { ask, askSize: sized(row[`vask${level}`]), askChange: sized(row[`dask${level}`]) }),
    });
  }
  return levels;
}

export function registerOrderBookTools(server: McpServer, client: KisClient): void {
  server.registerTool(
    'overseas_orderbook',
    {
      title: 'Overseas order book',
      description:
        'The bid and ask ladder for one overseas-listed stock: up to ten levels a side with price, resting size and change, plus the session summary and total size on each side. Levels come back only while the venue is quoting, so an empty `levels` outside trading hours is the real answer rather than a failure.',
      inputSchema: z.object({ exchange: quoteExchange, symbol }),
      annotations: READ_ONLY,
    },
    async ({ exchange, symbol: symb }) => {
      const body = await client.get(ENDPOINTS.askingPrice, { AUTH: '', EXCD: exchange, SYMB: symb });
      const levels = ladder(body['output2']);
      const data: Record<string, unknown> = {
        ...rename(body['output1'], BOOK_FIELDS),
        levels,
        indicative: rename(body['output3'], BOOK_INDICATIVE_FIELDS),
      };

      const best = levels[0];
      const side = (price: string | undefined, size: string | undefined): string =>
        price === undefined ? '—' : size === undefined ? price : `${price} × ${size}`;
      const book =
        best === undefined
          ? 'no resting quotes (venue closed, or none at this depth)'
          : `bid ${side(best.bid, best.bidSize)} / ask ${side(best.ask, best.askSize)}, ${levels.length} level${levels.length === 1 ? '' : 's'}`;

      return result(`${symb} on ${exchange}: ${book}; last ${String(data['last'] ?? '?')}`, data);
    },
  );
}

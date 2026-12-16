import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { result } from '../../shared/tools.js';
import { ENDPOINTS, type KisClient } from './client.js';
import { barPeriod, quoteExchange, symbol, yyyymmdd, READ_ONLY } from './schema.js';
import { withDirection, rename, asRows } from './response.js';
import { dailyPrice } from './daily.js';

/**
 * KIS field names, in the order its documentation lists them.
 *
 * Values stay exactly as KIS sends them — strings. Coercing would quietly
 * mangle the fields that only look numeric (dates like `20260919`, codes with
 * leading zeros), and `decimals` already says how many places the venue
 * quotes to.
 */
export const PRICE_FIELDS = {
  rsym: 'realtimeSymbol',
  zdiv: 'decimals',
  base: 'previousClose',
  pvol: 'previousVolume',
  last: 'last',
  sign: 'changeSign',
  diff: 'change',
  rate: 'changePercent',
  tvol: 'volume',
  tamt: 'turnover',
  ordy: 'orderable',
} as const;

const DETAIL_FIELDS = {
  rsym: 'realtimeSymbol',
  curr: 'currency',
  zdiv: 'decimals',
  last: 'last',
  base: 'previousClose',
  open: 'open',
  high: 'high',
  low: 'low',
  tvol: 'volume',
  tamt: 'turnover',
  pvol: 'previousVolume',
  pamt: 'previousTurnover',
  uplp: 'upperLimit',
  dnlp: 'lowerLimit',
  h52p: 'high52w',
  h52d: 'high52wDate',
  l52p: 'low52w',
  l52d: 'low52wDate',
  perx: 'per',
  pbrx: 'pbr',
  epsx: 'eps',
  bpsx: 'bps',
  shar: 'sharesOutstanding',
  mcap: 'capital',
  tomv: 'marketCap',
  vnit: 'tradingUnit',
  // The rest of what price-detail carries, confirmed against the live API
  // rather than the published field list — a call with the wrong `EXCD`
  // answers 200 with every one of these blank, which is how they look like
  // fields that are never sent. Asked on the venue the ticker actually
  // trades on, `etyp_nm` reads "ETF", `e_ordyn` "매매 가능", and the won
  // conversion is the quote times `t_rate`.
  etyp_nm: 'etpType',
  e_ordyn: 'tradable',
  e_hogau: 'tickSize',
  e_parp: 'parValue',
  // Empty on all four ETFs measured. Kept because an individual stock is the
  // case it would be populated for, and an absent key costs nothing.
  e_icod: 'sector',
  t_rate: 'fxRate',
  p_rate: 'previousFxRate',
  t_xprc: 'lastInWon',
  t_xdif: 'changeInWon',
  t_xrat: 'changePercentInWon',
  t_xsgn: 'changeSignInWon',
  p_xprc: 'previousCloseInWon',
  p_xdif: 'previousChangeInWon',
  p_xrat: 'previousChangePercentInWon',
  p_xsng: 'previousChangeSignInWon',
} as const;

/**
 * `nrec` is how many rows came back, not a price — the published sample labels
 * it 전일종가, but it reads 100 on every call while exactly 100 bars arrive.
 * Mapping it as a close would hand a caller `previousClose: 100` for a stock
 * trading at 336.
 */
const DAILY_HEAD_FIELDS = { rsym: 'realtimeSymbol', zdiv: 'decimals', nrec: 'recordCount' } as const;

const DAILY_ROW_FIELDS = {
  xymd: 'date',
  clos: 'close',
  sign: 'changeSign',
  diff: 'change',
  rate: 'changePercent',
  open: 'open',
  high: 'high',
  low: 'low',
  tvol: 'volume',
  tamt: 'turnover',
  pbid: 'bid',
  vbid: 'bidSize',
  pask: 'ask',
  vask: 'askSize',
} as const;

export function registerQuotationTools(server: McpServer, client: KisClient): void {
  server.registerTool(
    'overseas_quote',
    {
      title: 'Overseas quote',
      description:
        'Current traded price for one overseas-listed stock. Values come back as strings exactly as KIS sends them; `decimals` says how many decimal places the venue quotes to. Quotes are delayed unless the account is subscribed to real-time data.',
      inputSchema: z.object({ exchange: quoteExchange, symbol }),
      annotations: READ_ONLY,
    },
    async ({ exchange, symbol: symb }) => {
      const body = await client.get(ENDPOINTS.price, { AUTH: '', EXCD: exchange, SYMB: symb });
      const data = withDirection(rename(body['output'], PRICE_FIELDS));
      return result(
        `${symb} on ${exchange}: last ${String(data['last'] ?? '?')} (${String(data['changePercent'] ?? '?')}%)`,
        data,
      );
    },
  );

  server.registerTool(
    'overseas_quote_detail',
    {
      title: 'Overseas quote detail',
      description:
        'Fuller snapshot for one overseas-listed stock: open/high/low, 52-week range, PER/PBR/EPS/BPS, market cap, currency and trading unit.',
      inputSchema: z.object({ exchange: quoteExchange, symbol }),
      annotations: READ_ONLY,
    },
    async ({ exchange, symbol: symb }) => {
      const body = await client.get(ENDPOINTS.priceDetail, { AUTH: '', EXCD: exchange, SYMB: symb });
      const data = rename(body['output'], DETAIL_FIELDS);
      return result(
        `${symb} on ${exchange}: last ${String(data['last'] ?? '?')} ${String(data['currency'] ?? '')}, 52w ${String(data['low52w'] ?? '?')}–${String(data['high52w'] ?? '?')}`,
        data,
      );
    },
  );

  server.registerTool(
    'overseas_daily_prices',
    {
      title: 'Overseas daily prices',
      description:
        'Daily, weekly or monthly bars for one overseas-listed stock, newest first, ending at `endDate` (most recent session when omitted). KIS caps a call at 100 bars, so a longer history needs several calls walking `endDate` backwards.',
      inputSchema: z.object({
        exchange: quoteExchange,
        symbol,
        period: barPeriod,
        endDate: yyyymmdd.optional().describe('Last session to include, YYYYMMDD. Defaults to the most recent one.'),
        adjusted: z.boolean().default(true).describe('Adjust prices for splits and the like'),
      }),
      annotations: READ_ONLY,
    },
    async ({ exchange, symbol: symb, period, endDate, adjusted }) => {
      const body = await dailyPrice(client, exchange, symb, period, endDate ?? '', adjusted);
      const data = {
        ...rename(body['output1'], DAILY_HEAD_FIELDS),
        bars: asRows(body['output2'], DAILY_ROW_FIELDS).map(withDirection),
      };
      return result(`${symb} on ${exchange}: ${data.bars.length} ${period} bars`, data);
    },
  );
}

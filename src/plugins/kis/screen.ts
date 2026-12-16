import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ENDPOINTS as E, type KisClient, type Endpoint } from './client.js';
import { reader, venue, symbols, quote } from './us.js';
import { asRows } from './response.js';

const ranks = {
  gainers: E.updownRate,
  losers: E.updownRate,
  volume: E.tradeVol,
  value: E.tradePbmn,
  turnover: E.tradeTurnover,
  growth: E.tradeGrowth,
  capitalization: E.marketCap,
  strength: E.volumePower,
  surge: E.volumeSurge,
  rise: E.priceFluct,
  fall: E.priceFluct,
  high: E.newHighlow,
  low: E.newHighlow,
} satisfies Record<string, Endpoint>;

export async function headlines(client: KisClient, list: string[] = [], breaking = false) {
  const rows = new Map<string, Record<string, unknown>>();
  for (const symbol of new Set(list.length ? list : [''])) {
    const body = breaking
      ? await client.get(E.brknewsTitle, {
          FID_NEWS_OFER_ENTP_CODE: '0',
          FID_COND_SCR_DIV_CODE: '11801',
          FID_COND_MRKT_CLS_CODE: '',
          FID_INPUT_ISCD: symbol,
          FID_TITL_CNTT: '',
          FID_INPUT_DATE_1: '',
          FID_INPUT_HOUR_1: '',
          FID_RANK_SORT_CLS_CODE: '',
          FID_INPUT_SRNO: '',
        })
      : await client.get(E.newsTitle, {
          INFO_GB: '',
          CLASS_CD: '',
          NATION_CD: 'US',
          EXCHANGE_CD: symbol ? (await quote(client, symbol)).exchange : '',
          SYMB: symbol,
          DATA_DT: '',
          DATA_TM: '',
          CTS: '',
        });
    for (const row of asRows(body[breaking ? 'output' : 'outblock1'], {
      symb: 'symbol',
      hts_pbnt_titl_cntt: 'title',
    })) {
      const title = String(row['title'] ?? '').trim();
      if (title) rows.set(title, row);
    }
  }
  return [...rows.values()];
}

export function registerScreen(server: McpServer, client: KisClient) {
  const add = reader(server);
  const common = { exchange: venue.default('NAS'), key: z.string().max(120).default('') };
  add(
    'us_rankings',
    'Exchange rankings. Day code 0=today. Minute code 0=1m, 3=5m, 7=30m for movers.',
    {
      ...common,
      metric: z.enum(Object.keys(ranks) as [keyof typeof ranks]),
      windowCode: z.int().min(0).max(9).default(0),
    },
    async (a) => {
      const e = ranks[a.metric];
      const p: Record<string, string> = { EXCD: a.exchange, AUTH: '', VOL_RANG: '0', KEYB: a.key };
      if (e === E.marketCap) p['CURR_GB'] = '0';
      if (e !== E.marketCap)
        p[e === E.newHighlow || e === E.priceFluct || e === E.volumeSurge ? 'MINX' : 'NDAY'] = String(
          a.windowCode,
        );
      if (e === E.newHighlow || e === E.priceFluct || e === E.updownRate)
        p['GUBN'] = ['rise', 'high', 'gainers'].includes(a.metric) ? '1' : '0';
      if (e === E.newHighlow) Object.assign(p, { GUBN2: '1', NDAY: '0' });
      if (e === E.tradeVol || e === E.tradePbmn) Object.assign(p, { PRC1: '', PRC2: '' });
      return client.get(e, p);
    },
  );
  add(
    'us_news',
    'Recent KIS headlines deduplicated by title. Optional ticker filter.',
    {
      symbols: symbols.optional(),
      breaking: z.boolean().default(false),
      limit: z.int().min(1).max(100).default(30),
    },
    async (a) => ({ rows: (await headlines(client, a.symbols, a.breaking)).slice(0, a.limit) }),
  );
  add(
    'us_industries',
    'Industry codes, or stocks in an industry',
    { ...common, code: z.string().max(12).optional() },
    (a) =>
      a.code
        ? client.get(E.industryTheme, { EXCD: a.exchange, AUTH: '', ICOD: a.code, VOL_RANG: '0', KEYB: a.key })
        : client.get(E.industryPrice, { EXCD: a.exchange, AUTH: '' }),
  );
  const bounds = z
    .tuple([z.number(), z.number()])
    .refine(([low, high]) => low <= high)
    .optional();
  add(
    'us_screen',
    'Screen by inclusive [minimum,maximum] pairs for price, change %, volume, PER or EPS',
    { ...common, price: bounds, change: bounds, volume: bounds, per: bounds, eps: bounds },
    (a) => {
      const p: Record<string, string> = { EXCD: a.exchange, AUTH: '', KEYB: a.key };
      for (const [key, v] of Object.entries({
        PRICECUR: a.price,
        RATE: a.change,
        VOLUME: a.volume,
        PER: a.per,
        EPS: a.eps,
        VALX: undefined,
        SHAR: undefined,
        AMT: undefined,
      })) {
        p['CO_YN_' + key] = v ? '1' : '';
        p['CO_ST_' + key] = String(v?.[0] ?? '');
        p['CO_EN_' + key] = String(v?.[1] ?? '');
      }
      return client.get(E.inquireSearch, p);
    },
  );
}

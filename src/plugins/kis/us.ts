import { equityDay } from './calendar.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { result } from '../../shared/tools.js';
import { READ_ONLY, yyyymmdd } from './schema.js';
import { ENDPOINTS as E, type KisClient } from './client.js';
import { US_EXCHANGES } from './history.js';
import { INDICES } from './market.js';
import { PRICE_FIELDS } from './quotation.js';
import { rename, withDirection, collect, lastObject, asRows } from './response.js';
import { accountParams, type KisAccount } from './account.js';
import { today, daysAgo } from './dates.js';

export const ticker = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9.-]{0,14}$/);
export const venue = z.enum(US_EXCHANGES);
export const watchlist = z.array(ticker).max(20);
export const symbols = watchlist.min(1);
const product = { NAS: '512', NYS: '513', AMS: '529' };
const market = { NAS: 'NASD', NYS: 'NYSE', AMS: 'AMEX' };
const item = { symbol: ticker, exchange: venue.optional() };
const range = { startDate: yyyymmdd.optional(), endDate: yyyymmdd.optional() };

export function reader(server: McpServer) {
  return function add<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (input: z.output<z.ZodObject<S>>) => Promise<Record<string, unknown>>,
    write = false,
  ) {
    const inputSchema = z.object(shape);
    server.registerTool(
      name,
      {
        title: name.replaceAll('_', ' '),
        description,
        inputSchema,
        annotations: write ? { readOnlyHint: false, destructiveHint: true, openWorldHint: false } : READ_ONLY,
      },
      async (args) => result(name, await run(inputSchema.parse(args))),
    );
  };
}

export function marketClock(at = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const time = parts['hour']! + parts['minute']!;
  const weekday = parts['weekday']!;
  const date = parts['year']! + parts['month']! + parts['day']!;
  const day = equityDay(date);
  const session =
    !day.close || time < '0400' || time >= (day.close === '1300' ? '1700' : '2000')
      ? 'closed'
      : time < '0930'
        ? 'pre'
        : time < day.close
          ? 'regular'
          : 'after';
  return {
    date,
    time,
    weekday,
    session,
    timezone: 'America/New_York',
    ...day,
  };
}

export async function quote(client: KisClient, symbol: string, exchange?: z.infer<typeof venue>) {
  for (const EXCD of exchange ? [exchange] : US_EXCHANGES) {
    const body = await client.get(E.price, { AUTH: '', EXCD, SYMB: symbol });
    const row = withDirection(rename(body['output'], PRICE_FIELDS));
    if (Number(row['last']) > 0) return { symbol, exchange: EXCD, ...row };
  }
  throw new Error('No US quote for ' + symbol);
}
export async function quotes(client: KisClient, list: string[]) {
  const rows = [];
  for (const symbol of new Set(list)) {
    try {
      rows.push(await quote(client, symbol));
    } catch {
      rows.push({ symbol, unavailable: true });
    }
  }
  return { rows, receivedAt: new Date().toISOString(), clock: marketClock(), delay: 'unknown' };
}

export async function transactions(client: KisClient, account: KisAccount, from: string, to: string) {
  const pages = await client.getAll(E.inquirePeriodTrans, {
    ...accountParams(account),
    ERLM_STRT_DT: from,
    ERLM_END_DT: to,
    OVRS_EXCG_CD: '',
    PDNO: '',
    SLL_BUY_DVSN_CD: '00',
    LOAN_DVSN_CD: '',
  });
  return {
    from,
    to,
    rows: collect(pages, 'output1', {
      trad_dt: 'date',
      sttl_dt: 'settlement',
      pdno: 'symbol',
      sll_buy_dvsn_cd: 'side',
      ccld_qty: 'quantity',
      tr_frcr_amt2: 'amount',
      crcy_cd: 'currency',
      erlm_exrt: 'fxRate',
    }),
    totals: lastObject(pages, 'output2', {}),
    pageLimitReached: pages.length >= 20,
  };
}

export function registerUS(server: McpServer, client: KisClient, account?: KisAccount) {
  const add = reader(server);
  async function resolve({ symbol, exchange }: z.output<z.ZodObject<typeof item>>) {
    return exchange ?? (await quote(client, symbol)).exchange;
  }
  add('us_quotes', 'Compare up to 20 US quotes. Resolves venues and reports missing prices.', { symbols }, (a) =>
    quotes(client, a.symbols),
  );
  add('us_instrument', 'US instrument and listing details', item, async (a) =>
    rename(
      (await client.get(E.searchInfo, { PRDT_TYPE_CD: product[await resolve(a)], PDNO: a.symbol }))['output'],
      {},
    ),
  );
  add(
    'us_intraday',
    'US stock minute bars or trade tape. Pass a continuation key for older data.',
    {
      ...item,
      minutes: z.int().min(1).max(60).default(1),
      tape: z.boolean().default(false),
      key: z.string().max(80).default(''),
    },
    async (a) => {
      const base = { EXCD: await resolve(a), SYMB: a.symbol, AUTH: '', KEYB: a.key };
      const body = a.tape
        ? await client.get(E.quotInquireCcnl, { ...base, TDAY: '1' })
        : await client.get(E.inquireTimeItemchartprice, {
            ...base,
            NMIN: String(a.minutes),
            PINC: '1',
            NEXT: a.key ? '1' : '',
            NREC: '120',
            FILL: '',
          });
      return { ...body, receivedAt: new Date().toISOString(), clock: marketClock(), delay: 'unknown' };
    },
  );
  add(
    'us_index_minutes',
    'US index intraday data',
    { index: z.enum(Object.keys(INDICES) as [string, ...string[]]), extended: z.boolean().default(false) },
    (a) =>
      client.get(E.inquireTimeIndexchartprice, {
        FID_COND_MRKT_DIV_CODE: 'N',
        FID_INPUT_ISCD: a.index,
        FID_HOUR_CLS_CODE: a.extended ? '1' : '0',
        FID_PW_DATA_INCU_YN: 'Y',
      }),
  );
  add('us_settlement_dates', 'US settlement dates for a trade date', { date: yyyymmdd.optional() }, async (a) => ({
    rows: collect(await client.getAll(E.countriesHoliday, { TRAD_DT: a.date ?? today() }), 'output', {}).filter(
      (r) => Object.values(product).includes(String(r['prdt_type_cd'])) || r['natn_eng_abrv_cd'] === 'US',
    ),
  }));
  if (!account) return;
  const identity = accountParams(account);
  add(
    'us_buying_power',
    'Read available amount and quantity at a hypothetical USD price',
    { ...item, price: z.number().positive() },
    async (a) =>
      rename(
        (
          await client.get(E.inquirePsamount, {
            ...identity,
            OVRS_EXCG_CD: market[await resolve(a)],
            ITEM_CD: a.symbol,
            OVRS_ORD_UNPR: String(a.price),
          })
        )['output'],
        { ovrs_ord_psbl_amt: 'available', ovrs_max_ord_psbl_qty: 'maxQuantity' },
      ),
  );
  add(
    'us_order_status',
    'List outstanding or reserved orders on a US exchange',
    { ...range, exchange: venue.default('NAS'), kind: z.enum(['open', 'reserved']).default('open') },
    async (a) => {
      const base = { ...identity, OVRS_EXCG_CD: market[a.exchange] };
      const pages =
        a.kind === 'open'
          ? await client.getAll(E.inquireNccs, { ...base, SORT_SQN: 'DS' })
          : await client.getAll(E.orderResvList, {
              ...base,
              INQR_STRT_DT: a.startDate ?? daysAgo(6),
              INQR_END_DT: a.endDate ?? today(),
              INQR_DVSN_CD: '00',
              PRDT_TYPE_CD: '',
            });
      return { rows: collect(pages, 'output', { pdno: 'symbol' }), pageLimitReached: pages.length >= 20 };
    },
  );
  add(
    'overseas_settled_balance',
    'Settlement basis positions and totals',
    { date: yyyymmdd.optional() },
    async (a) => {
      const body = await client.get(E.inquirePaymtStdrBalance, {
        ...identity,
        BASS_DT: a.date ?? today(),
        WCRC_FRCR_DVSN_CD: '02',
        INQR_DVSN_CD: '00',
      });
      return {
        positions: asRows(body['output1'], { pdno: 'symbol' }),
        currencies: asRows(body['output2'], {}),
        totals: lastObject([body], 'output3', {}),
      };
    },
  );
  add('overseas_transactions', 'Daily trade ledger, not deposits or withdrawals', range, (a) =>
    transactions(client, account, a.startDate ?? daysAgo(28), a.endDate ?? today()),
  );
}

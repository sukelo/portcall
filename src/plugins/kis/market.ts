import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { result } from '../../shared/tools.js';
import { ENDPOINTS, type KisClient } from './client.js';
import { today, daysAgo } from './dates.js';
import { yyyymmdd, READ_ONLY } from './schema.js';
import { withDirection, rename, asRows } from './response.js';

/**
 * Currency pairs KIS quotes, with the direction each one is quoted in.
 *
 * The direction is not uniform and getting it wrong inverts every conversion:
 * most pairs are "how much of this currency buys one dollar", but EUR, GBP
 * and AUD follow the market convention of quoting dollars per unit. Both the
 * code list and the directions here were read off the live API.
 */
const CURRENCIES = {
  KRW: { label: '원/달러', perUsd: true },
  JPY: { label: '엔/달러', perUsd: true },
  HKD: { label: '홍콩달러/달러', perUsd: true },
  CNY: { label: '위안/달러', perUsd: true },
  VND: { label: '동/달러', perUsd: true },
  CAD: { label: '캐나다달러/달러', perUsd: true },
  CHF: { label: '프랑/달러', perUsd: true },
  SGD: { label: '싱가포르달러/달러', perUsd: true },
  TWD: { label: '대만달러/달러', perUsd: true },
  IDR: { label: '루피아/달러', perUsd: true },
  THB: { label: '바트/달러', perUsd: true },
  EUR: { label: '달러/유로', perUsd: false },
  GBP: { label: '달러/파운드', perUsd: false },
  AUD: { label: '달러/호주달러', perUsd: false },
} as const;

/** Overseas indices this endpoint serves. The leading dot is not a pattern — it is only on the Dow. */
export const INDICES = {
  '.DJI': '다우존스 산업평균',
  COMP: '나스닥 종합',
  NDX: '나스닥 100',
  SPX: 'S&P 500',
} as const;

const FX_HEAD_FIELDS = {
  hts_kor_isnm: 'name',
  stck_shrn_iscd: 'code',
  ovrs_nmix_prpr: 'last',
  ovrs_nmix_prdy_clpr: 'previousClose',
  ovrs_nmix_prdy_vrss: 'change',
  prdy_vrss_sign: 'changeSign',
  prdy_ctrt: 'changePercent',
  ovrs_prod_oprc: 'open',
  ovrs_prod_hgpr: 'high',
  ovrs_prod_lwpr: 'low',
  acml_vol: 'volume',
} as const;

const FX_ROW_FIELDS = {
  stck_bsop_date: 'date',
  ovrs_nmix_prpr: 'close',
  ovrs_nmix_oprc: 'open',
  ovrs_nmix_hgpr: 'high',
  ovrs_nmix_lwpr: 'low',
  acml_vol: 'volume',
  mod_yn: 'modified',
} as const;

/**
 * Rows the chart endpoint returns in one call.
 *
 * Measured rather than documented: a request spanning nearly three years of
 * daily bars comes back with exactly 100, and a five-week one with 34.
 */
const CHART_PAGE_ROWS = 100;

/** The span a series of dated bars actually covers, against the span asked for. */
interface Coverage {
  covered?: { from: string; to: string };
  truncated: boolean;
}

/**
 * Work out whether KIS gave back the range that was requested.
 *
 * The chart endpoint caps a call at 100 rows and says nothing about having
 * done so — a request for 2024-01-01 to 2026-09-20 comes back as the hundred
 * most recent sessions, carrying the dates that were asked for. A reader then
 * concludes the series begins in April 2026. There is no continuation cursor
 * on this endpoint, so the honest move is to report what arrived and say how
 * to ask for the rest.
 */
function coverage(bars: readonly Record<string, unknown>[], from: string): Coverage {
  const dates = bars.map((bar) => bar['date']).filter((date): date is string => typeof date === 'string' && date !== '');
  if (dates.length === 0) return { truncated: false };

  const sorted = [...dates].sort();
  const covered = { from: sorted[0]!, to: sorted.at(-1)! };

  // A short series is KIS having nothing more, not KIS holding back. Only a
  // full page that stops short of the requested start was actually capped.
  // Comparing dates alone would flag nearly every call, because the first day
  // of a range is rarely a trading day — a range from a Saturday starts on the
  // Monday whether or not anything was cut.
  return { covered, truncated: bars.length >= CHART_PAGE_ROWS && covered.from > from };
}

/** The sentence appended to a summary when the range came back short. */
function shortfall(from: string, to: string, span: Coverage): string {
  if (!span.truncated || span.covered === undefined) return '';
  return ` — KIS capped this at ${span.covered.from}–${span.covered.to}; ${from}–${to} was asked for. Walk endDate backwards for the rest.`;
}

const range = {
  period: z.enum(['day', 'week', 'month', 'year']).default('day').describe('Bar size'),
  startDate: yyyymmdd.optional().describe('First date, YYYYMMDD. Defaults to 30 days ago.'),
  endDate: yyyymmdd.optional().describe('Last date, YYYYMMDD. Defaults to today.'),
};

export async function chart(
  client: KisClient,
  market: 'N' | 'X',
  code: string,
  period: z.infer<typeof range.period>,
  startDate?: string,
  endDate?: string,
) {
  const from = startDate ?? daysAgo(30);
  const to = endDate ?? today();
  const body = await client.get(ENDPOINTS.fxRate, {
    FID_COND_MRKT_DIV_CODE: market,
    FID_INPUT_ISCD: code,
    FID_INPUT_DATE_1: from,
    FID_INPUT_DATE_2: to,
    FID_PERIOD_DIV_CODE: { day: 'D', week: 'W', month: 'M', year: 'Y' }[period],
  });
  // KIS pads the series with blank entries; a row without a date is padding.
  const bars = asRows(body['output2'], FX_ROW_FIELDS).filter((row) => row['date'] !== undefined && row['date'] !== '');
  const head = withDirection(rename(body['output1'], FX_HEAD_FIELDS));
  const span = coverage(bars, from);
  return { from, to, bars, head, span };
}

export function registerMarketTools(server: McpServer, client: KisClient): void {
  server.registerTool(
    'overseas_index',
    {
      title: 'Overseas index',
      description:
        'Daily, weekly, monthly or yearly history for a major overseas index, defaulting to the last 30 days. KIS caps a call at 100 bars, so a longer range comes back short — `covered` says which dates actually arrived and `truncated` flags it. Only these four indices are served by this endpoint; individual constituents come from `overseas_daily_prices` instead.',
      inputSchema: z.object({
        index: z
          .enum(Object.keys(INDICES) as [string, ...string[]])
          .default('SPX')
          .describe(
            `Index: ${Object.entries(INDICES)
              .map(([code, label]) => `${code} (${label})`)
              .join(', ')}`,
          ),
        ...range,
      }),
      annotations: READ_ONLY,
    },
    async ({ index, period, startDate, endDate }) => {
      const { from, to, bars, head, span } = await chart(client, 'N', index, period, startDate, endDate);
      const label = INDICES[index as keyof typeof INDICES];
      const data: Record<string, unknown> = { index, label, from, to, ...span, ...head, bars };
      return result(
        `${label}: ${String(head['last'] ?? '?')}, ${bars.length} ${period} bars${shortfall(from, to, span)}`,
        data,
      );
    },
  );

  server.registerTool(
    'fx_rate',
    {
      title: 'Exchange rate',
      description:
        'Daily, weekly, monthly or yearly exchange rate history for one currency against the US dollar, defaulting to the last 30 days. KIS caps a call at 100 bars, so a longer range comes back short — `covered` says which dates actually arrived and `truncated` flags it. `quotedAs` says which way round the pair is read: most are units of the currency per dollar, but EUR, GBP and AUD are dollars per unit. Rates are KIS\u0027s published quotes, not the rate any particular transaction settled at — for that, the FX rate on a realised trade is in `overseas_realized_pnl`.',
      inputSchema: z.object({
        currency: z
          .enum(Object.keys(CURRENCIES) as [string, ...string[]])
          .default('KRW')
          .describe(
            `Currency: ${Object.entries(CURRENCIES)
              .map(([code, { label }]) => `${code} (${label})`)
              .join(', ')}`,
          ),
        ...range,
      }),
      annotations: READ_ONLY,
    },
    async ({ currency, period, startDate, endDate }) => {
      const { from, to, bars, head, span } = await chart(client, 'X', 'FX@' + currency, period, startDate, endDate);
      const pair = CURRENCIES[currency as keyof typeof CURRENCIES];
      const quotedAs = pair.perUsd ? `${currency} per USD` : `USD per ${currency}`;
      const data: Record<string, unknown> = { currency, quotedAs, from, to, ...span, ...head, bars };
      return result(
        `${currency}: ${String(head['last'] ?? '?')} (${quotedAs}), ${bars.length} ${period} bars${shortfall(from, to, span)}`,
        data,
      );
    },
  );
}

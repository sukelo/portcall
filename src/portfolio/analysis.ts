import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Bar, HistoryStore } from '../plugins/kis/history.js';
import { reader, ticker, symbols } from '../plugins/kis/us.js';
import { yyyymmdd } from '../plugins/kis/schema.js';
import { daysAgo } from '../plugins/kis/dates.js';

const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
const mean = (v: number[]) => sum(v) / v.length;
function sd(v: number[]) {
  const avg = mean(v);
  return Math.sqrt(mean(v.map((x) => (x - avg) ** 2)));
}
function ema(v: number[], n: number, alpha = 2 / (n + 1)) {
  const out = [mean(v.slice(0, n))];
  for (let i = n; i < v.length; i++) out.push(out.at(-1)! + alpha * (v[i]! - out.at(-1)!));
  return out;
}
export function drawdown(values: number[]) {
  let peak = 0,
    worst = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    if (peak > 0) worst = Math.min(worst, v / peak - 1);
  }
  return { maxDrawdownPct: 100 * worst, fromPeakPct: peak ? 100 * (values.at(-1)! / peak - 1) : null };
}
function returns(v: number[]) {
  return v.slice(1).map((x, i) => x / v[i]! - 1);
}
function valid(b: Bar) {
  return Number(b[4]) > 0 && Number.isFinite(Number(b[4]));
}
export function indicators(bars: Bar[]) {
  if (bars.length < 35 || !bars.every(valid)) throw Error('Need 35 valid daily closes');
  const c = bars.map((b) => +b[4]),
    last = c.at(-1)!;
  const delta = c.slice(1).map((x, i) => x - c[i]!);
  const gain = ema(
    delta.map((x) => Math.max(0, x)),
    14,
    1 / 14,
  ).at(-1)!;
  const loss = ema(
    delta.map((x) => Math.max(0, -x)),
    14,
    1 / 14,
  ).at(-1)!;
  const fast = ema(c, 12).slice(14);
  const macd = ema(c, 26).map((x, i) => fast[i]! - x);
  const mid = mean(c.slice(-20)),
    width = 2 * sd(c.slice(-20));
  const tr = bars.slice(1).map((b, i) => Math.max(+b[2], c[i]!) - Math.min(+b[3], c[i]!));
  const sma = (n: number, skip = 0) => mean(c.slice(-n - skip, c.length - skip));
  const spread = (skip: number) => sma(50, skip) - sma(200, skip);
  const year = bars.slice(-252);
  return {
    date: bars.at(-1)![0],
    last,
    sessions: c.length,
    sma20: mid,
    ema20: ema(c, 20).at(-1),
    sma50: c.length >= 50 ? sma(50) : null,
    sma200: c.length >= 200 ? sma(200) : null,
    cross:
      c.length < 201
        ? null
        : spread(1) <= 0 && spread(0) > 0
          ? 'golden'
          : spread(1) >= 0 && spread(0) < 0
            ? 'death'
            : 'none',
    rsi14: gain + loss === 0 ? 50 : (100 * gain) / (gain + loss),
    macd: macd.at(-1),
    signal: ema(macd, 9).at(-1),
    bollinger: [mid - width, mid, mid + width],
    atr14: ema(tr, 14, 1 / 14).at(-1),
    annualVolatilityPct: 100 * sd(returns(c)) * Math.sqrt(252),
    high252: Math.max(...year.map((b) => +b[2])),
    low252: Math.min(...year.map((b) => +b[3])),
    returnPct: 100 * (last / c[0]! - 1),
    ...drawdown(c),
  };
}

export const weights = z
  .record(ticker, z.number().positive().max(100))
  .refine(
    (w) => Object.keys(w).length <= 10 && Math.abs(sum(Object.values(w)) - 100) < 1e-6,
    'Use 1–10 tickers totaling 100%',
  );
export function aligned(series: Bar[][]) {
  const maps = series.map((bars) => new Map(bars.filter(valid).map((b) => [b[0], +b[4]])));
  const days = [...maps[0]!.keys()].filter((d) => maps.every((m) => m.has(d))).sort();
  if (days.length < 3) throw Error('Insufficient overlap');
  return days.map((date) => ({ date, prices: maps.map((m) => m.get(date)!) }));
}
function correlation(a: number[], b: number[]) {
  const x = mean(a),
    y = mean(b),
    den = sd(a) * sd(b);
  return den ? mean(a.map((v, i) => (v - x) * (b[i]! - y))) / den : null;
}
export function simulate(
  days: ReturnType<typeof aligned>,
  pct: number[],
  initial: number,
  monthly: number,
  rebalance: 'never' | 'month' | 'quarter' | 'year',
  feeBps: number,
) {
  let cashIn = 0,
    fees = 0,
    previous = 0,
    unit = 1;
  const units: number[] = [],
    qty = pct.map(() => 0);
  const start = days[0]!.date,
    end = days.at(-1)!.date;
  for (const [i, { date, prices }] of days.entries()) {
    const amounts = qty.map((q, j) => q * prices[j]!);
    const value = sum(amounts);
    if (previous > 0) unit *= value / previous;
    units.push(unit);
    const newMonth = i > 0 && date.slice(0, 6) !== days[i - 1]!.date.slice(0, 6);
    const deposit = i === 0 ? initial : newMonth ? monthly : 0;
    cashIn += deposit;
    const month = Number(date.slice(4, 6));
    const reset =
      newMonth &&
      (rebalance === 'month' ||
        (rebalance === 'quarter' && month % 3 === 1) ||
        (rebalance === 'year' && month === 1));
    const targets = pct.map((w, j) => (reset ? ((value + deposit) * w) / 100 : amounts[j]! + (deposit * w) / 100));
    const cost = (sum(targets.map((t, j) => Math.abs(t - amounts[j]!))) * feeBps) / 10000;
    fees += cost;
    previous = value + deposit - cost;
    if (deposit || reset)
      targets.forEach((t, j) => {
        qty[j] = (t * previous) / (value + deposit) / prices[j]!;
      });
    unit *= previous / (value + deposit);
    units[i] = unit;
  }
  const utc = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6));
  const years = (utc(end) - utc(start)) / 31557600000;
  return {
    start,
    end,
    sessions: days.length,
    contributed: cashIn,
    fees,
    finalUSD: previous,
    profitUSD: previous - cashIn,
    timeWeightedPct: (unit - 1) * 100,
    cagrPct: years >= 1 ? (unit ** (1 / years) - 1) * 100 : null,
    ...drawdown(units),
    basis:
      'USD adjusted closes, common sessions, fractional shares, monthly cash at first close. Fees estimated on turnover. No separate dividends, tax, slippage or FX.',
  };
}

export function registerAnalysis(server: McpServer, history: HistoryStore) {
  const add = reader(server);
  const range = { startDate: yyyymmdd.optional(), endDate: yyyymmdd.optional() };
  async function data(list: string[], a: { startDate?: string | undefined; endDate?: string | undefined }) {
    const series = [];
    for (const symbol of list)
      series.push(
        (await history.get({ symbol, startDate: a.startDate ?? daysAgo(730), endDate: a.endDate, adjusted: true }))
          .bars,
      );
    return series;
  }
  add(
    'us_indicators',
    'Momentum, trend, volatility and drawdown on adjusted daily bars',
    { symbol: ticker, ...range },
    async (a) => indicators((await data([a.symbol], a))[0]!),
  );
  add(
    'us_correlation',
    'Return correlations on common trading days',
    { symbols: symbols.min(2).max(10), ...range },
    async (a) => {
      const days = aligned(await data(a.symbols, a));
      const v = a.symbols.map((_, j) => returns(days.map((d) => d.prices[j]!)));
      return {
        symbols: a.symbols,
        start: days[0]!.date,
        end: days.at(-1)!.date,
        observations: days.length - 1,
        matrix: v.map((x) => v.map((y) => correlation(x, y))),
      };
    },
  );
  add(
    'us_backtest',
    'Simulate fixed percentage weights. Defaults to two years. No orders.',
    {
      weights,
      ...range,
      initial: z.number().positive().default(10000),
      monthly: z.number().nonnegative().default(0),
      rebalance: z.enum(['never', 'month', 'quarter', 'year']).default('never'),
      feeBps: z.number().min(0).max(100).default(0),
    },
    async (a) =>
      simulate(
        aligned(await data(Object.keys(a.weights), a)),
        Object.values(a.weights),
        a.initial,
        a.monthly,
        a.rebalance,
        a.feeBps,
      ),
  );
}

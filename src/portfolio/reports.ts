import { z } from 'zod';
import type { KisClient } from '../plugins/kis/client.js';
import { marketClock, ticker, quote } from '../plugins/kis/us.js';
import { realized, type KisAccount } from '../plugins/kis/account.js';
import { chart } from '../plugins/kis/market.js';
import { headlines } from '../plugins/kis/screen.js';
import { daysBefore } from '../plugins/kis/dates.js';
import type { HistoryStore } from '../plugins/kis/history.js';
import type { Snapshot, Store } from './store.js';
import { allocation, income, performance, benchmark } from './performance.js';
import { indicators } from './analysis.js';

const labels = { open: '장 시작 전', close: '장 마감 후', week: '주간', month: '월간' };
export const kind = z.enum(['open', 'close', 'week', 'month']);
const time = z.string().regex(/^(?:[01]\d|2[0-3])[0-5]\d$/);
const times = z.object({ open: time, close: time, week: time, month: time });
export const settings = z.object({
  paused: z.boolean().default(false),
  times: times.default({ open: '0900', close: '1630', week: '1700', month: '1800' }),
  reports: z.array(kind).default([]),
  sections: z
    .array(z.enum(['balance', 'positions', 'indices', 'news', 'dividends', 'realized']))
    .default(['balance', 'positions', 'realized', 'indices', 'news']),
  indices: z
    .array(z.enum(['SPX', 'COMP', 'NDX', '.DJI']))
    .max(4)
    .default(['SPX', 'NDX']),
  quiet: z.tuple([time, time]).optional(),
  intervalMinutes: z.int().min(1).max(120).default(5),
  rules: z
    .array(
      z.object({
        symbol: ticker,
        metric: z.enum([
          'price',
          'changePct',
          'volumeRatio',
          'drawdownPct',
          'rsi',
          'sma20GapPct',
          'weightGapPct',
          'exDividendDays',
        ]),
        op: z.enum(['gte', 'lte']),
        threshold: z.number(),
        cooldownMinutes: z.int().min(1).max(10080).default(1440),
      }),
    )
    .max(20)
    .default([]),
});
const shape = settings.shape;
// Partial on a defaulted Zod field still fills it, resetting unrelated preferences.
export const patch = z
  .object({
    paused: shape.paused.removeDefault(),
    times: times.partial(),
    reports: shape.reports.removeDefault(),
    sections: shape.sections.removeDefault(),
    indices: shape.indices.removeDefault(),
    quiet: shape.quiet.nullable(),
    intervalMinutes: shape.intervalMinutes.removeDefault(),
    rules: shape.rules.removeDefault(),
  })
  .partial();
export function mergeSettings(c: Settings, update: z.output<typeof patch>) {
  return settings.parse({
    ...c,
    ...update,
    quiet: update.quiet === null ? undefined : (update.quiet ?? c.quiet),
    times: { ...c.times, ...update.times },
  });
}
export type Settings = z.output<typeof settings>;
export function quiet(c: Settings, time: string) {
  if (c.paused) return true;
  if (!c.quiet) return false;
  const [a, b] = c.quiet;
  return a <= b ? time >= a && time < b : time >= a || time < b;
}
export function due(c: Settings, now: ReturnType<typeof marketClock>) {
  return [...new Set(c.reports)].filter((k) => {
    const t = c.times[k];
    const minutes = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(2));
    const gap = minutes(now.time) - minutes(t);
    return (
      gap >= 0 &&
      gap < 30 &&
      (k === 'month'
        ? daysBefore(now.date, -1).slice(0, 6) !== now.date.slice(0, 6)
        : k === 'week'
          ? now.weekday === 'Fri'
          : !['Sat', 'Sun'].includes(now.weekday))
    );
  });
}
const usd = (v: number) => v.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
export async function render(
  client: KisClient,
  store: Store,
  s: Snapshot,
  c: Settings,
  k: z.infer<typeof kind>,
  account: KisAccount,
) {
  const lines = ['맥사장 · ' + labels[k] + ' 리포트', s.date + ' 미국 동부 기준'];
  const periodStart = k === 'month' ? s.date.slice(0, 6) + '01' : k === 'week' ? daysBefore(s.date, 6) : s.date;
  const extended = k === 'week' || k === 'month';
  for (const section of new Set(c.sections)) {
    try {
      if (section === 'balance') {
        lines.push(
          '총자산 환산 ' + usd(s.usd) + ' · ' + s.krw.toLocaleString('ko-KR') + '원',
          '달러 예수금 ' + usd(s.cash),
        );
        const past = store.history('', daysBefore(s.date, 1));
        const baseline =
          k === 'month'
            ? past.filter((d) => d.date.slice(0, 6) < s.date.slice(0, 6)).at(-1)
            : k === 'week'
              ? past.filter((d) => d.date <= daysBefore(s.date, 7)).at(-1)
              : past.at(-1);
        if (baseline) lines.push(baseline.date + ' 대비 자산 증감 ' + usd(performance([baseline, s]).changeUSD!));
      }
      if (section === 'realized' && k !== 'open') {
        const pnl = await realized(client, account, periodStart, s.date, 'krw');
        const total = pnl.totals['realizedPnl'];
        if (total != null && String(total).trim() && Number.isFinite(Number(total)))
          lines.push(periodStart + '부터 해외주식 실현손익 ' + Number(total).toLocaleString('ko-KR') + '원');
      }
      if (section === 'positions') {
        lines.push('미국 보유 종목 · 평가손익');
        for (const p of s.positions.slice(0, 20))
          lines.push(p.symbol + '  ' + usd(p.value) + '  (' + usd(p.pnl) + ')');
        if (s.positions.length > 20) lines.push('외 ' + (s.positions.length - 20) + '종목');
      }
      if (section === 'indices')
        for (const index of c.indices) {
          if (extended) {
            const row = await benchmark(client, index, daysBefore(periodStart, 1), s.date);
            if (row.priceChangePct !== null)
              lines.push(index + ' 기간 등락률 ' + row.priceChangePct.toFixed(2) + '%');
            continue;
          }
          const { head } = await chart(client, 'N', index, 'day');
          if (head['last']) lines.push(index + '  ' + head['last'] + '  ' + head['changePercent'] + '%');
        }
      if (section === 'news') {
        const news = await headlines(client);
        for (const row of news.slice(0, 3)) lines.push('· ' + String(row['title']).slice(0, 150));
      }
      if (section === 'dividends') {
        const data = await income(client, s, s.date, daysBefore(s.date, -31));
        for (const h of data.estimates)
          for (const row of [...h.dividends, ...h.scheduled, ...h.unpriced])
            if (row['exDividendDate'] && String(row['exDividendDate']) >= s.date)
              lines.push(h.symbol + ' 배당락 예정 ' + row['exDividendDate']);
      }
    } catch {
      const name = {
        balance: '잔고',
        positions: '보유 종목',
        indices: '지수',
        news: '뉴스',
        dividends: '배당',
        realized: '실현손익',
      }[section];
      lines.push(name + ' 조회 불가');
    }
  }
  return lines.join('\n').slice(0, 4000);
}

export async function evaluate(
  client: KisClient,
  history: HistoryStore,
  s: Snapshot,
  targets: Record<string, number>,
  rules: Settings['rules'],
  live: (symbol: string) => number | undefined,
) {
  const matches = [];
  let unavailable = 0;
  for (const rule of rules) {
    const { symbol, metric, threshold, op } = rule;
    let value: number | undefined;
    try {
      if (metric === 'weightGapPct') {
        const row = allocation(s, targets).rows.find((r) => r.symbol === symbol);
        if (row && row.weight != null && row.target != null) value = row.weight - row.target;
      } else if (metric === 'exDividendDays') {
        const h = await income(
          client,
          { ...s, positions: s.positions.filter((p) => p.symbol === symbol) },
          s.date,
          daysBefore(s.date, -90),
        );
        const dates = h.estimates
          .flatMap((x) => [...x.dividends, ...x.scheduled, ...x.unpriced])
          .map((x) => String(x['exDividendDate']))
          .filter((d) => d >= s.date && !d.endsWith('00') && /^\d{8}$/.test(d))
          .sort();
        if (!dates.length) continue;
        const ms = (v: string) => Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6));
        value = (ms(dates[0]!) - ms(s.date)) / 86400000;
      } else if (metric === 'price' && live(symbol) !== undefined) value = live(symbol);
      else if (metric === 'changePct' || metric === 'volumeRatio' || metric === 'price') {
        const q: Record<string, unknown> = await quote(client, symbol);
        value =
          metric === 'price'
            ? Number(q['last'])
            : metric === 'changePct'
              ? 100 * (Number(q['last']) / Number(q['previousClose']) - 1)
              : Number(q['volume']) / Number(q['previousVolume']);
      } else {
        const d = indicators((await history.get({ symbol, startDate: daysBefore(s.date, 400) })).bars);
        value =
          metric === 'drawdownPct'
            ? (d.fromPeakPct ?? undefined)
            : metric === 'rsi'
              ? d.rsi14
              : 100 * (d.last / d.sma20 - 1);
      }
    } catch {
      unavailable++;
      continue;
    }
    if (value === undefined || !Number.isFinite(value)) {
      unavailable++;
      continue;
    }
    if (op === 'gte' ? value >= threshold : value <= threshold)
      matches.push({
        rule,
        value,
        text:
          '맥사장 · ' +
          symbol +
          ' ' +
          metric +
          ' ' +
          value.toFixed(2) +
          ' (' +
          (op === 'gte' ? '≥' : '≤') +
          ' ' +
          threshold +
          ')',
      });
  }
  return { matches, unavailable };
}

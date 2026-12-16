import { z } from 'zod';
import type { KisClient } from '../plugins/kis/client.js';
import { marketClock, ticker, quote } from '../plugins/kis/us.js';
import { realized, type KisAccount } from '../plugins/kis/account.js';
import { chart, INDICES } from '../plugins/kis/market.js';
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
const defaultTimes = { open: '0900', close: '1630', week: '1700', month: '1800' };
export const settings = z.object({
  paused: z.boolean().default(false),
  times: times.default(defaultTimes),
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
  if (!now.close) return [];
  const minutes = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(2));
  const shift = minutes(now.close) - minutes('1600');
  return [...new Set(c.reports)].filter((k) => {
    if ((k === 'week' && !now.weekEnd) || (k === 'month' && !now.monthEnd)) return false;
    const offset = k !== 'open' && c.times[k] === defaultTimes[k] ? shift : 0;
    const gap = minutes(now.time) - minutes(c.times[k]) - offset;
    return gap >= 0 && gap < 30;
  });
}
const amount = (value: number, signed = false) =>
  value.toLocaleString('en-US', { maximumFractionDigits: 2, signDisplay: signed ? 'exceptZero' : 'auto' });
const usd = (value: number, signed = false) =>
  value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    signDisplay: signed ? 'exceptZero' : 'auto',
  });
const dateLabel = (d: string) => d.slice(0, 4) + '.' + d.slice(4, 6) + '.' + d.slice(6);
const sectionNames = {
  balance: '내 계좌',
  positions: '미국 주식',
  indices: '주요 지수',
  news: '최신 뉴스',
  dividends: '배당락 일정',
  realized: '해외주식 실현손익',
};

function message(blocks: string[][]) {
  let text = '';
  for (const block of blocks) {
    for (const [i, line] of block.entries()) {
      const next = (text ? (i ? '\n' : '\n\n') : '') + line;
      if (text.length + next.length > 3950) return text + '\n… 나머지 항목 생략';
      text += next;
    }
  }
  return text;
}

export async function render(
  client: KisClient,
  store: Store,
  s: Snapshot,
  c: Settings,
  k: z.infer<typeof kind>,
  account: KisAccount,
) {
  const periodStart = k === 'month' ? s.date.slice(0, 6) + '01' : k === 'week' ? daysBefore(s.date, 6) : s.date;
  const extended = k === 'week' || k === 'month';
  const { time } = marketClock(new Date(s.at));
  const header = [
    '헤르메스 · ' + labels[k] + ' 리포트',
    dateLabel(s.date) + ' ' + time.slice(0, 2) + ':' + time.slice(2) + ' 뉴욕 기준',
  ];
  if (extended) header.push('집계 기간  ' + dateLabel(periodStart) + ' ~ ' + dateLabel(s.date));
  const blocks = [header];
  for (const section of new Set(c.sections)) {
    if (section === 'realized' && k === 'open') continue;
    const lines: string[] = [];
    try {
      if (section === 'balance') {
        lines.push('총자산  ' + usd(s.usd) + '  ·  ' + amount(s.krw) + '원');
        const baseline = store.history('', daysBefore(periodStart, 1)).at(-1);
        if (baseline)
          lines.push(dateLabel(baseline.date) + ' 대비 증감  ' + usd(performance([baseline, s]).changeUSD!, true));
        lines.push('달러 예수금  ' + usd(s.cash), '환산 기준  1달러당 ' + amount(s.fx) + '원');
      }
      if (section === 'realized') {
        const pnl = await realized(client, account, periodStart, s.date, 'krw');
        const total = pnl.totals['realizedPnl'];
        if (total != null && String(total).trim() && Number.isFinite(Number(total)))
          lines.push(amount(Number(total), true) + '원');
        else lines.push(pnl.disposals.length ? '합계 미제공' : '해당 기간 매도 내역 없음');
      }
      if (section === 'positions') {
        if (!s.positions.length) lines.push('보유 종목 없음');
        else {
          lines.push('종목 · 평가액 · 평가손익');
          for (const p of s.positions.toSorted((a, b) => b.value - a.value).slice(0, 20))
            lines.push(p.symbol + '  ' + usd(p.value) + '  (' + usd(p.pnl, true) + ')');
          if (s.positions.length > 20) lines.push('외 ' + (s.positions.length - 20) + '종목');
        }
      }
      if (section === 'indices') {
        for (const index of new Set(c.indices)) {
          const name = INDICES[index];
          try {
            if (extended) {
              const row = await benchmark(client, index, daysBefore(periodStart, 1), s.date);
              if (row.priceChangePct !== null && Number.isFinite(row.priceChangePct)) {
                lines.push(name + '  ' + amount(row.priceChangePct, true) + '%');
                continue;
              }
            } else {
              const { head } = await chart(client, 'N', index, 'day');
              const last = Number(head['last']),
                rate = Number(head['changePercent']);
              if (last > 0 && Number.isFinite(last)) {
                const signed =
                  head['changeDirection'] === 'down' || head['changeDirection'] === 'lowerLimit'
                    ? -Math.abs(rate)
                    : rate;
                const change =
                  String(head['changePercent'] ?? '').trim() && Number.isFinite(rate)
                    ? '  (' + amount(signed, true) + '%)'
                    : '';
                lines.push(name + '  ' + amount(last) + change);
                continue;
              }
            }
          } catch {
            /* A missing index must not suppress the other benchmarks. */
          }
          lines.push(name + '  조회 불가');
        }
      }
      if (section === 'news') {
        const news = await headlines(client);
        for (const row of news.slice(0, 3))
          lines.push('• ' + String(row['title']).replace(/\s+/g, ' ').slice(0, 150));
        if (!lines.length) lines.push('조회된 제목 없음');
      }
      if (section === 'dividends') {
        const end = daysBefore(s.date, -31);
        const data = await income(client, s, s.date, end);
        const events = new Set<string>();
        for (const h of data.estimates)
          for (const row of [...h.dividends, ...h.scheduled, ...h.unpriced]) {
            const day = String(row['exDividendDate'] ?? '');
            if (/^\d{8}$/.test(day) && !day.endsWith('00') && day >= s.date && day <= end)
              events.add(dateLabel(day) + '  ' + h.symbol);
          }
        lines.push(...[...events].sort());
        if (!lines.length) lines.push('향후 31일 내 확인된 일정 없음');
      }
    } catch {
      lines.push('조회 불가');
    }
    if (lines.length) blocks.push([sectionNames[section], ...lines]);
  }
  return message(blocks);
}

type Rule = Settings['rules'][number];
export function alertText(rule: Rule, value: number) {
  const [name, unit] = {
    price: ['현재가', '달러'],
    changePct: ['전일 대비', '%'],
    volumeRatio: ['전일 거래량 대비', '배'],
    drawdownPct: ['고점 대비', '%'],
    rsi: ['RSI', ''],
    sma20GapPct: ['20일 이동평균 대비', '%'],
    weightGapPct: ['목표 비중 대비', '%p'],
    exDividendDays: ['배당락까지', '일'],
  }[rule.metric] as [string, string];
  return [
    '헤르메스 · ' + rule.symbol + ' 알림',
    name + '  ' + amount(value) + unit,
    '설정 조건  ' + rule.threshold + unit + ' ' + (rule.op === 'gte' ? '이상' : '이하'),
  ].join('\n');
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
        text: alertText(rule, value),
      });
  }
  return { matches, unavailable };
}

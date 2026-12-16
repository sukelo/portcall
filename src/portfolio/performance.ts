import type { Snapshot } from './store.js';
import { drawdown } from './analysis.js';
import type { KisClient } from '../plugins/kis/client.js';
import { chart } from '../plugins/kis/market.js';
import { daysBefore } from '../plugins/kis/dates.js';
import { dividendSchedule } from '../plugins/kis/dividends.js';

export function allocation(s: Snapshot, targets: Record<string, number>) {
  const values = new Map(s.positions.map((p) => [p.symbol, p.value]));
  const rows = [...new Set([...values.keys(), ...Object.keys(targets)])].map((symbol) => {
    const value = values.get(symbol) ?? 0;
    const weight = s.usd ? (100 * value) / s.usd : null;
    const target = Object.keys(targets).length ? (targets[symbol] ?? 0) : null;
    return { symbol, value, weight, target, deltaUSD: target === null ? null : (s.usd * target) / 100 - value };
  });
  return {
    rows,
    cashPct: s.usd ? (100 * s.cash) / s.usd : null,
    basis: 'KIS total assets in KRW converted at snapshot FX, US positions and USD deposit balance',
  };
}
export function performance(days: Snapshot[], flows?: Record<string, number>) {
  if (days.length < 2) return { observations: days.length, available: false };
  const start = days[0]!,
    end = days.at(-1)!;
  const values = days.map((d) => d.usd);
  const dates = new Set(days.slice(1).map((s) => s.date));
  if (flows && Object.keys(flows).some((d) => !dates.has(d)))
    throw Error('Each end-of-day flow must match a snapshot after the opening observation');
  const units = [1];
  for (let i = 1; i < days.length; i++) {
    const d = days[i]!;
    if (values[i - 1]! <= 0 || d.usd - (flows?.[d.date] ?? 0) <= 0) break;
    units.push((units.at(-1)! * (d.usd - (flows?.[d.date] ?? 0))) / values[i - 1]!);
  }
  const adjusted = flows !== undefined && units.length === days.length;
  const unchanged = end.positions.flatMap((p) => {
    const prev = start.positions.find((v) => v.symbol === p.symbol);
    return prev && prev.quantity === p.quantity
      ? [{ symbol: p.symbol, valueChangeUSD: p.value - prev.value }]
      : [];
  });
  return {
    available: true,
    observations: days.length,
    from: start.date,
    to: end.date,
    changeUSD: end.usd - start.usd,
    changeKRW: end.krw - start.krw,
    fxEffectKRW: start.usd * (end.fx - start.fx),
    unchangedQuantity: unchanged,
    assetDrawdown: drawdown(values),
    timeWeightedPct: adjusted ? 100 * (units.at(-1)! - 1) : null,
    returnDrawdown: adjusted ? drawdown(units) : null,
  };
}
export async function benchmark(client: KisClient, index: string, from: string, to: string) {
  const points = await Promise.all(
    [from, to].map(async (date) => {
      const { bars } = await chart(client, 'N', index, 'day', daysBefore(date, 8), date);
      const row = bars
        .filter((b) => String(b['date']) <= date && Number(b['close']) > 0)
        .sort((a, b) => Number(b['date']) - Number(a['date']))[0];
      return row ? { date: row['date'], close: Number(row['close']) } : null;
    }),
  );
  return {
    index,
    points,
    priceChangePct: points[0] && points[1] ? 100 * (points[1].close / points[0].close - 1) : null,
  };
}

export async function income(client: KisClient, s: Snapshot, from: string, to: string) {
  const quantities = new Map(s.positions.map((p) => [p.symbol, p.quantity]));
  const list = await dividendSchedule(client, [...quantities.keys()], from, to);
  const months: Record<string, number> = {},
    years: Record<string, number> = {};
  const estimates = list.map((h) => ({
    ...h,
    dividends: h.dividends.map((row) => {
      const gross =
        row['currency'] === 'USD' && Number(row['perShare']) > 0
          ? Number(row['perShare']) * quantities.get(h.symbol)!
          : null;
      const date = String(row['payDate'] || '');
      if (gross !== null && /^\d{8}$/.test(date) && !date.endsWith('00')) {
        for (const [group, key] of [
          [months, date.slice(0, 6)],
          [years, date.slice(0, 4)],
        ] as const)
          group[key] = (group[key] ?? 0) + gross;
      }
      return { ...row, gross } as Record<string, unknown>;
    }),
  }));
  return {
    estimates,
    months,
    years,
    basis:
      'Current quantities × declared USD per share, gross. Totals by known payment dates only. Not actual receipts.',
  };
}

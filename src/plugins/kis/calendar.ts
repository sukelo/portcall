import { daysBefore } from './dates.js';

// NYSE equities, https://www.nyse.com/trade/hours-calendars
// Keep exceptions explicit. Outside published years expose weekday-only coverage.
const holidays: Record<string, string[]> = {
  '2026': '0101 0119 0216 0403 0525 0619 0703 0907 1126 1225'.split(' '),
  '2027': '0101 0118 0215 0326 0531 0618 0705 0906 1125 1224'.split(' '),
  '2028': '0117 0221 0414 0529 0619 0704 0904 1123 1225'.split(' '),
};
const early = new Set(['20261127', '20261224', '20271126', '20280703', '20281124']);

function weekday(date: string) {
  const iso = date.slice(0, 4) + '-' + date.slice(4, 6) + '-' + date.slice(6);
  return new Date(iso).getUTCDay();
}
function trading(date: string) {
  const day = weekday(date);
  return day > 0 && day < 6 && !holidays[date.slice(0, 4)]?.includes(date.slice(4));
}

export function equityDay(date: string) {
  const holidayAdjusted = Object.hasOwn(holidays, date.slice(0, 4));
  if (!trading(date)) return { holidayAdjusted, close: null, weekEnd: false, monthEnd: false };
  let next = daysBefore(date, -1);
  while (!trading(next)) next = daysBefore(next, -1);
  return {
    holidayAdjusted,
    close: early.has(date) ? '1300' : '1600',
    weekEnd: weekday(next) <= weekday(date),
    monthEnd: next.slice(0, 6) !== date.slice(0, 6),
  };
}

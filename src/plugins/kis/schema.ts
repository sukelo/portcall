import { z } from 'zod';

/** Exchange codes the quotation APIs accept for `EXCD`. */
const QUOTE_EXCHANGES = {
  NAS: '나스닥',
  NYS: '뉴욕',
  AMS: '아멕스',
  HKS: '홍콩',
  SHS: '상해',
  SZS: '심천',
  TSE: '도쿄',
  HNX: '하노이',
  HSX: '호치민',
} as const;

export function labelled(codes: Record<string, string>): string {
  return Object.entries(codes)
    .map(([code, label]) => `${code} (${label})`)
    .join(', ');
}

export const quoteExchange = z
  .enum(Object.keys(QUOTE_EXCHANGES) as [string, ...string[]])
  .describe(`Exchange code: ${labelled(QUOTE_EXCHANGES)}`);

export const symbol = z.string().min(1).describe('Ticker as listed on that exchange, e.g. AAPL, 0700');

export const yyyymmdd = z.string().regex(/^\d{8}$/);

export const barPeriod = z.enum(['day', 'week', 'month']).default('day').describe('Bar size');

export type Period = z.infer<typeof barPeriod>;

export const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

import { ENDPOINTS, type KisClient } from './client.js';
import type { Period } from './schema.js';

const PERIOD_CODE: Record<Period, string> = { day: '0', week: '1', month: '2' };

export function dailyPrice(
  client: KisClient,
  exchange: string,
  symbol: string,
  period: Period,
  endDate: string,
  adjusted: boolean,
) {
  return client.get(ENDPOINTS.dailyPrice, {
    AUTH: '',
    EXCD: exchange,
    SYMB: symbol,
    GUBN: PERIOD_CODE[period],
    BYMD: endDate,
    MODP: adjusted ? '1' : '0',
  });
}

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { transaction } from '../../db/database.js';
import type { Bar } from './history.js';
import type { Period } from './schema.js';

const legacy = z.object({
  symbol: z.string(),
  exchange: z.string().min(1),
  period: z.enum(['day', 'week', 'month']),
  adjusted: z.boolean(),
  complete: z.boolean(),
  bars: z
    .array(z.tuple([z.string().regex(/^\d{8}$/), z.string(), z.string(), z.string(), z.string(), z.string()]))
    .nonempty(),
});
type Series = z.infer<typeof legacy>;

export function prices(db: DatabaseSync, legacyDir?: string) {
  const put = db.prepare(`INSERT INTO kis_price_series(symbol,exchange,period,adjusted,complete)
    VALUES(?,?,?,?,?) ON CONFLICT(symbol,exchange,period,adjusted)
    DO UPDATE SET complete=excluded.complete RETURNING id`);
  const upsert = db.prepare(`INSERT INTO kis_price_bars VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(series,date) DO UPDATE SET open=excluded.open, high=excluded.high,
    low=excluded.low, close=excluded.close, volume=excluded.volume
    WHERE (open,high,low,close,volume) IS NOT
      (excluded.open,excluded.high,excluded.low,excluded.close,excluded.volume)`);

  const rows = db.prepare(`SELECT date,open,high,low,close,volume FROM kis_price_bars
    WHERE series=? AND date BETWEEN ? AND ? ORDER BY date`);
  rows.setReturnArrays(true);

  function save(series: Series, rebuild: boolean) {
    return transaction(db, () => {
      const { symbol, exchange, period, adjusted, complete } = series;
      const id = Number(put.get(symbol, exchange, period, +adjusted, +complete)!['id']);
      if (rebuild) db.prepare('DELETE FROM kis_price_bars WHERE series=?').run(id);
      for (const bar of series.bars) upsert.run(id, ...bar);
      return id;
    });
  }

  function bounds(id: number) {
    const row = db
      .prepare(
        `SELECT
      (SELECT min(date) FROM kis_price_bars WHERE series=?) AS oldest,
      (SELECT max(date) FROM kis_price_bars WHERE series=?) AS newest`,
      )
      .get(id, id)!;
    return { cachedFrom: String(row['oldest']), cachedTo: String(row['newest']) };
  }

  return {
    save,
    bounds,
    range(id: number, from = '', to = '99999999') {
      return rows.all(id, from, to) as unknown as Bar[];
    },
    venue(symbol: string) {
      const row = db
        .prepare('SELECT exchange FROM kis_price_series WHERE symbol=? ORDER BY id DESC LIMIT 1')
        .get(symbol);
      return row && String(row['exchange']);
    },
    async load(symbol: string, period: Period, adjusted: boolean, exchange?: string) {
      const row = db
        .prepare(
          `SELECT * FROM kis_price_series WHERE symbol=? AND period=? AND adjusted=?
        AND (? IS NULL OR exchange=?) ORDER BY id DESC LIMIT 1`,
        )
        .get(symbol, period, +adjusted, exchange ?? null, exchange ?? null);
      if (row) {
        const id = Number(row['id']);
        return { id, ...bounds(id), exchange: String(row['exchange']), complete: !!row['complete'] };
      }
      if (!legacyDir) return undefined;
      // Import on first use only. Keep the original available for rollback.
      const file = join(legacyDir, `${symbol}-${period}${adjusted ? '' : '-raw'}.json`);
      let parsed: Series;
      try {
        parsed = legacy.parse(JSON.parse(await readFile(file, 'utf8')));
      } catch {
        return undefined;
      }
      if (
        parsed.symbol !== symbol ||
        parsed.period !== period ||
        parsed.adjusted !== adjusted ||
        (exchange && parsed.exchange !== exchange) ||
        parsed.bars.some(([date], i) => i > 0 && parsed.bars[i - 1]![0] >= date)
      )
        return undefined;
      const id = save(parsed, false);
      return { id, ...bounds(id), exchange: parsed.exchange, complete: parsed.complete };
    },
  };
}

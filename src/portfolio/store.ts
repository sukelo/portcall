import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../db/database.js';
import { balance, type KisAccount } from '../plugins/kis/account.js';
import type { KisClient } from '../plugins/kis/client.js';
import { marketClock, transactions } from '../plugins/kis/us.js';
import { today, daysAgo } from '../plugins/kis/dates.js';

function amount(raw: unknown) {
  if (raw == null || String(raw).trim() === '' || !Number.isFinite(Number(raw)))
    throw Error('Missing KIS valuation');
  return Number(raw);
}
export async function snapshot(client: KisClient, account: KisAccount, at = new Date()) {
  const b = await balance(client, account, 'foreign', 'us');
  const usd = b.currencies.find((c) => c['currency'] === 'USD');
  const fx = amount(usd?.['fxRate']),
    krw = amount(b.totals['totalAssets']);
  if (fx <= 0 || krw < 0) throw Error('Invalid FX or asset total');
  const positions = b.positions.map((p) => ({
    symbol: String(p['symbol']),
    quantity: amount(p['quantity']),
    value: amount(p['marketValue']),
    pnl: amount(p['unrealizedPnl']),
    costKrw: Number(p['costAmountKrw']) || null,
  }));
  return {
    date: marketClock(at).date,
    at: at.toISOString(),
    krw,
    fx,
    usd: krw / fx,
    cash: amount(usd?.['cash']),
    positions,
  };
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;

export function portfolioStore(db: DatabaseSync, account: KisAccount, paper = false) {
  const owner = createHash('sha256').update([account.cano, account.productCode, paper].join(':')).digest('hex');
  function get<T>(name: string, fallback: T): T {
    const row = db.prepare('SELECT value FROM portfolio_settings WHERE owner=? AND name=?').get(owner, name);
    return row ? JSON.parse(String(row['value'])) : fallback;
  }
  function set(name: string, value: unknown) {
    db.prepare('INSERT OR REPLACE INTO portfolio_settings VALUES(?,?,?)').run(owner, name, JSON.stringify(value));
  }
  // Local operator consent is scoped to this account and the existing approval recipient.
  // Never expose the binding through portfolio_configure or portfolio_settings.
  function deliveryBinding(recipient: string) {
    return createHash('sha256').update(owner).update(recipient).digest('hex');
  }
  function bindDelivery(recipient: string | null) {
    set('deliveryBinding', recipient === null ? null : deliveryBinding(recipient));
  }
  function allowsDelivery(recipient: string) {
    return get<string | null>('deliveryBinding', null) === deliveryBinding(recipient);
  }
  function history(from = '', to = '99999999'): Snapshot[] {
    return db
      .prepare('SELECT snapshot FROM portfolio_days WHERE owner=? AND day BETWEEN ? AND ? ORDER BY day')
      .all(owner, from, to)
      .map((r) => JSON.parse(String(r['snapshot'])));
  }
  async function capture(client: KisClient, at: Date) {
    const s = await snapshot(client, account, at);
    const ledger = await transactions(client, account, daysAgo(28), today());
    if (ledger.pageLimitReached) throw Error('Incomplete ledger');
    const groups = new Map<string, typeof ledger.rows>();
    for (const row of ledger.rows) {
      const date = String(row['date']);
      if (!/^\d{8}$/.test(date)) throw Error('Missing transaction date');
      const rows = groups.get(date) ?? [];
      rows.push(row);
      groups.set(date, rows);
    }
    transaction(db, () => {
      db.prepare('INSERT OR REPLACE INTO portfolio_days VALUES(?,?,?)').run(owner, s.date, JSON.stringify(s));
      db.prepare('DELETE FROM portfolio_trades WHERE owner=? AND day BETWEEN ? AND ?').run(
        owner,
        ledger.from,
        ledger.to,
      );
      for (const [date, rows] of groups)
        db.prepare('INSERT INTO portfolio_trades VALUES(?,?,?)').run(owner, date, JSON.stringify(rows));
      set('captured', s.date);
    });
  }
  function recoverPending() {
    db.prepare("UPDATE investment_events SET state='unknown' WHERE owner=? AND state='pending'").run(owner);
  }
  function blocked(id: string, at: number) {
    db.prepare("INSERT OR IGNORE INTO investment_events VALUES(?,?,?,'blocked')").run(owner, id, at);
  }
  function claim(id: string, at: number) {
    db.prepare('DELETE FROM investment_events WHERE at<?').run(at - 90 * 86400000);
    return (
      db.prepare(`INSERT INTO investment_events VALUES(?,?,?,'pending')
        ON CONFLICT(owner,id) DO UPDATE SET state='pending', at=excluded.at
        WHERE investment_events.state='blocked'`).run(owner, id, at).changes === 1
    );
  }
  function finish(id: string, state: string) {
    db.prepare('UPDATE investment_events SET state=? WHERE owner=? AND id=?').run(state, owner, id);
  }
  function events() {
    return db
      .prepare('SELECT id,at,state FROM investment_events WHERE owner=? ORDER BY at DESC LIMIT 25')
      .all(owner);
  }
  function trades(from: string, to: string) {
    return db
      .prepare('SELECT trades FROM portfolio_trades WHERE owner=? AND day BETWEEN ? AND ? ORDER BY day')
      .all(owner, from, to)
      .flatMap((r) => JSON.parse(String(r['trades'])));
  }
  return { get, set, bindDelivery, allowsDelivery, history, capture, recoverPending, blocked, claim, finish, events, trades };
}
export type Store = ReturnType<typeof portfolioStore>;

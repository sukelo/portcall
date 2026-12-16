import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const migrations = [
  `
  CREATE TABLE auth_failures(client TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX failures_client ON auth_failures(client);
  CREATE TABLE ip_blocks(client TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);

  CREATE TABLE kis_price_series(
    id INTEGER PRIMARY KEY, symbol TEXT NOT NULL, exchange TEXT NOT NULL, period TEXT NOT NULL,
    adjusted INTEGER NOT NULL, complete INTEGER NOT NULL,
    UNIQUE(symbol, exchange, period, adjusted)
  );
  CREATE TABLE kis_price_bars(
    series INTEGER NOT NULL REFERENCES kis_price_series ON DELETE CASCADE,
    date TEXT NOT NULL, open TEXT, high TEXT, low TEXT, close TEXT, volume TEXT,
    PRIMARY KEY(series,date)
  ) WITHOUT ROWID;

  CREATE TABLE approvals(
    id TEXT PRIMARY KEY, action TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT,
    state TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
    recipient TEXT NOT NULL, message INTEGER, notified INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX pending ON approvals(state,expires);
  CREATE INDEX outgoing ON approvals(recipient,retry_at) WHERE notified=0;
  CREATE INDEX recent ON approvals(created);
  CREATE TABLE approval_events(
    id TEXT REFERENCES approvals, state TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX events_by_request ON approval_events(id);
  CREATE TABLE telegram_state(recipient TEXT PRIMARY KEY, offset INTEGER NOT NULL);
`,
`
  CREATE TABLE portfolio_days(owner TEXT, day TEXT, snapshot TEXT NOT NULL, PRIMARY KEY(owner,day)) WITHOUT ROWID;
  CREATE TABLE portfolio_trades(owner TEXT, day TEXT, trades TEXT NOT NULL, PRIMARY KEY(owner,day)) WITHOUT ROWID;
  CREATE TABLE portfolio_settings(owner TEXT, name TEXT, value TEXT NOT NULL, PRIMARY KEY(owner,name)) WITHOUT ROWID;
  CREATE TABLE investment_events(owner TEXT, id TEXT, at INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(owner,id)) WITHOUT ROWID;
  CREATE INDEX investment_event_age ON investment_events(at);
`,
  `CREATE TABLE hermes_route(
    id INTEGER PRIMARY KEY CHECK(id=1), bot INTEGER NOT NULL CHECK(bot>0), chat INTEGER NOT NULL CHECK(chat>0)
  );`,
  'DROP TABLE telegram_state;',
];

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=500');
    transaction(db, () => {
      db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY)');
      const version = Number(db.prepare('SELECT coalesce(max(version),0) AS v FROM schema_migrations').get()!['v']);
      if (version > migrations.length) throw new Error('Database requires a newer Portcall');
      for (let i = version; i < migrations.length; i++) {
        db.exec(migrations[i]!);
        db.prepare('INSERT INTO schema_migrations VALUES (?)').run(i + 1);
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

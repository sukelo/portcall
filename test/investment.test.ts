import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { openDatabase } from '../src/db/database.js';
import { ENDPOINTS as E, type KisClient } from '../src/plugins/kis/client.js';
import { marketClock, quotes } from '../src/plugins/kis/us.js';
import { parseFrame } from '../src/plugins/kis/realtime.js';
import { portfolio } from '../src/portfolio/runtime.js';
import { portfolioStore, snapshot } from '../src/portfolio/store.js';
import { aligned, indicators, simulate, weights } from '../src/portfolio/analysis.js';
import { performance, allocation } from '../src/portfolio/performance.js';
import { render, alertText, due, quiet, settings, mergeSettings, patch } from '../src/portfolio/reports.js';
import type { Bar, HistoryStore } from '../src/plugins/kis/history.js';

const account = { cano: '11111111', productCode: '01' };
const history: HistoryStore = {
  get: async () => {
    throw Error('Unexpected history request');
  },
};
const trade = { trad_dt: '20261215', pdno: 'QQQ', ccld_qty: '1', CANO: account.cano };
const client: KisClient = {
  get: async (e, p) => {
    if (e === E.price) return { output: p['EXCD'] === 'AMS' ? { last: '100', base: '80' } : {} };
    assert.equal(e, E.balance);
    return {
      output1: [{ pdno: 'QQQ', cblc_qty13: '1', frcr_evlu_amt2: '100', evlu_pfls_amt2: '5' }],
      output2: [{ crcy_cd: 'USD', frst_bltn_exrt: '1200', frcr_dncl_amt_2: '100' }],
      output3: { tot_asst_amt: '240000' },
    };
  },
  getAll: async (e) => {
    assert.equal(e, E.inquirePeriodTrans);
    return [{ output1: [trade, trade] }];
  },
};
const at = new Date('2026-12-16T21:30:00Z');

test('New York schedule observes DST and quiet hours spanning midnight', () => {
  const summer = marketClock(new Date('2026-07-15T13:00:00Z'));
  assert.equal(summer.time, '0900');
  assert.equal(summer.session, 'pre');
  const c = settings.parse({ reports: ['open', 'close'], quiet: ['2200', '0600'] });
  const changed = mergeSettings(c, patch.parse({ paused: true, times: { open: '0830' } }));
  assert.deepEqual(changed.reports, c.reports);
  assert.equal(changed.times.close, c.times.close);
  assert.equal(changed.times.open, '0830');
  assert.deepEqual(due(c, summer), ['open']);
  assert.deepEqual(due(c, marketClock(at)), ['close']);
  assert.deepEqual(
    ['2215', '0000', '0600'].map((t) => quiet(c, t)),
    [true, true, false],
  );
  assert.deepEqual(due(c, marketClock(new Date('2026-12-19T21:30:00Z'))), []);
});
test('US venue discovery and transaction snapshots stay scoped to one account', async (t) => {
  assert.deepEqual(
    (await quotes(client, ['QQQ', 'QQQ'])).rows.map((r) => ('exchange' in r ? r.exchange : null)),
    ['AMS'],
  );
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const store = portfolioStore(db, account);
  await store.capture(client, at);
  await store.capture(client, at);
  assert.equal(store.history().length, 1);
  const rows = store.trades('20261215', '20261216');
  assert.equal(rows.length, 2);
  assert.ok(!JSON.stringify(rows).includes(account.cano));
  assert.deepEqual(portfolioStore(db, { ...account, productCode: '02' }).history(), []);
  assert.equal(portfolioStore(db, account, true).history().length, 0);
  assert.equal(store.history()[0]?.usd, 200);
});
test('returns require explicit flows and allocation includes missing target holdings', async () => {
  const s = await snapshot(client, account, at);
  const d = [s, { ...s, date: '20261217', usd: 350 }];
  assert.equal(performance(d).timeWeightedPct, null);
  assert.equal(performance(d, { '20261217': 150 }).timeWeightedPct, 0);
  assert.throws(() => performance(d, { '20261214': 1 }));
  assert.equal(allocation(s, { QQQ: 75, SGOV: 25 }).rows[1]?.deltaUSD, 50);
});
test('disabled delivery, replay prevention, cooldown and resumption', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const store = portfolioStore(db, account);
  const c = settings.parse({
    reports: ['close'],
    sections: ['balance'],
    rules: [{ symbol: 'QQQ', metric: 'price', op: 'gte', threshold: 90 }],
  });
  store.set('settings', c);
  const opts = { appKey: 'test', appSecret: 'test', db };
  const off = portfolio(opts, client, account, history);
  await off.tick(at);
  await off.stop();
  assert.deepEqual(store.events(), []);
  const sent: string[] = [];
  const make = () =>
    portfolio(
      {
        ...opts,
        sendReport: async (text) => {
          sent.push(text);
        },
      },
      client,
      account,
      history,
    );
  const p = make();
  await p.tick(at);
  await p.stop();
  assert.equal(sent.length, 2);
  const again = make();
  await again.tick(new Date(+at + 6 * 60000));
  assert.equal(sent.length, 2);
  store.set('settings', { ...c, paused: true });
  await again.tick(new Date(+at + 86400000));
  assert.equal(sent.length, 2);
  store.set('settings', c);
  await again.tick(new Date(+at + 86400000));
  await again.stop();
  assert.equal(sent.length, 4);
  assert.ok(store.events().every((e) => e['state'] === 'sent'));
});
test('adjusted prices align by date and deposits do not inflate return', () => {
  const bars = (dates: string[], price = 10): Bar[] =>
    dates.map((d) => [d, '10', '11', '9', String(price), '100']);
  const dates = ['20260101', '20260102', '20260203', '20260204'];
  const days = aligned([bars(dates), bars(dates.slice(1))]);
  const r = simulate(days, [70, 30], 100, 20, 'month', 0);
  assert.equal(r.sessions, 3);
  assert.equal(r.finalUSD, 120);
  assert.equal(r.timeWeightedPct, 0);
  assert.equal(simulate(days, [70, 30], 100, 0, 'never', 10).fees, 0.1);
  assert.throws(() => weights.parse({ QQQ: 60 }));
  const flat = indicators(bars(Array(250).fill('20260101')));
  assert.equal(flat.rsi14, 50);
  assert.equal(flat.atr14, 2);
  assert.equal(flat.maxDrawdownPct, 0);
  assert.throws(() => indicators([]));
});
test('stream parses bundled ticks and ignores other accounts and non-fills', () => {
  const row = Array(26).fill('');
  row[1] = 'QQQ';
  row[11] = '100';
  assert.equal(parseFrame('0|HDFSCNT0|002|' + [...row, ...row].join('^'), account).length, 2);
  assert.deepEqual(parseFrame('0|HDFSCNT0|002|bad', account), []);
  const cipher = { key: 'k'.repeat(32), iv: 'i'.repeat(16) };
  const notice = Array(25).fill('');
  notice[1] = account.cano + account.productCode;
  notice[7] = 'QQQ';
  notice[8] = '1';
  notice[12] = '2';
  const frame = () => {
    const encoder = createCipheriv('aes-256-cbc', cipher.key, cipher.iv);
    return (
      '1|H0GSCNI0|001|' + Buffer.concat([encoder.update(notice.join('^')), encoder.final()]).toString('base64')
    );
  };
  assert.equal(parseFrame(frame(), account, cipher)[0]?.kind, 'fill');
  assert.deepEqual(parseFrame(frame(), { ...account, productCode: '02' }, cipher), []);
  notice[12] = '1';
  assert.deepEqual(parseFrame(frame(), account, cipher), []);
});

test('rolling backup contains committed WAL writes and can reopen', async (t) => {
  const { backupDay } = await import('../src/db/backup.js');
  const { mkdtemp, rm, stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(tmpdir() + '/portfolio-');
  const file = dir + '/test.db';
  const db = openDatabase(file);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const store = portfolioStore(db, account);
  await backupDay(db, at);
  store.set('watch', ['QQQ']);
  await backupDay(db, at);
  const copy = file + '.backup-' + at.getUTCDay();
  assert.equal((await stat(copy)).mode & 0o077, 0);
  const recovered = openDatabase(copy);
  try {
    assert.deepEqual(portfolioStore(recovered, account).get('watch', []), ['QQQ']);
  } finally {
    recovered.close();
  }
});

test('stream subscribes, handles ping and clears cached quotes when watchlist is removed', async (t) => {
  const { realtime } = await import('../src/plugins/kis/realtime.js');
  const sent: string[] = [];
  class Socket {
    readyState = 1;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    send(data: string) {
      sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  const ws = new Socket();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ approval_key: 'dummy' }));
  const original = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor() {
      return ws;
    }
  } as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const feed = realtime(
    client,
    account,
    { appKey: 'test', appSecret: 'test' },
    () => {},
    () => {},
  );
  t.after(() => feed.close());
  await feed.sync(['QQQ']);
  ws.onopen?.();
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.deepEqual(
    sent.map((x) => JSON.parse(x).body.input.tr_id),
    ['HDFSCNT0', 'HDFSASP0'],
  );
  assert.ok(sent.every((x) => JSON.parse(x).body.input.tr_key === 'DAMSQQQ'));
  for (const request of sent)
    ws.onmessage?.({ data: JSON.stringify({ header: JSON.parse(request).body.input, body: { rt_cd: '0' } }) });
  assert.equal(feed.status().state, 'connected');
  const ping = JSON.stringify({ header: { tr_id: 'PINGPONG' } });
  ws.onmessage?.({ data: ping });
  assert.equal(sent.at(-1), ping);
  const cells = Array(26).fill('');
  cells[1] = 'QQQ';
  cells[11] = '101';
  ws.onmessage?.({ data: '0|HDFSCNT0|001|' + cells.join('^') });
  assert.equal(feed.price('QQQ'), 101);
  await feed.sync([]);
  assert.equal(feed.price('QQQ'), undefined);
  assert.equal(ws.readyState, 3);
});

test('report keeps the New York observation time, period and account data separate', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const store = portfolioStore(db, account);
  const s = await snapshot(client, account, at);
  s.positions.push({ ...s.positions[0]!, symbol: 'SGOV', value: 101, pnl: -3 });
  const c = settings.parse({ sections: ['balance', 'positions', 'realized'] });
  const open = await render(client, store, s, c, 'open', account);
  assert.match(open, /2026\.12\.16 16:30 뉴욕 기준/);
  assert.ok(open.indexOf('SGOV') < open.indexOf('QQQ'));
  assert.match(open, /\(-\$3.00\)/);
  assert.doesNotMatch(open, /실현손익|대비 증감|조회 불가/);
  const week = await render(client, store, s, c, 'week', account);
  assert.match(week, /2026.12.10 ~ 2026.12.16/);
  assert.match(week, /실현손익\n조회 불가/);
  const month = await render(client, store, s, settings.parse({ sections: ['balance'] }), 'month', account);
  assert.match(month, /2026.12.01 ~ 2026.12.16/);
  assert.doesNotMatch(month, /SGOV|실현손익/);
});

test('a failed index preserves the remaining index and a missing rate stays missing', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const mixed = {
    ...client,
    get: async (_e: unknown, p: Record<string, string>) => {
      if (p['FID_INPUT_ISCD'] === 'SPX') throw Error('private provider detail');
      return { output1: { ovrs_nmix_prpr: '1234.50', prdy_ctrt: '' }, output2: [] };
    },
  };
  const text = await render(
    mixed,
    portfolioStore(db, account),
    await snapshot(client, account, at),
    settings.parse({ sections: ['indices'] }),
    'close',
    account,
  );
  assert.match(text, /조회 불가/);
  assert.match(text, /나스닥 100  1,234.5/);
  assert.doesNotMatch(text, /private|undefined|NaN|%/);
  assert.match(
    alertText({ symbol: 'QQQ', metric: 'changePct', threshold: -3, op: 'lte', cooldownMinutes: 60 }, -3.25),
    /전일 대비  -3.25%\n설정 조건  -3% 이하/,
  );
});

test('local delivery consent follows the account, bot and private recipient across restarts', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const store = portfolioStore(db, account);
  const recipient = '1:2:2';
  assert.equal(store.allowsDelivery(recipient), false);
  store.bindDelivery(recipient);
  assert.equal(portfolioStore(db, account).allowsDelivery(recipient), true);
  assert.equal(store.allowsDelivery('3:2:2'), false);
  assert.equal(store.allowsDelivery('1:4:4'), false);
  assert.equal(portfolioStore(db, { ...account, productCode: '02' }).allowsDelivery(recipient), false);
  assert.equal(portfolioStore(db, account, true).allowsDelivery(recipient), false);
  store.bindDelivery(null);
  assert.equal(store.allowsDelivery(recipient), false);
});

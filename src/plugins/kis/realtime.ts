import { createDecipheriv, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { REAL_BASE_URL, type KisClient } from './client.js';
import { quote } from './us.js';
import type { KisAccount } from './account.js';

type Cipher = { key: string; iv: string };
type Tick = {
  kind: 'price' | 'book';
  symbol: string;
  date: string;
  time: string;
  price?: number;
  bid?: number;
  ask?: number;
};
type Fill = { kind: 'fill'; symbol: string; quantity: number; id: string };
export function parseFrame(raw: string, account: KisAccount, cipher?: Cipher) {
  const [flag, id, n, payload] = raw.split('|');
  const events: (Tick | Fill)[] = [];
  if (!payload || !n || !/^\d+$/.test(n)) return events;
  const width = id === 'HDFSCNT0' ? 26 : id === 'HDFSASP0' ? 71 : id === 'H0GSCNI0' ? 25 : 0;
  if (!width) return events;
  let data = payload;
  if (id === 'H0GSCNI0') {
    if (flag !== '1' || !cipher) return events;
    const decoder = createDecipheriv('aes-256-cbc', Buffer.from(cipher.key), Buffer.from(cipher.iv));
    data = Buffer.concat([decoder.update(payload, 'base64'), decoder.final()]).toString();
  } else if (flag !== '0') return events;
  const cells = data.split('^');
  if (cells.length !== width * Number(n)) return events;
  for (let i = 0; i < cells.length; i += width) {
    const r = cells.slice(i, i + width);
    if (id === 'H0GSCNI0') {
      if (r[1]?.replace('-', '') !== account.cano + account.productCode || r[12] !== '2' || !(Number(r[8]) > 0))
        continue;
      events.push({
        kind: 'fill',
        symbol: r[7]!,
        quantity: Number(r[8]),
        id: createHash('sha256').update(r.join('^')).digest('hex'),
      });
    } else if (id === 'HDFSCNT0' && Number(r[11]) > 0)
      events.push({ kind: 'price', symbol: r[1]!, price: Number(r[11]), date: r[4]!, time: r[5]! });
    else if (id === 'HDFSASP0')
      events.push({
        kind: 'book',
        symbol: r[1]!,
        bid: Number(r[11]),
        ask: Number(r[12]),
        date: r[3]!,
        time: r[4]!,
      });
  }
  return events;
}

export function realtime(
  client: KisClient,
  account: KisAccount,
  credentials: { appKey: string; appSecret: string; hts?: string | undefined },
  onFill: (fill: Fill) => void,
  onPrice: (tick: Tick) => void,
) {
  let state = 'idle',
    failures = 0;
  let socket: WebSocket | undefined;
  const latest = new Map<string, Tick & { received: number }>();
  let active = '';
  let nextAttempt = 0;
  let generation = 0;
  function close() {
    generation++;
    const previous = socket;
    socket = undefined;
    previous?.close();
    latest.clear();
    active = '';
    state = 'idle';
  }
  async function sync(symbols: string[]) {
    const wanted = JSON.stringify(symbols);
    if ((active === wanted && socket) || Date.now() < nextAttempt) return;
    close();
    const version = generation;
    if (!(symbols.length || credentials.hts)) return;
    active = wanted;
    state = 'connecting';
    function failed() {
      if (version !== generation) return;
      close();
      state = 'retrying';
      failures++;
      nextAttempt = Date.now() + Math.min(300000, 15000 * 2 ** Math.min(5, failures));
    }
    try {
      const requests: [string, string][] = [];
      for (const symbol of symbols) {
        const key = 'D' + (await quote(client, symbol)).exchange + symbol;
        requests.push(['HDFSCNT0', key], ['HDFSASP0', key]);
      }
      if (credentials.hts) requests.push(['H0GSCNI0', credentials.hts]);
      if (version !== generation) return;
      const res = await fetch(REAL_BASE_URL + '/oauth2/Approval', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'client_credentials',
          appkey: credentials.appKey,
          secretkey: credentials.appSecret,
        }),
        signal: AbortSignal.timeout(10000),
      });
      const key = ((await res.json()) as { approval_key?: string }).approval_key;
      if (!res.ok || !key) throw Error('No approval key');
      if (version !== generation) return;
      const ws = (socket = new WebSocket('ws://ops.koreainvestment.com:21000'));
      let cipher: Cipher | undefined;
      let last = Date.now(),
        acks = 0,
        rejected = 0;
      const timer = setInterval(() => {
        if (version !== generation) clearInterval(timer);
        else if (Date.now() - last > 90000) failed();
      }, 15000);
      timer.unref();
      ws.onopen = () => {
        void (async () => {
          for (const [tr_id, tr_key] of requests) {
            if (version !== generation || ws.readyState !== 1) return;
            ws.send(
              JSON.stringify({
                header: { approval_key: key, custtype: 'P', tr_type: '1', 'content-type': 'utf-8' },
                body: { input: { tr_id, tr_key } },
              }),
            );
            await delay(120);
          }
        })().catch(failed);
      };
      ws.onerror = ws.onclose = failed;
      ws.onmessage = (event) => {
        if (version !== generation || typeof event.data !== 'string') return;
        last = Date.now();
        try {
          if (event.data.startsWith('{')) {
            const msg = JSON.parse(event.data);
            if (msg.header?.tr_id === 'PINGPONG') {
              ws.send(event.data);
              return;
            }
            if (msg.body?.rt_cd !== '0') rejected++;
            else if (msg.header?.tr_id === 'H0GSCNI0') cipher = msg.body.output;
            if (++acks >= requests.length) {
              state = rejected ? 'partial' : 'connected';
              failures = 0;
            }
            return;
          }
          for (const e of parseFrame(event.data, account, cipher)) {
            if (e.kind === 'fill') onFill(e);
            else if (symbols.includes(e.symbol)) {
              latest.set(e.kind + e.symbol, { ...e, received: last });
              if (e.kind === 'price') onPrice(e);
            }
          }
        } catch {
          state = 'partial';
        }
      };
    } catch {
      failed();
    }
  }
  return {
    sync,
    close,
    status: () => ({
      state,
      fillConfigured: Boolean(credentials.hts),
      ticks: [...latest.values()].map((t) => ({ ...t, stale: Date.now() - t.received > 60000 })),
    }),
    price: (symbol: string) => {
      const t = latest.get('price' + symbol);
      return t && Date.now() - t.received < 60000 ? t.price : undefined;
    },
  };
}

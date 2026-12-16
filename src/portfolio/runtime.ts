import { transaction } from '../db/database.js';
import { backupDay } from '../db/backup.js';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { KisClient } from '../plugins/kis/client.js';
import type { KisAccount } from '../plugins/kis/account.js';
import type { HistoryStore } from '../plugins/kis/history.js';
import { marketClock, reader, watchlist } from '../plugins/kis/us.js';
import { yyyymmdd } from '../plugins/kis/schema.js';
import { daysBefore } from '../plugins/kis/dates.js';
import { realtime } from '../plugins/kis/realtime.js';
import { portfolioStore, snapshot } from './store.js';
import { weights } from './analysis.js';
import { allocation, benchmark, performance, income } from './performance.js';
import {
  settings,
  patch,
  mergeSettings,
  alertText,
  render,
  evaluate,
  kind,
  quiet,
  due,
  type Settings,
} from './reports.js';

export interface InvestmentOptions {
  db: DatabaseSync;
  paper?: boolean;
  appKey: string;
  appSecret: string;
  hts?: string | undefined;
  stream?: boolean;
  checkDelivery?: (() => Promise<boolean>) | undefined;
  sendReport?: ((text: string) => Promise<void>) | undefined;
}

export function portfolio(
  options: InvestmentOptions,
  client: KisClient,
  account: KisAccount,
  history: HistoryStore,
) {
  const store = portfolioStore(options.db, account, options.paper);
  const preferences = () => settings.parse(store.get('settings', {}));
  const targets = () => store.get<Record<string, number>>('targets', {});
  const watch = () => store.get<string[]>('watch', []);
  let running: Promise<void> | undefined, timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const pending = new Set<Promise<void>>();
  function notify(id: string, text: string, at: number) {
    if (
      stopped ||
      !options.sendReport ||
      quiet(preferences(), marketClock(new Date(at)).time) ||
      !store.claim(id, at)
    )
      return;
    const task = options.sendReport(text).then(
      () => store.finish(id, 'sent'),
      () => store.finish(id, 'unknown'),
    );
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  function alert(rule: Settings['rules'][number], text: string, at: number) {
    const hash = createHash('sha256').update(JSON.stringify(rule)).digest('hex');
    if (at - store.get<number>(hash, 0) < rule.cooldownMinutes * 60000) return;
    store.set(hash, at);
    notify(hash + '-' + at, text, at);
  }
  const stream = realtime(
    client,
    account,
    options,
    (f) => notify('fill-' + f.id, '헤르메스 · ' + f.symbol + ' ' + f.quantity + '주 체결', Date.now()),
    (t) => {
      if (!options.sendReport || !t.price) return;
      const c = preferences();
      const now = marketClock();
      if (!now.close || quiet(c, now.time)) return;
      for (const rule of c.rules)
        if (
          rule.symbol === t.symbol &&
          rule.metric === 'price' &&
          (rule.op === 'gte' ? t.price >= rule.threshold : t.price <= rule.threshold)
        )
          alert(rule, alertText(rule, t.price), Date.now());
    },
  );
  async function tick(at: Date) {
    const now = marketClock(at);
    if (options.stream && !options.paper) await stream.sync(watch());
    if (stopped) return;
    if (
      now.close &&
      now.time >= now.close.slice(0, 2) + '10' &&
      store.get('captured', '') !== now.date &&
      at.getTime() - store.get<number>('attempt', 0) >= 300000
    ) {
      store.set('attempt', at.getTime());
      try {
        await store.capture(client, at);
        store.set('captureFailed', false);
      } catch {
        store.set('captureFailed', true);
      }
    }
    if (
      store.get<string>('captured', '') === now.date &&
      store.get<string>('backup', '') !== now.date &&
      at.getTime() - store.get<number>('backupAttempt', 0) > 3600000
    ) {
      store.set('backupAttempt', at.getTime());
      try {
        await backupDay(options.db, at);
        store.set('backup', now.date);
        store.set('backupFailed', false);
      } catch {
        store.set('backupFailed', true);
      }
    }
    const c = preferences();
    if (!options.sendReport || quiet(c, now.time) || stopped) return;
    let reports = due(c, now).filter((k) => store.get<string>('last-' + k, '') !== now.date);
    if (reports.length && options.checkDelivery && !(await options.checkDelivery())) {
      for (const k of reports) store.blocked(k + '-' + now.date, at.getTime());
      reports = [];
    }
    const check = now.close && c.rules.length &&
      at.getTime() - store.get<number>('lastCheck', 0) >= c.intervalMinutes * 60000;
    if (!reports.length && !check) return;
    const s = await snapshot(client, account, at);
    for (const k of reports) {
      const text = await render(client, store, s, c, k, account);
      notify(k + '-' + now.date, text, at.getTime());
      store.set('last-' + k, now.date);
    }
    if (check) {
      const evaluated = await evaluate(client, history, s, targets(), c.rules, stream.price);
      for (const m of evaluated.matches) alert(m.rule, m.text, at.getTime());
      store.set('lastCheck', at.getTime());
      store.set('unavailable', evaluated.unavailable);
    }
  }
  function start() {
    if (timer) return;
    store.recoverPending();
    const run = () => {
      if (running) return;
      running = tick(new Date())
        .then(
          () => {
            if (store.get('jobFailed', false)) store.set('jobFailed', false);
          },
          () => store.set('jobFailed', true),
        )
        .finally(() => {
          running = undefined;
        });
    };
    timer = setInterval(run, 60000);
    timer.unref();
    run();
  }
  async function stop() {
    stopped = true;
    clearInterval(timer);
    stream.close();
    await running;
    await Promise.allSettled(pending);
  }
  function register(server: McpServer) {
    const add = reader(server);
    const config = () => ({
      watchlist: watch(),
      targets: targets(),
      settings: preferences(),
      delivery: Boolean(options.sendReport),
      streamEnabled: Boolean(options.stream && !options.paper),
    });
    add('portfolio_settings', 'Read local watchlist, targets, schedules and alert rules', {}, async () => ({
      ...config(),
      events: store.events(),
      backupFailed: store.get('backupFailed', false),
      backup: store.get('backup', null),
      captured: store.get('captured', null),
      captureFailed: store.get('captureFailed', false),
      jobFailed: store.get('jobFailed', false),
      unavailableRules: store.get('unavailable', 0),
    }));
    add(
      'portfolio_configure',
      'Replace supplied local fields only. Empty arrays clear lists and null clears targets. Times are New York HHMM. Cannot enable transport.',
      { watchlist: watchlist.optional(), targets: weights.nullable().optional(), settings: patch.optional() },
      async (a) => {
        transaction(options.db, () => {
          if (a.watchlist) store.set('watch', [...new Set(a.watchlist)]);
          if (a.targets !== undefined) store.set('targets', a.targets ?? {});
          if (a.settings) store.set('settings', mergeSettings(preferences(), a.settings));
        });
        return config();
      },
      true,
    );
    add('portfolio_summary', 'Live USD allocation and target differences, no orders', {}, async () => {
      const s = await snapshot(client, account);
      return { ...s, ...allocation(s, targets()) };
    });
    add(
      'portfolio_history',
      'Recorded valuations, asset changes and optional end-of-day USD cash flows. Supply {} only if no external flows. Period uses latest snapshot.',
      {
        startDate: yyyymmdd.optional(),
        endDate: yyyymmdd.optional(),
        period: z.enum(['day', 'week', 'month', 'year', 'all']).default('all'),
        flows: z.record(yyyymmdd, z.number()).optional(),
        includeTrades: z.boolean().default(false),
        benchmark: z.enum(['SPX', 'NDX', 'COMP']).optional(),
      },
      async (a) => {
        const all = store.history(a.startDate, a.endDate);
        const last = all.at(-1);
        const start =
          last && a.period !== 'all'
            ? daysBefore(last.date, { day: 1, week: 7, month: 30, year: 365 }[a.period])
            : '';
        const baseline = all.findLast((d) => d.date <= start);
        const days = all.filter((d) => d.date > start || d === baseline);
        const first = days[0];
        return {
          days,
          performance: performance(days, a.flows),
          trades: a.includeTrades && first && last ? store.trades(first.date, last.date) : undefined,
          benchmark:
            a.benchmark && first && last ? await benchmark(client, a.benchmark, first.date, last.date) : undefined,
        };
      },
    );
    add(
      'portfolio_dividends',
      'Gross estimates for current US quantities, known dates and missing amounts',
      { startDate: yyyymmdd.optional(), endDate: yyyymmdd.optional() },
      async (a) => {
        const s = await snapshot(client, account);
        return income(client, s, a.startDate ?? daysBefore(s.date, 365), a.endDate ?? daysBefore(s.date, -90));
      },
    );
    add(
      'portfolio_preview',
      'Preview a report or matching alerts without delivery',
      { report: z.union([kind, z.literal('alerts')]).default('close') },
      async (a) => {
        const s = await snapshot(client, account),
          c = preferences();
        if (a.report === 'alerts') return evaluate(client, history, s, targets(), c.rules, stream.price);
        return { text: await render(client, store, s, c, a.report, account), sent: false };
      },
    );
    add('us_realtime', 'Watchlist WebSocket status and latest quotes. Data may be delayed.', {}, async () => ({
      ...stream.status(),
      enabled: Boolean(options.stream && !options.paper),
    }));
  }
  return { register, start, stop, tick };
}

import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { Approvals } from '../approval/service.js';
import { log } from '../log.js';
import { telegramClient } from './client.js';
import { messageBody } from './messages.js';
import { telegramStore } from './store.js';

interface Update {
  update_id: number;
  callback_query?: {
    id: string;
    from: { id: number };
    message?: { message_id: number; chat: { id: number; type: string } };
    data?: string;
  };
}

export interface TelegramConfig {
  token: string;
  user: number;
  chat: number;
}

export function telegramBot(db: DatabaseSync, service: Approvals, config: TelegramConfig, send = fetch) {
  const controller = new AbortController();
  const { signal } = controller;
  const store = telegramStore(db, service.recipient!);
  const api = telegramClient(config.token, signal, send);

  async function deliver() {
    for (const job of service.outgoing()) {
      if (signal.aborted) return;
      try {
        const body = messageBody(job, config.chat);
        if (job.message === null) {
          if (Date.now() >= job.expires) continue;
          const sent = await api<{ message_id: number }>('sendMessage', body);
          service.delivered(job.id, sent.message_id);
        } else {
          await api('editMessageText', body);
          service.notified(job.id);
        }
      } catch {
        if (signal.aborted) return;
        service.retry(job.id);
        log.warn('Could not deliver Telegram message, will retry');
      }
    }
  }

  let lastPoll = 0;
  async function poll() {
    const offset = store.offset();
    const updates = await api<Update[]>('getUpdates', { offset, timeout: 20, allowed_updates: ['callback_query'] });
    lastPoll = Date.now();
    for (const update of updates) {
      if (signal.aborted) return;
      const query = update.callback_query;
      const match = /^(yes|no):([0-9a-f-]{36})$/.exec(query?.data ?? '');
      if (
        query &&
        match &&
        query.from.id === config.user &&
        query.message?.chat.type === 'private' &&
        query.message.chat.id === config.chat
      ) {
        await service.decide(match[2]!, query.message.message_id, match[1] === 'yes');
        await api('answerCallbackQuery', { callback_query_id: query.id }).catch(() => undefined);
      }
      store.advance(update.update_id);
    }
  }

  async function loop(step: () => Promise<void>, interval: number) {
    while (!signal.aborted) {
      let wait = interval;
      try {
        await step();
      } catch {
        if (!signal.aborted) log.warn('Telegram unavailable, will retry');
        wait = 5000;
      }
      if (wait) await delay(wait, undefined, { signal }).catch(() => undefined);
    }
  }

  let running: Promise<void[]> | undefined;
  return {
    deliver,
    poll,
    deliveryStatus() {
      try {
        return service.hasRetries() ? 'retrying' : 'clear';
      } catch {
        // A failed queue read must not take down the HTTP health endpoint.
        return 'unknown';
      }
    },
    status() {
      if (!lastPoll) return 'connecting';
      return Date.now() - lastPoll < 60_000 ? 'connected' : 'stale';
    },
    start() {
      running ??= Promise.all([loop(poll, 0), loop(deliver, 1000)]);
    },
    async stop() {
      controller.abort();
      await running;
    },
  };
}

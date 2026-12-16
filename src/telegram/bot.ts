import { setTimeout as delay } from 'node:timers/promises';
import type { Approvals } from '../approval/service.js';
import { log } from '../log.js';
import { messageBody } from './messages.js';
import { hermesDelivery, type HermesRoute } from './delivery.js';
import { hermesButtons, listenHermes } from './hermes.js';

export function telegramBot(
  service: Approvals,
  config: HermesRoute,
  socketPath?: string,
  executable?: string,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const bridge = hermesButtons(service, config);
  const hermes = hermesDelivery(config, signal, executable);
  let listening = false;

  async function sendReport(text: string) {
    const body = { chat_id: config.chat, text, link_preview_options: { is_disabled: true } };
    await hermes('report', body);
  }

  async function deliver() {
    for (const job of service.outgoing()) {
      if (signal.aborted) return;
      try {
        if (job.message === null) {
          if (Date.now() >= job.expires) continue;
          await bridge.deliver(job, (body) => hermes('approval', body));
        } else {
          const body = messageBody(job, config.chat);
          await hermes('receipt', body);
          service.notified(job.id);
        }
      } catch {
        if (signal.aborted) return;
        service.retry(job.id);
        log.warn('Could not deliver Telegram message, will retry');
      }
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

  async function runHermes() {
    const close = await listenHermes(bridge.receive, socketPath);
    listening = true;
    try {
      await loop(deliver, 1000);
    } finally {
      listening = false;
      await close();
    }
  }

  let running: Promise<unknown> | undefined;
  return {
    sendReport,
    deliver,
    deliveryStatus() {
      try {
        return service.hasRetries() ? 'retrying' : 'clear';
      } catch {
        // A failed queue read must not take down the HTTP health endpoint.
        return 'unknown';
      }
    },
    status() {
      return listening ? 'hermes-listening' : 'hermes-offline';
    },
    start() {
      running ??= loop(runHermes, 5000);
    },
    async stop() {
      controller.abort();
      await running;
    },
  };
}

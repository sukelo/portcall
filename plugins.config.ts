/**
 * Which plugins are mounted, and where.
 *
 * Host-specific values (vault paths, ports, tokens) come from the environment
 * so this file stays safe to commit.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Approvals } from './src/approval/service.js';
import { openDatabase } from './src/db/database.js';
import { portfolioStore } from './src/portfolio/store.js';
import { telegramClient } from './src/telegram/client.js';
import { telegramBot } from './src/telegram/bot.js';
import { boolean, optional, required, config } from './src/config.js';
import { kisPlugin } from './src/plugins/kis/index.js';
import { macbookPlugin } from './src/plugins/macbook/index.js';
import { vaultPlugin } from './src/plugins/vault/index.js';
import type { Plugin } from './src/types.js';

/**
 * KIS credentials are optional: a host that has not set them up mounts the
 * vault and MacBook plugins without KIS.
 */
const kisAppKey = optional('KIS_APP_KEY');

/**
 * `KIS_ACCOUNT` is the account number as the app shows it, `12345678-01`.
 * Without it the mount serves quotations only — prices are public, a
 * portfolio is not, so exposing one is opt-in separately from the other.
 */
function kisAccount(): { cano: string; productCode: string } | undefined {
  const raw = optional('KIS_ACCOUNT');
  if (raw === undefined) return undefined;

  const match = /^(\d{8})-?(\d{2})$/.exec(raw);
  if (match === null) {
    // The value is not echoed: startup errors land in a log file, and an
    // account number — or a secret pasted into the wrong variable — does not
    // belong there.
    throw new Error('KIS_ACCOUNT must look like 12345678-01');
  }
  return { cano: match[1]!, productCode: match[2]! };
}

/**
 * Folders `write_image` may copy a local file from, colon-separated, with a
 * leading `~/` expanded. Unset means none: the vault mount otherwise reads
 * nothing outside the vault, and importing is the one thing that would
 * change that, so it is opted into per host.
 */
function vaultImportRoots(): string[] {
  const raw = optional('PORTCALL_VAULT_IMPORT_DIRS');
  if (raw === undefined) return [];
  return raw
    .split(':')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => (entry.startsWith('~/') ? join(homedir(), entry.slice(2)) : entry));
}

export const db = openDatabase(config.dbPath);
const tg = config.telegram;
const recipient = tg ? [tg.token.split(':')[0], tg.user, tg.chat].join(':') : undefined;
const approvals = new Approvals(db, recipient, config.approvalMs);
export const bot = tg && telegramBot(db, approvals, tg);

const account = kisAppKey ? kisAccount() : undefined;
const boundDelivery = Boolean(
  account && recipient && tg && tg.chat === tg.user && portfolioStore(db, account).allowsDelivery(recipient),
);

export const plugins: Plugin[] = [
  vaultPlugin({
    approvals,
    vaultPath: required('PORTCALL_VAULT_PATH'),
    path: 'vault',
    importRoots: vaultImportRoots(),
  }),
  // Needs no credentials, so it is always mounted. `macbook_memory_apps` names the
  // apps that are running, so that one tool has its own off switch.
  macbookPlugin({ path: 'macbook', apps: boolean('PORTCALL_MACBOOK_APPS', true) }),
  ...(kisAppKey === undefined
    ? []
    : [
        kisPlugin({
          db,
          appKey: kisAppKey,
          appSecret: required('KIS_APP_SECRET'),
          account,
          stream: boolean('KIS_STREAM', false),
          hts: optional('KIS_HTS_ID'),
          sendReport:
            tg && boolean('PORTCALL_INVESTMENT_DELIVERY', boundDelivery)
              ? async (text) => {
                  const send = telegramClient(tg.token, new AbortController().signal, fetch);
                  await send('sendMessage', {
                    chat_id: tg.chat,
                    text,
                    link_preview_options: { is_disabled: true },
                  });
                }
              : undefined,
          path: 'kis',
        }),
      ]),
];

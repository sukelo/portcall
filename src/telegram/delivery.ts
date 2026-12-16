import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { log } from '../log.js';

export interface HermesRoute {
  bot: number;
  chat: number;
  user: number;
}

export function hermesRoute(db: DatabaseSync): HermesRoute | undefined {
  const row = db.prepare('SELECT bot,chat FROM hermes_route WHERE id=1').get();
  if (!row) return;
  const bot = Number(row['bot']),
    chat = Number(row['chat']);
  if (![bot, chat].every((n) => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid Hermes recipient');
  return { bot, chat, user: chat };
}

type Kind = 'approval' | 'receipt' | 'report' | 'check';
interface Reply {
  message_id: number;
  mirrored?: boolean;
  ok?: boolean;
  ready?: boolean;
}

/** Keep the gateway bearer token, KIS credentials, callback data and message body
 * out of process arguments, child environment, logs and error responses. */
export function hermesDelivery(
  route: HermesRoute,
  signal: AbortSignal,
  executable = join(homedir(), '.local/bin/hermes'),
) {
  return function deliver(kind: Kind, body?: object): Promise<Reply> {
    const home = homedir();
    return new Promise((resolve, reject) => {
      const fail = () => reject(Error('Hermes delivery failed'));
      const child = execFile(
        executable,
        ['--profile', 'default', 'portcall-deliver'],
        {
          cwd: home,
          env: { HOME: home, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'en_US.UTF-8' },
          timeout: 30000,
          signal,
          maxBuffer: 65536,
          encoding: 'utf8',
        },
        (err, out) => {
          if (err) return fail();
          try {
            const r = JSON.parse(out.trim().split('\n').at(-1)!) as Reply;
            if (
              kind === 'check'
                ? r.ready !== true
                : kind === 'receipt'
                  ? r.ok !== true
                  : !Number.isSafeInteger(r.message_id) || r.message_id <= 0
            )
              return fail();
            if (kind === 'report' && r.mirrored !== true)
              log.warn('Hermes sent a report but could not attach it to the direct session');
            resolve(r);
          } catch {
            fail();
          }
        },
      );
      child.stdin?.on('error', fail);
      child.stdin?.end(JSON.stringify({ kind, bot: route.bot, chat: route.chat, body }));
    });
  };
}

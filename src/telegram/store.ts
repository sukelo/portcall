import type { DatabaseSync } from 'node:sqlite';

export function telegramStore(db: DatabaseSync, recipient: string) {
  const read = db.prepare('SELECT offset FROM telegram_state WHERE recipient=?');
  const write = db.prepare('INSERT OR REPLACE INTO telegram_state(recipient,offset) VALUES (?,?)');
  return {
    offset: () => read.get(recipient)?.['offset'] ?? 0,
    advance: (updateId: number) => write.run(recipient, updateId + 1),
  };
}

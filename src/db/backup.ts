import { backup, DatabaseSync } from 'node:sqlite';
import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

/** One verified online backup per weekday slot. Never replace a good copy on failure. */
export async function backupDay(db: DatabaseSync, at: Date) {
  const file = db.location();
  if (!file) return;
  const target = file + '.backup-' + at.getUTCDay();
  const temp = target + '.' + randomUUID();
  const handle = await open(temp, 'wx', 0o600);
  await handle.close();
  try {
    await backup(db, temp);
    const check = new DatabaseSync(temp, { readOnly: true });
    try {
      if (check.prepare('PRAGMA quick_check').get()?.['quick_check'] !== 'ok')
        throw Error('Backup validation failed');
    } finally {
      check.close();
    }
    await rename(temp, target);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

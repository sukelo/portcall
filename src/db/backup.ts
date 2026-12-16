import { backup, DatabaseSync } from 'node:sqlite';
import { copyFile, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { openDatabase } from './database.js';

// Test recovery on a separate main file, without relying on the source WAL.
// Neither the probe table nor any migrations can reach the published backup.
export async function verifyRecovery(file: string) {
  const dir = await mkdtemp(join(dirname(file), '.restore-'));
  const copy = join(dir, 'restore.db');
  try {
    await copyFile(file, copy);
    const source = new DatabaseSync(copy, { readOnly: true });
    try {
      if (!source.prepare('SELECT version FROM schema_migrations').get())
        throw Error('Missing Portcall schema');
    } finally {
      source.close();
    }
    const db = openDatabase(copy);
    try {
      const rows = db.prepare('PRAGMA integrity_check').all();
      if (rows.length !== 1 || rows[0]?.['integrity_check'] !== 'ok' ||
          db.prepare('PRAGMA foreign_key_check').get())
        throw Error('Backup validation failed');
      for (const table of ['portfolio_settings', 'portfolio_days', 'approvals', 'hermes_route'])
        db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get();
      db.exec('CREATE TABLE recovery_probe(value INTEGER); INSERT INTO recovery_probe VALUES(1)');
    } finally {
      db.close();
    }
    const reopened = new DatabaseSync(copy, { readOnly: true });
    try {
      if (reopened.prepare('SELECT value FROM recovery_probe').get()?.['value'] !== 1)
        throw Error('Recovery write failed');
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** One verified online backup per weekday slot. Never replace a good copy on failure. */
export async function backupDay(db: DatabaseSync, at: Date) {
  const file = db.location();
  if (!file) return;
  const target = file + '.backup-' + at.getUTCDay();
  const dir = await mkdtemp(join(dirname(file), '.backup-'));
  const temp = join(dir, 'snapshot.db');
  try {
    const handle = await open(temp, 'wx', 0o600);
    await handle.close();
    await backup(db, temp);
    await verifyRecovery(temp);
    await rename(temp, target);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

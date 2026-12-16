import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './database.js';
import { log } from '../log.js';

export function guardStore(db: DatabaseSync) {
  function cleanup(now: number, windowMs: number) {
    db.prepare('DELETE FROM auth_failures WHERE at <= ?').run(now - windowMs);
    db.prepare('DELETE FROM ip_blocks WHERE until_ms <= ?').run(now);
  }

  function save(work: () => void) {
    try {
      transaction(db, work);
    } catch {
      // The live guard keeps working even on a full disk.
      log.error('Could not persist guard state');
    }
  }

  return {
    restore(now: number, windowMs: number) {
      cleanup(now, windowMs);
      return {
        failures: db.prepare('SELECT * FROM auth_failures ORDER BY at').all(),
        blocks: db.prepare('SELECT * FROM ip_blocks').all(),
      };
    },
    failure(client: string, now: number, until: number | undefined) {
      save(() => {
        if (until === undefined) {
          db.prepare('INSERT INTO auth_failures VALUES (?,?)').run(client, now);
        } else {
          db.prepare('DELETE FROM auth_failures WHERE client=?').run(client);
          db.prepare('INSERT OR REPLACE INTO ip_blocks VALUES (?,?)').run(client, until);
        }
      });
    },
    clear(client: string) {
      save(() => db.prepare('DELETE FROM auth_failures WHERE client=?').run(client));
    },
    prune(now: number, windowMs: number) {
      save(() => cleanup(now, windowMs));
    },
  };
}

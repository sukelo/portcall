import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../db/database.js';

type State = 'PENDING' | 'APPROVED' | 'EXECUTING' | 'REJECTED' | 'EXPIRED' | Outcome;
export interface ApprovalMessage {
  id: string;
  action: string;
  summary: string;
  state: State;
  created: number;
  expires: number;
  message: number | null;
}

const fields = 'id,action,summary,state,created,expires';

export type Outcome = 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';

const awaitingDelivery = `((state='PENDING' AND message IS NULL AND expires>$now) OR
  (state NOT IN ('PENDING','EXECUTING','APPROVED') AND message IS NOT NULL))`;

export class ApprovalStore {
  constructor(
    private readonly db: DatabaseSync,
    readonly recipient: string | undefined,
    private readonly now = Date.now,
  ) {
    // A crashed process may already have performed the side effect.
    this.transitionInterrupted();
    this.expire();
  }

  private transitionInterrupted() {
    transaction(this.db, () => {
      for (const row of this.db.prepare("SELECT id FROM approvals WHERE state='EXECUTING'").all()) {
        this.change(String(row['id']), 'UNKNOWN');
      }
    });
  }

  private event(id: string, state: State) {
    this.db.prepare('INSERT INTO approval_events VALUES (?,?,?)').run(id, state, this.now());
  }

  // Only called inside the transaction which checked the previous state.
  private change(id: string, state: State) {
    this.db.prepare('UPDATE approvals SET state=?,payload=NULL WHERE id=?').run(state, id);
    this.event(id, state);
  }

  insert(id: string, action: string, summary: string, body: string, created: number, expires: number) {
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO approvals(id,action,summary,payload,state,created,expires,recipient)
        VALUES (?,?,?,?,'PENDING',?,?,?)`,
        )
        .run(id, action, summary, body, created, expires, this.recipient!);
      this.event(id, 'PENDING');
    });
  }

  private expire() {
    const now = this.now();
    const due = this.db.prepare("SELECT id FROM approvals WHERE state='PENDING' AND expires<=?");
    if (due.get(now))
      transaction(this.db, () => {
        for (const row of due.all(now)) this.change(String(row['id']), 'EXPIRED');
      });
  }

  status(id: string) {
    this.expire();
    const item = this.db.prepare(`SELECT ${fields} FROM approvals WHERE id=?`).get(id);
    if (!item) throw new Error('Unknown approval');
    return {
      ...item,
      state: String(item['state']),
      events: this.db.prepare('SELECT state,at FROM approval_events WHERE id=? ORDER BY rowid').all(id),
    };
  }

  list(limit: number) {
    this.expire();
    return this.db.prepare(`SELECT ${fields} FROM approvals ORDER BY created DESC LIMIT ?`).all(limit);
  }

  outgoing(): ApprovalMessage[] {
    this.expire();
    return this.db
      .prepare(
        `SELECT ${fields},message FROM approvals WHERE recipient=$recipient AND notified=0 AND retry_at<=$now AND
      ${awaitingDelivery}
      ORDER BY created LIMIT 10`,
      )
      .all({ $recipient: this.recipient!, $now: this.now() }) as unknown as ApprovalMessage[];
  }

  delivered(id: string, message: number) {
    this.db.prepare('UPDATE approvals SET message=?,retry_at=0 WHERE id=? AND message IS NULL').run(message, id);
  }

  retry(id: string) {
    this.db.prepare('UPDATE approvals SET retry_at=? WHERE id=?').run(this.now() + 5000, id);
  }

  notified(id: string) {
    this.db.prepare('UPDATE approvals SET notified=1,retry_at=0 WHERE id=?').run(id);
  }

  hasRetries() {
    return !!this.db.prepare(
      `SELECT 1 FROM approvals WHERE recipient=$recipient AND notified=0 AND retry_at>0
       AND ${awaitingDelivery} LIMIT 1`,
    ).get({ $recipient: this.recipient!, $now: this.now() });
  }

  claim(id: string, message: number, accept: boolean) {
    return transaction(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT payload,action,expires FROM approvals
        WHERE id=? AND recipient=? AND message=? AND state='PENDING'`,
        )
        .get(id, this.recipient!, message);
      if (!row) return;
      if (Number(row['expires']) <= this.now()) return this.change(id, 'EXPIRED');
      if (!accept) return this.change(id, 'REJECTED');
      this.event(id, 'APPROVED');
      this.change(id, 'EXECUTING');
      return row;
    });
  }

  finish(id: string, result: Outcome) {
    transaction(this.db, () => this.change(id, result));
  }
}

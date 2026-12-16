import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ApprovalStore, type Outcome } from './store.js';

type Executor = (payload: unknown, expires: number) => Promise<Outcome>;

export class Approvals {
  private readonly executors = new Map<string, Executor>();

  private readonly store: ApprovalStore;

  constructor(
    db: DatabaseSync,
    readonly recipient: string | undefined,
    private readonly ttlMs: number,
    private readonly now = Date.now,
  ) {
    this.store = new ApprovalStore(db, recipient, now);
  }

  register(action: string, execute: Executor) {
    if (this.executors.has(action)) throw new Error('Duplicate approval action');
    this.executors.set(action, execute);
  }

  request(action: string, summary: string, payload: unknown) {
    if (!this.recipient) throw new Error('Telegram approval is not configured. Operation blocked.');
    if (!this.executors.has(action)) throw new Error('Unknown approval action');
    if (summary.length > 1500) throw new Error('Approval description too long');
    const id = randomUUID();
    const created = this.now();
    const expires = created + this.ttlMs;
    const body = JSON.stringify(payload);
    this.store.insert(id, action, summary, body, created, expires);
    return { id, state: 'PENDING', expires };
  }

  status(id: string) {
    return this.store.status(id);
  }

  list(limit: number) {
    return this.store.list(limit);
  }

  outgoing() {
    return this.store.outgoing();
  }

  hasRetries() {
    return this.store.hasRetries();
  }

  delivered(id: string, message: number) {
    return this.store.delivered(id, message);
  }

  retry(id: string) {
    return this.store.retry(id);
  }

  notified(id: string) {
    return this.store.notified(id);
  }

  async decide(id: string, message: number, accept: boolean) {
    if (!this.recipient) return;
    const job = this.store.claim(id, message, accept);
    if (!job) return;
    let result: Outcome = 'FAILED';
    try {
      const execute = this.executors.get(String(job['action']));
      if (execute) result = await execute(JSON.parse(String(job['payload'])), Number(job['expires']));
    } catch {
      result = 'UNKNOWN';
    }
    this.store.finish(id, result);
  }
}

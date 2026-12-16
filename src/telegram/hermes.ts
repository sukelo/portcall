import { randomBytes } from 'node:crypto';
import { chmod, mkdir, stat, lstat, unlink } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Approvals } from '../approval/service.js';
import type { ApprovalMessage } from '../approval/store.js';
import { messageBody } from './messages.js';

type Recipient = { bot: number; user: number; chat: number };
type Pending = { id: string; message: number; expires: number; accept: string; reject: string };
const button = () => 'pc1:' + randomBytes(24).toString('base64url');

/** A capability exists only on the original keyboard and in this process.
 * Restarting the bridge invalidates old buttons. Never accept a public request ID as a decision. */
export function hermesButtons(service: Approvals, recipient: Recipient, now = Date.now) {
  const { bot, user, chat } = recipient;
  if (
    chat !== user ||
    service.recipient !== [bot, user, chat].join(':') ||
    ![bot, user].every((v) => Number.isSafeInteger(v) && v > 0)
  )
    throw Error('Invalid private recipient');
  const pending = new Map<number, Pending>();
  const sending = new Map<string, Promise<void>>();

  function prune() {
    for (const [id, row] of pending) if (row.expires <= now()) pending.delete(id);
  }

  async function deliver(job: ApprovalMessage, send: (body: object) => Promise<{ message_id: number }>) {
    prune();
    if (job.message !== null || job.state !== 'PENDING' || job.expires <= now()) throw Error('Not pending');
    const accept = button(),
      reject = button();
    // A tap may arrive before the sending CLI has flushed the new message ID.
    let done!: () => void;
    const sentId = new Promise<void>((resolve) => {
      done = resolve;
    });
    sending.set(accept, sentId);
    sending.set(reject, sentId);
    try {
      const sent = await send(messageBody(job, chat, { accept, reject }));
      const message = sent.message_id;
      if (!Number.isSafeInteger(message) || message <= 0) throw Error('Invalid message id');
      service.delivered(job.id, message);
      pending.set(message, { id: job.id, message, expires: job.expires, accept, reject });
    } finally {
      sending.delete(accept);
      sending.delete(reject);
      done();
    }
  }

  async function receive(input: unknown) {
    if (!input || typeof input !== 'object') return false;
    const q = input as Record<string, unknown>;
    if (q['bot'] !== bot || q['user'] !== user || q['chat'] !== chat || typeof q['message'] !== 'number')
      return false;
    if (typeof q['button'] !== 'string') return false;
    const delivery = sending.get(q['button']);
    if (delivery) await delivery;
    prune();
    const row = pending.get(q['message']);
    if (!row || (q['button'] !== row.accept && q['button'] !== row.reject)) return false;
    pending.delete(row.message);
    await service.decide(row.id, row.message, q['button'] === row.accept);
    return true;
  }
  return { deliver, receive };
}

export async function listenHermes(
  receive: (input: unknown) => Promise<boolean>,
  path = join(homedir(), '.local', 'share', 'portcall', 'hermes.sock'),
) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await stat(dir);
  if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw Error('Private socket directory required');
  // An unclean shutdown leaves a socket inode. Never unlink a live listener or a regular file.
  const previous = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if (previous) {
    if (!previous.isSocket() || previous.uid !== info.uid) throw Error('Unexpected socket path');
    const stale = await new Promise<boolean>((resolve) => {
      const probe = connect(path);
      probe.once('connect', () => {
        probe.destroy();
        resolve(false);
      });
      probe.once('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'ECONNREFUSED'));
      probe.setTimeout(1000, () => {
        probe.destroy();
        resolve(false);
      });
    });
    if (!stale || (await lstat(path)).ino !== previous.ino) throw Error('Hermes socket busy');
    await unlink(path);
  }
  const server = createServer((socket) => {
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 512) {
        socket.destroy();
        return;
      }
      if (!buffer.includes('\n')) return;
      socket.pause();
      try {
        const data: unknown = JSON.parse(buffer);
        void receive(data).then(
          (ok) => socket.end(ok ? 'ok\n' : 'no\n'),
          () => socket.destroy(),
        );
      } catch {
        socket.destroy();
      }
    });
  });
  server.maxConnections = 8;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    await chmod(path, 0o600);
  } catch (e) {
    server.close();
    throw e;
  }
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
}

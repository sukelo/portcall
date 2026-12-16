import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backup } from 'node:sqlite';
import { connect } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

import { openDatabase, transaction } from '../src/db/database.js';
import { Approvals } from '../src/approval/service.js';
import { telegramBot } from '../src/telegram/bot.js';
import { invoke } from '../src/shared/tools.js';
import { approvalTools } from '../src/plugins/vault/approval.js';
import { makeVault, modernRequest, readRpc, startServer } from './helpers.js';

test('atomic decisions, expiry, interrupted execution and backup recovery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'portcall-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.db');
  const db = openDatabase(file);
  assert.equal((await stat(file)).mode & 0o077, 0);
  assert.equal(db.prepare('PRAGMA journal_mode').get()!['journal_mode'], 'wal');
  const migrations = db.prepare('SELECT version FROM schema_migrations ORDER BY version');
  const before = migrations.all();
  assert.ok(before.length);
  assert.throws(() =>
    transaction(db, () => {
      db.exec('DELETE FROM schema_migrations');
      throw new Error('rollback');
    }),
  );
  assert.deepEqual(migrations.all(), before);
  let now = 1;
  let calls = 0;
  const service = new Approvals(db, 'a', 10, () => now);
  service.register('test', async () => {
    calls++;
    return 'SUCCEEDED';
  });
  function queue() {
    const { id } = service.request('test', 'Test', { secret: 'private' });
    service.delivered(id, 10);
    return id;
  }
  const first = queue();
  await Promise.all([service.decide(first, 10, true), service.decide(first, 10, true)]);
  assert.equal(calls, 1);
  assert.deepEqual(
    service.status(first).events.map((e) => e['state']),
    ['PENDING', 'APPROVED', 'EXECUTING', 'SUCCEEDED'],
  );
  assert.doesNotMatch(JSON.stringify(service.list(10)), /private/);
  const expired = queue();
  now += 10;
  await service.decide(expired, 10, true);
  assert.equal(service.status(expired)['state'], 'EXPIRED');
  const interrupted = queue();
  db.prepare("UPDATE approvals SET state='EXECUTING' WHERE id=?").run(interrupted);
  const pending = queue();
  const copy = join(dir, 'backup.db');
  await backup(db, copy);
  db.close();
  const restored = openDatabase(copy);
  const resumed = new Approvals(restored, 'a', 10, () => now);
  resumed.register('test', async () => {
    calls++;
    return 'SUCCEEDED';
  });
  await resumed.decide(interrupted, 10, true);
  assert.equal(resumed.status(interrupted)['state'], 'UNKNOWN');
  assert.equal(calls, 1);
  await resumed.decide(pending, 10, true);
  assert.equal(calls, 2);
  assert.equal(restored.prepare('PRAGMA integrity_check').get()!['integrity_check'], 'ok');
  restored.close();
});

test('upgrading removes obsolete polling state and preserves the Hermes route', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'test.db');
  const old = openDatabase(file);
  old.exec(`DELETE FROM schema_migrations WHERE version=4;
    CREATE TABLE telegram_state(recipient TEXT PRIMARY KEY, offset INTEGER NOT NULL);
    INSERT INTO telegram_state VALUES('legacy', 42);
    INSERT INTO hermes_route VALUES(1,1,2);`);
  old.close();
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='telegram_state'").get(), undefined);
  assert.equal(db.prepare('SELECT 1 AS ok FROM hermes_route WHERE bot=1 AND chat=2').get()?.['ok'], 1);
});

test('delivery failures survive restart, then clear when an unsent request expires', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let now = Date.now();
  const config = { bot: 1, user: 2, chat: 2 };
  const service = new Approvals(db, '1:2:2', 60_000, () => now);
  service.register('test', async () => 'SUCCEEDED');
  const { id } = service.request('test', 'Test', {});
  const bot = telegramBot(service, config, undefined, '/missing/hermes');
  await bot.deliver();
  assert.equal(bot.deliveryStatus(), 'retrying');
  assert.equal(new Approvals(db, 'b', 60_000, () => now).hasRetries(), false);
  const resumed = new Approvals(db, '1:2:2', 60_000, () => now);
  assert.equal(resumed.hasRetries(), true);
  now += 60_000;
  assert.equal(resumed.hasRetries(), false);
  assert.equal(resumed.status(id).state, 'EXPIRED');
});

test('Vault rejects a changed target, freezes replacement bytes and rechecks references', async (t) => {
  const vaultPath = await makeVault();
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const db = openDatabase(':memory:');
  const service = new Approvals(db, 'a', 60_000);
  const tools = approvalTools({ vaultPath, importRoots: [vaultPath] }, service);
  async function queue(name: string, args: object) {
    const tool = tools.find((t) => t.name === name)!;
    const result = await invoke(tool, args);
    const { id } = JSON.parse((result.content[0] as { text: string }).text);
    service.delivered(id, 9);
    return async () => {
      await service.decide(id, 9, true);
      return service.status(id)['state'];
    };
  }
  const note = 'notes/alpha.md';
  const remove = await queue('delete_note', { path: note, confirmPath: note });
  await writeFile(join(vaultPath, note), 'changed');
  assert.equal(await remove(), 'FAILED');
  assert.equal(await readFile(join(vaultPath, note), 'utf8'), 'changed');
  const path = 'old.svg';
  const target = join(vaultPath, path);
  const sourcePath = join(vaultPath, 'new.svg');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>';
  await writeFile(target, 'old');
  await writeFile(sourcePath, svg);
  const replaceMissing = await queue('write_image', { path, overwrite: true, sourcePath });
  await rm(target);
  assert.equal(await replaceMissing(), 'FAILED');
  await assert.rejects(stat(target), { code: 'ENOENT' });
  await writeFile(target, 'old');
  const replace = await queue('write_image', { path, overwrite: true, sourcePath });
  assert.equal(await readFile(target, 'utf8'), 'old');
  await writeFile(sourcePath, 'different');
  assert.equal(await replace(), 'SUCCEEDED');
  assert.equal(await readFile(target, 'utf8'), svg);
  const args = { path, confirmPath: path };
  const del = await queue('delete_image', args);
  await writeFile(join(vaultPath, note), '![[old.svg]]');
  assert.equal(await del(), 'FAILED');
  assert.equal(await (await queue('delete_image', { ...args, force: true }))(), 'SUCCEEDED');
  await assert.rejects(stat(target), { code: 'ENOENT' });
  db.close();
});

test('real HTTP mounts share approval state and Hermes handles both decisions', async (t) => {
  const vault = await makeVault();
  t.after(() => rm(vault, { recursive: true, force: true }));
  const env = { PORTCALL_VAULT_PATH: vault, PORTCALL_ALIAS_ROOT_MCP: '*' };
  let server = await startServer(env);
  async function call(path: string, name: string, args: object) {
    const response = await modernRequest(server.baseUrl, path, 'tools/call', { name, arguments: args });
    const rpc = await readRpc(response);
    return rpc.result as { isError?: boolean; content: { text: string }[] };
  }
  const alpha = { path: 'notes/alpha.md', confirmPath: 'notes/alpha.md' };
  const beta = { path: 'notes/beta.md', confirmPath: 'notes/beta.md' };
  try {
    const image = 'test.svg';
    const data = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
    assert.ok(!(await call('/mcp', 'write_image', { path: image, data, overwrite: true })).isError);
    for (const path of ['/mcp', '/vault/mcp']) {
      assert.equal((await call(path, 'delete_image', { path: image, confirmPath: image })).isError, true);
      assert.equal((await call(path, 'write_image', { path: image, data, overwrite: true })).isError, true);
      assert.equal((await call(path, 'write_note', { path: image, content: 'oops' })).isError, true);
      assert.equal(
        (await call(path, 'move_file', { oldPath: image, newPath: 'copy.svg', overwrite: true })).isError,
        true,
      );
      assert.ok(!(await call(path, 'write_note', { path: 'notes/edit.md', content: 'ok' })).isError);
      assert.equal((await call(path, 'delete_note', alpha)).isError, true);
      assert.ok(await stat(join(vault, alpha.path)));
    }
  } finally {
    await server.stop();
  }
  const home = await mkdtemp(join(tmpdir(), 'pc-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, 'test.db');
  const db = openDatabase(file);
  db.exec('INSERT INTO hermes_route VALUES(1,1,2)');
  db.close();
  await mkdir(join(home, '.local/bin'), { recursive: true });
  await writeFile(join(home, '.local/bin/hermes'), `#!${process.execPath}
    const fs = require('fs');
    const {kind, body} = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (kind === 'check') { console.log('{"ready":true}'); process.exit(0); }
    const id = body.text.includes('beta.md') ? 2 : 1;
    if (kind === 'approval') {
      const button = body.reply_markup.inline_keyboard[0][id-1].callback_data;
      fs.writeFileSync('button-' + id, button);
    }
    console.log(JSON.stringify({message_id:id, ok:true}));
  `, { mode: 0o700 });
  server = await startServer({ ...env, HOME: home, PORTCALL_DB_PATH: file });
  try {
    const health = await fetch(server.baseUrl + '/healthz');
    assert.equal((await health.json() as { telegramDelivery: string }).telegramDelivery, 'clear');
    const requests = await Promise.all([call('/mcp', 'delete_note', alpha), call('/vault/mcp', 'delete_note', beta)]);
    const [a, b] = requests.map((r) => JSON.parse(r.content[0]!.text));
    for (const message of [1, 2]) {
      const path = join(home, 'button-' + message);
      for (let i = 0; i < 50 && !(await stat(path).catch(() => false)); i++) await delay(100);
      const button = await readFile(path, 'utf8');
      const socket = connect(join(home, '.local/share/portcall/hermes.sock'));
      socket.write(JSON.stringify({ bot: 1, chat: 2, user: 2, message, button }) + '\n');
      let reply = '';
      for await (const data of socket) reply += data;
      assert.equal(reply.trim(), 'ok');
    }
    assert.equal(a.state, 'PENDING');
    const read = async (id: string) => JSON.parse((await call('/mcp', 'approval_status', { id })).content[0]!.text);
    for (let i = 0; i < 50; i++) {
      if ((await read(b.id)).state === 'REJECTED' && (await read(a.id)).state === 'SUCCEEDED') break;
      await delay(100);
    }
    assert.equal((await read(b.id)).state, 'REJECTED');
    assert.equal((await read(a.id)).state, 'SUCCEEDED');
    assert.equal(JSON.parse((await call('/vault/mcp', 'approval_list', {})).content[0]!.text).length, 2);
    await assert.rejects(stat(join(vault, alpha.path)), { code: 'ENOENT' });
    assert.ok(await stat(join(vault, beta.path)));
  } finally {
    await server.stop();
  }
});

test('a read-only database prevents approval and execution', async () => {
  const db = openDatabase(':memory:');
  const service = new Approvals(db, 'a', 60_000);
  let calls = 0;
  service.register('test', async () => {
    calls++;
    return 'SUCCEEDED';
  });
  const { id } = service.request('test', 'Test', {});
  service.delivered(id, 1);
  db.exec('PRAGMA query_only=ON');
  assert.throws(() => service.request('test', 'Test', {}));
  await assert.rejects(service.decide(id, 1, true));
  assert.equal(calls, 0);
  assert.equal(service.status(id).state, 'PENDING');
  db.exec('PRAGMA query_only=OFF');
  await service.decide(id, 1, false);
  await service.decide(id, 1, true);
  assert.equal(service.status(id).state, 'REJECTED');
  assert.equal(calls, 0);
  db.close();
});

test('HTTP lockouts and failed attempts survive actual server restarts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'portcall-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PORTCALL_DB_PATH: join(dir, 'test.db'), PORTCALL_TOKEN: 'local-test', PORTCALL_GUARD_FAILURES: '2' };
  for (const expected of [401, 401, 429]) {
    const server = await startServer(env);
    try {
      const response = await modernRequest(
        server.baseUrl,
        '/vault/mcp',
        'tools/list',
        {},
        {
          'cf-connecting-ip': '192.0.2.20',
          authorization: expected === 429 ? 'Bearer local-test' : 'Bearer incorrect',
        },
      );
      assert.equal(response.status, expected);
      await response.text();
      assert.equal((await fetch(server.baseUrl + '/healthz')).status, 200);
    } finally {
      await server.stop();
    }
  }
});

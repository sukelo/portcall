import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db/database.js';
import { Approvals } from '../src/approval/service.js';
import { hermesButtons, listenHermes } from '../src/telegram/hermes.js';

test('Hermes approval binds the original button, recipient and message, exactly once', async (t) => {
  let now = 0,
    calls = 0;
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const service = new Approvals(db, '1:2:2', 60000, () => now);
  service.register('probe', async () => {
    calls++;
    return 'SUCCEEDED';
  });
  const who = { bot: 1, user: 2, chat: 2 };
  assert.throws(() => hermesButtons(service, { ...who, chat: 3 }));
  const bridge = hermesButtons(service, who, () => now);
  async function issue(message: number) {
    const request = service.request('probe', 'test', {});
    const job = service.outgoing().find((j) => j.id === request.id)!;
    const tokens: string[] = [];
    await bridge.deliver(job, async (body) => {
      const keyboard = (body as { reply_markup: { inline_keyboard: { callback_data: string }[][] } }).reply_markup
        .inline_keyboard;
      for (const b of keyboard[0]!) tokens.push(b.callback_data);
      return { message_id: message };
    });
    assert.match(tokens[0]!, /^pc1:[\w-]{32}$/);
    assert.notEqual(tokens[0], tokens[1]);
    assert.ok(!JSON.stringify(service.status(request.id)).includes(tokens[0]!));
    return {
      id: request.id,
      yes: { ...who, message, button: tokens[0] },
      no: { ...who, message, button: tokens[1] },
    };
  }
  const a = await issue(1),
    b = await issue(2);
  for (const diff of [
    { bot: 3 },
    { chat: 3 },
    { user: 3 },
    { message: 2 },
    { button: a.id },
    { button: b.no.button },
  ]) {
    assert.equal(await bridge.receive({ ...a.yes, ...diff }), false);
  }
  assert.equal(await hermesButtons(service, who, () => now).receive(a.yes), false);
  assert.equal(calls, 0);
  assert.deepEqual(await Promise.all([bridge.receive(a.yes), bridge.receive(a.no)]), [true, false]);
  assert.equal(service.status(a.id).state, 'SUCCEEDED');
  assert.equal(await bridge.receive(b.no), true);
  assert.equal(service.status(b.id).state, 'REJECTED');
  const c = await issue(3);
  now = 60000;
  assert.equal(await bridge.receive(c.yes), false);
  assert.equal(service.status(c.id).state, 'EXPIRED');
  assert.equal(calls, 1);
});

test('Hermes socket accepts one bounded JSON decision and closes cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-'));
  const path = join(dir, 't.sock');
  const close = await listenHermes(async (data) => data === 42, path);
  async function request(raw: string) {
    const socket = connect(path);
    socket.write(raw + '\n');
    let response = '';
    for await (const chunk of socket) response += chunk;
    return response;
  }
  try {
    assert.equal(await request('42'), 'ok\n');
    assert.equal(await request('0'), 'no\n');
    assert.equal(await request('{'), '');
    assert.equal(await request('0'.repeat(513)), '');
  } finally {
    await close();
    await rmdir(dir);
  }
});

test('Hermes route sends reports, requests and receipts through the default profile', async (t) => {
  const { telegramBot } = await import('../src/telegram/bot.js');
  const { hermesRoute } = await import('../src/telegram/delivery.js');
  const { writeFile, rm, readFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'pc-'));
  const path = join(dir, 'h.sock');
  const file = join(dir, 'cli');
  const db = openDatabase(':memory:');
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(
    file,
    `#!${process.execPath}
 const fs=require('fs');
 const e=JSON.parse(fs.readFileSync(0,'utf8'));
 if(process.argv.slice(2).join(' ')!=='--profile default portcall-deliver'||e.chat!==2||e.bot!==1)process.exit(1);
 if(e.kind==='check'){console.log(JSON.stringify({ready:!fs.existsSync(__filename+'.offline')}));process.exit(0);}
 fs.appendFileSync(__filename+'.events',e.kind+'\\n');
 if(e.kind==='approval')fs.writeFileSync(__filename+'.button',e.body.reply_markup.inline_keyboard[0][1].callback_data);
 console.log(JSON.stringify({message_id:5,ok:true,mirrored:true}));
`,
    { mode: 0o700 },
  );
  assert.equal(hermesRoute(db), undefined);
  db.exec('INSERT INTO hermes_route VALUES(1,1,2)');
  const service = new Approvals(db, '1:2:2', 60000);
  service.register('probe', async () => {
    throw Error('unexpected execution');
  });
  const request = service.request('probe', 'sample', {});
  const bot = telegramBot(service, hermesRoute(db)!, path, file);
  bot.start();
  try {
    const wait = async (f: () => boolean) => {
      for (let i = 0; i < 80 && !f(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(f());
    };
    await wait(() => bot.status() === 'hermes-listening');
    await wait(() => bot.health().state === 'ready');
    await writeFile(file + '.offline', '');
    assert.equal(await bot.check(), false);
    assert.equal(bot.health().state, 'unavailable');
    await rm(file + '.offline');
    assert.equal(await bot.check(), true);
    assert.equal(bot.health().state, 'ready');
    await assert.rejects(
      listenHermes(async () => true, path),
      /busy/,
    );
    await wait(() => service.outgoing().length === 0);
    const button = await readFile(file + '.button', 'utf8');
    const socket = connect(path);
    socket.write(JSON.stringify({ bot: 1, user: 2, chat: 2, message: 5, button }) + '\n');
    let out = '';
    for await (const chunk of socket) out += chunk;
    assert.equal(out, 'ok\n');
    assert.equal(service.status(request.id).state, 'REJECTED');
    await wait(() => service.outgoing().length === 0);
    await bot.sendReport('report');
    assert.equal(await readFile(file + '.events', 'utf8'), 'approval\nreceipt\nreport\n');
  } finally {
    await bot.stop();
  }
});

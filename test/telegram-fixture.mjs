// Child-process transport double. Exercise the real poller without contacting Telegram.
import { setTimeout as delay } from 'node:timers/promises';

const updates = [];
let sequence = 0;
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  const method = new URL(url).pathname.split('/').at(-1);
  let result = true;
  if (method === 'getUpdates') {
    await delay(30, undefined, { signal: options.signal });
    result = updates.filter((u) => u.update_id >= body.offset);
  } else if (method === 'sendMessage') {
    const id = ++sequence;
    const index = body.text.includes('beta.md') ? 1 : 0;
    updates.push({
      update_id: id,
      callback_query: {
        id: String(id),
        from: { id: 123 },
        message: { message_id: id, chat: { id: body.chat_id, type: 'private' } },
        data: body.reply_markup.inline_keyboard[0][index].callback_data,
      },
    });
    result = { message_id: id };
  }
  return Response.json({ ok: true, result });
};

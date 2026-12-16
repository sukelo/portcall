export function telegramClient(token: string, signal: AbortSignal, send: typeof fetch) {
  return async function api<T>(method: string, body: object): Promise<T> {
    const res = await send(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    const response = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!res.ok || !response.ok) {
      if (method === 'editMessageText' && response.description?.includes('message is not modified'))
        return response.result;
      if (method === 'editMessageText' && response.description?.includes('message to edit not found')) {
        // The owner removed the original message. Send a fresh receipt without buttons.
        const { chat_id, text } = body as { chat_id: number; text: string };
        return api<T>('sendMessage', { chat_id, text, link_preview_options: { is_disabled: true } });
      }
      throw new Error('Telegram operation failed');
    }
    return response.result;
  };
}

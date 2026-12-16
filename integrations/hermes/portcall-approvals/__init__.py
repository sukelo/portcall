"""Hermes Telegram callback adapter. No agent tools or polling."""
import asyncio
import json
from pathlib import Path
import re

PATTERN = re.compile(r"^pc1:[A-Za-z0-9_-]{32}\Z")
SOCKET = Path.home() / ".local" / "share" / "portcall" / "hermes.sock"


async def forward(payload):
    reader, writer = await asyncio.open_unix_connection(str(SOCKET), limit=128)
    try:
        writer.write(json.dumps(payload).encode() + b"\n")
        await writer.drain()
        return await reader.readline() == b"ok\n"
    finally:
        writer.close()
        await writer.wait_closed()


async def handle(update, context):
    query = update.callback_query
    message = query.message
    user = query.from_user
    bot = context.bot.id
    if not (message and user and not user.is_bot and message.chat.type == "private"
            and message.chat.id == user.id and getattr(message, "from_user", None)
            and message.from_user.id == bot and PATTERN.fullmatch(query.data or "")):
        await query.answer("이 요청을 처리할 수 없습니다.")
        return
    try:
        accepted = await asyncio.wait_for(forward({
            "bot": bot, "user": user.id, "chat": message.chat.id,
            "message": message.message_id, "button": query.data,
        }), timeout=4)
    except (OSError, asyncio.TimeoutError, ValueError):
        await query.answer("승인 서비스에 연결할 수 없습니다. 요청 상태를 확인하세요.")
        return
    await query.answer("선택을 접수했습니다." if accepted else "만료되었거나 유효하지 않은 요청입니다.")


def register(ctx):
    def wire(app, adapter):
        from telegram.ext import CallbackQueryHandler
        app.add_handler(CallbackQueryHandler(handle, pattern=PATTERN))
    ctx.register_telegram_handler(wire)
    ctx.register_cli_command(
        name="portcall-deliver", help="Deliver one Portcall JSON envelope from stdin",
        setup_fn=lambda parser: None, handler_fn=deliver_command,
    )


async def deliver(envelope, bot, home, mirror):
    """Only send to the pinned private chat. Treat headlines as literal text."""
    if home <= 0 or envelope["bot"] != bot.id or envelope["chat"] != home:
        raise ValueError("recipient mismatch")
    kind = envelope["kind"]
    if kind == "check":
        return {"ready": True}
    body = envelope["body"]
    if body["chat_id"] != home:
        raise ValueError("chat mismatch")
    from telegram import InlineKeyboardMarkup, LinkPreviewOptions
    kwargs = dict(chat_id=home, text=body["text"], link_preview_options=LinkPreviewOptions(is_disabled=True))
    if kind == "receipt":
        await bot.edit_message_text(message_id=body["message_id"], **kwargs)
        return {"ok": True}
    if kind == "approval":
        markup = InlineKeyboardMarkup.de_json(body["reply_markup"], bot)
        sent = await bot.send_message(reply_markup=markup, **kwargs)
        return {"message_id": sent.message_id}
    if kind != "report":
        raise ValueError("unsupported delivery")
    sent = await bot.send_message(**kwargs)
    # Empty thread deliberately selects the direct conversation, even if
    # the most recent conversation for this same user is in another topic.
    mirrored = mirror("telegram", str(home), body["text"], source_label="portcall",
                      user_id=str(home), thread_id="")
    return {"message_id": sent.message_id, "mirrored": bool(mirrored)}


async def deliver_default(envelope):
    from gateway.config import load_gateway_config, Platform
    from gateway.mirror import mirror_to_session
    from hermes_constants import get_hermes_home
    from telegram import Bot
    if get_hermes_home().resolve() != (Path.home() / ".hermes").resolve():
        raise ValueError("default profile required")
    config = load_gateway_config()
    platform = Platform("telegram")
    settings = config.platforms[platform]
    if not settings.enabled:
        raise ValueError("Telegram disabled")
    home = int(config.get_home_channel(platform).chat_id)
    async with Bot(settings.token) as bot:
        return await deliver(envelope, bot, home, mirror_to_session)


def deliver_command(args):
    import sys
    try:
        result = asyncio.run(deliver_default(json.loads(sys.stdin.read(65536))))
    except Exception as error:
        # Avoid platform exceptions containing a bot URL or a chat ID.
        print(json.dumps({"error": type(error).__name__}))
        raise SystemExit(1)
    print(json.dumps(result))

"""Run with python3 -B -m unittest discover -s integrations/hermes."""
from pathlib import Path
from types import SimpleNamespace as Obj
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
import importlib.util

path = Path(__file__).parent / 'portcall-approvals' / '__init__.py'
spec = importlib.util.spec_from_file_location('portcall_approvals', path)
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)


class CallbackTests(IsolatedAsyncioTestCase):
    def test_ignores_existing_buttons(self):
        for data in ('ea:approve:1', 'cp:foo', 'yes:123', 'pc1:', 'pc1:' + 'a' * 33):
            self.assertIsNone(plugin.PATTERN.match(data))

    async def test_only_original_bot_in_sender_private_chat(self):
        msg = Obj(chat=Obj(type='private', id=2), message_id=3, from_user=Obj(id=1))
        query = Obj(message=msg, from_user=Obj(id=2, is_bot=False),
                    data='pc1:' + 'a' * 32, answer=AsyncMock())
        update, context = Obj(callback_query=query), Obj(bot=Obj(id=1))
        with patch.object(plugin, 'forward', AsyncMock(return_value=True)) as forward:
            for obj, field, value in ((msg.chat, 'type', 'group'), (msg.chat, 'id', 4),
                                      (msg.from_user, 'id', 5), (query.from_user, 'is_bot', True),
                                      (query, 'message', None)):
                with patch.object(obj, field, value):
                    await plugin.handle(update, context)
            forward.assert_not_awaited()
            await plugin.handle(update, context)
            forward.assert_awaited_once_with(dict(bot=1, user=2, chat=2, message=3, button=query.data))
            forward.side_effect = ConnectionRefusedError()
            await plugin.handle(update, context)
            self.assertIn('연결할 수 없습니다', query.answer.await_args.args[0])

    async def test_pinned_report_and_keyboard_separation(self):
        import sys
        from unittest.mock import Mock
        bot = Obj(id=123, send_message=AsyncMock(return_value=Obj(message_id=5)),
                  edit_message_text=AsyncMock())
        mirror = Mock(return_value=True)
        body = dict(chat_id=2, text="MEDIA:/local.txt")
        envelope = dict(kind='report', body=body, bot=123, chat=2)
        telegram = Obj(InlineKeyboardMarkup=Mock(), LinkPreviewOptions=Mock())
        with patch.dict(sys.modules, telegram=telegram):
            for diff in (dict(bot=4), dict(chat=4), dict(body=dict(body, chat_id=4))):
                with self.assertRaises(ValueError):
                    await plugin.deliver(dict(envelope, **diff), bot, 2, mirror)
            bot.send_message.assert_not_awaited()
            result = await plugin.deliver(envelope, bot, 2, mirror)
            self.assertTrue(result["mirrored"])
            self.assertEqual(bot.send_message.await_args.kwargs['text'], body['text'])
            self.assertEqual(mirror.call_args.kwargs['thread_id'], '')
            body['reply_markup'] = {}
            await plugin.deliver(dict(envelope, kind='approval'), bot, 2, mirror)
            body['message_id'] = 5
            await plugin.deliver(dict(envelope, kind='receipt'), bot, 2, mirror)
            bot.edit_message_text.assert_awaited_once()
            mirror.assert_called_once()

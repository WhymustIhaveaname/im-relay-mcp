const test = require('node:test');
const assert = require('node:assert/strict');
const { telegramReply } = require('../build/telegram.js');
const { slackReply } = require('../build/slack.js');

test('Telegram: only a Reply to a message of our bot counts', () => {
  const reply = { message_id: 9, chat: { id: 42 }, text: 'yes', reply_to_message: { message_id: 7, from: { id: 5 } } };
  assert.deepEqual(telegramReply(reply, '5'), { chat: '42', questionId: '7', messageId: '9', text: 'yes' });
  assert.equal(telegramReply({ ...reply, reply_to_message: { message_id: 7, from: { id: 6 } } }, '5'), null, "another's message");
  assert.equal(telegramReply({ message_id: 9, chat: { id: 42 }, text: 'yes' }, '5'), null, 'not a Reply');
  assert.equal(telegramReply({ ...reply, text: undefined }, '5'), null);
});

test('Slack: anyone but a bot replying in the thread of our bot counts', () => {
  const event = { type: 'message', channel: 'D1', user: 'U1', text: 'a &lt;b&gt; &amp; <https://x.org|x>', ts: '2.0', thread_ts: '1.0', parent_user_id: 'UBOT' };
  assert.deepEqual(slackReply(event, 'UBOT'), {
    chat: 'D1', questionId: '1.0', messageId: '2.0', text: 'a <b> & https://x.org',
  });
  assert.ok(slackReply({ ...event, user: 'U2' }, 'UBOT'), 'someone else');
  assert.equal(slackReply({ ...event, parent_user_id: 'U9' }, 'UBOT'), null, "a colleague's thread");
  assert.equal(slackReply({ ...event, thread_ts: undefined }, 'UBOT'), null, 'top-level message');
  assert.equal(slackReply({ ...event, thread_ts: '2.0' }, 'UBOT'), null, 'thread parent');
  assert.equal(slackReply({ ...event, subtype: 'message_changed' }, 'UBOT'), null, 'edit');
  assert.equal(slackReply({ ...event, bot_id: 'B1' }, 'UBOT'), null, 'bot');
  assert.ok(slackReply({ ...event, subtype: 'thread_broadcast' }, 'UBOT'), 'reply also sent to channel');
});

test('replies with attachments still answer, with a note', () => {
  const photo = { message_id: 9, chat: { id: 42 }, caption: 'see', photo: [{}], reply_to_message: { message_id: 7, from: { id: 5 } } };
  assert.match(telegramReply(photo, '5').text, /^see\n\(This reply came with an attachment/);
  const file = { type: 'message', subtype: 'file_share', channel: 'D1', user: 'U1', text: '', files: [{}], ts: '2.0', thread_ts: '1.0', parent_user_id: 'UBOT' };
  assert.match(slackReply(file, 'UBOT').text, /^\(This reply came with an attachment/);
});

test('a message straight to the bot in a private chat is direct', () => {
  const dm = { message_id: 9, chat: { id: 5, type: 'private' }, text: 'hi' };
  assert.deepEqual(telegramReply(dm, '7'), { chat: '5', questionId: '9', messageId: '9', text: 'hi', direct: true });
  assert.equal(telegramReply({ ...dm, chat: { id: -5, type: 'supergroup' } }, '7'), null, 'not in a group');
  assert.equal(telegramReply({ ...dm, reply_to_message: { message_id: 3, from: { id: 7 } } }, '7').direct, undefined, 'a Reply to the bot is a reply');
  const im = { type: 'message', channel: 'D1', channel_type: 'im', user: 'U1', text: 'hi', ts: '2.0' };
  assert.deepEqual(slackReply(im, 'UBOT'), { chat: 'D1', questionId: '2.0', messageId: '2.0', text: 'hi', direct: true });
  assert.deepEqual(slackReply({ ...im, ts: '3.0', thread_ts: '2.0', parent_user_id: 'U1' }, 'UBOT'),
    { chat: 'D1', questionId: '2.0', messageId: '3.0', text: 'hi', direct: true }, 'in the thread of my own message');
  assert.equal(slackReply({ ...im, channel: 'C1', channel_type: 'channel' }, 'UBOT'), null, 'not in a channel');
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { telegramReply } = require('../build/telegram.js');
const { slackReply } = require('../build/slack.js');

test('Telegram: only a Reply with text counts', () => {
  const reply = { message_id: 9, chat: { id: 42 }, text: 'yes', reply_to_message: { message_id: 7 } };
  assert.deepEqual(telegramReply(reply), { chat: '42', questionId: '7', messageId: '9', text: 'yes' });
  assert.equal(telegramReply({ message_id: 9, chat: { id: 42 }, text: 'yes' }), null);
  assert.equal(telegramReply({ ...reply, text: undefined }), null);
});

test('Slack: anyone but a bot replying in the thread counts', () => {
  const event = { type: 'message', channel: 'D1', user: 'U1', text: 'a &lt;b&gt; &amp; <https://x.org|x>', ts: '2.0', thread_ts: '1.0' };
  assert.deepEqual(slackReply(event), {
    chat: 'D1', questionId: '1.0', messageId: '2.0', text: 'a <b> & https://x.org',
  });
  assert.ok(slackReply({ ...event, user: 'U2' }), 'someone else');
  assert.equal(slackReply({ ...event, thread_ts: undefined }), null, 'top-level message');
  assert.equal(slackReply({ ...event, thread_ts: '2.0' }), null, 'thread parent');
  assert.equal(slackReply({ ...event, subtype: 'message_changed' }), null, 'edit');
  assert.equal(slackReply({ ...event, bot_id: 'B1' }), null, 'bot');
  assert.ok(slackReply({ ...event, subtype: 'thread_broadcast' }), 'reply also sent to channel');
});

test('replies with attachments still answer, with a note', () => {
  const photo = { message_id: 9, chat: { id: 42 }, caption: 'see', photo: [{}], reply_to_message: { message_id: 7 } };
  assert.match(telegramReply(photo).text, /^see\n\(This reply came with an attachment/);
  const file = { type: 'message', subtype: 'file_share', channel: 'D1', user: 'U1', text: '', files: [{}], ts: '2.0', thread_ts: '1.0' };
  assert.match(slackReply(file).text, /^\(This reply came with an attachment/);
});

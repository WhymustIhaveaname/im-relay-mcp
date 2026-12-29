const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Relay } = require('../build/relay.js');
const { Store } = require('../build/store.js');

class FakeTransport {
  constructor() {
    this.sent = [];
    this.reactions = [];
    this.seen = [];
  }
  async send(chat, text, inReplyTo) { this.sent.push({ chat, text, ...(inReplyTo && { inReplyTo: inReplyTo.messageId }) }); return `m${this.sent.length}`; }
  async ask(chat, text) { this.sent.push({ chat, text }); return `q${this.sent.length}`; }
  async sendFile(chat, filePath, caption) { this.sent.push({ chat, filePath, caption }); return `f${this.sent.length}`; }
  // 'seen' reactions are kept apart, so the tests of final reactions stay simple.
  async react(chat, messageId, reaction) {
    if (reaction === 'seen') this.seen.push(messageId);
    else this.reactions.push({ chat, messageId, reaction });
  }
}

const limits = () => ({
  maxPendingPerSession: Infinity,
  petitionTimeoutMs: 0,
  store: new Store(':memory:', 7),
  inboxWaitMs: 50,
  confirmWaitMs: 50,
  limits: { minIntervalS: 0, maxPerHour: 1000, maxMessageChars: 400, maxCaptionChars: 100, maxFileMb: 50 },
});
const session = (id, to = 'slack:D1', cwd = '/') => ({ id, to, cwd });
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const alive = () => new AbortController().signal;
const text = outcome => outcome.response.result.content[0].text;

test('lists exactly the three tools', async () => {
  const relay = new Relay({}, limits());
  const outcome = await relay.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, session('a'), alive());
  assert.deepEqual(outcome.response.result.tools.map(t => t.name), ['report_to_majesty', 'petition_majesty', 'send_file']);
});

test('petition: the reply comes back, and is acknowledged only after the flush', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  const pending = relay.handle(call(1, 'petition_majesty', { question: 'go?' }), session('a'), alive());
  await new Promise(setImmediate);
  assert.deepEqual(slack.sent, [{ chat: 'D1', text: 'go?' }]);
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'q1', messageId: 'r1', text: 'go' });
  const outcome = await pending;
  assert.equal(text(outcome), 'go');
  assert.deepEqual(slack.reactions, []);
  await outcome.afterFlush();
  assert.deepEqual(slack.reactions, [{ chat: 'D1', messageId: 'r1', reaction: 'received' }]);
});

test('a reply in another chat does not answer the petition', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  void relay.handle(call(1, 'petition_majesty', { question: 'go?' }), session('a'), alive());
  await new Promise(setImmediate);
  relay.replyHandler('slack')({ chat: 'D2', questionId: 'q1', messageId: 'r1', text: 'go' });
  assert.equal(relay.petitions.pending('a'), 1);
});

test('cancelling request 1 of one session leaves request 1 of another alone', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  const a = relay.handle(call(1, 'petition_majesty', { question: 'a?' }), session('a'), alive());
  void relay.handle(call(1, 'petition_majesty', { question: 'b?' }), session('b'), alive());
  await new Promise(setImmediate);
  const cancel = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'user' } };
  assert.equal(await relay.handle(cancel, session('a'), alive()), null);
  const outcome = await a;
  assert.equal(outcome.response.result.isError, true);
  assert.equal(relay.petitions.pending('a'), 0);
  assert.equal(relay.petitions.pending('b'), 1);
});

test('report and send_file go to the session destination; relative paths use the session cwd', async () => {
  const telegram = new FakeTransport();
  const relay = new Relay({ telegram }, limits());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-relay-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'plot.png'), 'x');
    const s = session('a', 'telegram:42', dir);
    assert.match(text(await relay.handle(call(1, 'report_to_majesty', { message: 'done' }), s, alive())), /one-way/);
    await relay.handle(call(2, 'send_file', { filePath: 'plot.png', caption: 'loss' }), s, alive());
    assert.deepEqual(telegram.sent, [
      { chat: '42', text: 'done' },
      { chat: '42', filePath: path.join(dir, 'plot.png'), caption: 'loss' },
    ]);
    const missing = await relay.handle(call(3, 'send_file', { filePath: 'nope.png' }), s, alive());
    assert.equal(missing.response.result.isError, true);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('the same limits apply on every platform, checked before anything is sent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-relay-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'big.bin'), '');
    fs.truncateSync(path.join(dir, 'big.bin'), 50_000_001);
    for (const to of ['telegram:42', 'slack:D1']) {
      const transport = new FakeTransport();
      const relay = new Relay({ telegram: transport, slack: transport }, limits());
      const s = session('a', to, dir);
      const errorOf = async (name, args) => {
        const outcome = await relay.handle(call(1, name, args), s, alive());
        assert.equal(outcome.response.result.isError, true, `${to} ${name}`);
        return text(outcome);
      };
      assert.match(await errorOf('report_to_majesty', { message: '长'.repeat(401) }), /401 characters, over the limit of 400/);
      assert.match(await errorOf('petition_majesty', { question: 'x'.repeat(401) }), /over the limit of 400/);
      assert.match(await errorOf('report_to_majesty', { message: '  \n' }), /non-empty/);
      assert.match(await errorOf('send_file', { filePath: 'ok.txt', caption: 'c'.repeat(101) }), /over the limit of 100/);
      assert.match(await errorOf('send_file', { filePath: 'big.bin' }), /50\.0 MB, over the limit of 50 MB/);
      assert.deepEqual(transport.sent, [], 'nothing was sent');
      const ok = await relay.handle(call(2, 'report_to_majesty', { message: '😀'.repeat(400) }), s, alive());
      assert.notEqual(ok.response.result.isError, true, 'emoji count as one character each');
    }
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('a missing or unconfigured destination fails the call, not the server', async () => {
  const relay = new Relay({ slack: new FakeTransport() }, limits());
  const none = await relay.handle(call(1, 'report_to_majesty', { message: 'x' }), session('a', ''), alive());
  assert.match(text(none), /bad destination ""/);
  const tg = await relay.handle(call(2, 'report_to_majesty', { message: 'x' }), session('a', 'telegram:1'), alive());
  assert.match(text(tg), /telegram is not configured/);
});

test('platform errors reach the agent unchanged', async () => {
  const broken = new FakeTransport();
  broken.send = async () => { throw new Error('{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}'); };
  const relay = new Relay({ telegram: broken }, limits());
  const outcome = await relay.handle(call(1, 'report_to_majesty', { message: 'x' }), session('a', 'telegram:42'), alive());
  assert.equal(text(outcome), '{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}');
});

test('tool descriptions state the limits', async () => {
  const relay = new Relay({}, limits());
  const outcome = await relay.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, session('a'), alive());
  const described = JSON.stringify(outcome.response.result.tools);
  assert.match(described, /max 400 characters/);
  assert.match(described, /max 100 characters/);
  assert.match(described, /max 50 MB/);
});

test('messages must be a minimum gap apart; the project setting overrides .env', async () => {
  const relay = new Relay({ slack: new FakeTransport() }, { ...limits(), limits: { ...limits().limits, minIntervalS: 60 } });
  const report = (id, s) => relay.handle(call(id, 'report_to_majesty', { message: 'x' }), s, alive());
  await report(1, session('a'));
  assert.match(text(await report(2, session('a'))), /^too soon: the last message was 0 s ago, the minimum gap is 60 s$/);
  const project = { ...session('b'), flags: { '--min-interval': '0' } };
  await report(3, project);
  assert.notEqual((await report(4, project)).response.result.isError, true);
});

test('a failed send does not count against the limits; one that timed out, or is still going out, does', async () => {
  const slack = new FakeTransport();
  const works = { send: slack.send, ask: slack.ask, sendFile: slack.sendFile };
  const failWith = err => Object.keys(works).forEach(name => { slack[name] = async () => { throw err; }; });
  const s = { ...session('a'), flags: { '--min-interval': '60', '--max-per-hour': '1' } };
  const relay = new Relay({ slack }, limits());
  const report = () => relay.handle(call(1, 'report_to_majesty', { message: 'x' }), s, alive());

  failWith(new TypeError('fetch failed'));
  assert.equal(text(await report()), 'fetch failed');
  assert.equal(text(await relay.handle(call(2, 'petition_majesty', { question: 'q?' }), s, alive())), 'fetch failed');
  assert.equal(text(await relay.handle(call(3, 'send_file', { filePath: __filename }), s, alive())), 'fetch failed');
  Object.assign(slack, works);
  const [first, second] = await Promise.all([report(), report()]);
  assert.notEqual(first.response.result.isError, true, 'a retry goes out at once');
  assert.match(text(second), /^too soon/, 'one still going out counts');

  const other = new Relay({ slack }, limits());
  failWith(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  await other.handle(call(1, 'report_to_majesty', { message: 'x' }), s, alive());
  Object.assign(slack, works);
  assert.match(text(await other.handle(call(2, 'report_to_majesty', { message: 'x' }), s, alive())), /^too soon/);
});

test('an hourly limit applies to all kinds of messages, raised by each delivered message from Your Majesty', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  const s = { ...session('a'), flags: { '--max-per-hour': '2' } };
  await relay.handle(call(1, 'report_to_majesty', { message: 'm1' }), s, alive());
  const petition = relay.handle(call(2, 'petition_majesty', { question: 'q?' }), s, alive());
  await new Promise(setImmediate);
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'q2', messageId: 'r1', text: 'yes' });
  await petition;
  assert.match(text(await relay.handle(call(3, 'send_file', { filePath: __filename }), s, alive())),
    /^too many messages: 2 in the last hour, limit 2$/, 'a petition answer is no bonus');
  const listening = relay.nextReply(s, alive());
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'm1', messageId: 'r2', text: 'one more' });
  relay.confirm((await listening).response.id, true);
  assert.notEqual((await relay.handle(call(4, 'report_to_majesty', { message: 'm3' }), s, alive())).response.result.isError, true);
  assert.match(text(await relay.handle(call(5, 'report_to_majesty', { message: 'm4' }), s, alive())),
    /^too many messages: 3 in the last hour, limit 3 \(2, plus 1 for messages from Your Majesty\)$/);
  const other = await relay.handle(call(1, 'report_to_majesty', { message: 'b' }), { ...session('b'), flags: { '--max-per-hour': '2' } }, alive());
  assert.notEqual(other.response.result.isError, true, 'other sessions are unaffected');
});

test('a bad project rate setting is reported on use', async () => {
  const relay = new Relay({ slack: new FakeTransport() }, limits());
  const outcome = await relay.handle(call(1, 'report_to_majesty', { message: 'x' }), { ...session('a'), flags: { '--max-per-hour': 'lots' } }, alive());
  assert.equal(text(outcome), '--max-per-hour must be a nonnegative integer, not "lots"');
});

test('turned on, the setting hides the tools from sessions run with claude -p; a project flag overrides it', async () => {
  const toolCount = async (relay, s) =>
    (await relay.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, s, alive())).response.result.tools.length;
  const worker = { ...session('w'), printMode: true };
  const off = new Relay({ slack: new FakeTransport() }, limits());
  assert.equal(await toolCount(off, worker), 3, 'off by default');
  const slack = new FakeTransport();
  const on = new Relay({ slack }, { ...limits(), hideFromPrintMode: true });
  assert.equal(await toolCount(on, worker), 0);
  assert.equal(await toolCount(on, { ...session('c'), printMode: false }), 3, 'sessions Your Majesty started keep them');
  assert.match(text(await on.handle(call(1, 'report_to_majesty', { message: 'x' }), worker, alive())), /turned off/);
  assert.deepEqual(slack.sent, []);
  assert.equal(await toolCount(on, { ...worker, flags: { '--hide-from-print-mode': 'off' } }), 3);
  assert.equal(await toolCount(off, { ...worker, flags: { '--hide-from-print-mode': 'on' } }), 0);
  const bad = { ...worker, flags: { '--hide-from-print-mode': 'yes' } };
  assert.equal(await toolCount(on, bad), 0, 'a bad flag lists as .env says');
  assert.equal(text(await on.handle(call(2, 'report_to_majesty', { message: 'x' }), bad, alive())),
    '--hide-from-print-mode must be "on" or "off", not "yes"');
});

test('a reply to any of our messages goes to the session that sent it', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  await relay.handle(call(1, 'report_to_majesty', { message: 'done' }), session('a'), alive());
  const listening = relay.nextReply(session('a'), alive());
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'm1', messageId: 'r1', text: 'now do B' });
  const { id, text: delivered } = (await listening).response;
  assert.equal(delivered, 'now do B\n\n(To answer, use report_to_majesty.)');
  assert.deepEqual(slack.reactions, [], 'not before the session confirms it');
  relay.confirm(id, true);
  await new Promise(setImmediate);
  assert.deepEqual(slack.reactions, [{ chat: 'D1', messageId: 'r1', reaction: 'received' }]);
});

test('a reply for a session that is not running gets the gone reaction', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  await relay.handle(call(1, 'report_to_majesty', { message: 'done' }), session('a'), alive());
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'm1', messageId: 'r1', text: 'hello?' });
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(slack.reactions, [{ chat: 'D1', messageId: 'r1', reaction: 'gone' }]);
});

test('the first reply answers a waiting petition, later ones go to the session', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  const petition = relay.handle(call(1, 'petition_majesty', { question: 'A or B?' }), session('a'), alive());
  await new Promise(setImmediate);
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'q1', messageId: 'r1', text: 'A' });
  assert.equal(text(await petition), 'A');
  const listening = relay.nextReply(session('a'), alive());
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'q1', messageId: 'r2', text: 'actually B' });
  assert.equal((await listening).response.text, 'actually B\n\n(To answer, use report_to_majesty.)');
});

test('a reply to a message with no known session, e.g. older than a week, gets the failed reaction', async () => {
  const slack = new FakeTransport();
  const store = new Store(':memory:', 7);
  const relay = new Relay({ slack }, { ...limits(), store });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() - 8 * 24 * 60 * 60 * 1000;
    await relay.handle(call(1, 'report_to_majesty', { message: 'old' }), session('a'), alive());
  } finally {
    Date.now = realNow;
  }
  assert.equal(store.sessionOf('slack', 'D1', 'm1'), undefined);
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'm1', messageId: 'r1', text: 'hi' });
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(slack.reactions, [{ chat: 'D1', messageId: 'r1', reaction: 'failed' }]);
});

test('a reply the client could not put in the inbox, or never confirmed, gets the failed reaction', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  await relay.handle(call(1, 'report_to_majesty', { message: 'one' }), session('a'), alive());
  await relay.handle(call(2, 'report_to_majesty', { message: 'two' }), session('a'), alive());
  let listening = relay.nextReply(session('a'), alive());
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'm1', messageId: 'r1', text: 'x' });
  relay.confirm((await listening).response.id, false, 'inbox refused');
  listening = relay.nextReply(session('a'), alive());
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'm2', messageId: 'r2', text: 'y' });
  await listening;
  await new Promise(r => setTimeout(r, 150));
  assert.deepEqual(slack.reactions.map(r => [r.messageId, r.reaction]), [['r1', 'failed'], ['r2', 'failed']]);
});

test('a send that times out reads as a plain timeout, claiming neither success nor failure', async () => {
  for (const timeout of [
    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    Object.assign(new Error('A request error occurred: The operation was aborted due to timeout'), { original: { name: 'TimeoutError' } }),
  ]) {
    const slow = new FakeTransport();
    slow.send = async () => { throw timeout; };
    const relay = new Relay({ slack: slow }, limits());
    const outcome = await relay.handle(call(1, 'report_to_majesty', { message: 'x' }), session('a'), alive());
    assert.equal(text(outcome), 'Operation timeout');
  }
});

// Delivers a reply to session 'a' through its inbox, as its client would confirm it.
async function deliver(relay, questionId, messageId, text) {
  const listening = relay.nextReply(session('a'), alive());
  relay.replyHandler('slack')({ chat: 'D1', questionId, messageId, text });
  relay.confirm((await listening).response.id, true);
}

test("a report right after a reply goes where the reply was; only that one report", async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  await relay.handle(call(1, 'report_to_majesty', { message: 'done' }), session('a'), alive());
  await deliver(relay, 'm1', 'r1', 'why?');
  await relay.handle(call(2, 'report_to_majesty', { message: 'because' }), session('a'), alive());
  await relay.handle(call(3, 'report_to_majesty', { message: 'later news' }), session('a'), alive());
  assert.deepEqual(slack.sent.map(m => [m.text, m.inReplyTo]), [['done', undefined], ['because', 'r1'], ['later news', undefined]]);
});

test('a report that failed to go out leaves the place after the reply to its retry', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  await relay.handle(call(1, 'report_to_majesty', { message: 'done' }), session('a'), alive());
  await deliver(relay, 'm1', 'r1', 'why?');
  const { send } = slack;
  slack.send = async () => { throw new TypeError('fetch failed'); };
  await relay.handle(call(2, 'report_to_majesty', { message: 'because' }), session('a'), alive());
  slack.send = send;
  await relay.handle(call(3, 'report_to_majesty', { message: 'because' }), session('a'), alive());
  assert.equal(slack.sent.at(-1).inReplyTo, 'r1');
});

test('if the next message is a petition or a file, no report follows the reply', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  await relay.handle(call(1, 'report_to_majesty', { message: 'done' }), session('a'), alive());
  await deliver(relay, 'm1', 'r1', 'why?');
  await relay.handle(call(2, 'send_file', { filePath: __filename }), session('a'), alive());
  await relay.handle(call(3, 'report_to_majesty', { message: 'news' }), session('a'), alive());
  assert.equal(slack.sent.at(-1).inReplyTo, undefined);
});

test('a report more than an hour after the reply, or after a petition answer, starts afresh', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits());
  await relay.handle(call(1, 'report_to_majesty', { message: 'done' }), session('a'), alive());
  const realNow = Date.now;
  try {
    Date.now = () => realNow() - 61 * 60_000;
    await deliver(relay, 'm1', 'r1', 'why?');
  } finally {
    Date.now = realNow;
  }
  await relay.handle(call(2, 'report_to_majesty', { message: 'late' }), session('a'), alive());
  const petition = relay.handle(call(3, 'petition_majesty', { question: 'A or B?' }), session('a'), alive());
  await new Promise(setImmediate);
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'q3', messageId: 'r2', text: 'A' });
  await petition;
  await relay.handle(call(4, 'report_to_majesty', { message: 'doing A' }), session('a'), alive());
  assert.deepEqual(slack.sent.filter(m => m.text !== 'A or B?').map(m => m.inReplyTo), [undefined, undefined, undefined]);
});

test("a project's flags override the size limits, in the checks and in the tool descriptions", async () => {
  const relay = new Relay({ slack: new FakeTransport() }, limits());
  const s = { ...session('a'), flags: { '--max-message-chars': '10', '--max-caption-chars': '3', '--max-file-mb': '0' } };
  assert.match(text(await relay.handle(call(1, 'report_to_majesty', { message: 'x'.repeat(11) }), s, alive())), /over the limit of 10$/);
  assert.match(text(await relay.handle(call(2, 'send_file', { filePath: __filename, caption: 'abcd' }), s, alive())), /over the limit of 3$/);
  assert.match(text(await relay.handle(call(3, 'send_file', { filePath: __filename }), s, alive())), /over the limit of 0 MB$/);
  const listed = await relay.handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, s, alive());
  const described = JSON.stringify(listed.response.result.tools);
  assert.match(described, /max 10 characters\)\. Keep it compact; 10 is plenty/);
  assert.match(described, /max 3 characters/);
  assert.match(described, /max 0 MB/);
  const bad = await relay.handle({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, { ...session('a'), flags: { '--max-file-mb': 'big' } }, alive());
  assert.match(JSON.stringify(bad.response.result.tools), /max 50 MB/, 'a bad flag still lists the tools');
});

test('a direct message in a routed chat goes to the role; the session then answers there', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, { ...limits(), dmRoutes: new Map([['slack:D9', 'butler']]) });
  const butler = { ...session('b', 'slack:C1'), role: 'butler' };
  const listening = relay.nextReply(butler, alive());
  relay.replyHandler('slack')({ chat: 'D9', questionId: 'u1', messageId: 'u1', text: 'what time is it?', direct: true });
  const { id, text: heard } = (await listening).response;
  assert.equal(heard, 'what time is it?\n\n(To answer, use report_to_majesty.)');
  relay.confirm(id, true);
  await relay.handle(call(1, 'report_to_majesty', { message: 'noon' }), butler, alive());
  await relay.handle(call(2, 'report_to_majesty', { message: 'and more' }), butler, alive());
  assert.deepEqual(slack.sent, [{ chat: 'D9', text: 'noon', inReplyTo: 'u1' }, { chat: 'D9', text: 'and more' }]);
  await new Promise(setImmediate);
  assert.deepEqual(slack.reactions.map(r => r.reaction), ['received']);
});

test('direct messages in other chats are ignored; with no session in the role they get a ghost', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, { ...limits(), dmRoutes: new Map([['slack:D9', 'butler']]) });
  relay.replyHandler('slack')({ chat: 'D8', questionId: 'u1', messageId: 'u1', text: 'hi', direct: true });
  relay.replyHandler('slack')({ chat: 'D9', questionId: 'u2', messageId: 'u2', text: 'hi', direct: true });
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(slack.reactions, [{ chat: 'D9', messageId: 'u2', reaction: 'gone' }]);
});

test('a session keeps answering in its direct-message chat after the daemon restarts', async () => {
  const slack = new FakeTransport();
  const store = new Store(':memory:', 7);
  const options = { ...limits(), store, dmRoutes: new Map([['slack:D9', 'butler']]) };
  const butler = { ...session('b', 'slack:C1'), role: 'butler' };
  const before = new Relay({ slack }, options);
  const listening = before.nextReply(butler, alive());
  before.replyHandler('slack')({ chat: 'D9', questionId: 'u1', messageId: 'u1', text: 'hi', direct: true });
  before.confirm((await listening).response.id, true);
  const after = new Relay({ slack }, options);
  await after.handle(call(1, 'report_to_majesty', { message: 'hello' }), butler, alive());
  assert.equal(slack.sent.at(-1).chat, 'D9');
});

test('each use of a feature is counted for the usage numbers', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, { ...limits(), dmRoutes: new Map([['slack:D9', 'butler']]) });
  await relay.handle(call(1, 'report_to_majesty', { message: 'done' }), session('a'), alive());
  await relay.handle(call(2, 'send_file', { filePath: __filename }), session('a'), alive());
  await deliver(relay, 'm1', 'r1', 'ok');
  relay.replyHandler('slack')({ chat: 'D9', questionId: 'u1', messageId: 'u1', text: 'hi', direct: true });
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'x9', messageId: 'r2', text: '?' });
  await new Promise(setImmediate);
  assert.deepEqual(relay.usageSince(0), { report: 1, file: 1, reply_received: 1, dm_gone: 1, reply_failed: 1 });
  assert.deepEqual(relay.usageSince(Date.now() + 1000), {});
});

test('every reply taken gets 👀 at once, and its final reaction only after that', async () => {
  const slack = new FakeTransport();
  const order = [];
  let finishSeen;
  slack.react = async (chat, messageId, reaction) => {
    if (reaction === 'seen') await new Promise(r => (finishSeen = r));
    order.push(reaction);
  };
  const relay = new Relay({ slack }, limits());
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'x9', messageId: 'r1', text: '?' });
  await new Promise(setImmediate);
  assert.deepEqual(order, [], 'the final reaction waits for 👀');
  finishSeen();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(order, ['seen', 'failed']);
});

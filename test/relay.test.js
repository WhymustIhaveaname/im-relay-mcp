const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Relay } = require('../build/relay.js');

class FakeTransport {
  constructor() {
    this.sent = [];
    this.acked = [];
  }
  async send(chat, text) { this.sent.push({ chat, text }); }
  async ask(chat, text) { this.sent.push({ chat, text }); return `q${this.sent.length}`; }
  async sendFile(chat, filePath, caption) { this.sent.push({ chat, filePath, caption }); }
  async acknowledge(chat, messageId) { this.acked.push({ chat, messageId }); }
}

const limits = { maxPendingPerSession: Infinity, petitionTimeoutMs: 0 };
const session = (id, to = 'slack:D1', cwd = '/') => ({ id, to, cwd });
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const alive = () => new AbortController().signal;
const text = outcome => outcome.response.result.content[0].text;

test('lists exactly the three tools', async () => {
  const relay = new Relay({}, limits);
  const outcome = await relay.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, session('a'), alive());
  assert.deepEqual(outcome.response.result.tools.map(t => t.name), ['petition_majesty', 'report_to_majesty', 'send_file']);
});

test('petition: the reply comes back, and is acknowledged only after the flush', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits);
  const pending = relay.handle(call(1, 'petition_majesty', { question: 'go?' }), session('a'), alive());
  await new Promise(setImmediate);
  assert.deepEqual(slack.sent, [{ chat: 'D1', text: 'go?' }]);
  relay.replyHandler('slack')({ chat: 'D1', questionId: 'q1', messageId: 'r1', text: 'go' });
  const outcome = await pending;
  assert.equal(text(outcome), 'go');
  assert.deepEqual(slack.acked, []);
  await outcome.afterFlush();
  assert.deepEqual(slack.acked, [{ chat: 'D1', messageId: 'r1' }]);
});

test('a reply in another chat does not answer the petition', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits);
  void relay.handle(call(1, 'petition_majesty', { question: 'go?' }), session('a'), alive());
  await new Promise(setImmediate);
  relay.replyHandler('slack')({ chat: 'D2', questionId: 'q1', messageId: 'r1', text: 'go' });
  assert.equal(relay.petitions.pending('a'), 1);
});

test('cancelling request 1 of one session leaves request 1 of another alone', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits);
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
  const relay = new Relay({ telegram }, limits);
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

test('missing or unconfigured destinations are tool errors', async () => {
  const relay = new Relay({ slack: new FakeTransport() }, limits);
  const none = await relay.handle(call(1, 'report_to_majesty', { message: 'x' }), session('a', ''), alive());
  assert.match(text(none), /no destination configured/);
  const tg = await relay.handle(call(2, 'report_to_majesty', { message: 'x' }), session('a', 'telegram:1'), alive());
  assert.match(text(tg), /telegram is not configured/);
});

test('a cancellation that overtakes its request still cancels it', async () => {
  const relay = new Relay({ slack: new FakeTransport() }, limits);
  const cancel = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } };
  await relay.handle(cancel, session('a'), alive());
  const outcome = await relay.handle(call(7, 'petition_majesty', { question: 'late?' }), session('a'), alive());
  assert.equal(outcome.response.result.isError, true);
  assert.equal(relay.petitions.pending('a'), 0);
});

test('the same limits apply on every platform, checked before anything is sent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-relay-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'empty.txt'), '');
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'big.bin'), '');
    fs.truncateSync(path.join(dir, 'big.bin'), 50_000_001);
    for (const to of ['telegram:42', 'slack:D1']) {
      const transport = new FakeTransport();
      const relay = new Relay({ telegram: transport, slack: transport }, limits);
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
      assert.match(await errorOf('send_file', { filePath: 'empty.txt' }), /file is empty/);
      assert.match(await errorOf('send_file', { filePath: 'big.bin' }), /50\.0 MB, over the limit of 50 MB/);
      assert.deepEqual(transport.sent, [], 'nothing was sent');
      const ok = await relay.handle(call(2, 'report_to_majesty', { message: '😀'.repeat(400) }), s, alive());
      assert.notEqual(ok.response.result.isError, true, 'emoji count as one character each');
    }
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('platform failures share one prefix', async () => {
  const broken = new FakeTransport();
  broken.send = async () => { throw new Error('telegram sendMessage: Bad Gateway'); };
  const relay = new Relay({ telegram: broken }, limits);
  const outcome = await relay.handle(call(1, 'report_to_majesty', { message: 'x' }), session('a', 'telegram:42'), alive());
  assert.equal(text(outcome), 'delivery failed: telegram sendMessage: Bad Gateway');
});

test('tool descriptions state the limits', async () => {
  const relay = new Relay({}, limits);
  const outcome = await relay.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, session('a'), alive());
  const described = JSON.stringify(outcome.response.result.tools);
  assert.match(described, /max 400 characters/);
  assert.match(described, /max 100 characters/);
  assert.match(described, /max 50 MB/);
});

test('one session may send 5 messages a minute, of any kind', async () => {
  const slack = new FakeTransport();
  const relay = new Relay({ slack }, limits);
  for (let i = 1; i <= 5; i++) {
    const outcome = await relay.handle(call(i, 'report_to_majesty', { message: `m${i}` }), session('a'), alive());
    assert.notEqual(outcome.response.result.isError, true);
  }
  const sixth = await relay.handle(call(6, 'petition_majesty', { question: 'q' }), session('a'), alive());
  assert.match(text(sixth), /too many messages: 5 in the last minute, limit 5/);
  assert.equal(relay.petitions.pending('a'), 0);
  const other = await relay.handle(call(1, 'report_to_majesty', { message: 'b' }), session('b'), alive());
  assert.notEqual(other.response.result.isError, true, 'other sessions are unaffected');
  assert.equal(slack.sent.length, 6);
});

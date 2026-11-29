const test = require('node:test');
const assert = require('node:assert/strict');
const { Petitions, PetitionAborted } = require('../build/petitions.js');

const reply = (questionId, text = 'ok') => ({ chat: 'c', questionId, messageId: 'm', text });

test('a reply answers its petition and frees the slot', async () => {
  const petitions = new Petitions(1, 0);
  const pending = petitions.petition('s', 'slack', 'c', async () => 'q1', new AbortController().signal);
  await new Promise(setImmediate);
  assert.equal(petitions.pending('s'), 1);
  assert.equal(petitions.deliver('slack', reply('other')), false);
  assert.equal(petitions.deliver('telegram', reply('q1')), false, 'other platform');
  assert.equal(petitions.deliver('slack', reply('q1', 'yes')), true);
  assert.equal((await pending).text, 'yes');
  assert.equal(petitions.pending('s'), 0);
});

test('the per-session limit blocks only that session', async () => {
  const petitions = new Petitions(1, 0);
  const signal = new AbortController().signal;
  void petitions.petition('s', 'slack', 'c', async () => 'q1', signal);
  await assert.rejects(petitions.petition('s', 'slack', 'c', async () => 'q2', signal), /blocked for this session/);
  void petitions.petition('t', 'slack', 'c', async () => 'q3', signal);
  await new Promise(setImmediate);
  assert.equal(petitions.pending('t'), 1);
});

test('abort and timeout free the slot', async () => {
  const petitions = new Petitions(1, 30);
  const controller = new AbortController();
  const aborted = petitions.petition('s', 'slack', 'c', async () => 'q1', controller.signal);
  controller.abort(new PetitionAborted('cancelled', 'stop'));
  await assert.rejects(aborted, { kind: 'cancelled' });
  assert.equal(petitions.pending('s'), 0);

  const timedOut = petitions.petition('s', 'slack', 'c', async () => 'q2', new AbortController().signal);
  await assert.rejects(timedOut, { kind: 'timeout' });
  assert.equal(petitions.pending('s'), 0);
  assert.equal(petitions.deliver('slack', reply('q2')), false);
});

test('an abort while the question is still being posted is not lost', async () => {
  const petitions = new Petitions(1, 0);
  const controller = new AbortController();
  let finishPost;
  const pending = petitions.petition('s', 'slack', 'c', () => new Promise(r => (finishPost = r)), controller.signal);
  controller.abort(new PetitionAborted('client_gone', 'gone'));
  finishPost('q1');
  await assert.rejects(pending, { kind: 'client_gone' });
  assert.equal(petitions.pending('s'), 0);
});

test('a failed post frees the slot', async () => {
  const petitions = new Petitions(1, 0);
  const failing = petitions.petition('s', 'slack', 'c', async () => { throw new Error('down'); }, new AbortController().signal);
  await assert.rejects(failing, /down/);
  assert.equal(petitions.pending('s'), 0);
});

test('the timeout also covers a question that never finishes posting', async () => {
  const petitions = new Petitions(1, 30);
  const stuck = petitions.petition('s', 'slack', 'c', () => new Promise(() => {}), new AbortController().signal);
  await assert.rejects(stuck, { kind: 'timeout' });
  assert.equal(petitions.pending('s'), 0);
});

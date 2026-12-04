const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withAttachments, pruneAttachments } = require('../build/attachments.js');

test('attachments are saved and named in the text, or why they could not be', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-relay-test-'));
  try {
    const reply = { chat: 'D1', questionId: '1', messageId: '2.0', text: 'look',
      attachments: [{ name: '截图.jpg', ref: 'ok' }, { name: 'gone.pdf', ref: 'bad' }] };
    const fetchFile = async ref => {
      if (ref === 'bad') throw new Error('HTTP 404');
      return new TextEncoder().encode('jpeg').buffer;
    };
    const saved = await withAttachments(reply, fetchFile, dir);
    const file = path.join(dir, '2.0-截图.jpg');
    assert.equal(saved.text, `look\n(Attachment: ${file})\n(Attachment gone.pdf could not be saved: HTTP 404)`);
    assert.equal(saved.attachments, undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), 'jpeg');
    fs.utimesSync(file, new Date(0), new Date(0));
    pruneAttachments(7, dir);
    assert.equal(fs.existsSync(file), false, 'old files are pruned');
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

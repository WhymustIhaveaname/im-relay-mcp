const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { currentSession } = require('../build/lineage.js');

test('a session continued by a background agent, even twice, leads to the newest one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-relay-test-'));
  try {
    const roster = path.join(dir, 'roster.json');
    fs.writeFileSync(roster, JSON.stringify({ workers: {
      b: { sessionId: 'bbb', dispatch: { launch: { sessionId: '/p/-home-x/aaa.jsonl' } } },
      c: { sessionId: 'ccc', dispatch: { launch: { sessionId: '/p/-home-x/bbb.jsonl' } } },
      d: { sessionId: 'ddd', dispatch: { launch: { sessionId: 'ddd' } } },
    } }));
    assert.equal(currentSession('aaa', roster), 'ccc');
    assert.equal(currentSession('ddd', roster), 'ddd', 'a resumed agent keeps its session');
    assert.equal(currentSession('zzz', roster), 'zzz');
    assert.equal(currentSession('aaa', path.join(dir, 'missing.json')), 'aaa');
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

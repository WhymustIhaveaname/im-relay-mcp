const test = require('node:test');
const assert = require('node:assert/strict');
const { parseConfig, parseDestination } = require('../build/config.js');

test('destinations', () => {
  assert.deepEqual(parseDestination('telegram:-1001234'), { platform: 'telegram', chat: '-1001234' });
  assert.deepEqual(parseDestination(' slack:D0123456789 '), { platform: 'slack', chat: 'D0123456789' });
  assert.throws(() => parseDestination('slack:#general'), /bad Slack channel id/);
  assert.throws(() => parseDestination('telegram:@me'), /bad Telegram chat id/);
  assert.throws(() => parseDestination('discord:123'), /bad destination/);
});

test('limits default to unlimited petitions and a 24h timeout', () => {
  const config = parseConfig({});
  assert.equal(config.maxPendingPerSession, Infinity);
  assert.equal(config.petitionTimeoutMs, 24 * 60 * 60 * 1000);
  assert.equal(parseConfig({ PETITION_TIMEOUT_MS: 'off' }).petitionTimeoutMs, 0);
  assert.equal(parseConfig({ MAX_PENDING_PETITIONS_PER_SESSION: '1' }).maxPendingPerSession, 1);
  assert.equal(config.rememberMessagesDays, 7);
  assert.equal(config.minMessageIntervalS, 60);
  assert.equal(config.maxMessagesPerHour, 5);
  assert.equal(parseConfig({ MAX_MESSAGES_PER_HOUR: '20' }).maxMessagesPerHour, 20);
  assert.equal(parseConfig({ REMEMBER_MESSAGES_DAYS: '30' }).rememberMessagesDays, 30);
  assert.throws(() => parseConfig({ MAX_PENDING_PETITIONS_PER_SESSION: '-1' }));
});

test('Slack needs both tokens', () => {
  assert.throws(() => parseConfig({ SLACK_BOT_TOKEN: 'xoxb-1' }), /needs both/);
});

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
  assert.deepEqual(config.limits, { minIntervalS: 60, maxPerHour: 5, maxMessageChars: 400, maxCaptionChars: 100, maxFileMb: 50 });
  assert.equal(parseConfig({ MAX_MESSAGES_PER_HOUR: '20' }).limits.maxPerHour, 20);
  assert.equal(parseConfig({ MAX_FILE_MB: '200' }).limits.maxFileMb, 200);
  assert.throws(() => parseConfig({ MAX_MESSAGE_CHARS: '4k' }), /MAX_MESSAGE_CHARS must be a nonnegative integer/);
  assert.equal(parseConfig({ REMEMBER_MESSAGES_DAYS: '30' }).rememberMessagesDays, 30);
  assert.throws(() => parseConfig({ MAX_PENDING_PETITIONS_PER_SESSION: '-1' }));
});

test('hiding the tools from claude -p is off unless turned on', () => {
  assert.equal(parseConfig({}).hideFromPrintMode, false);
  assert.equal(parseConfig({ HIDE_FROM_PRINT_MODE: 'on' }).hideFromPrintMode, true);
  assert.throws(() => parseConfig({ HIDE_FROM_PRINT_MODE: 'yes' }), /HIDE_FROM_PRINT_MODE must be "on" or "off"/);
});

test('Slack needs both tokens', () => {
  assert.throws(() => parseConfig({ SLACK_BOT_TOKEN: 'xoxb-1' }), /needs both/);
});

test('DM_ROUTES maps direct-message chats to roles', () => {
  const routes = parseConfig({ DM_ROUTES: ' slack:D0123=butler  telegram:42=butler ' }).dmRoutes;
  assert.deepEqual([...routes], [['slack:D0123', 'butler'], ['telegram:42', 'butler']]);
  assert.equal(parseConfig({}).dmRoutes.size, 0, 'no routes, no direct messages taken');
  assert.throws(() => parseConfig({ DM_ROUTES: 'slack:D0123' }), /should be <platform>:<chat>=<role>/);
});

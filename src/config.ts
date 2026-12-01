import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parseEnv } from 'util';

export const PACKAGE_ROOT = path.resolve(__dirname, '..');
export const ENV_FILE = path.join(PACKAGE_ROOT, '.env');
export const LOG_FILE = path.join(PACKAGE_ROOT, 'daemon.log');

export type Platform = 'telegram' | 'slack';

export interface Destination {
  platform: Platform;
  chat: string;
}

export interface Config {
  telegramToken?: string;
  slackBotToken?: string;
  slackAppToken?: string;
  defaultTo?: string;
  maxPendingPerSession: number;
  petitionTimeoutMs: number;
  rememberMessagesDays: number;
  minMessageIntervalS: number;
  maxMessagesPerHour: number;
}

export function parseConfig(env: Record<string, string | undefined>): Config {
  const get = (name: string) => env[name]?.trim() || undefined;
  const config: Config = {
    telegramToken: get('TELEGRAM_TOKEN'),
    slackBotToken: get('SLACK_BOT_TOKEN'),
    slackAppToken: get('SLACK_APP_TOKEN'),
    defaultTo: get('DEFAULT_TO'),
    maxPendingPerSession: parseLimit(get('MAX_PENDING_PETITIONS_PER_SESSION')),
    petitionTimeoutMs: parseTimeout(get('PETITION_TIMEOUT_MS')),
    // How long replies to a sent message still reach the session that sent it.
    rememberMessagesDays: parseCount('REMEMBER_MESSAGES_DAYS', get('REMEMBER_MESSAGES_DAYS'), 7),
    // Defaults for every session; a project's --min-interval / --max-per-hour override them.
    minMessageIntervalS: parseCount('MIN_MESSAGE_INTERVAL_S', get('MIN_MESSAGE_INTERVAL_S'), 60),
    maxMessagesPerHour: parseCount('MAX_MESSAGES_PER_HOUR', get('MAX_MESSAGES_PER_HOUR'), 5),
  };
  if (Boolean(config.slackBotToken) !== Boolean(config.slackAppToken)) {
    throw new Error('Slack needs both SLACK_BOT_TOKEN and SLACK_APP_TOKEN');
  }
  return config;
}

export function loadConfig(): Config {
  return parseConfig(parseEnv(fs.readFileSync(ENV_FILE, 'utf8')));
}

// Unset or "unlimited" means no per-session cap on unanswered petitions.
function parseLimit(raw: string | undefined): number {
  if (!raw || /^(?:inf|infinity|unlimited)$/i.test(raw)) return Infinity;
  if (!/^\d+$/.test(raw)) {
    throw new Error('MAX_PENDING_PETITIONS_PER_SESSION must be a nonnegative integer or "unlimited"');
  }
  return Number(raw);
}

// setTimeout fires at once for delays above 2^31-1 ms (about 24.8 days).
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Unset means 24h; 0/off disables the backstop.
function parseTimeout(raw: string | undefined): number {
  if (!raw) return 24 * 60 * 60 * 1000;
  if (/^(?:0|off|none)$/i.test(raw)) return 0;
  if (!/^\d+$/.test(raw) || Number(raw) > MAX_TIMEOUT_MS) {
    throw new Error(`PETITION_TIMEOUT_MS must be an integer from 0 to ${MAX_TIMEOUT_MS} (ms), or "off"`);
  }
  return Number(raw);
}

export function parseCount(name: string, raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a nonnegative integer, not "${raw}"`);
  return Number(raw);
}

export function parseDestination(raw: string): Destination {
  const match = /^(telegram|slack):(\S+)$/.exec(raw.trim());
  if (!match) {
    throw new Error(`bad destination "${raw}": expected telegram:<chat_id> or slack:<channel_id>`);
  }
  const [, platform, chat] = match;
  if (platform === 'telegram' && !/^-?\d+$/.test(chat)) {
    throw new Error(`bad Telegram chat id "${chat}": expected an integer`);
  }
  if (platform === 'slack' && !/^[CDG][A-Z0-9]+$/.test(chat)) {
    throw new Error(`bad Slack channel id "${chat}": expected C…, D… or G…`);
  }
  return { platform: platform as Platform, chat };
}

// Clients reach the daemon through a socket in a directory only the owner can
// enter, so no other local user can talk to it or impersonate it.
export const RUN_DIR = path.join(PACKAGE_ROOT, 'run');
export const SOCKET_FILE = path.join(RUN_DIR, 'daemon.sock');
export const DB_FILE = path.join(RUN_DIR, 'relay.db');

// One daemon per install. Whoever binds this abstract socket is the daemon;
// the kernel releases it when the process dies, so it can never go stale. It
// is only a lock: someone else squatting on it can stop the daemon from
// starting, but carries no traffic.
export function lockName(): string {
  const id = crypto.createHash('sha256').update(PACKAGE_ROOT).digest('hex').slice(0, 16);
  return `\0im-relay-lock-${id}`;
}

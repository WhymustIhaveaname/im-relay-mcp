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

// Per-session limits: each one's .env variable, the flag a project's
// .mcp.json can override it with, and its default.
export const LIMITS = {
  minIntervalS: { env: 'MIN_MESSAGE_INTERVAL_S', flag: '--min-interval', fallback: 60 },
  maxPerHour: { env: 'MAX_MESSAGES_PER_HOUR', flag: '--max-per-hour', fallback: 5 },
  maxMessageChars: { env: 'MAX_MESSAGE_CHARS', flag: '--max-message-chars', fallback: 400 },
  maxCaptionChars: { env: 'MAX_CAPTION_CHARS', flag: '--max-caption-chars', fallback: 100 },
  maxFileMb: { env: 'MAX_FILE_MB', flag: '--max-file-mb', fallback: 50 },
} as const;

export type Limits = Record<keyof typeof LIMITS, number>;

// Sessions run with `claude -p` are started by a script or by another agent,
// not by Your Majesty. Turned on, this hides the tools from them; a project's
// flag overrides .env's setting.
export const HIDE_FROM_PRINT_MODE = { env: 'HIDE_FROM_PRINT_MODE', flag: '--hide-from-print-mode' } as const;

// Reads every limit with `read(its definition)`, falling back to `base`.
export function readLimits(read: (limit: (typeof LIMITS)[keyof Limits]) => string | undefined, base?: Limits): Limits {
  return Object.fromEntries(
    Object.entries(LIMITS).map(([name, limit]) => [
      name,
      parseCount(base ? limit.flag : limit.env, read(limit), base ? base[name as keyof Limits] : limit.fallback),
    ]),
  ) as Limits;
}

export interface Config {
  telegramToken?: string;
  slackBotToken?: string;
  slackAppToken?: string;
  defaultTo?: string;
  maxPendingPerSession: number;
  petitionTimeoutMs: number;
  rememberMessagesDays: number;
  // Defaults for every session; a project's flags override them.
  limits: Limits;
  // Off by default; a project's flag overrides it.
  hideFromPrintMode: boolean;
  // Direct-message chats ("platform:chat") and the role whose session takes
  // what is said in them.
  dmRoutes: Map<string, string>;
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
    limits: readLimits(limit => get(limit.env)),
    hideFromPrintMode: parseSwitch(HIDE_FROM_PRINT_MODE.env, get(HIDE_FROM_PRINT_MODE.env), false),
    dmRoutes: parseRoutes(get('DM_ROUTES')),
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

// DM_ROUTES="slack:D0123=assistant telegram:42=assistant"
function parseRoutes(raw: string | undefined): Map<string, string> {
  const routes = new Map<string, string>();
  for (const entry of (raw ?? '').split(/\s+/).filter(Boolean)) {
    const at = entry.lastIndexOf('=');
    if (at <= 0 || at === entry.length - 1) {
      throw new Error(`DM_ROUTES entry "${entry}" should be <platform>:<chat>=<role>`);
    }
    const { platform, chat } = parseDestination(entry.slice(0, at));
    routes.set(`${platform}:${chat}`, entry.slice(at + 1));
  }
  return routes;
}

export function parseCount(name: string, raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a nonnegative integer, not "${raw}"`);
  return Number(raw);
}

export function parseSwitch(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  if (raw !== 'on' && raw !== 'off') throw new Error(`${name} must be "on" or "off", not "${raw}"`);
  return raw === 'on';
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
// Files that came with messages, saved for agents to read.
export const FILES_DIR = path.join(RUN_DIR, 'files');

// One daemon per install. Whoever binds this abstract socket is the daemon;
// the kernel releases it when the process dies, so it can never go stale. It
// is only a lock: someone else squatting on it can stop the daemon from
// starting, but carries no traffic.
export function lockName(): string {
  const id = crypto.createHash('sha256').update(PACKAGE_ROOT).digest('hex').slice(0, 16);
  return `\0im-relay-lock-${id}`;
}

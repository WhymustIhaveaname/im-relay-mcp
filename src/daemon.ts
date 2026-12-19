// The one long-lived process per install. It owns the bot connections
// (Telegram allows a single poller per token; Slack spreads events across all
// open Socket Mode connections), so every agent session goes through it.
import * as dns from 'dns';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import { DB_FILE, ENV_FILE, RUN_DIR, SOCKET_FILE, loadConfig, lockName } from './config';
import { PetitionAborted } from './petitions';
import { Outcome, Relay, Session } from './relay';
import { Store } from './store';
import { pruneAttachments } from './attachments';
import { usageTable, usageView } from './home';
import { Slack } from './slack';
import { Telegram } from './telegram';
import { Transport, log } from './transport';

// Telegram and Slack both publish AAAA records; on a host whose IPv6 route is
// dead, trying those first makes every call fail.
dns.setDefaultResultOrder('ipv4first');

// A stray rejection must not take every pending petition down with it.
process.on('unhandledRejection', err => log('unhandled rejection:', err));

const config = loadConfig();
let telegram: Telegram | undefined;
let slack: Slack | undefined;
const transports: { telegram?: Transport; slack?: Transport } = {};
fs.mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
pruneAttachments(config.rememberMessagesDays);
setInterval(() => pruneAttachments(config.rememberMessagesDays), 6 * 60 * 60 * 1000).unref();
const relay = new Relay(transports, { ...config, store: new Store(DB_FILE, config.rememberMessagesDays) });

function parseFlags(raw: string): Record<string, string> {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => (body += chunk));
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

async function serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method === 'POST' && req.url === '/stop') {
    res.end(() => shutdown('stop requested'));
    return;
  }
  if (req.method === 'POST' && req.url === '/delivered') {
    const { id, ok, error } = JSON.parse(await readBody(req));
    relay.confirm(id, ok, error);
    res.end();
    return;
  }
  if (req.method !== 'POST' || (req.url !== '/mcp' && req.url !== '/inbox')) {
    res.writeHead(404).end();
    return;
  }

  const header = (name: string) => decodeURIComponent(String(req.headers[name] ?? ''));
  const session: Session = {
    id: header('x-relay-session'),
    to: header('x-relay-to'),
    cwd: header('x-relay-cwd'),
    flags: parseFlags(header('x-relay-flags')),
    role: header('x-relay-role'),
    printMode: header('x-relay-print-mode') === 'yes',
  };

  // A client that hangs up mid-petition will never read the answer; abort so
  // the petition gives back its slot.
  const clientGone = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone.abort(new PetitionAborted('client_gone', 'MCP client closed the connection'));
    }
  });

  let outcome: Outcome | null;
  if (req.url === '/inbox') {
    outcome = await relay.nextReply(session, clientGone.signal);
  } else {
    let request: any;
    try {
      request = JSON.parse(await readBody(req));
    } catch {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }
    outcome = await relay.handle(request, session, clientGone.signal);
  }
  if (!outcome) {
    if (!res.destroyed) res.writeHead(202).end();
  } else if (res.destroyed) {
    log(`dropping a response to session ${session.id}: client already gone`);
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(outcome.response), () => void outcome.afterFlush?.());
  }
}

function shutdown(why: string): void {
  log(`shutting down: ${why}`);
  telegram?.stop();
  void slack?.stop();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

const DAY_MS = 24 * 60 * 60 * 1000;
const usage = () => usageTable(relay.usageSince(Date.now() - DAY_MS), relay.usageSince(Date.now() - 7 * DAY_MS));

function startBots(): void {
  if (config.telegramToken) {
    telegram = new Telegram(config.telegramToken, relay.replyHandler('telegram'), usage);
    transports.telegram = telegram;
    telegram.start();
  }
  if (config.slackBotToken && config.slackAppToken) {
    slack = new Slack(config.slackBotToken, config.slackAppToken, relay.replyHandler('slack'), () => usageView(usage()));
    transports.slack = slack;
    slack.start();
  }
  // Polling, not fs.watch: editors replace .env by rename, which fs.watch misses.
  fs.watchFile(ENV_FILE, { interval: 2000 }, (now, before) => {
    if (now.mtimeMs !== before.mtimeMs || now.ino !== before.ino) {
      shutdown('.env changed; the next request starts a daemon with the new settings');
    }
  });
}

function serveClients(): void {
  fs.chmodSync(RUN_DIR, 0o700);
  // Holding the lock means any socket file left here belongs to a dead daemon.
  fs.rmSync(SOCKET_FILE, { force: true });
  const server = http.createServer((req, res) => {
    serve(req, res).catch(err => {
      log('request failed:', err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  // Petitions keep a request open for hours.
  server.requestTimeout = 0;
  server.listen(SOCKET_FILE, () => {
    log(`serving on ${SOCKET_FILE} (pid ${process.pid})`);
    startBots();
  });
}

// Take the lock before touching the socket file or any bot: a daemon that
// loses a spawn race must leave without disturbing the winner.
const lock = net.createServer();
lock.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EADDRINUSE') throw err;
  log('another daemon holds the lock; exiting');
  process.exit(0);
});
lock.listen(lockName(), serveClients);

// The stdio MCP server an agent launches. It forwards each JSON-RPC message
// to the shared daemon, starting the daemon if none is running.
//
//   im-relay [--to telegram:<chat_id> | --to slack:<channel_id>]
//   im-relay stop
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as readline from 'readline';
import { LOG_FILE, PACKAGE_ROOT, SOCKET_FILE, loadConfig } from './config';
import { sleep } from './transport';

const SPAWN_WAIT_MS = 10_000;

const config = loadConfig();
const argv = process.argv.slice(2);
const toFlag = argv.indexOf('--to');
// A --to without a value must not fall back to DEFAULT_TO.
const to = toFlag >= 0 ? argv[toFlag + 1] ?? '' : config.defaultTo ?? '';

const headers = {
  'Content-Type': 'application/json',
  'X-Relay-Session': crypto.randomUUID(),
  'X-Relay-To': encodeURIComponent(to),
  'X-Relay-Cwd': encodeURIComponent(process.cwd()),
};

interface DaemonResponse {
  status: number;
  body: string;
}

function post(urlPath: string, body: string): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCKET_FILE, path: urlPath, method: 'POST', headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function isNotRunning(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ECONNREFUSED' || code === 'ENOENT';
}

let lastSpawn = 0;
function spawnDaemon(): void {
  // Concurrent requests share one spawn; extra daemons would exit anyway.
  if (Date.now() - lastSpawn < SPAWN_WAIT_MS) return;
  lastSpawn = Date.now();
  const logFd = fs.openSync(LOG_FILE, 'a', 0o600);
  spawn(process.execPath, [path.join(__dirname, 'daemon.js')], {
    cwd: PACKAGE_ROOT,
    detached: true,
    stdio: ['ignore', logFd, logFd],
  }).unref();
  fs.closeSync(logFd);
}

// A refused connection means the request never reached a daemon, so retrying
// it after spawning one cannot deliver it twice.
async function postToDaemon(urlPath: string, body: string): Promise<DaemonResponse> {
  const deadline = Date.now() + SPAWN_WAIT_MS;
  for (;;) {
    try {
      return await post(urlPath, body);
    } catch (err) {
      if (!isNotRunning(err) || Date.now() > deadline) {
        throw new Error(`cannot reach the im-relay daemon (${(err as Error).message}); see ${LOG_FILE}`);
      }
      spawnDaemon();
    }
    await sleep(200);
  }
}

function write(message: object | string): void {
  process.stdout.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
}

async function forward(line: string): Promise<void> {
  let id: unknown;
  try {
    id = JSON.parse(line).id;
  } catch {
    // The daemon answers the parse error.
  }
  try {
    const res = await postToDaemon('/mcp', line);
    if (res.status === 200) write(res.body);
    else if (res.status !== 202) throw new Error(`daemon answered HTTP ${res.status}`);
  } catch (err) {
    const message = `im-relay: ${(err as Error).message}`;
    console.error(message);
    // Without a response the agent would wait on this request forever.
    if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32603, message } });
  }
}

async function stop(): Promise<void> {
  try {
    const res = await post('/stop', '');
    console.log(res.status === 200 ? 'im-relay daemon stopped' : `daemon answered HTTP ${res.status}`);
  } catch (err) {
    if (!isNotRunning(err)) throw err;
    console.log('im-relay daemon is not running');
  }
}

if (argv[0] === 'stop') {
  void stop();
} else {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', line => {
    if (line.trim()) void forward(line);
  });
  // The agent is gone; exiting drops our connections, which aborts any
  // petition still waiting on its behalf.
  lines.on('close', () => process.exit(0));
}

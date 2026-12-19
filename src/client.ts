// The stdio MCP server an agent launches. It forwards each JSON-RPC message
// to the shared daemon, starting the daemon if none is running.
//
//   im-relay [--to telegram:<chat_id> | --to slack:<channel_id>] [--<limit> <n> ...]  (see LIMITS in config.ts)
//   im-relay stop
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import * as readline from 'readline';
import { HIDE_FROM_PRINT_MODE, LIMITS, LOG_FILE, PACKAGE_ROOT, SOCKET_FILE, loadConfig } from './config';
import { carriedSession, inPrintMode } from './lineage';
import { sleep } from './transport';

const SPAWN_WAIT_MS = 10_000;
// How often a wait for replies checks whether /resume moved the session on.
const RESUME_CHECK_MS = 2_000;

const config = loadConfig();
const argv = process.argv.slice(2);
// A flag given without a value reads as '' and must not fall back to .env.
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] ?? '' : undefined);
const to = flag('--to') ?? config.defaultTo ?? '';
const inbox = process.env.CLAUDE_CODE_MESSAGING_SOCKET;

// Claude Code's own session id, so replies can still find a resumed session.
// CLAUDE_CODE_SESSION_ID names the session Claude Code started with, which
// /resume may have left since.
const startedAs = process.env.CLAUDE_CODE_SESSION_ID ?? crypto.randomUUID();
const sessionId = () => (inbox && carriedSession(process.ppid, inbox)) || startedAs;

const headers = {
  'Content-Type': 'application/json',
  'X-Relay-To': encodeURIComponent(to),
  // The settings the project's .mcp.json sets; .env's apply to the rest.
  'X-Relay-Flags': encodeURIComponent(
    JSON.stringify(
      Object.fromEntries(
        [...Object.values(LIMITS).map(limit => limit.flag), HIDE_FROM_PRINT_MODE.flag].flatMap(f =>
          flag(f) === undefined ? [] : [[f, flag(f)]],
        ),
      ),
    ),
  ),
  'X-Relay-Print-Mode': inPrintMode(process.ppid) ? 'yes' : 'no',
  'X-Relay-Cwd': encodeURIComponent(process.cwd()),
  // The role this session plays, if any, for DM_ROUTES.
  'X-Relay-Role': encodeURIComponent(process.env.IM_RELAY_ROLE ?? ''),
};

interface DaemonResponse {
  status: number;
  body: string;
}

function post(urlPath: string, body: string, signal?: AbortSignal): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const options = {
      socketPath: SOCKET_FILE,
      path: urlPath,
      method: 'POST',
      headers: { ...headers, 'X-Relay-Session': sessionId() },
      signal,
    };
    const req = http.request(options, res => {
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
  const daemon = [process.execPath, '--disable-warning=ExperimentalWarning', path.join(__dirname, 'daemon.js')];
  // Create the log owner-only before anything appends to it.
  fs.closeSync(fs.openSync(LOG_FILE, 'a', 0o600));
  const spawnDetached = () => {
    const logFd = fs.openSync(LOG_FILE, 'a');
    spawn(daemon[0], daemon.slice(1), { cwd: PACKAGE_ROOT, detached: true, stdio: ['ignore', logFd, logFd] }).unref();
    fs.closeSync(logFd);
  };
  // A systemd unit of its own keeps the daemon out of this session's cgroup,
  // so killing the session as a whole does not take the daemon with it.
  // Only without systemd-run fall back to a plain detached process: when it
  // fails, it is usually because another client's spawn already created the
  // unit, and a detached daemon could then win the lock instead.
  const run = spawn(
    'systemd-run',
    ['--user', '--quiet', '--collect', '--unit=im-relay', `--working-directory=${PACKAGE_ROOT}`,
      `--property=StandardOutput=append:${LOG_FILE}`, `--property=StandardError=append:${LOG_FILE}`, ...daemon],
    { stdio: 'ignore' },
  );
  run.on('error', spawnDetached);
}

// A refused connection means the request never reached a daemon, so retrying
// it after spawning one cannot deliver it twice.
async function postToDaemon(urlPath: string, body: string, signal?: AbortSignal): Promise<DaemonResponse> {
  const deadline = Date.now() + SPAWN_WAIT_MS;
  for (;;) {
    try {
      return await post(urlPath, body, signal);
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

// Replies to this session's messages come back here and go into the
// session's inbox. Written by the session's own child process, they are
// delivered even when the session bypasses permission prompts.
async function relayReplies(inbox: string): Promise<void> {
  for (;;) {
    try {
      const res = await nextReply();
      if (res.status !== 200) continue;
      const { id, text } = JSON.parse(res.body);
      const error = await tellSession(inbox, text).then(() => undefined, (err: Error) => err.message);
      await postToDaemon('/delivered', JSON.stringify({ id, ok: !error, error }));
    } catch (err) {
      console.error(`im-relay: ${(err as Error).message}`);
      await sleep(1_000);
    }
  }
}

// Waits for the next reply as the session Claude Code carries; if /resume
// moves Claude Code to another session meanwhile, waits as that one instead.
async function nextReply(): Promise<DaemonResponse> {
  for (;;) {
    const session = sessionId();
    const resumed = new AbortController();
    const check = setInterval(() => {
      if (sessionId() !== session) resumed.abort();
    }, RESUME_CHECK_MS);
    try {
      return await postToDaemon('/inbox', '', resumed.signal);
    } catch (err) {
      if (!resumed.signal.aborted) throw err;
    } finally {
      clearInterval(check);
    }
  }
}

function tellSession(inbox: string, text: string): Promise<void> {
  const content = `<cross-session-message from-name="Your Majesty">\n${text}\n</cross-session-message>`;
  const message = { type: 'user', message: { role: 'user', content }, priority: 'next', msg_id: crypto.randomUUID() };
  return new Promise((resolve, reject) => {
    const socket = net.connect(inbox, () => socket.end(`${JSON.stringify(message)}\n`, resolve));
    socket.on('error', reject);
  });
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
  if (inbox) void relayReplies(inbox);
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', line => {
    if (line.trim()) void forward(line);
  });
  // The agent is gone; exiting drops our connections, which aborts any
  // petition still waiting on its behalf.
  lines.on('close', () => process.exit(0));
}

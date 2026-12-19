import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Claude Code's background daemon lists its agents here. An agent that ran
// out of context goes on as a new session, launched from the old session's
// transcript; the roster records which.
const ROSTER_FILE = path.join(os.homedir(), '.claude', 'daemon', 'roster.json');
// Claude Code keeps a record of each of its running processes here, naming
// the session the process carries now.
const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

// Whether the Claude Code process `pid` runs in print mode (`claude -p`), as
// its arguments say. Neither CLAUDE_CODE_ENTRYPOINT nor Claude Code's record
// can tell: a `claude -p` started from another session's shell inherits that
// session's entrypoint.
export function inPrintMode(pid: number, procDir = '/proc'): boolean {
  let args: string[];
  try {
    args = fs.readFileSync(path.join(procDir, String(pid), 'cmdline'), 'utf8').split('\0').slice(1);
  } catch {
    return false;
  }
  const options = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
  return options.some(arg => arg === '-p' || arg === '--print');
}

// The session the Claude Code process `pid`, listening at `inbox`, carries
// now: /resume switches a running Claude Code to another session without
// restarting its MCP servers. Undefined if there is no such record.
export function carriedSession(pid: number, inbox: string, sessionsDir = SESSIONS_DIR): string | undefined {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${pid}.json`), 'utf8'));
    if (record.messagingSocketPath === inbox && typeof record.sessionId === 'string') return record.sessionId;
  } catch {
    // Not run by Claude Code, or by one that keeps no such record.
  }
  return undefined;
}

// The session now carrying on the work `session` was doing: `session` itself
// unless a background agent continued it, possibly more than once.
export function currentSession(session: string, rosterFile = ROSTER_FILE): string {
  let workers: any[];
  try {
    workers = Object.values(JSON.parse(fs.readFileSync(rosterFile, 'utf8')).workers ?? {});
  } catch {
    return session;
  }
  const seen = new Set([session]);
  for (let current = session; ; ) {
    const next = workers.find(w => {
      const from = w?.dispatch?.launch?.sessionId;
      return typeof from === 'string' && from.includes(current) && !seen.has(w.sessionId);
    })?.sessionId;
    if (typeof next !== 'string') return current;
    seen.add(next);
    current = next;
  }
}

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Claude Code's background daemon lists its agents here. An agent that ran
// out of context goes on as a new session, launched from the old session's
// transcript; the roster records which.
const ROSTER_FILE = path.join(os.homedir(), '.claude', 'daemon', 'roster.json');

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

import { DatabaseSync } from 'node:sqlite';
import type { Destination, Platform } from './config';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Which agent session sent each message, so a reply to the message can be
// handed to that session. Kept for a set number of days.
export class Store {
  private readonly db: DatabaseSync;
  private readonly keepMs: number;

  constructor(file: string, keepDays: number) {
    this.keepMs = keepDays * 24 * 60 * 60 * 1000;
    this.db = new DatabaseSync(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS sent (
      platform TEXT, chat TEXT, message TEXT, session TEXT, at INTEGER,
      PRIMARY KEY (platform, chat, message))`);
    this.db.exec('CREATE TABLE IF NOT EXISTS dm_chats (session TEXT PRIMARY KEY, platform TEXT, chat TEXT)');
    this.db.exec('CREATE TABLE IF NOT EXISTS events (at INTEGER, kind TEXT)');
  }

  // One use of a feature, for the usage numbers; kept for a week.
  countEvent(kind: string): void {
    this.db.prepare('DELETE FROM events WHERE at < ?').run(Date.now() - WEEK_MS);
    this.db.prepare('INSERT INTO events VALUES (?, ?)').run(Date.now(), kind);
  }

  eventsSince(at: number): Record<string, number> {
    const rows = this.db.prepare('SELECT kind, COUNT(*) AS n FROM events WHERE at >= ? GROUP BY kind').all(at) as {
      kind: string;
      n: number;
    }[];
    return Object.fromEntries(rows.map(row => [row.kind, row.n]));
  }

  // The direct-message chat a session was last sent a message in, where it
  // answers from then on; kept across daemon restarts.
  setDmChat(session: string, dest: Destination): void {
    this.db.prepare('INSERT OR REPLACE INTO dm_chats VALUES (?, ?, ?)').run(session, dest.platform, dest.chat);
  }

  dmChatOf(session: string): Destination | undefined {
    return this.db.prepare('SELECT platform, chat FROM dm_chats WHERE session = ?').get(session) as
      | Destination
      | undefined;
  }

  record(platform: Platform, chat: string, message: string, session: string): void {
    this.db.prepare('DELETE FROM sent WHERE at < ?').run(Date.now() - this.keepMs);
    this.db
      .prepare('INSERT OR REPLACE INTO sent VALUES (?, ?, ?, ?, ?)')
      .run(platform, chat, message, session, Date.now());
  }

  sessionOf(platform: Platform, chat: string, message: string): string | undefined {
    const row = this.db
      .prepare('SELECT session FROM sent WHERE platform = ? AND chat = ? AND message = ? AND at >= ?')
      .get(platform, chat, message, Date.now() - this.keepMs) as { session: string } | undefined;
    return row?.session;
  }
}

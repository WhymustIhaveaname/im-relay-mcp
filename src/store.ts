import { DatabaseSync } from 'node:sqlite';
import type { Platform } from './config';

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

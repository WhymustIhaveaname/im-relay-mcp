// What the relay needs from a chat platform. `chat` is the platform's own id
// for a conversation: a Telegram chat id or a Slack channel id.
export interface Transport {
  send(chat: string, text: string): Promise<void>;
  // Posts a question and returns the id of the posted message; replies are
  // matched against that id.
  ask(chat: string, text: string): Promise<string>;
  sendFile(chat: string, filePath: string, caption?: string): Promise<void>;
  // Marks a reply as received.
  acknowledge(chat: string, messageId: string): Promise<void>;
}

export interface Reply {
  chat: string;
  // Id of the question message this replies to.
  questionId: string;
  // Id of the reply message itself, for acknowledge().
  messageId: string;
  text: string;
}

export type ReplyHandler = (reply: Reply) => void;

export const QUESTION_TAG = '#needs_reply';

// Appended to a reply that came with attachments, which are not forwarded.
export const ATTACHMENT_NOTE = '(This reply came with an attachment, which was not forwarded.)';

export function log(...args: unknown[]): void {
  console.error(new Date().toISOString(), ...args);
}

// Short, single-line form of a message body for the log.
export function preview(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  return JSON.stringify(flat.length > 80 ? `${flat.slice(0, 80)}…` : flat);
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

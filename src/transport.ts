// What the relay needs from a chat platform. `chat` is the platform's own id
// for a conversation: a Telegram chat id or a Slack channel id. Sending
// returns the id of the posted message, which replies are matched against.
export interface Transport {
  // With `inReplyTo`, the message goes where that reply was: into its
  // thread on Slack, as a Reply to it on Telegram.
  send(chat: string, text: string, inReplyTo?: Reply): Promise<string>;
  ask(chat: string, text: string): Promise<string>;
  // Undefined when the platform does not say which message carries the file.
  sendFile(chat: string, filePath: string, caption?: string): Promise<string | undefined>;
  react(chat: string, messageId: string, reaction: Reaction): Promise<void>;
}

// 'seen': the relay has the reply and is passing it on; replaced by one of
// the others once that is settled. 'received': the agent has the reply.
// 'gone': the session it was for is no longer running. 'failed': it could not
// be delivered for any other reason.
export type Reaction = 'seen' | 'received' | 'gone' | 'failed';

export interface Reply {
  chat: string;
  // Id of the message this replies to; its own id for a direct message.
  questionId: string;
  // Id of the reply message itself, for react().
  messageId: string;
  text: string;
  // Sent straight to the bot in a private chat rather than as a reply.
  direct?: boolean;
  // Files that came with it, `ref` as the platform knows them; saved, and
  // named in the text, before the relay gets the reply.
  attachments?: { name: string; ref: string }[];
}

export type ReplyHandler = (reply: Reply) => void;

export const QUESTION_TAG = '#needs_reply';

// How long to wait for the platform to answer. A timeout does not mean the
// message was not delivered, so give a slow platform time to say for sure.
export const SEND_TIMEOUT_MS = 120_000;
export const UPLOAD_TIMEOUT_MS = 10 * 60_000;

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

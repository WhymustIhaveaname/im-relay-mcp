import * as path from 'path';
import { SocketModeClient, LogLevel as SocketLogLevel } from '@slack/socket-mode';
import { LogLevel, WebClient } from '@slack/web-api';
import { ATTACHMENT_NOTE, QUESTION_TAG, Reaction, Reply, ReplyHandler, Transport, log } from './transport';

const CONNECT_WAIT_MS = 30_000;

interface MessageEvent {
  type: string;
  subtype?: string;
  channel: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  files?: unknown[];
}

// Slack requires these three characters escaped in message text.
function escape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Undo Slack's escaping and turn <url> / <url|label> links back into plain urls.
function unescape(text: string): string {
  return text
    .replace(/<((?:https?|mailto):[^|>]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// A reply is a message from anyone but a bot inside the thread of one of our
// messages. Edits, deletions and other subtypes are not replies; a reply also
// sent to the channel ("thread_broadcast") or carrying files still is.
export function slackReply(event: MessageEvent): Reply | null {
  if (event.type !== 'message') return null;
  if (event.subtype && event.subtype !== 'thread_broadcast' && event.subtype !== 'file_share') return null;
  if (event.bot_id) return null;
  if (!event.thread_ts || event.thread_ts === event.ts) return null;
  let text = unescape(event.text ?? '');
  if (event.files?.length) text = `${text}\n${ATTACHMENT_NOTE}`.trim();
  if (!text) return null;
  return { chat: event.channel, questionId: event.thread_ts, messageId: event.ts, text };
}

export class Slack implements Transport {
  private readonly web: WebClient;
  private readonly socket: SocketModeClient;
  private connected: Promise<unknown> | undefined;

  constructor(botToken: string, appToken: string, private readonly onReply: ReplyHandler) {
    // No retries: a retried chat.postMessage can post a question twice, and
    // only the copy whose id we recorded would accept a reply.
    this.web = new WebClient(botToken, { logLevel: LogLevel.WARN, timeout: 120_000, retryConfig: { retries: 0 } });
    this.socket = new SocketModeClient({ appToken, logLevel: SocketLogLevel.WARN });
    this.socket.on('message', ({ ack, event }: { ack: () => Promise<void>; event: MessageEvent }) => {
      const reply = slackReply(event);
      if (reply) this.onReply(reply);
      // An unacknowledged event is redelivered, and a second copy of a reply
      // matches no petition, so a failed ack is harmless.
      ack().catch(err => log('slack: ack failed:', (err as Error).message));
    });
  }

  start(): void {
    // The socket client keeps retrying a lost connection by itself; start()
    // only rejects on errors retrying cannot fix, such as a revoked token.
    this.connected = this.socket.start();
    this.connected.then(
      () => log('slack: connected'),
      err => log('slack: cannot connect:', (err as Error).message),
    );
  }

  // Until the first connection is up no reply could reach us, so a question
  // must not be posted yet.
  private async whenConnected(): Promise<void> {
    if (!this.connected) throw new Error('slack: not started');
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('slack: still not connected, so no reply could arrive')), CONNECT_WAIT_MS);
    });
    try {
      await Promise.race([this.connected, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    await this.socket.disconnect();
  }

  async send(chat: string, text: string): Promise<string> {
    const res = await this.web.chat.postMessage({ channel: chat, text: escape(text), mrkdwn: false });
    return res.ts as string;
  }

  async ask(chat: string, text: string): Promise<string> {
    await this.whenConnected();
    const res = await this.web.chat.postMessage({
      channel: chat,
      text: escape(`${QUESTION_TAG}\n${text}`),
      mrkdwn: false,
    });
    return res.ts as string;
  }

  async sendFile(chat: string, filePath: string, caption?: string): Promise<string | undefined> {
    const res = await this.web.filesUploadV2({
      channel_id: chat,
      file: filePath,
      filename: path.basename(filePath),
      initial_comment: caption === undefined ? undefined : escape(caption),
    });
    // Slack shares an uploaded file asynchronously, so the message carrying it
    // may not be known yet.
    const shares = res.files[0]?.files?.[0]?.shares as Record<string, Record<string, { ts?: string }[]>> | undefined;
    return (shares?.private?.[chat] ?? shares?.public?.[chat])?.[0]?.ts;
  }

  async react(chat: string, messageId: string, reaction: Reaction): Promise<void> {
    const name = reaction === 'received' ? 'ok_hand' : 'ghost';
    await this.web.reactions.add({ channel: chat, timestamp: messageId, name });
  }
}

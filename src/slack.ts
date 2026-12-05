import * as path from 'path';
import { withAttachments } from './attachments';
import { SocketModeClient, LogLevel as SocketLogLevel } from '@slack/socket-mode';
import { LogLevel, WebClient } from '@slack/web-api';
import {
  QUESTION_TAG,
  Reaction,
  Reply,
  ReplyHandler,
  SEND_TIMEOUT_MS,
  Transport,
  UPLOAD_TIMEOUT_MS,
  log,
  sleep,
} from './transport';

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
  parent_user_id?: string;
  channel_type?: string;
  files?: { name?: string; url_private_download?: string; url_private?: string }[];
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

// A message from anyone but a bot counts if it is in the thread of a message
// our bot posted, or, in a direct message with the bot, sent straight to it
// (including in the thread of one's own earlier message there).
// Edits, deletions and other subtypes do not count; a reply also sent to the
// channel ("thread_broadcast") or carrying files still does.
export function slackReply(event: MessageEvent, botUserId: string | undefined): Reply | null {
  if (event.type !== 'message') return null;
  if (event.subtype && event.subtype !== 'thread_broadcast' && event.subtype !== 'file_share') return null;
  if (event.bot_id) return null;
  const inThread = event.thread_ts !== undefined && event.thread_ts !== event.ts;
  const toBot = inThread && event.parent_user_id === botUserId;
  const direct = !toBot && event.channel_type === 'im';
  if (!toBot && !direct) return null;
  const text = unescape(event.text ?? '');
  const attachments = (event.files ?? []).map(f => ({ name: f.name ?? 'file', ref: f.url_private_download ?? f.url_private ?? '' }));
  if (!text && !attachments.length) return null;
  return {
    chat: event.channel,
    questionId: event.thread_ts ?? event.ts,
    messageId: event.ts,
    text,
    ...(direct && { direct }),
    ...(attachments.length && { attachments }),
  };
}

export class Slack implements Transport {
  private readonly web: WebClient;
  private readonly uploads: WebClient;
  private readonly socket: SocketModeClient;
  private connected: Promise<unknown> | undefined;
  private botUserId: string | undefined;

  constructor(
    private readonly botToken: string,
    appToken: string,
    private readonly onReply: ReplyHandler,
    homeView: () => object,
  ) {
    // No retries: a retried chat.postMessage can post a question twice, and
    // only the copy whose id we recorded would accept a reply.
    const options = { logLevel: LogLevel.WARN, retryConfig: { retries: 0 } };
    this.web = new WebClient(botToken, { ...options, timeout: SEND_TIMEOUT_MS });
    this.uploads = new WebClient(botToken, { ...options, timeout: UPLOAD_TIMEOUT_MS });
    this.socket = new SocketModeClient({ appToken, logLevel: SocketLogLevel.WARN });
    this.socket.on('message', ({ ack, event }: { ack: () => Promise<void>; event: MessageEvent }) => {
      const reply = slackReply(event, this.botUserId);
      if (reply) void withAttachments(reply, ref => this.fetchFile(ref)).then(this.onReply);
      // An unacknowledged event is redelivered, and a second copy of a reply
      // matches no petition, so a failed ack is harmless.
      ack().catch(err => log('slack: ack failed:', (err as Error).message));
    });
    // Slack shows nothing in the Home tab until the app publishes a view
    // there for the user who opened it.
    this.socket.on('app_home_opened', ({ ack, event }: { ack: () => Promise<void>; event: { user: string; tab: string } }) => {
      ack().catch(err => log('slack: ack failed:', (err as Error).message));
      if (event.tab !== 'home') return;
      this.web.views
        .publish({ user_id: event.user, view: homeView() as never })
        .catch(err => log('slack: publishing the Home tab failed:', (err as Error).message));
    });
  }

  start(): void {
    // The socket client keeps retrying a lost connection by itself; start()
    // only rejects on errors retrying cannot fix, such as a revoked token.
    this.connected = Promise.all([
      this.socket.start(),
      this.web.auth.test().then(auth => (this.botUserId = auth.user_id)),
    ]);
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

  // Needs the files:read scope.
  private async fetchFile(url: string): Promise<ArrayBuffer> {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${this.botToken}` },
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Without access, Slack answers with its sign-in page instead of the file.
    if (res.headers.get('content-type')?.startsWith('text/html')) throw new Error('got a web page, not the file');
    return res.arrayBuffer();
  }

  async send(chat: string, text: string, inReplyTo?: Reply): Promise<string> {
    const res = await this.web.chat.postMessage({
      channel: chat,
      text: escape(text),
      mrkdwn: false,
      // A direct message is answered in the conversation itself: the answer
      // often runs to several messages, and only the first would be threaded.
      thread_ts: inReplyTo && !inReplyTo.direct ? inReplyTo.questionId : undefined,
    });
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
    const res = await this.uploads.filesUploadV2({
      channel_id: chat,
      file: filePath,
      filename: path.basename(filePath),
      initial_comment: caption === undefined ? undefined : escape(caption),
    });
    // Slack posts the message carrying the file asynchronously and does not
    // say which it is; find it in the channel's latest messages.
    const fileId = res.files[0]?.files?.[0]?.id;
    try {
      for (let attempt = 0; fileId && attempt < 10; attempt++) {
        const { messages } = await this.web.conversations.history({ channel: chat, limit: 10 });
        const message = messages?.find(m => m.files?.some(f => f.id === fileId));
        if (message?.ts) return message.ts;
        await sleep(1_000);
      }
    } catch (err) {
      log('slack: cannot find the message carrying a file:', (err as Error).message);
    }
    return undefined;
  }

  async react(chat: string, messageId: string, reaction: Reaction): Promise<void> {
    const name = { seen: 'eyes', received: 'ok_hand', gone: 'ghost', failed: 'exploding_head' }[reaction];
    // Slack adds reactions side by side, so take the 'seen' one off first.
    if (reaction !== 'seen') {
      await this.web.reactions.remove({ channel: chat, timestamp: messageId, name: 'eyes' }).catch(() => {});
    }
    await this.web.reactions.add({ channel: chat, timestamp: messageId, name });
  }
}

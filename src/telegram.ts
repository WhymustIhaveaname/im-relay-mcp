import * as fs from 'fs';
import * as path from 'path';
import {
  ATTACHMENT_NOTE,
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

const POLL_TIMEOUT_S = 30;
const RETRY_DELAY_MS = 5_000;

interface ApiResponse<T> {
  ok: boolean;
  result?: T;
}

interface Message {
  message_id: number;
  chat: { id: number; type?: string };
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number; from?: { id: number } };
}

interface Update {
  update_id: number;
  message?: Message;
}

// A message counts if it is sent with Telegram's Reply on a message our bot
// posted, or, in a private chat with the bot, sent straight to it.
export function telegramReply(message: Message | undefined, botId: string): Reply | null {
  if (!message) return null;
  const toBot = String(message.reply_to_message?.from?.id) === botId;
  const direct = !toBot && message.chat.type === 'private';
  if (!toBot && !direct) return null;
  let text = message.text ?? message.caption ?? '';
  const attached = ['photo', 'document', 'video', 'voice', 'audio'].some(kind => kind in message);
  if (attached) text = `${text}\n${ATTACHMENT_NOTE}`.trim();
  if (!text) return null;
  return {
    chat: String(message.chat.id),
    questionId: String(toBot ? message.reply_to_message!.message_id : message.message_id),
    messageId: String(message.message_id),
    text,
    ...(direct && { direct }),
  };
}

export class Telegram implements Transport {
  private stopped = false;

  constructor(private readonly token: string, private readonly onReply: ReplyHandler) {}

  // Every request carries its own timeout, so a dead connection can stall
  // the poll loop for at most one request.
  private async call<T>(method: string, body: object | FormData, timeoutMs = SEND_TIMEOUT_MS): Promise<T> {
    const isForm = body instanceof FormData;
    const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: isForm ? undefined : { 'Content-Type': 'application/json' },
      body: isForm ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json()) as ApiResponse<T>;
    if (!data.ok) throw new Error(JSON.stringify(data));
    return data.result as T;
  }

  start(): void {
    void this.poll();
    this.call<{ username: string }>('getMe', {}).then(
      me => log(`telegram: polling as @${me.username}`),
      err => log('telegram: getMe failed:', (err as Error).message),
    );
  }

  stop(): void {
    this.stopped = true;
  }

  private async poll(): Promise<void> {
    let offset = 0;
    let lastError = '';
    while (!this.stopped) {
      try {
        const updates = await this.call<Update[]>(
          'getUpdates',
          { offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message'] },
          (POLL_TIMEOUT_S + 15) * 1000,
        );
        lastError = '';
        for (const update of updates) {
          offset = update.update_id + 1;
          // A bot token starts with the bot's user id.
          const reply = telegramReply(update.message, this.token.split(':')[0]);
          if (reply) this.onReply(reply);
        }
      } catch (err) {
        const message = (err as Error).message;
        if (message !== lastError) {
          log('telegram: poll failed:', message);
          if (message.includes('Conflict')) {
            log('telegram: another process polls this bot token; replies are split between us and get lost');
          }
        }
        lastError = message;
        await sleep(RETRY_DELAY_MS);
      }
    }
  }

  async send(chat: string, text: string, inReplyTo?: Reply): Promise<string> {
    const message = await this.call<Message>('sendMessage', {
      chat_id: chat,
      text,
      reply_parameters: inReplyTo && { message_id: Number(inReplyTo.messageId), allow_sending_without_reply: true },
    });
    return String(message.message_id);
  }

  async ask(chat: string, text: string): Promise<string> {
    const message = await this.call<Message>('sendMessage', {
      chat_id: chat,
      text: `${QUESTION_TAG}\n${text}`,
      reply_markup: { force_reply: true, selective: true },
    });
    return String(message.message_id);
  }

  async sendFile(chat: string, filePath: string, caption?: string): Promise<string> {
    const form = new FormData();
    form.append('chat_id', chat);
    // octet-stream keeps Telegram from turning images into photos or GIFs into animations.
    const blob = await fs.openAsBlob(filePath, { type: 'application/octet-stream' });
    form.append('document', blob, path.basename(filePath));
    if (caption) form.append('caption', caption);
    const message = await this.call<Message>('sendDocument', form, UPLOAD_TIMEOUT_MS);
    return String(message.message_id);
  }

  async react(chat: string, messageId: string, reaction: Reaction): Promise<void> {
    await this.call('setMessageReaction', {
      chat_id: chat,
      message_id: Number(messageId),
      reaction: [{ type: 'emoji', emoji: { received: '👌', gone: '👻', failed: '🤯' }[reaction] }],
    });
  }
}

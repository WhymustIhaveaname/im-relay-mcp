import * as fs from 'fs';
import * as path from 'path';
import { withAttachments } from './attachments';
import { LEGEND } from './home';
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
  photo?: { file_id: string }[];
  document?: { file_id: string; file_name?: string };
  video?: { file_id: string; file_name?: string };
  audio?: { file_id: string; file_name?: string };
  voice?: { file_id: string };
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
  const text = message.text ?? message.caption ?? '';
  const attachments = [
    message.photo && { name: 'photo.jpg', ref: message.photo[message.photo.length - 1].file_id },
    message.document && { name: message.document.file_name ?? 'document', ref: message.document.file_id },
    message.video && { name: message.video.file_name ?? 'video.mp4', ref: message.video.file_id },
    message.audio && { name: message.audio.file_name ?? 'audio', ref: message.audio.file_id },
    message.voice && { name: 'voice.ogg', ref: message.voice.file_id },
  ].filter(file => file !== undefined);
  if (!text && !attachments.length) return null;
  return {
    chat: String(message.chat.id),
    questionId: String(toBot ? message.reply_to_message!.message_id : message.message_id),
    messageId: String(message.message_id),
    text,
    ...(direct && { direct }),
    ...(attachments.length && { attachments }),
  };
}

export class Telegram implements Transport {
  private stopped = false;

  constructor(
    private readonly token: string,
    private readonly onReply: ReplyHandler,
    private readonly usage: () => string,
  ) {}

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
    // List /home in Telegram's command menu.
    this.call('setMyCommands', { commands: [{ command: 'home', description: 'Usage in the past 24 h and 7 days' }] }).catch(
      err => log('telegram: setMyCommands failed:', (err as Error).message),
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
          if (/^\/home(@\w+)?$/.test(update.message?.text?.trim() ?? '')) {
            void this.showUsage(update.message!);
            continue;
          }
          // A bot token starts with the bot's user id.
          const reply = telegramReply(update.message, this.token.split(':')[0]);
          if (reply) void withAttachments(reply, ref => this.fetchFile(ref)).then(this.onReply);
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

  // Answers /home with the usage numbers, as the Home tab does on Slack.
  private async showUsage(message: Message): Promise<void> {
    await this.call('sendMessage', {
      chat_id: message.chat.id,
      text: `<b>IM Relay usage</b>\n<pre>${this.usage()}</pre>\n${LEGEND}`,
      parse_mode: 'HTML',
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    }).catch(err => log('telegram: answering /home failed:', (err as Error).message));
  }

  private async fetchFile(fileId: string): Promise<ArrayBuffer> {
    const { file_path } = await this.call<{ file_path: string }>('getFile', { file_id: fileId });
    const res = await fetch(`https://api.telegram.org/file/bot${this.token}/${file_path}`, {
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.arrayBuffer();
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
      // Setting a reaction replaces the bot's previous one on the message.
      reaction: [{ type: 'emoji', emoji: { seen: '👀', received: '👌', gone: '👻', failed: '🤯' }[reaction] }],
    });
  }
}

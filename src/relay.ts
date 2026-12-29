import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { HIDE_FROM_PRINT_MODE, Limits, Platform, parseDestination, parseSwitch, readLimits } from './config';
import { PetitionAborted, Petitions } from './petitions';
import { currentSession } from './lineage';
import type { Store } from './store';
import { Reaction, Reply, Transport, log, preview, sleep } from './transport';

const VERSION: string = require('../package.json').version;

const ACK_ATTEMPTS = 3;
const ACK_RETRY_DELAY_MS = 60_000;

// How long a reply waits for its session to be listening before it counts
// the session as gone. A live session is back within milliseconds.
const INBOX_WAIT_MS = 5_000;
// How long the session's client has to confirm it put a reply in the inbox.
const CONFIRM_WAIT_MS = 10_000;
const ANSWER_HINT = '(To answer, use report_to_majesty.)';
// A report this soon after a reply was delivered to its session answers it.
const ANSWER_WINDOW_MS = 60 * 60_000;

// One MCP client session, as described by the stdio client's headers.
export interface Session {
  id: string;
  // Raw destination, e.g. "slack:D0123456789"; empty if none was configured.
  to: string;
  // Working directory of the agent; relative file paths resolve against it.
  cwd: string;
  // The limits the project's .mcp.json sets, by flag, e.g. {"--max-per-hour": "10"}.
  flags?: Record<string, string>;
  // The role the session was started with (IM_RELAY_ROLE), for DM_ROUTES.
  role?: string;
  // Whether its Claude Code runs in print mode (`claude -p`).
  printMode?: boolean;
}

export interface Outcome {
  response: object;
  // Runs once the response has been flushed to the client.
  afterFlush?: () => Promise<void>;
}

// The same limits on every platform, well inside each platform's own.
const tools = (limits: Limits) => [
  {
    name: 'report_to_majesty',
    description: 'Report a message to Your Majesty (you will not receive a reply from Your Majesty)',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description:
            `The message to report to Your Majesty (max ${limits.maxMessageChars} characters). Keep it compact; ` +
            `${limits.maxMessageChars} is plenty. Do not split one into several messages: Your Majesty does not ` +
            'want to be bothered.',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'petition_majesty',
    description:
      'Petition Your Majesty with a question and wait for the imperial reply (blocks you until Your Majesty replies)',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: `The question to petition Your Majesty with (max ${limits.maxMessageChars} characters)`,
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'send_file',
    description: `Send a file to Your Majesty (max ${limits.maxFileMb} MB)`,
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'The path to the file to send' },
        caption: {
          type: 'string',
          description: `Optional caption shown under the file (max ${limits.maxCaptionChars} characters)`,
        },
      },
      required: ['filePath'],
    },
  },
];

const REPORT_SENT =
  'Notification sent successfully. This is a one-way channel — you will NOT receive a reply ' +
  'from Your Majesty through this tool. If you need a response, use petition_majesty instead.';

interface InboxItem {
  id: string;
  text: string;
}

interface ToolResult {
  text: string;
  afterFlush?: () => Promise<void>;
}

export class Relay {
  readonly petitions: Petitions;
  // Requests that can still be cancelled, keyed by session and JSON-RPC id:
  // ids are only unique within one session.
  private readonly cancellers = new Map<string, AbortController>();
  // When each session sent its messages, and when it was sent one by Your
  // Majesty, within the last hour; for the rate limit.
  private readonly sentAt = new Map<string, number[]>();
  private readonly heardAt = new Map<string, number[]>();
  // The last reply delivered to each session, and when; the session's next
  // message, if a report within the window, goes where that reply was.
  private readonly lastHeard = new Map<string, { reply: Reply; at: number }>();
  // Sessions listening for replies to their messages, by session id.
  private readonly listeners = new Map<string, (reply: InboxItem | null) => void>();
  // Replies handed to a client and not yet confirmed, by item id.
  private readonly unconfirmed = new Map<
    string,
    { platform: Platform; transport: Transport; reply: Reply; session: string; timer: NodeJS.Timeout }
  >();
  private readonly store: Store;
  private readonly inboxWaitMs: number;
  private readonly confirmWaitMs: number;
  private readonly limits: Limits;
  private readonly hideFromPrintMode: boolean;
  private readonly dmRoutes: Map<string, string>;
  // The session that last registered each role.
  private readonly roles = new Map<string, string>();
  // The 'seen' reaction being put on each reply, by chat and message id.
  private readonly seenReactions = new Map<string, Promise<void>>();

  constructor(
    private readonly transports: Partial<Record<Platform, Transport>>,
    options: {
      maxPendingPerSession: number;
      petitionTimeoutMs: number;
      store: Store;
      limits: Limits;
      hideFromPrintMode?: boolean;
      dmRoutes?: Map<string, string>;
      inboxWaitMs?: number;
      confirmWaitMs?: number;
    },
  ) {
    this.petitions = new Petitions(options.maxPendingPerSession, options.petitionTimeoutMs);
    this.store = options.store;
    this.inboxWaitMs = options.inboxWaitMs ?? INBOX_WAIT_MS;
    this.confirmWaitMs = options.confirmWaitMs ?? CONFIRM_WAIT_MS;
    this.limits = options.limits;
    this.hideFromPrintMode = options.hideFromPrintMode ?? false;
    this.dmRoutes = options.dmRoutes ?? new Map();
  }

  // A reply answers the petition it replies to if one is waiting; otherwise
  // it goes to whichever session sent the message it replies to. Every reply
  // ends with a reaction, so the user can tell it was received.
  replyHandler(platform: Platform): (reply: Reply) => void {
    return reply => {
      const transport = this.transports[platform]!;
      try {
        // Only direct messages in chats DM_ROUTES names are taken, and only
        // by a session that registered the role.
        const role = reply.direct ? this.dmRoutes.get(`${platform}:${reply.chat}`) : undefined;
        if (reply.direct && !role) return;
        void this.react(transport, reply, 'seen');
        if (role) {
          log(`${platform}: direct message ${preview(reply.text)} goes to role ${role}`);
          const session = this.roles.get(role);
          if (session) void this.forward(platform, reply, session);
          else void this.settle(transport, reply, 'gone');
          return;
        }
        if (this.petitions.deliver(platform, reply)) {
          log(`${platform}: reply ${preview(reply.text)} answers a petition`);
          return;
        }
        const session = this.store.sessionOf(platform, reply.chat, reply.questionId);
        if (!session) {
          log(`${platform}: reply ${preview(reply.text)} is to a message with no known session; not delivered`);
          void this.settle(transport, reply, 'failed');
          return;
        }
        log(`${platform}: reply ${preview(reply.text)} goes to session ${session}`);
        void this.forward(platform, reply, session);
      } catch (err) {
        log(`${platform}: handling reply ${preview(reply.text)} failed:`, err);
        void this.settle(transport, reply, 'failed');
      }
    };
  }

  private async forward(platform: Platform, reply: Reply, recorded: string): Promise<void> {
    const transport = this.transports[platform]!;
    const session = this.listeners.has(recorded) ? recorded : currentSession(recorded);
    if (session !== recorded) log(`session ${recorded} goes on as ${session}`);
    const deadline = Date.now() + this.inboxWaitMs;
    while (!this.listeners.has(session) && Date.now() < deadline) await sleep(100);
    const listener = this.listeners.get(session);
    if (!listener) {
      log(`session ${session} is not running; the reply was not delivered`);
      await this.settle(transport, reply, 'gone');
      return;
    }
    this.listeners.delete(session);
    const id = crypto.randomUUID();
    const timer = setTimeout(() => this.confirm(id, false, 'no confirmation from the session'), this.confirmWaitMs);
    this.unconfirmed.set(id, { platform, transport, reply, session, timer });
    // A reply comes from Your Majesty, not from another session as Claude
    // Code tells the agent, so say how to answer it.
    listener({ id, text: `${reply.text}\n\n${ANSWER_HINT}` });
  }

  // The client reports whether it put a handed-out reply into its session's inbox.
  confirm(id: string, ok: boolean, error?: string): void {
    const item = this.unconfirmed.get(id);
    if (!item) return;
    this.unconfirmed.delete(id);
    clearTimeout(item.timer);
    if (ok) {
      this.heardAt.set(item.session, [...(this.heardAt.get(item.session) ?? []), Date.now()]);
      this.lastHeard.set(item.session, { reply: item.reply, at: Date.now() });
      if (item.reply.direct) this.store.setDmChat(item.session, { platform: item.platform, chat: item.reply.chat });
    } else {
      log(`delivering reply ${preview(item.reply.text)} failed: ${error}`);
    }
    void this.settle(item.transport, item.reply, ok ? 'received' : 'failed');
  }

  // Answers a session's long-lived request for the next reply meant for it.
  // The session's own client hands the reply to the agent.
  async nextReply(session: Session, clientGone: AbortSignal): Promise<Outcome | null> {
    if (session.role) this.roles.set(session.role, session.id);
    const item = await new Promise<InboxItem | null>(resolve => {
      this.listeners.set(session.id, resolve);
      clientGone.addEventListener('abort', () => {
        if (this.listeners.get(session.id) === resolve) this.listeners.delete(session.id);
        resolve(null);
      }, { once: true });
    });
    return item && { response: item };
  }

  // Returns null for JSON-RPC notifications, which get no response.
  async handle(request: any, session: Session, clientGone: AbortSignal): Promise<Outcome | null> {
    if (!('id' in request)) {
      if (request.method === 'notifications/cancelled') {
        const reason = request.params?.reason ?? 'client cancelled the request';
        this.cancellers
          .get(`${session.id}:${request.params?.requestId}`)
          ?.abort(new PetitionAborted('cancelled', String(reason)));
      }
      return null;
    }

    const respond = (result: object): Outcome => ({ response: { jsonrpc: '2.0', id: request.id, result } });
    switch (request.method) {
      case 'initialize':
        return respond({
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'im-relay', version: VERSION },
          capabilities: { tools: {} },
          instructions: 'Human-in-the-loop bridge to a real person over an instant-messaging chat.',
        });
      case 'ping':
        return respond({});
      case 'tools/list':
        // A bad project setting shows up when a tool is used; list the defaults meanwhile.
        return respond({ tools: this.hiddenOrDefault(session) ? [] : tools(this.limitsOrDefaults(session)) });
      case 'tools/call': {
        const cancelKey = `${session.id}:${request.id}`;
        const canceller = new AbortController();
        this.cancellers.set(cancelKey, canceller);
        try {
          const signal = AbortSignal.any([clientGone, canceller.signal]);
          const { text, afterFlush } = await this.callTool(request.params, session, signal);
          return { ...respond({ content: [{ type: 'text', text }] }), afterFlush };
        } catch (err) {
          const message = isTimeout(err) ? 'Operation timeout' : (err as Error).message;
          log(`${request.params?.name} failed: ${message}`);
          return respond({ content: [{ type: 'text', text: message }], isError: true });
        } finally {
          this.cancellers.delete(cancelKey);
        }
      }
      default:
        return {
          response: {
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32601, message: `Method not found: ${request.method}` },
          },
        };
    }
  }

  private async callTool(params: any, session: Session, signal: AbortSignal): Promise<ToolResult> {
    if (this.hidden(session)) throw new Error('im-relay is turned off for sessions run with claude -p');
    const args = params?.arguments ?? {};
    // A session that was sent a direct message answers in that chat.
    const dest = this.store.dmChatOf(session.id) ?? parseDestination(session.to);
    const limits = this.limitsOf(session);
    const transport = this.transports[dest.platform];
    if (!transport) throw new Error(`${dest.platform} is not configured in the im-relay .env`);
    switch (params?.name) {
      case 'report_to_majesty': {
        const message = requireText(args, 'message', limits.maxMessageChars);
        log(`${session.to}: report ${preview(message)}`);
        const id = await this.counted(session, inReplyTo => transport.send(dest.chat, message, inReplyTo));
        this.store.record(dest.platform, dest.chat, id, session.id);
        this.store.countEvent('report');
        return { text: REPORT_SENT };
      }
      case 'petition_majesty': {
        const question = requireText(args, 'question', limits.maxMessageChars);
        log(`${session.to}: petition ${preview(question)}`);
        const reply = await this.petitions.petition(
          session.id,
          dest.platform,
          dest.chat,
          async () => {
            const id = await this.counted(session, () => transport.ask(dest.chat, question));
            this.store.record(dest.platform, dest.chat, id, session.id);
            this.store.countEvent('petition');
            return id;
          },
          signal,
        );
        // The 👌 promises the agent has the reply, so it must not appear before
        // the response is flushed.
        this.store.countEvent('petition_answered');
        return { text: reply.text, afterFlush: () => this.react(transport, reply, 'received') };
      }
      case 'send_file': {
        const filePath = path.resolve(session.cwd, requireText(args, 'filePath'));
        const caption =
          args.caption === undefined ? undefined : requireText(args, 'caption', limits.maxCaptionChars);
        const { size } = fs.statSync(filePath);
        if (size > limits.maxFileMb * 1e6) {
          throw new Error(`file is ${(size / 1e6).toFixed(1)} MB, over the limit of ${limits.maxFileMb} MB`);
        }
        log(`${session.to}: file ${filePath}`);
        const id = await this.counted(session, () => transport.sendFile(dest.chat, filePath, caption));
        if (id) this.store.record(dest.platform, dest.chat, id, session.id);
        this.store.countEvent('file');
        return { text: 'File sent successfully' };
      }
      default:
        throw new Error(`Unknown tool: ${params?.name}`);
    }
  }

  // The session's limits: its project's flags over .env's values over the defaults.
  private limitsOf(session: Session): Limits {
    return readLimits(limit => session.flags?.[limit.flag], this.limits);
  }

  private limitsOrDefaults(session: Session): Limits {
    try {
      return this.limitsOf(session);
    } catch {
      return this.limits;
    }
  }

  // Whether the tools are hidden from the session: only from a `claude -p`
  // run, and only if its project's flag, or else .env, says so.
  private hidden(session: Session): boolean {
    const flag = HIDE_FROM_PRINT_MODE.flag;
    return parseSwitch(flag, session.flags?.[flag], this.hideFromPrintMode) && session.printMode === true;
  }

  private hiddenOrDefault(session: Session): boolean {
    try {
      return this.hidden(session);
    } catch {
      return this.hidden({ ...session, flags: {} });
    }
  }

  // Sends one message, counted against the session's limits. It counts from
  // before the send, so calls made at once cannot pass the limits together. A
  // failed send is uncounted, so it can be retried at once; one that timed out
  // may have gone out, so it stays counted.
  private async counted<T>(session: Session, send: (inReplyTo?: Reply) => Promise<T>): Promise<T> {
    const { inReplyTo, undo } = this.countMessage(session);
    try {
      return await send(inReplyTo);
    } catch (err) {
      if (!isTimeout(err)) undo();
      throw err;
    }
  }

  // Accounts for one more message from the session. Each message must come
  // at least the minimum gap after the last one, and no more than the hourly
  // limit may go out in any hour; every message from Your Majesty delivered to
  // the session in that hour raises the limit by one. Returns the reply this
  // message follows, if it is the session's first message within the window
  // after one (only a report uses it), and how to take it all back.
  private countMessage(session: Session): { inReplyTo?: Reply; undo: () => void } {
    const { minIntervalS: minGapS, maxPerHour: perHour } = this.limitsOf(session);
    const now = Date.now();
    const lastHour = (times: number[] | undefined) => (times ?? []).filter(at => now - at < 3_600_000);
    const sent = lastHour(this.sentAt.get(session.id));
    const heard = lastHour(this.heardAt.get(session.id));
    this.heardAt.set(session.id, heard);
    const last = sent.at(-1);
    if (last !== undefined && now - last < minGapS * 1000) {
      throw new Error(`too soon: the last message was ${Math.floor((now - last) / 1000)} s ago, the minimum gap is ${minGapS} s`);
    }
    const limit = perHour + heard.length;
    if (sent.length >= limit) {
      const bonus = heard.length ? ` (${perHour}, plus ${heard.length} for messages from Your Majesty)` : '';
      throw new Error(`too many messages: ${sent.length} in the last hour, limit ${limit}${bonus}`);
    }
    this.sentAt.set(session.id, [...sent, now]);
    const followed = this.lastHeard.get(session.id);
    this.lastHeard.delete(session.id);
    return {
      inReplyTo: followed && now - followed.at < ANSWER_WINDOW_MS ? followed.reply : undefined,
      undo: () => {
        const times = [...(this.sentAt.get(session.id) ?? [])];
        const at = times.indexOf(now);
        if (at >= 0) times.splice(at, 1);
        this.sentAt.set(session.id, times);
        // Unless a newer reply has come meanwhile, the next report follows this one.
        if (followed && !this.lastHeard.has(session.id)) this.lastHeard.set(session.id, followed);
      },
    };
  }

  // Ends the handling of a reply that went to a session's inbox, or was
  // meant to: counts the outcome and shows it as a reaction.
  private settle(transport: Transport, reply: Reply, outcome: Reaction): Promise<void> {
    this.store.countEvent(`${reply.direct ? 'dm' : 'reply'}_${outcome}`);
    return this.react(transport, reply, outcome);
  }

  // How many times each feature was used since `at`.
  usageSince(at: number): Record<string, number> {
    return this.store.eventsSince(at);
  }

  // The 'seen' reaction goes on at once; the final one waits for it, so the
  // final one is never overwritten.
  private async react(transport: Transport, reply: Reply, reaction: Reaction): Promise<void> {
    const key = `${reply.chat}:${reply.messageId}`;
    if (reaction === 'seen') {
      const seen = transport
        .react(reply.chat, reply.messageId, 'seen')
        .catch(err => log(`reacting to a reply failed: ${(err as Error).message}`));
      this.seenReactions.set(key, seen);
      return seen;
    }
    await this.seenReactions.get(key);
    this.seenReactions.delete(key);
    for (let attempt = 1; attempt <= ACK_ATTEMPTS; attempt++) {
      try {
        await transport.react(reply.chat, reply.messageId, reaction);
        return;
      } catch (err) {
        log(`reacting to a reply failed (attempt ${attempt}/${ACK_ATTEMPTS}): ${(err as Error).message}`);
        if (attempt < ACK_ATTEMPTS) await sleep(ACK_RETRY_DELAY_MS);
      }
    }
  }
}

// A timeout leaves open whether the message went out, so the agent is told
// only that. Telegram's fetch and the Slack SDK (which wraps it) both throw a
// TimeoutError when the wait runs out.
function isTimeout(err: unknown): boolean {
  const e = err as { name?: string; original?: { name?: string } };
  return e?.name === 'TimeoutError' || e?.original?.name === 'TimeoutError';
}

function requireText(args: Record<string, unknown>, name: string, maxChars = Infinity): string {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`"${name}" must be a non-empty string`);
  const chars = [...value].length;
  if (chars > maxChars) {
    throw new Error(`"${name}" is ${chars} characters, over the limit of ${maxChars}`);
  }
  return value;
}

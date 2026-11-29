import * as fs from 'fs';
import * as path from 'path';
import { Destination, Platform, parseDestination } from './config';
import { PetitionAborted, Petitions } from './petitions';
import { Reply, Transport, log, preview, sleep } from './transport';

const VERSION: string = require('../package.json').version;

const ACK_ATTEMPTS = 3;
const ACK_RETRY_DELAY_MS = 60_000;
const EARLY_CANCEL_TTL_MS = 60_000;

// One MCP client session, as described by the stdio client's headers.
export interface Session {
  id: string;
  // Raw destination, e.g. "slack:D0123456789"; empty if none was configured.
  to: string;
  // Working directory of the agent; relative file paths resolve against it.
  cwd: string;
}

export interface Outcome {
  response: object;
  // Runs once the response has been flushed to the client.
  afterFlush?: () => Promise<void>;
}

const TOOLS = [
  {
    name: 'petition_majesty',
    description:
      'Petition Your Majesty with a question and wait for the imperial reply (blocks you until Your Majesty replies)',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question to petition Your Majesty with' },
      },
      required: ['question'],
    },
  },
  {
    name: 'report_to_majesty',
    description: 'Report a message to Your Majesty (you will not receive a reply from Your Majesty)',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The message to report to Your Majesty' },
      },
      required: ['message'],
    },
  },
  {
    name: 'send_file',
    description: 'Send a file to Your Majesty',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'The path to the file to send' },
        caption: {
          type: 'string',
          description: 'Optional caption shown under the file (max 1024 characters)',
        },
      },
      required: ['filePath'],
    },
  },
];

const REPORT_SENT =
  'Notification sent successfully. This is a one-way channel — you will NOT receive a reply ' +
  'from Your Majesty through this tool. If you need a response, use petition_majesty instead.';

interface ToolResult {
  text: string;
  afterFlush?: () => Promise<void>;
}

export class Relay {
  readonly petitions: Petitions;
  // Requests that can still be cancelled, keyed by session and JSON-RPC id:
  // ids are only unique within one session.
  private readonly cancellers = new Map<string, AbortController>();
  // Cancellations that arrived before their request, with arrival times. The
  // client sends each message separately, so while a daemon is starting a
  // cancellation can overtake the request it cancels.
  private readonly earlyCancels = new Map<string, { at: number; reason: string }>();

  constructor(
    private readonly transports: Partial<Record<Platform, Transport>>,
    limits: { maxPendingPerSession: number; petitionTimeoutMs: number },
  ) {
    this.petitions = new Petitions(limits.maxPendingPerSession, limits.petitionTimeoutMs);
  }

  replyHandler(platform: Platform): (reply: Reply) => void {
    return reply => {
      const matched = this.petitions.deliver(platform, reply);
      log(`${platform}: reply ${preview(reply.text)} ${matched ? 'answers a petition' : 'matches no pending petition; ignored'}`);
    };
  }

  // Returns null for JSON-RPC notifications, which get no response.
  async handle(request: any, session: Session, clientGone: AbortSignal): Promise<Outcome | null> {
    if (!('id' in request)) {
      if (request.method === 'notifications/cancelled') {
        const key = `${session.id}:${request.params?.requestId}`;
        const reason = String(request.params?.reason ?? 'client cancelled the request');
        const canceller = this.cancellers.get(key);
        if (canceller) {
          canceller.abort(new PetitionAborted('cancelled', reason));
        } else {
          for (const [k, { at }] of this.earlyCancels) {
            if (Date.now() - at > EARLY_CANCEL_TTL_MS) this.earlyCancels.delete(k);
          }
          this.earlyCancels.set(key, { at: Date.now(), reason });
        }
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
        return respond({ tools: TOOLS });
      case 'tools/call': {
        const cancelKey = `${session.id}:${request.id}`;
        const canceller = new AbortController();
        this.cancellers.set(cancelKey, canceller);
        const early = this.earlyCancels.get(cancelKey);
        if (early) {
          this.earlyCancels.delete(cancelKey);
          canceller.abort(new PetitionAborted('cancelled', early.reason));
        }
        try {
          const signal = AbortSignal.any([clientGone, canceller.signal]);
          const { text, afterFlush } = await this.callTool(request.params, session, signal);
          return { ...respond({ content: [{ type: 'text', text }] }), afterFlush };
        } catch (err) {
          const message = (err as Error).message;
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

  private destination(session: Session): { dest: Destination; transport: Transport } {
    if (!session.to) {
      throw new Error(
        'no destination configured: add "args": ["--to", "telegram:<chat_id>"] (or slack:<channel_id>) ' +
          'to this server in .mcp.json, or set DEFAULT_TO in the im-relay .env',
      );
    }
    const dest = parseDestination(session.to);
    const transport = this.transports[dest.platform];
    if (!transport) throw new Error(`${dest.platform} is not configured in the im-relay .env`);
    return { dest, transport };
  }

  private async callTool(params: any, session: Session, signal: AbortSignal): Promise<ToolResult> {
    const args = params?.arguments ?? {};
    const { dest, transport } = this.destination(session);
    switch (params?.name) {
      case 'petition_majesty': {
        const question = requireString(args, 'question');
        log(`${session.to}: petition ${preview(question)}`);
        const reply = await this.petitions.petition(
          session.id,
          dest.platform,
          dest.chat,
          () => transport.ask(dest.chat, question),
          signal,
        );
        // The 👌 promises the agent has the reply, so it must not appear before
        // the response is flushed.
        return { text: reply.text, afterFlush: () => this.acknowledge(transport, reply) };
      }
      case 'report_to_majesty': {
        const message = requireString(args, 'message');
        log(`${session.to}: report ${preview(message)}`);
        await transport.send(dest.chat, message);
        return { text: REPORT_SENT };
      }
      case 'send_file': {
        const filePath = path.resolve(session.cwd, requireString(args, 'filePath'));
        const caption = args.caption === undefined ? undefined : requireString(args, 'caption');
        if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`not a file: ${filePath}`);
        }
        log(`${session.to}: file ${filePath}`);
        await transport.sendFile(dest.chat, filePath, caption);
        return { text: 'File sent successfully' };
      }
      default:
        throw new Error(`Unknown tool: ${params?.name}`);
    }
  }

  private async acknowledge(transport: Transport, reply: Reply): Promise<void> {
    for (let attempt = 1; attempt <= ACK_ATTEMPTS; attempt++) {
      try {
        await transport.acknowledge(reply.chat, reply.messageId);
        return;
      } catch (err) {
        log(`acknowledging reply failed (attempt ${attempt}/${ACK_ATTEMPTS}): ${(err as Error).message}`);
        if (attempt < ACK_ATTEMPTS) await sleep(ACK_RETRY_DELAY_MS);
      }
    }
  }
}

function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value === '') throw new Error(`"${name}" must be a non-empty string`);
  return value;
}

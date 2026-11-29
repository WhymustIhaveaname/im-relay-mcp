import type { Platform } from './config';
import type { Reply } from './transport';

// Why a petition ended without a reply. Every one of these must release the
// session's slot, or a session that hit its limit could never ask again.
export class PetitionAborted extends Error {
  constructor(readonly kind: 'client_gone' | 'cancelled' | 'timeout', message: string) {
    super(message);
    this.name = 'PetitionAborted';
  }
}

export class Petitions {
  private readonly waiting = new Map<string, (reply: Reply) => void>();
  private readonly pendingBySession = new Map<string, number>();

  constructor(private readonly limit: number, private readonly timeoutMs: number) {}

  // Hands `reply` to the petition it answers. Returns false if none waits for it.
  deliver(platform: Platform, reply: Reply): boolean {
    const key = `${platform}:${reply.chat}:${reply.questionId}`;
    const resolve = this.waiting.get(key);
    if (!resolve) return false;
    this.waiting.delete(key);
    resolve(reply);
    return true;
  }

  pending(sessionId: string): number {
    return this.pendingBySession.get(sessionId) ?? 0;
  }

  // Posts the question via `post` (which returns the question's message id)
  // and waits for its reply, the abort signal, or the timeout. The signal and
  // the timeout already apply while the question is being posted.
  async petition(
    sessionId: string,
    platform: Platform,
    chat: string,
    post: () => Promise<string>,
    signal: AbortSignal,
  ): Promise<Reply> {
    if (signal.aborted) throw signal.reason;
    const count = this.pending(sessionId);
    if (count >= this.limit) {
      throw new Error(
        `petition_majesty blocked for this session: ${count} unanswered request(s), ` +
          `limit=${this.limit}. Wait for the previous petition_majesty reply before asking another question.`,
      );
    }
    this.pendingBySession.set(sessionId, count + 1);

    let key: string | undefined;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<Reply>((resolve, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        if (this.timeoutMs > 0) {
          timer = setTimeout(
            () => reject(new PetitionAborted('timeout', `no reply within ${this.timeoutMs} ms`)),
            this.timeoutMs,
          );
        }
        post().then(questionId => {
          if (settled) return;
          key = `${platform}:${chat}:${questionId}`;
          this.waiting.set(key, resolve);
        }, reject);
      });
    } finally {
      settled = true;
      if (key) this.waiting.delete(key);
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      const left = this.pending(sessionId) - 1;
      if (left > 0) this.pendingBySession.set(sessionId, left);
      else this.pendingBySession.delete(sessionId);
    }
  }
}

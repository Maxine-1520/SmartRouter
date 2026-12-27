import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CloudCli } from './cloudcli.js';

export type Delivery = 'accepted' | 'next' | 'uncertain' | 'canceled';
interface Turn {
  keyId: string;
  token: string;
  closed?: 'finished' | 'canceled';
  next: Promise<unknown>;
}

/**
 * Each forwarded run has a new random token, scoped to the upstream connection.
 * It is never accepted from a desktop, recorded for follow-ups, or returned to a
 * client. Stale acknowledgements cannot be replayed against the next turn.
 */
export class NativeTurns {
  private readonly active = new Map<string,Turn>();
  constructor(private readonly cloud: Pick<CloudCli,'data'>) {}

  start(keyId: string, sessionId: string) {
    this.finish(sessionId, true);
    const token = randomBytes(24).toString('hex');
    this.active.set(sessionId, { keyId, token, next:Promise.resolve() });
    return token;
  }

  running(sessionId: string) { return this.active.has(sessionId); }

  reconcile(busy:(sessionId:string) => boolean) {
    for (const id of this.active.keys()) if (!busy(id)) this.finish(id);
  }

  finish(sessionId: string, canceled = false) {
    const turn = this.active.get(sessionId);
    if (!turn) return;
    turn.closed = canceled ? 'canceled' : 'finished';
    this.active.delete(sessionId);
  }

  cancel(keyId?: string) {
    for (const [sessionId, turn] of this.active) {
      if (keyId === undefined || turn.keyId === keyId) this.finish(sessionId, true);
    }
  }

  submit(keyId: string, sessionId: string, text: string, clientMessageId: string, permitted: () => boolean) {
    const turn = this.active.get(sessionId);
    if (!turn) return;
    const attempt = async (): Promise<Delivery> => {
      // The websocket may report the run before Codex allocates its native ID.
      const deadline = Date.now() + 15_000;
      for (let count = 0; ; count++) {
        if (keyId !== turn.keyId || turn.closed === 'canceled' || !permitted()) return 'canceled';
        if (turn.closed === 'finished') return 'next';
        const reply = await this.cloud.data<{ state?: string }>('POST',
          '/api/providers/sessions/' + encodeURIComponent(sessionId) + '/smartrouter-turn',
          { run:turn.token, text, clientMessageId });
        // A request with a lost receipt may already have been accepted. Never
        // resend it as a fresh paid turn. Only retry definite preflight misses.
        if (!permitted()) return 'canceled';
        if (reply?.state === 'accepted') return 'accepted';
        if (reply?.state !== 'preparing' && reply?.state !== 'inactive') return 'uncertain';
        if (Date.now() >= deadline) return 'uncertain';
        await delay(Math.min(100 + count * 75, 600));
      }
    };
    const receipt = turn.next.then(attempt).catch(() => 'uncertain' as const);
    turn.next = receipt;
    return receipt;
  }
}

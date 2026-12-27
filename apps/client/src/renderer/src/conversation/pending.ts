import type { ClientApi, Frame } from '@shared/types';
import { readDraft, rememberDraft, type EditedPrompt } from './thread';

type Recover = (prompt: EditedPrompt, frame: Frame, queued?: boolean) => void;
type Tracked = {
  key: string;
  prompt: EditedPrompt;
  requeue?: (reason?: string) => boolean;
  steer: boolean;
  sessionId?: string;
  dispatchedUntil?: number;
  batch?: readonly Tracked[];
};

const accepted = new Set(['cf_dispatched', 'cf_duplicate', 'cf_interject_delivered', 'cf_interject_fallback', 'cf_interject_redirected']);

/** Recover rejected sends even if the user switches tabs before the gateway replies. */
export class PendingSends {
  private pending = new Map<string, Tracked>();
  private recipients = new Map<string, Recover>();
  private unsubscribe?: () => void;
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(private chat: Pick<ClientApi['chat'], 'onFrame'>) {}

  track = (key: string, id: string, prompt: EditedPrompt, requeue?: () => boolean, steer = false) => {
    if (!id) return;
    // Session keys start with the public owner and the session ID.
    const sessionId = JSON.parse(key)[1] as string | undefined;
    this.pending.set(id, { key, prompt, requeue, steer, sessionId });
    this.unsubscribe ??= this.chat.onFrame(this.frame);
  };

  waitingForSteer = (key: string) => {
    for (const item of this.pending.values()) if (item.steer && item.key === key) return true;
    return false;
  };

  delivered(key: string, ids: readonly string[]) {
    for (const id of ids) {
      const item = this.pending.get(id);
      if (item?.key === key && item.steer) this.pending.delete(id);
    }
    this.cleanup();
  }

  listen(key: string, recover: Recover) {
    this.recipients.set(key, recover);
    return () => { if (this.recipients.get(key) === recover) this.recipients.delete(key); };
  }

  private cleanup = () => {
    clearTimeout(this.expiry);
    this.expiry = undefined;
    let next = Infinity;
    const now = Date.now();
    for (const [id, item] of this.pending) {
      if (item.dispatchedUntil === undefined) continue;
      if (item.dispatchedUntil <= now) this.pending.delete(id);
      else next = Math.min(next, item.dispatchedUntil);
    }
    if (next !== Infinity) this.expiry = setTimeout(this.cleanup, next - now);
    if (!this.pending.size) {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    }
  };

  private frame = (frame: Frame) => {
    const uncertain = frame.kind === 'cf_interject_unconfirmed';
    const failed = frame.kind === 'protocol_error' || frame.kind === 'cf_canceled' || uncertain;
    if (!failed && !accepted.has(frame.kind ?? '')) return;
    const ids = new Set(Array.isArray(frame.clientMessageIds) ? frame.clientMessageIds.map(String) : []);
    if (typeof frame.clientMessageId === 'string') ids.add(frame.clientMessageId);
    const fallback: Tracked[] = [];
    // Recoveries are prepended to the queue, so process failed batches backwards.
    for (const id of failed ? [...ids].reverse() : ids) {
      const item = this.pending.get(id);
      if (!item || (frame.sessionId && item.sessionId && frame.sessionId !== item.sessionId)) continue;
      if (frame.kind === 'cf_dispatched' || frame.kind === 'cf_duplicate') {
        // Admission precedes CloudCLI's final busy check. The gateway correlates
        // RUN_IN_PROGRESS to this exact ID for up to one minute after dispatch.
        item.dispatchedUntil ??= Date.now() + 60_000;
        continue;
      }
      this.pending.delete(id);
      if (frame.kind === 'cf_interject_fallback') fallback.push(item);
      if (!failed || (item.dispatchedUntil && (frame.code !== 'RUN_IN_PROGRESS' || Date.now() >= item.dispatchedUntil))) continue;
      for (const entry of item.batch ? [...item.batch].reverse() : [item]) {
        const queued = entry.requeue?.(uncertain ? '补充送达情况未确认，请核对后再发送' : undefined);
        const recover = this.recipients.get(entry.key);
        if (recover) recover(entry.prompt, frame, queued);
        else if (!queued) rememberDraft(entry.key, mergeDraft(entry.prompt, readDraft(entry.key)));
      }
    }
    // A fallback is one new send, potentially containing several original
    // steers. The main process owns retransmission. Only track its new ID.
    if (fallback.length && typeof frame.fallbackClientMessageId === 'string' && frame.fallbackClientMessageId) {
      this.pending.set(frame.fallbackClientMessageId, { ...fallback[0]!, steer: false, batch: fallback });
    }
    this.cleanup();
  };
}

export function mergeDraft(previous: EditedPrompt, current: EditedPrompt): EditedPrompt {
  if (previous.createGoal) {
    const {createGoal:_, nextTurnOnly:_next, ...rest} = previous;
    previous = { ...rest, text:'/goal ' + previous.text };
  }
  return {
    ...previous,
    text: current.text.trim() ? [previous.text, current.text].filter(Boolean).join('\n\n') : previous.text,
    files: [...previous.files, ...current.files],
    plan: current.plan || previous.plan,
  };
}

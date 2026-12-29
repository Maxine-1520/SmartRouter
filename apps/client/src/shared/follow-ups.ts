import type { Frame } from './types';

export const followUpError = (text: string) => {
  if (!text.trim()) return '请输入后续消息';
  if (text.trimStart().startsWith('/')) return '斜杠命令请单独发送';
  if (text.length > 20000) return '后续消息最多 20000 字';
};

type Phase = 'paused' | 'waiting' | 'ready' | 'dispatched';
export type FollowUp = { id: number; text: string };

/** 只留在当前客户端的草稿。只有明确完成或手动继续才能取出下一条。 */
export class FollowUpQueue {
  readonly items: FollowUp[] = [];
  private next = 0;
  private phase: Phase = 'paused';
  sending?: FollowUp;

  get paused() { return this.phase === 'paused'; }
  get ready() { return this.phase === 'ready' && !this.sending && this.items.length > 0; }

  add(text: string, running: boolean) {
    if (followUpError(text) || this.items.length >= 20) return false;
    if (!this.items.length && running) this.phase = 'waiting';
    this.items.push({ id: ++this.next, text: text.trim() });
    return true;
  }

  move(item: FollowUp, by: number) {
    const i = this.items.indexOf(item);
    if (this.sending || i < 0 || !this.items[i + by]) return;
    this.items.splice(i, 1);
    this.items.splice(i + by, 0, item);
  }

  remove(item: FollowUp) {
    const i = this.items.indexOf(item);
    if (i < 0 || this.sending) return;
    this.items.splice(i, 1);
    if (!this.items.length) this.pause();
  }

  pause() { this.phase = 'paused'; }
  resume(busy: boolean) {
    if (!this.sending && this.items.length) this.phase = busy ? 'waiting' : 'ready';
  }

  observe(frame: Frame) {
    if (!this.items.length) return;
    if (['error', 'protocol_error', 'cf_canceled', 'cf_not_queued', 'cf_stop_status', 'cf_sendnow_stopping',
         'history_truncated', 'cf_user_message'].includes(frame.kind ?? '')) return this.pause();
    if (frame.kind === 'cf_dispatched' && this.phase === 'dispatched') this.phase = 'waiting';
    if (frame.kind === 'complete') {
      if (frame.aborted || frame.error || frame.failed || frame.status === 'failed') return this.pause();
      if (this.phase === 'waiting') this.phase = 'ready';
    }
  }

  start(item?: FollowUp) {
    if (this.sending || (item ? !this.items.includes(item) : !this.ready)) return;
    if (!item) this.phase = 'dispatched';
    return this.sending = item ?? this.items[0];
  }

  finish(sent: boolean) {
    const item = this.sending;
    this.sending = undefined;
    if (item && sent) this.remove(item);
    else this.pause();
  }
}

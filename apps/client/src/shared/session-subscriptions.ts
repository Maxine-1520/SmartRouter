import type { Frame } from './types';

interface Cursor {
  attached: boolean;
  running: boolean;
  runId?: string;
  seq: number;
  repairing: boolean;
  replaying: boolean;
  finished: string[];
}

/** 每次连接共用一份订阅表。切换前台不碰游标，只有明确丢弃会话才撤订。 */
export class SessionSubscriptions {
  private readonly sessions = new Map<string, Cursor>();
  private canResume = false;

  constructor(private readonly send: (frame: Frame) => boolean, private readonly emit: (frame: Frame) => void) {}

  has(id: string) { return this.sessions.has(id); }

  leaveView() {
    for (const id of this.sessions.keys()) this.unwatch(id);
  }

  clear() {
    this.sessions.clear();
    this.canResume = false;
  }

  /** 先标记断线前的订阅，再通知界面已连接。界面在回调中新增/删除的订阅不会重复发送。 */
  open(canResume: boolean) {
    this.canResume = canResume;
    for (const c of this.sessions.values()) {
      c.attached = false;
      c.repairing = false;
      // 降级不等于上一轮已结束。再次连回支持续传的网关时，这一轮可能还在运行。
      if (!canResume) {
        c.runId = undefined;
        c.seq = 0;
        c.finished.length = 0;
      }
    }
  }

  private target(sessionId: string, c: Cursor) {
    return this.canResume && c.runId
      ? { sessionId, runId: c.runId, lastSeq: c.seq }
      : { sessionId, lastSeq: 0 };
  }

  resubscribe() {
    const pending = [...this.sessions].filter(([, c]) => !c.attached);
    if (!pending.length || !this.send({ type: 'chat.subscribe', sessions: pending.map(([id, c]) => this.target(id, c)) })) return;
    for (const [, c] of pending) {
      c.attached = true;
      c.replaying = c.running;
    }
  }

  watch(sessionId: string, refresh = false) {
    let c = this.sessions.get(sessionId);
    if (c && !refresh) return;
    if (!c) {
      c = { attached: false, running: false, seq: 0, repairing: false, replaying: false, finished: [] };
      this.sessions.set(sessionId, c);
    }
    if (this.send({ type: 'chat.subscribe', sessions: [this.target(sessionId, c)] })) {
      c.attached = true;
      c.replaying = c.running;
    }
  }

  unwatch(sessionId: string) {
    if (this.sessions.delete(sessionId) && this.canResume) this.send({ type: 'chat.unsubscribe', sessionId });
  }

  private changeRun(c: Cursor, id?: string) {
    if (c.runId && c.runId !== id) {
      // 迟到的上一轮 complete / 补发不能终止新一轮。只保留最近几轮的标识。
      c.finished.push(c.runId);
      if (c.finished.length > 4) c.finished.shift();
    }
    c.runId = id;
    c.seq = 0;
    c.repairing = false;
    c.replaying = false;
    c.running = !!id;
  }

  /** 返回 false 表示重复、等待补发，或已向上层交付了替代帧。 */
  accept(frame: Frame): boolean {
    const sessionId = frame.sessionId;
    const c = sessionId && this.sessions.get(sessionId);
    if (!c || !sessionId) return true;
    const runId = this.canResume && typeof frame.runId === 'string' && frame.runId ? frame.runId : undefined;
    if (runId && c.finished.includes(runId)) return false;
    if (frame.kind === 'history_truncated') {
      // 新网关先发截断，再发审批快照；旧端可能反过来，不能二次清掉刚恢复的审批。
      if (!runId && !c.replaying) return true;
      this.changeRun(c, runId);
      if (runId && Number.isSafeInteger(frame.dropped) && Number(frame.dropped) > 0) c.seq = Number(frame.dropped);
      this.emit({ ...frame, resetStream: true });
      return false;
    }
    const subscribed = frame.kind === 'chat_subscribed';
    const complete = frame.kind === 'complete';
    const seq = frame.seq;
    const sequenced = typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0;
    if (!subscribed && !complete && !sequenced && frame.kind !== 'stream_delta') return true;

    // 旧上游不保证每轮序号唯一。恢复时请求全量，并在恢复审批和文字前清掉旧流。
    if (c.runId !== runId || (!runId && c.replaying) || (subscribed && !frame.isProcessing)) {
      if (c.running) this.emit({ kind: 'history_truncated', sessionId, resetStream: true, runId });
      this.changeRun(c, runId);
    }
    c.replaying = false;
    if (subscribed) {
      c.running = !!frame.isProcessing;
      return true;
    }
    c.running = true;
    if (runId && sequenced) {
      if (seq <= c.seq) return false;
      if (seq > c.seq + 1) {
        // 停在最后连续序号。只请求一次，等缺帧、截断通知或本轮已结束的快照。
        if (!c.repairing) c.repairing = this.send({ type: 'chat.subscribe', sessions: [this.target(sessionId, c)] });
        return false;
      }
      c.seq = seq;
      c.repairing = false;
    }
    if (complete) this.changeRun(c);
    return true;
  }
}

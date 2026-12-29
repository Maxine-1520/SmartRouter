import { randomUUID } from 'node:crypto';

type Frame = Record<string, unknown>;

/** 轮次从进运行表持续至 complete，包含模型准备、插话和自动续跑。序号仅在本轮内有效。 */
export class RunReplay {
  private readonly runId = randomUUID();
  private readonly frames: { value: Frame; bytes: number }[] = [];
  private seq = 0;
  private bytes = 0;
  private dropped = 0;

  constructor(private readonly sessionId: string, private readonly maxFrames = 1200, private readonly maxBytes = 1024 * 1024) {}

  push(frame: Frame): Frame {
    const value = { ...frame, sessionId: this.sessionId, runId: this.runId, seq: ++this.seq };
    const bytes = Buffer.byteLength(JSON.stringify(value));
    this.bytes += bytes;
    this.frames.push({ value, bytes });
    while (this.frames.length > this.maxFrames || this.bytes > this.maxBytes) {
      const removed = this.frames.shift()!;
      this.bytes -= removed.bytes;
      this.dropped = Number(removed.value.seq);
    }
    return value;
  }

  static idle(sessionId: string): Frame[] {
    return [{ kind: 'chat_subscribed', sessionId, isProcessing: false, pendingPermissions: [] }];
  }

  subscribe(lastSeq: number, previousRun?: string, pendingPermissions: Frame[] = []): Frame[] {
    const { sessionId, runId, dropped } = this;
    // 未携带轮次标识的旧客户端保留原协议。新客户端首次订阅及未知轮次一律从 0 开始。
    if (previousRun !== undefined && previousRun !== runId) lastSeq = 0;
    const output: Frame[] = [];
    if (lastSeq < dropped || lastSeq > this.seq || !Number.isSafeInteger(lastSeq)) {
      // 清理旧流之后才恢复当前审批，避免把有效审批一起清掉。
      output.push({ kind: 'history_truncated', sessionId, runId, dropped });
      lastSeq = dropped;
    }
    output.push({ kind: 'chat_subscribed', sessionId, runId, isProcessing: true, pendingPermissions });
    for (const { value } of this.frames) if (Number(value.seq) > lastSeq) output.push(value);
    return output;
  }
}

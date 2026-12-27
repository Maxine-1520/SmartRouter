import type { Limits } from './state.js';


export interface Job {
  keyId: string;
  sessionId: string;
  enqueuedAt: number;
  projectPath?: string;
  /** 获准运行时调用：把消息真正发给 CloudCLI */
  dispatch(): void;
  /** 排队位置变化时通知客户端 */
  notify?(position: number): void;
}

export type AdmitResult = { status: 'started' } | { status: 'queued'; position: number } | { status: 'rejected'; reason: string };

interface Active {
  keyId: string;
  startedAt: number;
  projectPath?: string;
  cancelExclusive?: () => void;
}

/**
 * 只调度 Codex。全局、单 Key 两级限额，先来先服务；单 Key 已满时允许其他 Key 继续。
 *
 * 运行中的会话以 CloudCLI 的"正在运行"列表为准定期校正（reconcile），
 * 即使客户端掉线、漏掉 complete 事件，名额也不会永久泄漏。
 */
export class Admission {
  private readonly active = new Map<string, Active>();
  private queue: Job[] = [];

  constructor(private limits: () => Limits) {}

  snapshot() {
    const perKey: Record<string, { active: number; queued: number }> = {};
    for (const a of this.active.values()) {
      (perKey[a.keyId] ??= { active: 0, queued: 0 }).active++;
    }
    for (const j of this.queue) {
      (perKey[j.keyId] ??= { active: 0, queued: 0 }).queued++;
    }
    const active = this.active.size;
    const queued = this.queue.length;
    return { active, queued, limits: this.limits(), byProvider: { codex: { active, queued } }, perKey };
  }

  isQueued(sessionId: string): boolean {
    return this.queue.some(job => job.sessionId === sessionId);
  }

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  /** Keep the original owner while a transferred project is stopping. */
  ownerOf(sessionId: string) {
    return this.active.get(sessionId)?.keyId;
  }

  activeInProject(keyId: string, projectPath: string) {
    return [...this.active].filter(([, a]) => a.keyId === keyId && a.projectPath === projectPath)
      .map(([sessionId]) => sessionId);
  }

  // An App Server operation owns a writer lock outside CloudCLI. Neither a late
  // completion frame nor a CloudCLI reconciliation can release its slot.
  exclusive(sessionId: string): boolean {
    return !!this.active.get(sessionId)?.cancelExclusive;
  }

  cancelExclusive(sessionId: string): boolean {
    const cancel = this.active.get(sessionId)?.cancelExclusive;
    cancel?.();
    return !!cancel;
  }

  reserveExclusive(keyId: string, sessionId: string, cancelExclusive: () => void): (() => void) | undefined {
    if (this.active.has(sessionId) || this.isQueued(sessionId) || !this.canStart({ keyId })) return;
    const holder: Active = { keyId, startedAt: Date.now(), cancelExclusive };
    this.active.set(sessionId, holder);
    return () => {
      if (this.active.get(sessionId) !== holder) return;
      this.active.delete(sessionId);
      this.pump();
    };
  }

  private canStart(job: Pick<Job,'keyId'>): boolean {
    const cap = this.limits();
    if (this.active.size >= cap.codexTotal) return false;
    let used = 0;
    for (const active of this.active.values()) {
      if (active.keyId === job.keyId && ++used >= cap.codexPerKey) return false;
    }
    return true;
  }

  admit(job: Job): AdmitResult {
    if (this.exclusive(job.sessionId)) return { status: 'rejected', reason: '正在压缩这段对话的上下文，请稍后再试' };
    if (this.queue.some((j) => j.sessionId === job.sessionId)) return { status: 'rejected', reason: '该会话已有一条消息在排队' };
    // 同一会话已在运行：交给 CloudCLI 处理（它会回 RUN_IN_PROGRESS），不占新名额。
    if (this.active.has(job.sessionId)) {
      if (this.ownerOf(job.sessionId) !== job.keyId) return { status:'rejected', reason:'项目移交中，请等待原任务结束' };
      job.dispatch();
      return { status: 'started' };
    }
    if (this.canStart(job)) {
      this.start(job);
      return { status: 'started' };
    }
    if (this.queue.length >= this.limits().queue) return { status: 'rejected', reason: '排队已满，请稍后再试' };
    this.queue.push(job);
    this.pump();
    return this.queue.includes(job) ? { status: 'queued', position: this.positionOf(job) } : { status: 'started' };
  }

  private start(job: Job) {
    this.active.set(job.sessionId, { keyId: job.keyId, startedAt: Date.now(), projectPath: job.projectPath });
    job.dispatch();
  }

  /** 会话结束（complete/abort/错误）时释放名额并尝试启动排队项。 */
  release(sessionId: string): void {
    if (!this.exclusive(sessionId) && this.active.delete(sessionId)) this.pump();
  }

  /** 取消排队（例如用户点了停止）。 */
  cancelQueued(sessionId: string): boolean {
    const before = this.queue.length;
    this.queue = this.queue.filter((j) => j.sessionId !== sessionId);
    if (this.queue.length !== before) {
      this.notifyPositions();
      return true;
    }
    return false;
  }

  /** 这把 Key 正在运行的会话。 */
  activeOf(keyId: string): string[] {
    return [...this.active].filter(([, a]) => a.keyId === keyId).map(([sessionId]) => sessionId);
  }

  /** 取消这把 Key 全部排队中的消息，返回被取消的会话。 */
  cancelQueuedOf(keyId: string, projectPath?: string): string[] {
    const matches = (j:Job) => j.keyId === keyId && (projectPath === undefined || j.projectPath === projectPath);
    const canceled = this.queue.filter(matches).map((j) => j.sessionId);
    if (canceled.length) {
      this.queue = this.queue.filter((j) => !matches(j));
      this.notifyPositions();
    }
    return canceled;
  }

  /** 把 CloudCLI 之外启动的运行（例如网页端）也计入名额，保证上限真实有效。 */
  markRunning(sessionId: string, keyId: string, projectPath?: string): void {
    if (!this.active.has(sessionId)) this.active.set(sessionId, { keyId, startedAt: Date.now(), projectPath });
  }

  /**
   * 用 CloudCLI 的运行列表校正：刚启动 graceMs 内的不动（CloudCLI 可能还没登记）。
   */
  reconcile(runningSessionIds: Set<string>, graceMs = 8_000): void {
    const now = Date.now();
    let changed = false;
    for (const [sessionId, a] of this.active) {
      if (!a.cancelExclusive && !runningSessionIds.has(sessionId) && now - a.startedAt >= graceMs) {
        this.active.delete(sessionId);
        changed = true;
      }
    }
    if (changed) this.pump();
  }

  private pump() {
    let started = false;
    for (let i = 0; i < this.queue.length; ) {
      const job = this.queue[i]!;
      if (this.canStart(job)) {
        this.queue.splice(i, 1);
        this.start(job);
        started = true;
      } else i++;
    }
    if (started) this.notifyPositions();
  }

  /** 调整限额后立即检查队列，不必等正在运行的会话结束。 */
  limitsChanged(): void {
    this.pump();
  }

  private positionOf(job: Job): number {
    return this.queue.indexOf(job) + 1;
  }

  private notifyPositions() {
    for (const job of this.queue) job.notify?.(this.positionOf(job));
  }
}

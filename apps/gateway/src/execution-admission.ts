import { createHash, randomBytes } from 'node:crypto';
import { Admission, poolOf, type AdmitResult, type AsyncAdmitResult, type Job, type Pool, type QueueInfo } from './admission.js';
import type { Limits } from './state.js';

const denied = '用户或 Key 权限已变化，无法取得运行名额';
const disconnected = '无法与中央网关确认运行名额，请检查连接后重试';
type RequestKind = 'admit' | 'try' | 'running';
type Reply = AdmitResult | { status: 'busy' } | { status: 'released' };
type Notice = { token: string; sequence: number } & (
  { kind: 'queued'; info: QueueInfo } | { kind: 'started' } | { kind: 'canceled' }
);
const reject = (reason: string): Reply => ({ status: 'rejected', reason });
const ticket = /^([1-9]\d{0,14})\.[a-f0-9]{32}$/;
const isRecord = (frame: unknown): frame is Record<string, unknown> => !!frame && typeof frame === 'object' && !Array.isArray(frame);
const isPool = (p: unknown): p is Pool => p === 'claude' || p === 'codex' || p === 'agy';
const natural = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
function queueInfo(info: unknown, provider: Pool): QueueInfo | undefined {
  if (!isRecord(info) || info.provider !== provider || !natural(info.position) || !info.position ||
      !natural(info.active) || !natural(info.max) || !info.max) return;
  const { reason } = info;
  if (reason !== 'key' && reason !== 'server' && reason !== 'memory' && reason !== 'user') return;
  return { reason, provider, position: Number(info.position), active: Number(info.active), max: Number(info.max) };
}

interface RemoteSlot {
  session: string;
  active: boolean;
}

/**
 * 每条已验证用户连接各自持有名额，不接受调用者提供的用户 ID、原始会话 ID、消息、路径或启动参数。
 * 同用户同会话在不同连接中仍共享名字空间，但释放必须持有本连接本次申请的令牌。
 */
export class AdmissionController {
  private readonly slots = new Map<string, RemoteSlot>();
  private highest = 0;
  private closed = false;

  constructor(
    private readonly admission: Admission, private readonly userId: string,
    private readonly authorize: (keyId: string, provider: Pool, full: boolean) => boolean,
    private readonly emit: (frame: unknown) => void,
  ) {}

  private allowed(key: string, provider: Pool, full: boolean) {
    try {
      return !this.closed && this.admission.matchesUser(key, this.userId) && this.authorize(key, provider, full) === true;
    } catch { return false; }
  }

  private send(frame: Notice) {
    if (this.closed) return;
    try { this.emit(frame); }
    catch { this.close(); }
  }

  private release(token: string) {
    const slot = this.slots.get(token);
    if (!slot) return;
    this.slots.delete(token);
    if (slot.active) this.admission.release(slot.session);
    else this.admission.cancelQueued(slot.session);
  }

  handle(frame: unknown): Reply {
    if (this.closed || !isRecord(frame) || typeof frame.token !== 'string') return reject(denied);
    const { token, op, session, keyId, provider, full } = frame;
    const serial = Number(ticket.exec(token)?.[1]);
    if (!serial) return reject(denied);
    if (op === 'release' && Object.keys(frame).length === 2) {
      // 如果取消在申请到达前发生，后到的原申请同样不能取得名额。释放可安全重试。
      this.highest = Math.max(this.highest, serial);
      this.release(token);
      return { status: 'released' };
    }
    if ((op !== 'admit' && op !== 'try' && op !== 'running') || Object.keys(frame).length !== 6 ||
        typeof session !== 'string' || !/^[a-f0-9]{64}$/.test(session) || serial <= this.highest ||
        typeof keyId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(keyId) || Object.hasOwn(Object.prototype, keyId) ||
        !isPool(provider) || typeof full !== 'boolean' || (full && provider !== 'codex')) return reject(denied);
    this.highest = serial;
    if (!this.allowed(keyId, provider, full)) return reject(denied);
    const sid = '\0worker/' + this.userId + '/' + session;
    if (this.admission.isActive(sid) || this.admission.isQueued(sid)) return reject('该会话正在运行或排队');
    // Limits 的三个池与队列分别至多 1000。限制异常的外部运行上报，避免元数据无限增长。
    if (this.slots.size >= 4096) return reject('执行服务登记的任务过多');
    const slot: RemoteSlot = { session: sid, active: false };
    this.slots.set(token, slot);
    try {
      if (op === 'running') {
        // 已经由上游启动的任务也占用名额，但这条路径永远不触发 dispatch。
        this.admission.markRunning(sid, keyId, provider, true);
        slot.active = true;
        return { status: 'started' };
      }
      let initial = true;
      let sequence = 0;
      const valid = () => this.slots.get(token) === slot && this.allowed(keyId, provider, full);
      const canceled = () => {
        if (!this.slots.delete(token)) return;
        if (!initial) this.send({ token, sequence: ++sequence, kind: 'canceled' });
      };
      const job: Job = {
        sessionId: sid, keyId, provider, nativeFullAccess: full, enqueuedAt: Date.now(), external: true,
        authorized: valid, canceled,
        dispatch: () => {
          slot.active = true;
          if (!valid()) {
            this.admission.release(sid);
            canceled();
          } else if (!initial) this.send({ token, sequence: ++sequence, kind: 'started' });
        },
        notify: (info) => {
          if (!initial && valid()) this.send({ token, sequence: ++sequence, kind: 'queued', info });
        },
      };
      // 同步启动由 RPC 应答确认。只有已经排队的任务才使用后续事件。
      const result = op === 'try'
        ? { status: this.admission.tryStart(job) ? 'started' as const : 'busy' as const }
        : this.admission.admit(job);
      initial = false;
      if (!this.slots.has(token)) return reject(denied);
      if (result.status === 'rejected' || result.status === 'busy') this.slots.delete(token);
      return result;
    } catch {
      this.release(token);
      return reject(denied);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    // 必须先移除同连接所有排队项，避免释放一个名额时又启动刚刚断线的另一项。
    for (const [id, slot] of this.slots) if (!slot.active) this.release(id);
    for (const id of this.slots.keys()) this.release(id);
  }
}

interface LocalSlot {
  token: string;
  job: Job;
  phase: 'requesting' | 'queued' | 'active';
  startedAt: number;
  sequence: number;
  early?: Notice;
  info?: QueueInfo;
  cancel?: () => void;
}

/** 用户端保存原消息、派发回调和客户端队列。向中央发送的申请只含固定字段。 */
export class WorkerAdmission extends Admission {
  private readonly sessions = new Map<string, LocalSlot>();
  private readonly tokens = new Map<string, LocalSlot>();
  private readonly retry = new Set<string>();
  private next = 0;
  private closed = false;

  constructor(limits: () => Limits, private readonly call: (frame: unknown) => Promise<unknown>) {
    super(limits);
  }

  // 不允许用户进程意外通过同步入口使用一套独立的本地名额。
  override admit(_job: Job): AdmitResult { return { status: 'rejected', reason: disconnected }; }
  override tryStart(_job: Job): boolean { return false; }

  private async relinquish(token: string) {
    this.retry.delete(token);
    try {
      const result = await this.call({ op: 'release', token });
      if (isRecord(result) && result.status === 'released') return;
    } catch { /* 由定期 recheck 重试；连接关闭时中央按整条连接回收。 */ }
    if (!this.closed) this.retry.add(token);
  }

  private discard(slot: LocalSlot, release = true) {
    if (!this.tokens.delete(slot.token)) return;
    this.sessions.delete(slot.job.sessionId);
    if (slot.phase === 'active') super.release(slot.job.sessionId);
    slot.cancel?.();
    if (release) void this.relinquish(slot.token);
  }

  private startGranted(slot: LocalSlot): AsyncAdmitResult {
    const { job } = slot;
    if (this.closed || !this.tokens.has(slot.token)) return { status: 'canceled' };
    slot.phase = 'active';
    slot.startedAt = Date.now();
    super.markRunning(job.sessionId, job.keyId, poolOf(job.provider));
    try { job.dispatch(); }
    catch (error) {
      this.discard(slot);
      throw error;
    }
    // 已派发时只需会话和 Key。长任务不应一直引用排队草稿、附件及原设备连接。
    slot.job = { sessionId: job.sessionId, keyId: job.keyId, enqueuedAt: job.enqueuedAt, dispatch: () => {} };
    slot.info = undefined;
    slot.early = undefined;
    return { status: 'started' };
  }

  private async reserve(op: RequestKind, job: Job): Promise<AsyncAdmitResult | { status: 'busy' }> {
    if (this.closed || this.tokens.size + this.retry.size >= 4096) return { status: 'rejected', reason: disconnected };
    if (this.sessions.has(job.sessionId)) return { status: 'rejected', reason: '该会话正在运行或排队' };
    const token = (++this.next) + '.' + randomBytes(16).toString('hex');
    const provider = poolOf(job.provider);
    const slot: LocalSlot = { token, job, phase: 'requesting', startedAt: Date.now(), sequence: 0 };
    this.sessions.set(job.sessionId, slot);
    this.tokens.set(token, slot);
    if (op === 'running') {
      slot.phase = 'active';
      super.markRunning(job.sessionId, job.keyId, provider);
    }
    let response: unknown;
    try {
      const canceled = new Promise<void>((done) => { slot.cancel = done; });
      response = await Promise.race([this.call({
        op, token, session: createHash('sha256').update(job.sessionId).digest('hex'),
        keyId: job.keyId, provider, full: job.nativeFullAccess === true,
      }), canceled]);
    } catch { /* 未确认的请求不可执行。 */ }
    slot.cancel = undefined;
    if (this.closed || !this.tokens.has(token)) return { status: 'canceled' };
    if (isRecord(response)) {
      if (response.status === 'rejected') {
        this.discard(slot, false);
        return { status: 'rejected', reason: typeof response.reason === 'string' ? response.reason : denied };
      }
      if (op === 'try' && response.status === 'busy') {
        this.discard(slot, false);
        return { status: 'busy' };
      }
      if (response.status === 'started') {
        if (op === 'running') return { status: 'started' };
        return this.startGranted(slot);
      }
      if (op === 'admit' && response.status === 'queued') {
        // 释放别的名额后，派发或撤权事件可能先于本次排队应答抵达。
        if (slot.early?.kind === 'started') return this.startGranted(slot);
        if (slot.early?.kind === 'canceled') {
          this.discard(slot, false);
          return { status: 'rejected', reason: denied };
        }
        const info = slot.early?.info ?? queueInfo(response, provider);
        if (info) {
          slot.phase = 'queued';
          slot.info = info;
          slot.early = undefined;
          return { status: 'queued', ...info };
        }
      }
    }
    this.discard(slot);
    return { status: 'rejected', reason: disconnected };
  }

  override async admitAsync(job: Job): Promise<AsyncAdmitResult> {
    const result = await this.reserve('admit', job);
    return result.status === 'busy' ? { status: 'rejected', reason: disconnected } : result;
  }

  override async tryStartAsync(job: Job): Promise<boolean> {
    if (this.sessions.has(job.sessionId)) return false;
    const result = await this.reserve('try', job);
    if (result.status === 'rejected') throw new Error(result.reason);
    return result.status === 'started';
  }

  handle(frame: unknown): void {
    if (this.closed || !isRecord(frame) || typeof frame.token !== 'string' || !natural(frame.sequence)) return;
    const slot = this.tokens.get(frame.token);
    const sequence = Number(frame.sequence);
    if (!slot || slot.phase === 'active' || sequence <= slot.sequence) return;
    const { token, kind } = frame;
    let event: Notice;
    if (kind === 'queued') {
      const info = queueInfo(frame.info, poolOf(slot.job.provider));
      if (!info) return;
      event = { kind, token, sequence, info };
    } else if (kind === 'started' || kind === 'canceled') event = { kind, token, sequence };
    else return;
    slot.sequence = sequence;
    if (slot.phase === 'requesting') {
      if (!slot.early || slot.early.kind === 'queued') slot.early = event;
      return;
    }
    if (event.kind === 'queued') {
      slot.info = event.info;
      slot.job.notify?.(event.info);
    } else if (event.kind === 'started') {
      try { this.startGranted(slot); }
      catch { slot.job.canceled?.('执行服务未能派发，请检查后重试'); }
    } else {
      this.discard(slot, false);
      slot.job.canceled?.(denied);
    }
  }

  override isQueued(sessionId: string) {
    const pending = this.sessions.get(sessionId);
    return !!pending && pending.phase !== 'active';
  }

  override queuedOf(sessionId: string) {
    const slot = this.sessions.get(sessionId);
    return slot?.phase === 'queued' && slot.info ? { job: slot.job, info: slot.info } : undefined;
  }

  override queuedSessions(keyId: string) {
    return [...this.sessions.values()].filter((s) => s.phase !== 'active' && s.job.keyId === keyId).map((s) => s.job.sessionId);
  }

  override cancelQueued(sessionId: string, keyId?: string) {
    const slot = this.sessions.get(sessionId);
    if (!slot || slot.phase === 'active' || keyId !== undefined && slot.job.keyId !== keyId) return;
    this.discard(slot);
    return slot.job;
  }

  override cancelQueuedOf(keyId: string, fullOnly = false) {
    const slots = [...this.sessions.values()].filter((slot) => slot.phase !== 'active' && slot.job.keyId === keyId &&
      (!fullOnly || slot.job.nativeFullAccess));
    // 先使所有本地回调失效，释放名额后到达的派发才不会在批量取消中途启动另一项。
    for (const slot of slots) this.discard(slot, false);
    for (const slot of slots) void this.relinquish(slot.token);
    return slots.map((slot) => slot.job);
  }

  override release(sessionId: string) {
    const slot = this.sessions.get(sessionId);
    if (slot?.phase === 'active') this.discard(slot);
  }

  override markRunning(sessionId: string, keyId: string, provider: Pool = 'claude') {
    const existing = this.sessions.get(sessionId);
    if (existing?.phase === 'active' || this.closed) return;
    if (existing) {
      this.discard(existing);
      existing.job.canceled?.('该会话已从其他入口启动，原消息未派发');
    }
    void this.reserve('running', { sessionId, keyId, provider, enqueuedAt: Date.now(), dispatch: () => {} });
  }

  override reconcile(runningSessionIds: Set<string>, graceMs = 8_000) {
    const now = Date.now();
    // 释放时可能同步收到新的派发通知。本次只核对拍摄运行列表时已经存在的运行。
    const ended = [...this.sessions.values()].filter((slot) => slot.phase === 'active' &&
      !runningSessionIds.has(slot.job.sessionId) && now - slot.startedAt >= graceMs);
    for (const slot of ended) this.discard(slot);
  }

  override recheck() {
    for (const token of this.retry) void this.relinquish(token);
  }

  override snapshot() {
    const snap = super.snapshot();
    for (const { phase, info, job } of this.sessions.values()) {
      if (phase !== 'queued' || !info) continue;
      snap.queued++;
      if (info.reason === 'memory') snap.memoryWaiting++;
      snap.byProvider[info.provider].queued++;
      (snap.perKey[job.keyId] ??= { active: 0, queued: 0 }).queued++;
    }
    return snap;
  }

  override perKeyByProvider() {
    const snap = super.perKeyByProvider();
    for (const { phase, info, job } of this.sessions.values()) {
      if (phase !== 'queued' || !info) continue;
      const pools = snap[job.keyId] ??= {
        codex: { active: 0, queued: 0 }, claude: { active: 0, queued: 0 }, agy: { active: 0, queued: 0 },
      };
      pools[info.provider].queued++;
    }
    return snap;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const slot of this.sessions.values()) {
      if (slot.phase === 'active') continue;
      this.discard(slot);
      slot.job.canceled?.(disconnected);
    }
    for (const slot of this.sessions.values()) this.discard(slot);
    this.retry.clear();
  }
}

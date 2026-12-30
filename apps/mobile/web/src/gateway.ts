// 手机上与网关的全部通信，语义与电脑客户端 apps/client/src/main/gateway.ts 相同（去掉本机远程控制）：
// - 只信任 Key 里的网关证书（由原生层校验指纹）；
// - WebSocket 断线自动重连（指数退避），重连后按会话和轮次续传，旧网关或无法确认轮次的上游从头补发；
// - 发出的消息在网关确认前留在发件箱，重连后原样重发，网关按消息 ID 去重；
// - 应用层心跳：20 秒无数据发探测，45 秒无响应断开重连；
// - 从后台回到前台立即重连（手机锁屏、切后台时连接经常被系统断掉）。
// 手机掉线不会让网关停止任务（连接带 client=mobile），回来后接着看结果。
import type { ConnState, Frame, SendOptions } from '@shared/types';
import { SessionSubscriptions } from '../../../client/src/shared/session-subscriptions';
import { ConnectionPolicy, executionChanged, fallbackOptions, interruptedOnReconnect, interruptedSend, POLICY_MISMATCH } from '../../../client/src/shared/key-policy';
import { openSocket, request, type Endpoint } from './native';
import type { Ticket } from './ticket';

export class GatewayHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

function backoff(attempt: number): number {
  const ceiling = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 10));
  return Math.round(ceiling / 2 + (Math.random() * ceiling) / 2);
}

const uuid = () => crypto.randomUUID();

type Listener<T> = (value: T) => void;

export class MobileGateway {
  private socket: ReturnType<typeof openSocket> | undefined;
  private socketOpen = false;
  private running = false;
  private nativeControls = false;
  private artifacts = false;
  private contextRevision?: number;
  private readonly permissions = new ConnectionPolicy();
  private attempts = 0;
  private status: ConnState['status'] = 'disconnected';
  private lastError: string | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private lastTraffic = 0;
  private readonly watched = new SessionSubscriptions(frame => this.raw(frame), frame => this.emitFrame(frame));
  private readonly outbox = new Map<string, Frame>();
  private readonly stateListeners = new Set<Listener<ConnState>>();
  private readonly frameListeners = new Set<Listener<Frame>>();
  private readonly pinned: Endpoint;

  constructor(readonly ticket: Ticket) {
    this.pinned = { origin: ticket.origin, secret: ticket.secret };
  }

  onState(fn: Listener<ConnState>) {
    this.stateListeners.add(fn);
    return () => void this.stateListeners.delete(fn);
  }
  onFrame(fn: Listener<Frame>) {
    this.frameListeners.add(fn);
    return () => void this.frameListeners.delete(fn);
  }

  state(): ConnState {
    return { status: this.status, keyId: this.ticket.id, origin: this.ticket.origin, nativeControls: this.nativeControls, artifacts: this.artifacts, contextRevision: this.contextRevision, policy: this.permissions.current, error: this.lastError, attempts: this.attempts, outbox: this.outbox.size };
  }

  private setStatus(status: ConnState['status'], error?: string) {
    this.status = status;
    if (status !== 'connected') this.artifacts = false;
    this.lastError = error;
    const s = this.state();
    for (const fn of this.stateListeners) fn(s);
  }

  private emitFrame(frame: Frame) {
    for (const fn of this.frameListeners) fn(frame);
  }

  /** HTTPS 请求。只读请求失败时自动重试两次，写请求不重试。 */
  async http<T>(method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
    const attempts = method === 'GET' ? 3 : 1;
    let lastError: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await this.httpOnce<T>(method, path, body, timeoutMs);
      } catch (error) {
        lastError = error;
        if (error instanceof GatewayHttpError) throw error;
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      }
    }
    throw lastError;
  }

  private async httpOnce<T>(method: string, path: string, body: unknown, timeoutMs: number): Promise<T> {
    const reply = await request(this.pinned, { method, path, body: body === undefined ? undefined : JSON.stringify(body), contentType: 'application/json', timeoutMs });
    return this.parse<T>(reply.status, reply.body);
  }

  private parse<T>(status: number, text: string): T {
    if (status >= 300 && status < 400) throw new GatewayHttpError(status, '已拒绝网关重定向');
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new GatewayHttpError(status, '网关返回了无法解析的内容');
    }
    if (status >= 400) {
      const err = (data as { error?: { code?: string; message?: string } })?.error;
      throw new GatewayHttpError(status, err?.message ?? `网关错误 ${status}`, err?.code);
    }
    return data as T;
  }

  /** 上传原始字节（附件）。不自动重试；与界面上每个文件 15 秒的上限一致，超时就放弃。 */
  async upload<T>(path: string, data: Uint8Array): Promise<T> {
    let bin = '';
    for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
    const reply = await request(this.pinned, { method: 'POST', path, bodyBase64: btoa(bin), contentType: 'application/octet-stream', timeoutMs: 15_000 });
    return this.parse<T>(reply.status, reply.body);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  private endAuthorization(reason: string) {
    this.outbox.clear();
    this.watched.clear();
    this.nativeControls = false;
    this.contextRevision = undefined;
    this.stop(reason);
  }

  stop(error?: string) {
    this.running = false;
    clearTimeout(this.retryTimer);
    clearInterval(this.watchdog);
    this.socket?.close(1000, 'client stop');
    this.socket = undefined;
    this.socketOpen = false;
    this.setStatus('disconnected', error);
  }

  /** 网络恢复或回到前台：立即重连，不等退避；回到前台时连接可能已被系统断掉，直接重建。 */
  nudge(resume = false) {
    if (!this.running) return;
    if (resume) {
      this.attempts = 0;
      if (this.socket && this.socketOpen && Date.now() - this.lastTraffic > 10_000) {
        // 先探测：连接还活着会马上收到 pong；没有回应则由心跳在几秒后断开重连
        this.raw({ type: 'cf.ping' });
        setTimeout(() => {
          if (this.running && this.socketOpen && Date.now() - this.lastTraffic > 8_000) this.drop('回到前台，重新连接');
        }, 4_000);
        return;
      }
    }
    // 已经在连的（还没连上）不再另开一条，否则两条都会连上
    if (this.status === 'reconnecting' && (!this.socket || resume)) {
      clearTimeout(this.retryTimer);
      this.connect();
    }
  }

  private drop(reason: string) {
    this.lastError = reason;
    const s = this.socket;
    this.socket = undefined;
    this.socketOpen = false;
    s?.close(4000, reason);
    this.scheduleReconnect(true, reason);
  }

  private scheduleReconnect(opened: boolean, reason: string) {
    clearInterval(this.watchdog);
    if (!this.running) return;
    if (opened) this.attempts = 0;
    const delay = backoff(this.attempts++);
    this.setStatus('reconnecting', this.lastError ?? reason);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private connect() {
    if (!this.running) return;
    clearTimeout(this.retryTimer);
    // 旧连接还在就先关掉，同一时间只留一条
    const old = this.socket;
    this.socket = undefined;
    this.socketOpen = false;
    old?.close(4000, 'reconnect');
    this.setStatus(this.attempts === 0 && this.status !== 'reconnecting' ? 'connecting' : 'reconnecting', this.lastError);
    let opened = false;
    const socket = openSocket(this.pinned, '/v1/ws?client=mobile', {
      open: () => {
        if (this.socket !== socket) return;
        opened = true;
        this.socketOpen = true;
        this.lastTraffic = Date.now();
      },
      message: (text) => {
        if (this.socket !== socket) return;
        this.lastTraffic = Date.now();
        let frame: Frame;
        try {
          frame = JSON.parse(text) as Frame;
        } catch {
          return;
        }
        this.onFrameIn(frame);
      },
      closed: (code, reason) => {
        if (this.socket !== socket) return;
        this.socket = undefined;
        this.socketOpen = false;
        if (code === 4001 || code === 1008) {
          return this.endAuthorization('Key 已被撤销');
        }
        this.scheduleReconnect(opened, reason || '连接已断开');
      },
      failure: (message) => {
        if (this.socket !== socket) return;
        this.socket = undefined;
        this.socketOpen = false;
        if (/401/.test(message)) {
          return this.endAuthorization('Key 无效或已被撤销');
        }
        this.lastError = message;
        this.scheduleReconnect(opened, message);
      },
    });
    this.socket = socket;
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (this.socket !== socket || !this.socketOpen) return;
      const idle = Date.now() - this.lastTraffic;
      // 在后台时页面的定时器会被大幅放慢，这里的计时不准：不由它判死，交给原生层每 20 秒一次的心跳（没回应会自己断开、通知重连）
      if (idle > 45_000 && document.visibilityState !== 'hidden') this.drop('连接无响应，正在重连');
      else if (idle > 20_000) this.raw({ type: 'cf.ping' });
    }, 5_000);
  }

  private onFrameIn(frame: Frame) {
    // 握手前只接受身份应答和连接级错误，不能用未验证来源的帧更新缓存或确认发件箱。
    if (this.status !== 'connected' && frame.kind !== 'cf_hello' &&
        !(frame.kind === 'protocol_error' && frame.sessionId == null && frame.clientMessageId == null)) return;
    if (frame.kind === 'cf_hello' || frame.kind === 'cf_policy') {
      const previous = this.permissions.current;
      if (!this.permissions.accept(frame, this.ticket.id)) return this.stop(POLICY_MISMATCH);
      if (executionChanged(previous, this.permissions.current)) {
        const pending = [...this.outbox.values()];
        this.outbox.clear();
        for (const item of pending) this.emitFrame(interruptedSend(item));
      }
      if (frame.kind === 'cf_policy') this.setStatus(this.status, this.lastError);
    }
    if (frame.kind === 'cf_context_changed' || frame.kind === 'cf_hello') {
      const rev = frame.contextRevision;
      if (rev !== undefined && (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0)) return this.stop(POLICY_MISMATCH);
      if (frame.kind === 'cf_context_changed' && rev === undefined) return this.stop(POLICY_MISMATCH);
      this.contextRevision = rev;
      if (frame.kind === 'cf_context_changed') {
        this.setStatus(this.status, this.lastError);
        return;
      }
    }
    if (frame.kind === 'cf_hello') {
      this.nativeControls = frame.nativeControls === true;
      this.artifacts = frame.artifacts === true;
      for (const [id, item] of this.outbox) {
        const stopped = interruptedOnReconnect(item, this.contextRevision);
        if (stopped) { this.outbox.delete(id); this.emitFrame(stopped); }
      }
      if (frame.policy) this.emitFrame({ kind: 'cf_policy', policy: frame.policy });
      this.attempts = 0;
      this.watched.open(frame.streamResume === true);
      this.setStatus('connected');
      this.watched.resubscribe();
      for (const item of this.outbox.values()) this.raw(item);
      return;
    }
    const ack = typeof frame.clientMessageId === 'string' ? frame.clientMessageId : undefined;
    if (ack && ['cf_dispatched', 'cf_queued', 'cf_duplicate', 'protocol_error', 'cf_canceled', 'cf_interject_queued'].includes(String(frame.kind ?? ''))) {
      if (this.outbox.delete(ack)) this.setStatus(this.status, this.lastError);
    }
    const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : undefined;
    if (!this.watched.accept(frame)) return;
    if (frame.kind === 'cf_pong') return;
    // 插话没赶上这一轮：作为下一条普通消息发出（沿用该会话上次的选项）
    if (frame.kind === 'cf_interject_fallback' && sessionId && typeof frame.content === 'string' && frame.content.trim()) {
      this.send(sessionId, frame.content, fallbackOptions(frame.options));
    }
    this.emitFrame(frame);
  }

  private raw(frame: Frame): boolean {
    if (!this.socket || !this.socketOpen || (this.status !== 'connected' && frame.type !== 'cf.ping')) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  watch(sessionId: string) {
    this.watched.watch(sessionId);
  }

  unwatch(sessionId: string) {
    this.watched.unwatch(sessionId);
  }

  send(sessionId: string, content: string, options: SendOptions, followUpKey?: string): string {
    if (followUpKey !== undefined && (followUpKey !== this.ticket.id || this.status !== 'connected' ||
        !this.watched.has(sessionId) || options.nativeFullAccess)) throw new Error('会话或执行权限已变化，后续消息已暂停');
    const clientMessageId = uuid();
    const frame: Frame = { type: 'chat.send', sessionId, content, options: { ...options, contextRevision: options.contextRevision ?? this.contextRevision }, clientMessageId };
    const stored = followUpKey === undefined ? frame : { ...frame, followUp: true };
    this.watched.watch(sessionId);
    if (!this.raw(frame) && followUpKey !== undefined) throw new Error('连接已断开，后续消息已暂停');
    this.outbox.set(clientMessageId, stored);
    this.setStatus(this.status, this.lastError);
    return clientMessageId;
  }

  sendNow(sessionId: string, content: string, options: SendOptions): string {
    const clientMessageId = uuid();
    const frame: Frame = { type: 'cf.sendNow', sessionId, content, options: { ...options, contextRevision: options.contextRevision ?? this.contextRevision }, clientMessageId };
    this.outbox.set(clientMessageId, frame);
    this.watched.watch(sessionId);
    this.raw(frame);
    this.setStatus(this.status, this.lastError);
    return clientMessageId;
  }

  interject(sessionId: string, content: string, folderRevision?: number): string {
    const clientMessageId = uuid();
    if (folderRevision !== undefined && (!Number.isSafeInteger(folderRevision) || folderRevision < 0)) throw new Error('项目目录版本无效，请刷新项目');
    const frame: Frame = { type: 'cf.interject', sessionId, content, clientMessageId };
    if (folderRevision !== undefined || this.contextRevision !== undefined) frame.options = { folderRevision, contextRevision: this.contextRevision };
    this.outbox.set(clientMessageId, frame);
    this.raw(frame);
    this.setStatus(this.status, this.lastError);
    return clientMessageId;
  }

  stopTask(sessionId: string, taskId: string) {
    if (!this.raw({ type: 'chat.stop-task', sessionId, taskId })) this.emitFrame({ kind: 'protocol_error', code: 'OFFLINE', error: '尚未连接，停止指令未发送', sessionId });
  }

  abort(sessionId: string) {
    if (!this.raw({ type: 'chat.abort', sessionId })) this.emitFrame({ kind: 'protocol_error', code: 'OFFLINE', error: '尚未连接，停止指令未发送', sessionId });
  }

  answer(requestId: string, allow: boolean, updatedInput?: unknown, message?: string) {
    if (!this.raw({ type: 'chat.permission-response', requestId, allow, updatedInput, message })) {
      this.emitFrame({ kind: 'protocol_error', code: 'OFFLINE', error: '尚未连接，答复未发送，重连后请再试一次', sessionId: null });
    }
  }
}

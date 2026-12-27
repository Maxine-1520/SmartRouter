import WebSocket from 'ws';
import { NativeTurns } from './turns.js';
import type { UploadStore } from './uploads.js';
import type { Admission } from './admission.js';
import { UpstreamError, type CloudCli } from './cloudcli.js';
import { goalChange } from './goals.js';
import { codexContextError, hasCodexContext } from '../../../packages/core/src/codexContext.js';
import { hostGuidance, serverGuidance, validHostUser, type HostSsh } from './hostssh.js';
import type { Interjections } from './interject.js';
import type { StopGuard } from './stopguard.js';
import type { TunnelPeer, Tunnels } from './tunnel.js';
import type { Ownership } from './ownership.js';
import { providerDenied, type GatewayState, type KeyRecord } from './state.js';

type Frame = Record<string, unknown>;

/** 说明文字有改动时加一：已有会话的下一条消息会重新附上一次新说明。 */
const GUIDANCE_VERSION = 'g5';

const INBOUND = new Set(['chat.send', 'chat.edit-send', 'chat.abort', 'chat.stop-task', 'chat.subscribe', 'chat.permission-response', 'cf.host.register', 'cf.stopAll', 'cf.interject', 'cf.sendNow']);

// A reply never grants a tool permission. Reject malformed answers before
// CloudCLI's provider-neutral Boolean coercion or consume-once dispatch.
function validAnswers(value: unknown) {
  const answers = (value as Frame | undefined)?.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return false;
  const rows = Object.entries(answers);
  return rows.length > 0 && rows.length <= 3 && rows.every(([id, row]) => {
    const list = row?.answers;
    return id.length <= 128 && id.trim().length > 0 && !Object.hasOwn(Object.prototype, id) &&
      Array.isArray(list) && list.length === 1 && typeof list[0] === 'string' && list[0].trim().length > 0 && list[0].length <= 4_000;
  });
}

/** 仅转发 Codex SDK 支持的选项，项目目录和会话标识由服务端确定。 */
export function codexOptions(raw: unknown, uploads?: UploadStore, keyId?: string): Frame {
  const input = raw && typeof raw === 'object' ? raw as Frame : {};
  const options: Frame = {};
  const error = codexContextError(input);
  if (error) throw new UpstreamError(400, error, 'INVALID_CONTEXT_WINDOW');
  if (input.modelContextWindow !== undefined) options.modelContextWindow = input.modelContextWindow;
  if (input.modelAutoCompactTokenLimit !== undefined) options.modelAutoCompactTokenLimit = input.modelAutoCompactTokenLimit;
  if (typeof input.model === 'string' && input.model.length <= 256) options.model = input.model;
  if (typeof input.effort === 'string' && input.effort.length <= 64) options.effort = input.effort;
  if (input.permissionMode === 'default' || input.permissionMode === 'acceptEdits' || input.permissionMode === 'bypassPermissions') {
    options.permissionMode = input.permissionMode;
  }
  if (uploads && keyId) {
    for (const field of ['images', 'files', 'attachments']) {
      const list = input[field];
      if (Array.isArray(list)) options[field] = list.filter((file) => typeof file?.path === 'string' && uploads.get(file.path)?.keyId === keyId);
    }
  }
  return options;
}

/** 自动重发与定时派发只继承模型、推理强度和上下文参数，不能续用某一轮的完全访问授权。 */
export function deferredCodexOptions(raw?: unknown): Frame {
  return { ...codexOptions(raw), permissionMode: 'acceptEdits' };
}

export interface ChatContext {
  cloud: CloudCli;
  ownership: Ownership;
  admission: Admission;
  state: GatewayState;
  hostSsh: HostSsh;
  tunnels: Tunnels;
  /** 附件路径 → 上传它的 Key；发送时只放行本 Key 上传的附件 */
  uploads: UploadStore;
  log(message: string): void;
  /** 客户端全部掉线后，等多久仍未重连就停止这把 Key 的任务（毫秒）。默认 45 秒 */
  offlineStopMs?: number;
  interjections: Interjections;
  stopGuard: StopGuard;
  /** 会话是否还在工作（含这一轮结束后仍在运行的后台任务）；不提供时只看网关自己发起的运行 */
  busy?(sessionId: string): boolean;
  /** 当前缓存的额度：客户端连上时先推一次 */
  quota?(): unknown;
  threadChanged?(sessionId: string): void;
  latestContext?(sessionId: string): Promise<{ used: number; total: number } | undefined>;
  goalChanging?(sessionId: string): boolean;
  priority?(): Promise<ReadonlySet<string>>;
  /** 停止单个后台任务后的复查时间（毫秒），测试时缩短 */
  taskStopSteps?: number[];
}

/** 每把 Key 最近的消息 ID，用于去重：客户端没收到确认而重发时不会重复执行。 */
class RecentIds {
  private readonly seen = new Map<string, number>();
  has(id: string): boolean {
    this.prune();
    return this.seen.has(id);
  }
  add(id: string) {
    this.seen.set(id, Date.now());
  }
  forget(id: string) {
    this.seen.delete(id);
  }
  private prune() {
    const cutoff = Date.now() - 15 * 60_000;
    for (const [id, at] of this.seen) if (at < cutoff || this.seen.size > 2000) this.seen.delete(id);
  }
}

/**
 * 管理全部客户端 WebSocket。每个客户端连接对应一条到 CloudCLI 的上游连接，
 * 双向转发并按 Key 过滤。另有一条网关自有的"派发"连接，用于客户端已掉线时启动排队中的消息。
 */
export class ChatHub {
  private readonly bridges = new Set<Bridge>();
  private readonly recent = new Map<string, RecentIds>();
  private dispatcher: Promise<WebSocket> | undefined;
  private closed = false;
  /** 已没有在线客户端的 Key → 到期后停止它的任务 */
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  /** 插话未能赶上本轮时，仅记住所属 Key 的模型和推理强度 */
  private readonly lastOptions = new Map<string, { keyId: string; options: Frame }>();
  fallbackOptionsFor(keyId: string, sessionId: string): Frame {
    const last = this.lastOptions.get(sessionId);
    return last?.keyId === keyId ? last.options : deferredCodexOptions();
  }

  rememberOptions(keyId: string, sessionId: string, options: Frame) {
    if (this.lastOptions.size > 5_000) this.lastOptions.clear();
    this.lastOptions.set(sessionId, { keyId, options: deferredCodexOptions(options) });
  }

  /** 每个会话最近派发的消息 ID：CloudCLI 以"已有一轮在运行"拒绝时据此告诉客户端是哪一条没发出去 */
  readonly lastDispatch = new Map<string, { keyId: string; clientMessageId: string; at: number }>();
  /** 正在复查的"停止后台任务"（会话 + 任务） */
  private readonly taskGuards = new Set<string>();
  /** 刚派发、还没看到第一条事件的会话 → 发起它的 Key。CloudCLI 只把新一轮推给发起它的连接，看到第一条事件后把同 Key 的其他设备接上 */
  private readonly starting = new Map<string, string>();

  private readonly late = new Map<string, {
    keyId:string; timer:NodeJS.Timeout; entries:{ text:string; id:string }[]; options:Frame;
  }>();

  /** All definite misses from the same completion become one next-round request.
   * Unknown receipts, a new run, a reassignment or Stop must never auto-retry. */
  deferSteer(keyId:string, sessionId:string, id:string, text:string) {
    const pending = this.late.get(sessionId);
    if (pending?.keyId === keyId) {
      pending.entries.push({ text,id });
      return;
    }
    if (this.turns.running(sessionId)) {
      this.notifyAll(keyId,{kind:'cf_interject_unconfirmed',sessionId,clientMessageId:id});
      return;
    }
    if (pending) this.cancelSteers(sessionId);
    const entries = [{text,id}];
    const options = this.fallbackOptionsFor(keyId,sessionId);
    const timer = setTimeout(() => {
      this.late.delete(sessionId);
      const path = this.ctx.ownership.knownPath(sessionId);
      const owner = path && this.ctx.state.ownerOfProject(path);
      if (!owner || owner.id !== keyId || owner.revokedAt || providerDenied(owner)) return;
      if (this.ctx.admission.isActive(sessionId) || this.ctx.admission.isQueued(sessionId)) {
        for (const entry of entries) this.notifyAll(keyId, { kind:'cf_interject_unconfirmed', sessionId, clientMessageId:entry.id });
        return;
      }
      const clientMessageIds = entries.map(entry => entry.id);
      const content = entries.map(entry => entry.text).join('\n\n');
      if (this.notifyOne(keyId, { kind:'cf_interject_fallback', sessionId, clientMessageIds, content, options })) {
        this.notifyAll(keyId, { kind:'cf_interject_redirected', sessionId, clientMessageIds });
      }
    }, 50);
    timer.unref?.();
    this.late.set(sessionId,{keyId,timer,entries,options});
  }

  cancelSteers(sessionId:string) {
    this.turns.finish(sessionId, true);
    const pending = this.late.get(sessionId);
    if (pending) {
      clearTimeout(pending.timer);
      this.late.delete(sessionId);
      for (const item of pending.entries) this.notifyAll(pending.keyId, { kind:'cf_interject_unconfirmed', sessionId, clientMessageId:item.id });
    }
  }

  readonly turns: NativeTurns;
  constructor(readonly ctx: ChatContext) {
    this.turns = new NativeTurns(ctx.cloud);
  }

  recentFor(keyId: string): RecentIds {
    let r = this.recent.get(keyId);
    if (!r) this.recent.set(keyId, (r = new RecentIds()));
    return r;
  }

  /** mobile：手机客户端（没有本机远程控制、不强制绑定文件夹，掉线不停止任务）。 */
  attach(client: WebSocket, key: KeyRecord, mobile = false): void {
    const bridge = new Bridge(this, client, key, mobile);
    // 一把 Key 同时只允许一台电脑在线（本机远程控制只能指向一台电脑）；后连上的优先，旧的那台下线且不再自动重连。手机不限。
    if (!mobile) {
      for (const b of this.bridges) if (b.key.id === key.id && !b.mobile) b.close(4002, 'key in use on another computer');
    }
    this.bridges.add(bridge);
    // 客户端回来了：取消"掉线停止"
    clearTimeout(this.offlineTimers.get(key.id));
    this.offlineTimers.delete(key.id);
    client.once('close', () => {
      this.bridges.delete(bridge);
      if (this.closed || [...this.bridges].some((b) => b.key.id === key.id)) return;
      this.ctx.tunnels.scheduleStop(key.id);
      // 手机掉线（锁屏、切到后台、网络切换）很常见，而且手机没有本机远程控制：任务照常在服务器上跑，回来再看结果
      if (mobile) return;
      // 这把 Key 已没有在线客户端：超过宽限期仍未重连就停止它的任务
      // （电脑关机、睡眠、客户端被强制结束时，本机远程控制已不可用，任务继续跑没有意义）
      clearTimeout(this.offlineTimers.get(key.id));
      const timer = setTimeout(() => {
        this.offlineTimers.delete(key.id);
        if ([...this.bridges].some((b) => b.key.id === key.id)) return;
        const n = this.stopKey(key.id, '客户端离线', false);
        if (n) this.ctx.log(`Key ${key.id} 的客户端已离线超过 ${Math.round((this.ctx.offlineStopMs ?? 45_000) / 1000)} 秒，停止了 ${n} 个任务`);
      }, this.ctx.offlineStopMs ?? 45_000);
      timer.unref?.();
      this.offlineTimers.set(key.id, timer);
    });
    void bridge.start();
  }

  /** 移交时只清理原所有者在这个项目上的任务，保留其他项目的进度。 */
  stopProject(keyId: string, projectPath: string) {
    const { admission, ownership, stopGuard } = this.ctx;
    for (const sessionId of admission.cancelQueuedOf(keyId, projectPath)) {
      this.notifyAll(keyId, { kind:'cf_canceled', sessionId });
    }
    for (const [sessionId, pending] of this.late) {
      if (pending.keyId === keyId && ownership.knownPath(sessionId) === projectPath) this.cancelSteers(sessionId);
    }
    for (const sessionId of admission.activeInProject(keyId, projectPath)) {
      this.cancelSteers(sessionId);
      if (!admission.cancelExclusive(sessionId)) stopGuard.stop(sessionId, keyId, '项目已移交');
    }
  }

  /** 取消排队及未送达的插话，停止运行中的任务，返回涉及的任务数。 */
  stopKey(keyId: string, reason = '停止全部任务', includeRest = true): number {
    const canceled = this.ctx.admission.cancelQueuedOf(keyId);
    // An HTTP compact request remains live independently of any old desktop
    // websocket. It owns its own close handler and can be canceled explicitly.
    const running = this.ctx.admission.activeOf(keyId).filter(id => includeRest || !this.ctx.admission.exclusive(id));
    for (const [id,pending] of this.late) if (pending.keyId === keyId) this.cancelSteers(id);
    this.turns.cancel(keyId);
    this.ctx.interjections.dropForKey(keyId);
    for (const sessionId of running) {
      if (!this.ctx.admission.cancelExclusive(sessionId)) this.ctx.stopGuard.stop(sessionId, keyId, reason);
    }
    // 这一轮已结束、只剩后台任务（后台命令、子代理、工作流）的对话也要停：不等结果，不耽误回复客户端
    void this.stopBackgroundOf(keyId, new Set(running), reason).catch((error) => this.ctx.log('查询后台任务失败：' + (error as Error).message));
    return canceled.length + running.length;
  }

  /** 停止这把 Key 名下只剩后台任务的对话：逐个停止后台任务，并交给停止兜底复查。 */
  private async stopBackgroundOf(keyId: string, skip: Set<string>, reason: string): Promise<void> {
    let sessions: Array<{ sessionId: string; background?: boolean; tasks?: Array<{ taskId?: unknown }> }>;
    try {
      sessions = (await this.ctx.cloud.data<{ sessions?: typeof sessions }>('GET', '/api/providers/sessions/running'))?.sessions ?? [];
    } catch (error) {
      return this.ctx.log(`读取运行列表失败，后台任务未停止（${reason}）：${(error as Error).message}`);
    }
    let n = 0;
    for (const s of sessions) {
      if (s.background !== true || skip.has(s.sessionId)) continue;
      // 撤销时 Key 已不能登录，但管理端仍须能停止它的后台任务。移交后的项目除外。
      const path = await this.ctx.ownership.sessionPath(s.sessionId);
      if (!path || this.ctx.state.ownerOfProject(path)?.id !== keyId) continue;
      for (const t of s.tasks ?? []) {
        if (typeof t.taskId !== 'string') continue;
        n++;
        void this.dispatchViaGateway({ type: 'chat.stop-task', sessionId: s.sessionId, taskId: t.taskId }).catch(() => undefined);
      }
      this.ctx.stopGuard.stop(s.sessionId, keyId, reason, true);
    }
    if (n) this.ctx.log(`Key ${keyId}：停止了 ${n} 个后台任务（${reason}）`);
  }

  /**
   * 停下一个对话正在做的事并等它真的停了：取消排队、停止这一轮、逐个停止后台任务，
   * 每半秒查一次 CloudCLI 的运行列表，同时交给停止兜底处理。
   *
   * 这一轮已经结束、只剩后台任务时不必等：CloudCLI 开始新的一轮时会自己停掉旧进程的后台任务并接管会话。
   */
  async stopAndWait(sessionId: string, keyId: string, timeoutMs = 40_000): Promise<boolean> {
    this.cancelSteers(sessionId);
    this.ctx.admission.cancelQueued(sessionId);
    const entryOf = async () => {
      const data = await this.ctx.cloud.data<{ sessions?: Array<{ sessionId: string; background?: boolean; canInterrupt?: boolean; tasks?: Array<{ taskId?: unknown }> }> }>('GET', '/api/providers/sessions/running');
      return (data?.sessions ?? []).find((x) => x.sessionId === sessionId);
    };
    let entry: Awaited<ReturnType<typeof entryOf>>;
    try {
      entry = await entryOf();
    } catch {
      entry = undefined;
    }
    if (!entry && !this.ctx.admission.isActive(sessionId)) return true;
    for (const t of entry?.tasks ?? []) {
      if (typeof t.taskId === 'string') void this.dispatchViaGateway({ type: 'chat.stop-task', sessionId, taskId: t.taskId }).catch(() => undefined);
    }
    if (entry?.background) return true;
    if (entry?.canInterrupt !== false) void this.dispatchViaGateway({ type: 'chat.abort', sessionId }).catch(() => undefined);
    this.ctx.stopGuard.stop(sessionId, keyId, '立即发送', true);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const now = await entryOf();
        // 运行已结束（或只剩后台任务，新的一轮会接管）：名额立即释放（不必等下一次校正）
        if (!now || now.background) {
          this.ctx.admission.release(sessionId);
          return true;
        }
      } catch {
        /* 暂时读不到运行列表，继续等 */
      }
    }
    return false;
  }

  /**
   * 用户停止一个后台任务后复查：CloudCLI 没有回应（高负载时常见）就重发；最后一次复查仍在、
   * 任务占据了该会话全部剩余后台工作时，才交给会话级停止复查。
   */
  guardTaskStop(sessionId: string, taskId: string, keyId: string): void {
    const steps = this.ctx.taskStopSteps ?? [4_000, 10_000, 16_000];
    const id = sessionId + '\n' + taskId;
    if (this.taskGuards.has(id)) return;
    this.taskGuards.add(id);
    const check = async (i: number) => {
      let entry: { background?: boolean; tasks?: Array<{ taskId?: unknown }> } | undefined;
      try {
        const data = await this.ctx.cloud.data<{ sessions?: Array<{ sessionId: string; background?: boolean; tasks?: Array<{ taskId?: unknown }> }> }>('GET', '/api/providers/sessions/running');
        entry = (data?.sessions ?? []).find((x) => x.sessionId === sessionId);
      } catch {
        if (i < steps.length - 1) return schedule(i + 1);
        this.taskGuards.delete(id);
        return;
      }
      if (!entry?.tasks?.some((t) => t.taskId === taskId)) return void this.taskGuards.delete(id);
      if (i < steps.length - 1) {
        this.ctx.log(`会话 ${sessionId} 的后台任务 ${taskId} 停止后仍在运行，重发停止`);
        void this.dispatchViaGateway({ type: 'chat.stop-task', sessionId, taskId }).catch(() => undefined);
        return schedule(i + 1);
      }
      this.taskGuards.delete(id);
      const others = entry.tasks.filter((t) => t.taskId !== taskId && !this.taskGuards.has(sessionId + '\n' + String(t.taskId)));
      if (entry.background && !others.length) return this.ctx.stopGuard.stop(sessionId, keyId, '停止后台任务', true);
      this.ctx.log(`会话 ${sessionId} 的后台任务 ${taskId} 没能停下`);
      this.notifyAll(keyId, { kind: 'cf_stop_status', sessionId, state: 'failed', error: '后台任务没能停下来，可以点停止按钮停下这个对话的全部任务' });
    };
    const schedule = (i: number) => {
      setTimeout(() => void check(i), steps[i]! - (i > 0 ? steps[i - 1]! : 0)).unref?.();
    };
    schedule(0);
  }

  /** 发给所有在线客户端（不分 Key，例如服务器的额度）。 */
  broadcast(frame: Frame): void {
    for (const b of this.bridges) if (b.clientOpen()) b.notify(frame);
  }

  /** 是否有任何客户端在线。 */
  anyOnline(): boolean {
    return [...this.bridges].some((b) => b.clientOpen());
  }

  /** 发给这把 Key 的全部在线客户端。 */
  notifyAll(keyId: string, frame: Frame): void {
    for (const b of this.bridges) if (b.key.id === keyId && b.clientOpen()) b.notify(frame);
  }

  /** 只发给这把 Key 最新的一个在线客户端（例如请它代发一条消息，避免多端重复发送）。 */
  notifyOne(keyId: string, frame: Frame): boolean {
    const bridge = [...this.bridges].reverse().find((b) => b.key.id === keyId && b.clientOpen());
    if (!bridge) return false;
    bridge.notify(frame);
    return true;
  }

  /** 同一把 Key 当前在线的连接（最新的优先）。 */
  liveBridge(keyId: string): Bridge | undefined {
    return [...this.bridges].reverse().find((b) => b.key.id === keyId && b.upstreamOpen());
  }

  /** 这把 Key 的电脑此刻在线且本机远程控制已就绪（手机发消息时据此决定能否让 Codex 操作电脑）。 */
  hostOnline(keyId: string): boolean {
    return [...this.bridges].some((b) => b.key.id === keyId && !b.mobile && b.hostRegistered && b.clientOpen());
  }

  /** 该 Key 最新登记了本机的在线电脑客户端（回连数据经它的主连接传输）。 */
  hostPeer(keyId: string): TunnelPeer | undefined {
    return [...this.bridges].reverse().find((b) => b.key.id === keyId && b.hostRegistered && b.clientOpen());
  }

  /** 这条消息已派发：等它的第一条事件出现后，让同 Key 的其他设备也收到这一轮。 */
  runDispatched(sessionId: string, keyId: string) {
    this.starting.set(sessionId, keyId);
    // 万一迟迟没有事件（发送被拒等），不要一直挂着
    setTimeout(() => {
      if (this.starting.get(sessionId) === keyId) this.starting.delete(sessionId);
    }, 120_000).unref?.();
  }

  /**
   * 一台设备发起了新的一轮：CloudCLI 只把这一轮推给发起它的那条连接。
   * 同一把 Key 下打开过这个对话的其他设备（电脑、手机）由网关替它们重新订阅，
   * 从第一条事件开始补发并接上后续的流式输出，各端看到的工作状态保持一致。
   */
  private attachOthers(sessionId: string, keyId: string, source: Bridge | undefined) {
    for (const b of this.bridges) {
      if (b !== source && b.key.id === keyId && b.watches(sessionId)) b.attachRun(sessionId);
    }
  }

  /** 所有上游连接共用的事件处理：运行结束释放名额。source 为收到这条事件的客户端连接（网关自有的派发连接为空）。 */
  observe(frame: Frame, source?: Bridge) {
    const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : null;
    if (!sessionId) return;
    if (frame.kind === 'history_truncated') this.ctx.threadChanged?.(sessionId);
    if (frame.kind === 'session_upserted' || frame.kind === 'complete') this.ctx.ownership.invalidate();
    const starter = this.starting.get(sessionId);
    if (starter && typeof frame.seq === 'number' && frame.kind !== 'chat_subscribed') {
      this.starting.delete(sessionId);
      this.attachOthers(sessionId, starter, source);
    }
    if (frame.kind === 'complete') {
      this.turns.finish(sessionId, frame.aborted === true);
      this.ctx.admission.release(sessionId);
      this.ctx.interjections.sessionFinished(sessionId, frame.aborted === true);
    }
    // 压缩完成（手动 /compact 或自动）：CloudCLI 把它规整成带 compact 字段的消息
    const compact = frame.compact as { phase?: string } | undefined;
    if (compact && typeof compact === 'object' && compact.phase === 'done') this.ctx.state.clearContext(sessionId);
    if (frame.kind === 'protocol_error' && (frame.code === 'SESSION_NOT_FOUND' || frame.code === 'UNSUPPORTED_PROVIDER')) {
      this.ctx.admission.release(sessionId);
    }
  }

  /** 管理端撤销凭证后不允许旧连接继续收取消息或复用 SSH 隧道。 */
  revoke(keyId: string): void {
    this.stopKey(keyId, 'Key 已撤销');
    for (const bridge of this.bridges) {
      if (bridge.key.id !== keyId) continue;
      this.ctx.tunnels.dropPeer(bridge);
      bridge.close(4001, 'key revoked');
    }
  }

  /** 派发连接：断开后下次需要时重建。 */
  async dispatchViaGateway(frame: Frame): Promise<void> {
    if (!this.dispatcher) {
      this.dispatcher = this.ctx.cloud.openSocket().then((socket) => {
        socket.on('message', (raw) => {
          try {
            this.observe(JSON.parse(String(raw)) as Frame);
          } catch {
            /* 忽略非 JSON */
          }
        });
        socket.on('close', () => (this.dispatcher = undefined));
        socket.on('error', () => undefined);
        return socket;
      });
      this.dispatcher.catch(() => (this.dispatcher = undefined));
    }
    const socket = await this.dispatcher;
    socket.send(JSON.stringify(frame));
  }

  closeAll() {
    this.closed = true;
    this.turns.cancel();
    for (const pending of this.late.values()) clearTimeout(pending.timer);
    this.late.clear();
    void this.dispatcher?.then((ws) => ws.close()).catch(() => undefined);
    for (const t of this.offlineTimers.values()) clearTimeout(t);
    this.offlineTimers.clear();
    for (const b of this.bridges) b.close(1001, 'gateway shutting down');
  }
}

class Bridge implements TunnelPeer {
  private upstream: WebSocket | undefined;
  private pending: string[] = [];
  /** 下发给此 Key 的权限请求，只有这些 requestId 能被答复 */
  private readonly permissions = new Map<string, string>();
  /** 出站帧按顺序处理，避免异步归属校验打乱流式输出的顺序 */
  private outbound: Promise<void> = Promise.resolve();
  /** 入站消息排在上游连接建立之后处理，保证首条消息不会被误判为"发送者已掉线" */
  private inbound: Promise<void>;
  private upstreamReady!: () => void;
  private alive = true;
  private heartbeat: NodeJS.Timeout | undefined;
  /** 客户端已登记本机远程控制 */
  hostRegistered = false;
  /** 这台设备订阅过（打开过、发过消息）的会话 */
  private readonly subscribed = new Set<string>();

  constructor(
    private readonly hub: ChatHub,
    private readonly client: WebSocket,
    readonly key: KeyRecord,
    readonly mobile = false,
  ) {
    this.inbound = new Promise((resolve) => (this.upstreamReady = resolve));
  }

  /** 客户端仍在线（上游可能还在建立中） */
  clientOpen() {
    return this.client.readyState === WebSocket.OPEN;
  }

  upstreamOpen() {
    return this.upstream?.readyState === WebSocket.OPEN;
  }

  close(code: number, reason: string) {
    clearInterval(this.heartbeat);
    if (this.client.readyState === WebSocket.OPEN) this.client.close(code, reason);
    this.upstream?.close();
  }

  notify(frame: Frame) {
    this.send(frame);
  }

  watches(sessionId: string) {
    return this.subscribed.has(sessionId);
  }

  /** 别的设备在这个会话里开始了新的一轮：从头订阅（新一轮的序号从 1 开始），CloudCLI 补发已有事件并接上后续输出。 */
  attachRun(sessionId: string) {
    if (this.upstreamOpen() && this.clientOpen()) this.upstream!.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] }));
  }

  private send(frame: Frame) {
    // 已禁用的 Key 可查看自己的历史记录，但不能查看共享订阅额度。
    if (frame.kind === 'cf_quota' && (this.key.revokedAt || providerDenied(this.key))) return;
    if (this.client.readyState === WebSocket.OPEN) this.client.send(JSON.stringify(frame));
  }

  // 本机远程控制的回连数据流经这条主连接传输（见 tunnel.ts）
  sendFrame(frame: Frame) {
    this.send(frame);
  }

  sendData(data: Buffer) {
    if (this.client.readyState === WebSocket.OPEN) this.client.send(data, { binary: true });
  }

  buffered() {
    return this.client.bufferedAmount;
  }

  /** 回连数据流的帧：不排队等上游，立即处理。返回 true 表示已处理。 */
  private tunnelFrame(raw: WebSocket.RawData, isBinary: boolean): boolean {
    const { tunnels } = this.hub.ctx;
    if (isBinary) {
      if (this.hostRegistered) tunnels.data(this, Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw as ArrayBuffer)]));
      return true;
    }
    const text = String(raw);
    if (!text.includes('"cf.tunnel.')) return false;
    let frame: Frame;
    try {
      frame = JSON.parse(text) as Frame;
    } catch {
      return false;
    }
    if (frame.type === 'cf.tunnel.ready') tunnels.ready(this, frame.streamId);
    else if (frame.type === 'cf.tunnel.close') tunnels.closed(this, frame.streamId);
    else return false;
    return true;
  }

  async start() {
    const { ctx } = this.hub;
    this.client.on('message', (raw, isBinary) => {
      if (this.tunnelFrame(raw, isBinary)) return;
      this.inbound = this.inbound.then(() => this.handleInbound(String(raw))).catch((error) => {
        this.send({ kind: 'protocol_error', code: 'GATEWAY_ERROR', error: (error as Error).message, sessionId: null });
      });
    });
    this.client.on('pong', () => (this.alive = true));
    this.client.on('close', () => {
      clearInterval(this.heartbeat);
      this.upstream?.close();
      ctx.tunnels.dropPeer(this);
    });
    this.client.on('error', () => undefined);
    // 15 秒一次心跳，两次无响应即断开：及时清理半开连接。
    this.heartbeat = setInterval(() => {
      if (!this.alive) return this.client.terminate();
      this.alive = false;
      this.client.ping();
    }, 15_000);

    try {
      this.upstream = await ctx.cloud.openSocket();
    } catch (error) {
      this.send({ kind: 'protocol_error', code: 'UPSTREAM_UNAVAILABLE', error: (error as Error).message, sessionId: null });
      return this.close(1011, 'upstream unavailable');
    }
    if (this.client.readyState !== WebSocket.OPEN) return this.upstream.close();
    this.upstream.on('message', (raw) => {
      this.outbound = this.outbound.then(() => this.handleOutbound(String(raw))).catch(() => undefined);
    });
    // 上游断开就让客户端重连：重连后客户端按 lastSeq 订阅，CloudCLI 补发错过的事件。
    this.upstream.on('close', () => this.close(1012, 'upstream closed'));
    this.upstream.on('error', () => undefined);
    for (const frame of this.pending) this.upstream.send(frame);
    this.pending = [];
    let host: Frame | undefined;
    try {
      if (!providerDenied(this.key)) host = { publicKey: ctx.hostSsh.ensureKey(this.key.id), alias: ctx.hostSsh.alias(this.key.id) };
    } catch (error) {
      ctx.log('生成本机远程控制密钥失败：' + (error as Error).message);
    }
    this.send({ kind: 'cf_hello', keyId: this.key.id, limits: ctx.state.limits, host });
    const quota = ctx.quota?.();
    if (quota) this.send({ kind: 'cf_quota', quota });
    this.upstreamReady();
  }

  private forward(frame: Frame) {
    const text = JSON.stringify(frame);
    if (this.upstreamOpen()) this.upstream!.send(text);
    else this.pending.push(text);
  }

  private async owns(sessionId: unknown): Promise<boolean> {
    // 会话路径可缓存，但项目归属和 Key 授权可能在连接期间被管理端更改。
    const { ownership, admission } = this.hub.ctx;
    if (typeof sessionId !== 'string' || !(await ownership.ownsSession(this.key, sessionId))) return false;
    const owner = admission.ownerOf(sessionId);
    return owner === undefined || owner === this.key.id;
  }

  private reject(frame: Frame, code: string, error: string) {
    this.send({ kind: 'protocol_error', code, error, sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : null, clientMessageId: frame.clientMessageId });
  }

  private async handleInbound(raw: string) {
    const { ctx } = this.hub;
    let frame: Frame;
    try {
      frame = JSON.parse(raw) as Frame;
    } catch {
      return this.send({ kind: 'protocol_error', code: 'INVALID_JSON', error: '消息不是有效的 JSON', sessionId: null });
    }
    if (!frame || typeof frame !== 'object') return this.reject({}, 'INVALID_MESSAGE', '消息格式不正确');
    const type = typeof frame.type === 'string' ? frame.type : '';
    if (type === 'cf.ping') return this.send({ kind: 'cf_pong', at: Date.now() });
    if (!INBOUND.has(type)) return this.reject(frame, 'UNKNOWN_MESSAGE_TYPE', `不支持的消息类型 ${type}`);
    if (!ctx.state.byDigest(this.key.digest)) {
      this.reject(frame, 'KEY_REVOKED', 'Key 已被撤销');
      return this.close(4001, 'key revoked');
    }
    ctx.state.touch(this.key.id);

    if (frame.provider !== undefined && frame.provider !== 'codex') return this.reject(frame, 'INVALID_PROVIDER', '仅支持 Codex');
    if (type === 'cf.host.register') {
      const denied = providerDenied(this.key);
      return denied ? this.reject(frame, 'PROVIDER_DENIED', denied) : this.registerHost(frame);
    }
    // 客户端即将退出、睡眠或关机：立即停止这把 Key 的全部任务
    if (type === 'cf.stopAll') {
      const stopped = this.hub.stopKey(this.key.id);
      if (stopped) ctx.log(`Key ${this.key.id} 的客户端请求停止全部任务（${stopped} 个）`);
      return this.send({ kind: 'cf_stopped', count: stopped, requestId: typeof frame.requestId === 'string' ? frame.requestId.slice(0, 80) : undefined });
    }

    if (type === 'chat.subscribe') {
      const sessions = Array.isArray(frame.sessions) ? (frame.sessions as Frame[]) : [];
      const permitted: Frame[] = [];
      for (const target of sessions) if (await this.owns(target?.sessionId)) permitted.push(target);
      for (const target of permitted) this.subscribed.add(target.sessionId as string);
      return this.forward({ type, sessions: permitted });
    }

    if (type === 'chat.permission-response') {
      const requestId = frame.requestId;
      const expected = typeof requestId === 'string' ? this.permissions.get(requestId) : undefined;
      if (typeof requestId !== 'string' || !expected || (frame.sessionId !== undefined && frame.sessionId !== expected) || !(await this.owns(expected))) {
        return this.reject(frame, 'UNKNOWN_REQUEST', '该权限请求不存在或已处理');
      }
      const current = ctx.state.byDigest(this.key.digest);
      if (!current) return this.reject(frame, 'KEY_REVOKED', 'Key 已被撤销');
      const denied = providerDenied(current);
      if (denied) return this.reject(frame, 'PROVIDER_DENIED', denied);
      if (typeof frame.allow !== 'boolean' || this.permissions.get(requestId) !== expected) {
        return this.reject(frame, 'UNKNOWN_REQUEST', '回答无效或问题已结束');
      }
      if (requestId.startsWith('sr-question-') && ctx.admission.ownerOf(expected) !== current.id) {
        return this.reject(frame, 'UNKNOWN_REQUEST', '这条问题已结束，请刷新会话');
      }
      if (frame.allow && requestId.startsWith('sr-question-') && !validAnswers(frame.updatedInput)) {
        return this.reject(frame, 'INVALID_ANSWER', '请为每个问题填写一条不超过 4,000 字的回答');
      }
      this.permissions.delete(requestId);
      return this.forward({ type, requestId, allow:frame.allow, updatedInput:frame.allow ? frame.updatedInput : undefined,
        message:typeof frame.message === 'string' ? frame.message.slice(0, 4_000) : undefined });
    }

    if (!(await this.owns(frame.sessionId))) return this.reject(frame, 'SESSION_NOT_OWNED', '会话不存在或不属于此 Key');
    const sessionId = frame.sessionId as string;
    this.subscribed.add(sessionId);

    if (ctx.admission.exclusive(sessionId)) {
      if (type !== 'chat.abort') return this.reject(frame, 'COMPACT_BUSY', '正在压缩上下文，请稍后再试');
      ctx.admission.cancelExclusive(sessionId);
      return this.send({ kind: 'cf_canceled', sessionId });
    }
    if (type === 'chat.abort') {
      // 还在排队的消息直接取消，不必打扰 CloudCLI。
      if (ctx.admission.cancelQueued(sessionId)) return this.send({ kind: 'cf_canceled', sessionId });
      this.hub.cancelSteers(sessionId);
      this.forward(frame);
      // 停止兜底：复查 CloudCLI 是否真的停了，没停就重发、停后台任务，最后结束这个会话的进程
      ctx.stopGuard.stop(sessionId, this.key.id, '用户点击停止', true);
      return;
    }

    // 发消息、立即发送、插话：这把 Key 要开通了这个对话的类型（管理端可随时调整，每次都按最新设置判断）
    if (type === 'chat.send' || type === 'chat.edit-send' || type === 'cf.sendNow' || type === 'cf.interject') {
      const current = ctx.state.byDigest(this.key.digest);
      if (!current) return this.reject(frame, 'KEY_REVOKED', 'Key 已被撤销');
      const denied = providerDenied(current);
      if (denied) return this.reject(frame, 'PROVIDER_DENIED', denied);
      const selected = (frame.options as Frame | undefined)?.provider;
      if (selected !== undefined && selected !== 'codex') return this.reject(frame, 'INVALID_PROVIDER', '仅支持 Codex');
    }

    // 自定义上下文先做能力和模型检查，避免先停止任务或编辑历史再发现不可用。
    const customContext = type !== 'cf.interject' && type !== 'chat.stop-task' && hasCodexContext((frame.options ?? {}) as Frame);
    const rawGoal = (frame.options as Frame | undefined)?.goal;
    const serviceTier = (frame.options as Frame | undefined)?.serviceTier;
    const plan = (frame.options as Frame | undefined)?.planMode;
    if (plan !== undefined && (plan !== true || rawGoal !== undefined || !['chat.send','chat.edit-send','cf.sendNow'].includes(type))) {
      return this.reject(frame, 'INVALID_PLAN', '请单独发送计划，不要同时创建目标或补充到正在运行的任务');
    }
    if (serviceTier !== undefined && ((!['chat.send','chat.edit-send','cf.sendNow'].includes(type)) ||
        (serviceTier !== 'default' && serviceTier !== 'priority'))) {
      return this.reject(frame, 'INVALID_TIER', '速度选项无效，请重新选择');
    }
    if (rawGoal !== undefined && type !== 'chat.send') return this.reject(frame, 'INVALID_GOAL', '只能在发送新消息时创建目标');
    let goal: ReturnType<typeof goalChange> | undefined;
    if (customContext || rawGoal !== undefined || serviceTier !== undefined || plan) {
      try {
        if (rawGoal !== undefined) goal = goalChange(rawGoal, true);
        await ctx.cloud.checkCodexOptions(frame.options, !!goal);
        if (serviceTier !== undefined || plan) {
          if (!customContext && !goal) await ctx.cloud.codexStatus();
          if (plan && !ctx.cloud.nativeTurns) return this.reject(frame, 'PLAN_UNAVAILABLE', '当前环境不支持交互式计划，请重连后重新发送');
          if (plan && !customContext && serviceTier !== 'priority') await ctx.cloud.checkCodexModel((frame.options as Frame).model);
          if (!ctx.cloud.nativeTurns) return this.reject(frame, 'TIER_UNAVAILABLE', '服务器暂不支持单轮速度，请重连后重试');
          if (serviceTier === 'priority') {
            const model = (frame.options as Frame).model;
            if (typeof model !== 'string' || !(await ctx.priority?.())?.has(model)) {
              return this.reject(frame, 'TIER_UNAVAILABLE', '当前模型或账户不支持 Fast，请选择标准速度');
            }
            if (!customContext) await ctx.cloud.checkCodexModel(model);
          }
        }
      } catch (error) {
        if (error instanceof UpstreamError) return this.reject(frame, error.code, error.message);
        return this.reject(frame, 'UPSTREAM_UNAVAILABLE', '无法验证服务器的 Codex 功能支持，请重试');
      }
      const current = ctx.state.byDigest(this.key.digest);
      if (!current || providerDenied(current) || !(await this.owns(sessionId))) return this.reject(frame, 'PROJECT_CHANGED', '项目或权限已更改，请重新发送');
    }

    if (ctx.admission.exclusive(sessionId)) return this.reject(frame, 'COMPACT_BUSY', '正在压缩上下文，请稍后再试');
    // 立即发送：先停下这个对话正在做的事（这一轮和后台任务），确认停了再按普通消息发出
    if (type === 'cf.sendNow') {
      const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : '';
      if (!clientMessageId) return this.reject(frame, 'INVALID_MESSAGE', '缺少消息 ID');
      const recent = this.hub.recentFor(this.key.id);
      if (recent.has('now:' + clientMessageId)) return this.send({ kind: 'cf_duplicate', sessionId, clientMessageId });
      recent.add('now:' + clientMessageId);
      this.send({ kind: 'cf_sendnow_stopping', sessionId, clientMessageId });
      // 等待停下可能要几秒：放到后台，不挡住这条连接上的其他消息（心跳、停止、审批答复）
      void this.hub.stopAndWait(sessionId, this.key.id).then((stopped) => {
        if (!stopped) return this.reject({ ...frame, clientMessageId }, 'STOP_FAILED', '没能停下正在运行的任务，这条消息没有发送');
        // 停下了：作为普通消息排进这条连接的处理队列（照常排队、附本机说明、按消息 ID 去重）
        this.inbound = this.inbound
          .then(() => this.handleInbound(JSON.stringify({ ...frame, type: 'chat.send', clientMessageId })))
          .catch((error) => this.send({ kind: 'protocol_error', code: 'GATEWAY_ERROR', error: (error as Error).message, sessionId: null }));
      });
      return;
    }

    if (type === 'cf.interject') {
      const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : '';
      const content = typeof frame.content === 'string' ? frame.content.trim() : '';
      if (content.length > 20_000) return this.reject(frame, 'INVALID_INTERJECTION', '补充消息最多 20,000 个字符。请改用排队，以完整保留这条消息。');
      if (!clientMessageId || !content) return this.reject(frame, 'INVALID_INTERJECTION', '插话内容为空');
      const recent = this.hub.recentFor(this.key.id);
      if (recent.has(clientMessageId)) return this.send({ kind: 'cf_interject_queued', sessionId, clientMessageId });
      recent.add(clientMessageId);
      this.send({ kind: 'cf_interject_queued', sessionId, clientMessageId });
      // 真的空闲了（没有在跑的一轮，也没有后台任务）：直接请客户端作为普通消息发出。
      // 只剩后台任务时仍按插话处理：等后台任务结束、Codex 接着工作时送到，不会打断它们。
      if (!(ctx.busy ? ctx.busy(sessionId) : ctx.admission.isActive(sessionId))) {
        return this.hub.deferSteer(this.key.id, sessionId, clientMessageId, content);
      }
      const path = ctx.ownership.knownPath(sessionId) ?? await ctx.ownership.sessionPath(sessionId);
      const keyId = this.key.id;
      const permitted = () => {
        const current = ctx.state.byDigest(this.key.digest);
        return !!path && !!current?.projects.includes(path) && !providerDenied(current);
      };
      if (!permitted()) return this.reject(frame, 'PROJECT_CHANGED', '项目或权限已更改，请重新发送');
      const receipt = this.hub.turns.submit(keyId, sessionId, content, clientMessageId, permitted);
      if (receipt) {
        // Do not block Stop or other websocket messages behind the RPC.
        void receipt.then(state => {
          if (!permitted()) return;
          if (state === 'accepted') return ctx.interjections.recordNative(keyId, sessionId, clientMessageId, content);
          if (state === 'next') return this.hub.deferSteer(keyId, sessionId, clientMessageId, content);
          this.hub.notifyAll(keyId, { kind:'cf_interject_unconfirmed', sessionId, clientMessageId });
        }).catch(() => this.hub.notifyAll(keyId, { kind:'cf_interject_unconfirmed', sessionId, clientMessageId }));
        return;
      }
      await ctx.interjections.submit(keyId, sessionId, content, clientMessageId);
      return;
    }
    if (type === 'chat.stop-task') {
      this.forward(frame);
      if (typeof frame.taskId === 'string' && frame.taskId) this.hub.guardTaskStop(sessionId, frame.taskId, this.key.id);
      return;
    }

    // chat.send / chat.edit-send
    const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : undefined;
    const recent = this.hub.recentFor(this.key.id);
    if (clientMessageId && recent.has(clientMessageId)) return this.send({ kind: 'cf_duplicate', sessionId, clientMessageId });
    if (this.hub.turns.running(sessionId) && ctx.admission.isActive(sessionId)) {
      return this.reject(frame, 'RUN_IN_PROGRESS', '这个对话还在运行，可直接补充或排队到下一轮');
    }
    if (type === 'chat.edit-send' && (typeof frame.anchorId !== 'string' || !frame.anchorId.trim() || frame.anchorId.length > 512)) {
      return this.reject(frame, 'ANCHOR_REQUIRED', '未找到要编辑的消息');
    }

    // 仅显式设为云端的电脑项目或手机端允许不绑定文件夹。
    const projectPath = await ctx.ownership.sessionPath(sessionId);
    const folder = projectPath ? ctx.state.folderOf(this.key.id, projectPath) : undefined;
    if (!projectPath) return this.reject(frame, 'SESSION_NOT_OWNED', '无法识别会话项目');
    const serverOnly = ctx.state.isServerOnly(this.key.id, projectPath);
    if (!folder && !this.mobile && !serverOnly) return this.reject(frame, 'FOLDER_REQUIRED', '请先为这个项目选择本机文件夹');
    const host = ctx.state.byId(this.key.id).host;
    let content = typeof frame.content === 'string' ? frame.content : '';
    let signature: string | undefined;
    // 斜杠命令（/compact、/review 等）：命令后面的文字会被当成它的参数，不能附加说明
    const slashCommand = content.trimStart().startsWith('/');
    if (!slashCommand) {
      let guidance: string;
      // 手机在绑定了文件夹的项目里发消息，且这把 Key 的电脑在线：同样让 Codex 去操作电脑（隔空指挥）
      if (host && folder && (!this.mobile || this.hub.hostOnline(this.key.id))) {
        const alias = ctx.hostSsh.alias(this.key.id);
        signature = [GUIDANCE_VERSION, folder, alias, host.hostname, host.port].join('|');
        guidance = hostGuidance(host, folder, ctx.hostSsh.configPath(this.key.id), alias);
      } else {
        // 手机，或电脑还没装好本机远程控制：只提醒不要把文件留在服务器上；项目绑定了电脑文件夹但电脑不在线时说明一句
        const pcOffline = Boolean(folder) && this.mobile;
        signature = `${GUIDANCE_VERSION}|${pcOffline ? 'server-pc-offline' : 'server'}`;
        guidance = serverGuidance(pcOffline);
      }
      if (type === 'chat.edit-send' || ctx.state.contextOf(sessionId) !== signature) content = `${content}\n\n${guidance}`;
      else signature = undefined;
    }

    const options = codexOptions(frame.options, ctx.uploads, this.key.id);
    if (ctx.goalChanging?.(sessionId)) return this.reject(frame, 'GOAL_BUSY', '当前会话正在保存目标，请稍后重试');
    if (goal) options.goal = goal;
    const outbound: Frame = { type, sessionId, content, options };
    if (type === 'chat.edit-send') outbound.anchorId = String(frame.anchorId).trim();

    const keyId = this.key.id;
    const result = ctx.admission.admit({
      keyId,
      sessionId,
      projectPath,
      enqueuedAt: Date.now(),
      dispatch: () => {
        // 排队期间可能发生撤销、移交或路径变更。拒绝过期消息，不要派发到错误的目录。
        const current = ctx.state.byDigest(this.key.digest);
        if (!current?.projects.includes(projectPath) || providerDenied(current) || ctx.state.folderOf(keyId, projectPath) !== folder) {
          if (clientMessageId) recent.forget(clientMessageId);
          queueMicrotask(() => ctx.admission.release(sessionId));
          this.hub.notifyAll(keyId, { kind: 'protocol_error', code: 'PROJECT_CHANGED', error: '项目或权限已更改，请重新发送', sessionId, clientMessageId });
          return;
        }
        // 自定义请求已在发起连接上校验能力。如果排队期间上游重启，不向可能已降级的服务静默发送。
        if (((customContext || goal || serviceTier || plan) && !this.upstreamOpen()) || ((serviceTier || plan) && !ctx.cloud.nativeTurns)) {
          if (clientMessageId) recent.forget(clientMessageId);
          queueMicrotask(() => ctx.admission.release(sessionId));
          this.hub.notifyAll(keyId, { kind: 'protocol_error', code: 'UPSTREAM_UNAVAILABLE', error: '排队时服务器连接已断开，请重连后重新发送', sessionId, clientMessageId });
          return;
        }
        // 真正派发后才记下“已注入”与原消息 ID，排队被拒不影响重发。
        if (signature) ctx.state.setContext(sessionId, signature);
        // 新的一轮开始：之前针对这个会话的停止复查作废
        ctx.stopGuard.cancel(sessionId);
        // 优先用发起者自己的连接，这样流式事件直接送达；发起者已掉线则改用同 Key 的其他连接或网关自有连接。
        const target = this.clientOpen() && this.upstream?.readyState !== WebSocket.CLOSED ? this : this.hub.liveBridge(keyId);
        this.hub.runDispatched(sessionId, keyId);
        this.hub.rememberOptions(keyId, sessionId, options);
        this.hub.cancelSteers(sessionId);
        if (ctx.cloud.nativeTurns) {
          options.smartRouterRun = this.hub.turns.start(keyId, sessionId);
          // Standard is always explicit. Neither scheduled messages nor a
          // reconnected client may silently inherit the thread's paid tier.
          options.smartRouterServiceTier = serviceTier ?? 'default';
          if (plan) options.smartRouterPlan = true;
        }
        if (clientMessageId) this.hub.lastDispatch.set(sessionId, { keyId, clientMessageId, at: Date.now() });
        if (target) target.forward(outbound);
        else void this.hub.dispatchViaGateway(outbound).catch((error) => ctx.log(`派发失败 ${sessionId}: ${(error as Error).message}`));
        (target ?? this).send({ kind: 'cf_dispatched', sessionId, clientMessageId });
      },
      notify: (position) => this.send({ kind: 'cf_queued', sessionId, position, clientMessageId }),
    });
    if (result.status !== 'rejected' && clientMessageId) recent.add(clientMessageId);
    if (result.status === 'queued') this.send({ kind: 'cf_queued', sessionId, position: result.position, clientMessageId });
    if (result.status === 'rejected') this.reject({ ...frame, clientMessageId }, 'QUEUE_REJECTED', result.reason);
  }

  private registerHost(frame: Frame) {
    const { ctx } = this.hub;
    const username = typeof frame.username === 'string' ? frame.username : '';
    const hostname = typeof frame.hostname === 'string' ? frame.hostname : '';
    const hostKey = typeof frame.hostKey === 'string' ? frame.hostKey.trim().split(/\s+/).slice(0, 2).join(' ') : '';
    if (!validHostUser(username) || !/^[A-Za-z0-9-]{1,63}$/.test(hostname) || !/^(ssh-ed25519|ecdsa-sha2-nistp256) [A-Za-z0-9+/=]{20,}$/.test(hostKey)) {
      return this.send({ kind: 'protocol_error', code: 'HOST_INVALID', error: '本机远程控制登记信息无效', sessionId: null });
    }
    try {
      const host = ctx.state.setHost(this.key.id, { username, hostname, hostKey });
      ctx.hostSsh.write(this.key.id, host);
      ctx.tunnels.ensureListening(this.key.id, host.port);
      this.hostRegistered = true;
      this.send({ kind: 'cf_host_ready', alias: ctx.hostSsh.alias(this.key.id), port: host.port });
    } catch (error) {
      this.send({ kind: 'protocol_error', code: 'HOST_FAILED', error: '本机远程控制登记失败：' + (error as Error).message, sessionId: null });
    }
  }

  private async handleOutbound(raw: string) {
    let frame: Frame;
    try {
      frame = JSON.parse(raw) as Frame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object' || (frame.provider !== undefined && frame.provider !== 'codex')) return;
    this.hub.observe(frame, this);
    const sessionId = frame.sessionId;
    // 无会话的帧只放行协议错误（它们是对本连接请求的直接回应）；其余广播一律丢弃。
    if (sessionId === null || sessionId === undefined) {
      if (frame.kind === 'protocol_error') this.send(frame);
      return;
    }
    if (!(await this.owns(sessionId))) return;
    if (frame.kind === 'status' && frame.text === 'token_budget' && frame.smartRouterUsage !== 1) {
      // CloudCLI 1.37.7 的 SDK 事件只含累计用量，窗口未知时填 200000。
      // 等真实记录就绪再更新；找不到时保留客户端已有数据，避免上下文环先跳到错误上限。
      const context = await this.hub.ctx.latestContext?.(sessionId as string);
      if (!context?.total || !(await this.owns(sessionId))) return;
      frame.tokenBudget = { ...(frame.tokenBudget as Frame | undefined), ...context };
    }
    if (frame.kind === 'protocol_error' && frame.code === 'RUN_IN_PROGRESS' && frame.clientMessageId === undefined) {
      // CloudCLI 的拒绝不带消息 ID：补上刚派发的那条，客户端据此把它放回输入框，而不是悄悄消失
      const last = this.hub.lastDispatch.get(sessionId as string);
      if (last?.keyId === this.key.id && Date.now() - last.at < 60_000) {
        this.hub.recentFor(this.key.id).forget(last.clientMessageId);
        frame.clientMessageId = last.clientMessageId;
        this.hub.lastDispatch.delete(sessionId as string);
      }
    }
    if (frame.kind === 'chat_subscribed' && frame.isProcessing === true && typeof sessionId === 'string') {
      // A gateway restart can lose the in-memory admission entry while a CLI
      // is still waiting for a plan response. Only restore after owns().
      this.hub.ctx.admission.markRunning(sessionId, this.key.id, this.hub.ctx.ownership.knownPath(sessionId));
    }
    if ((frame.kind === 'complete' || frame.kind === 'chat_subscribed') && this.permissions.size) {
      for (const [id, owner] of this.permissions) if (owner === sessionId) this.permissions.delete(id);
    }
    if ((frame.kind === 'permission_resolved' || frame.kind === 'permission_cancelled') &&
        typeof frame.requestId === 'string' && this.permissions.get(frame.requestId) === sessionId) {
      this.permissions.delete(frame.requestId);
    }
    if (frame.kind === 'permission_request' && typeof frame.requestId === 'string') this.permissions.set(frame.requestId, sessionId as string);
    if (frame.kind === 'chat_subscribed' && Array.isArray(frame.pendingPermissions)) {
      for (const p of frame.pendingPermissions as Frame[]) if (typeof p?.requestId === 'string') this.permissions.set(p.requestId, sessionId as string);
    }
    this.send(frame);
  }
}

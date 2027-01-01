import { shortTitle, type CloudTitles } from './session-title.js';
import { hasCodexContext } from '../../../packages/core/src/codexContext.js';
import { applyCloudContext, ContextViolation, requestedContext, resolveRunContext, type RunContext } from './run-context.js';
import WebSocket from 'ws';
import { monitorClient } from './heartbeat.js';
import type { UploadStore } from './uploads.js';
import { poolOf, type Admission, type Job, type QueueInfo } from './admission.js';
import { UpstreamError, type CloudCli } from './cloudcli.js';
import { guidanceFor, projectInput, hostGuidance, serverGuidance, stripGuidance, validHostUser, type HostSsh } from './hostssh.js';
import type { Interjections } from './interject.js';
import type { StopGuard } from './stopguard.js';
import type { TunnelPeer, Tunnels } from './tunnel.js';
import type { Ownership } from './ownership.js';
import type { NativeCodex } from './native-codex.js';
import { parseCommand } from './native-commands.js';
import { AGY_AUTO_COMPACT_TOKENS, type AgyRuntime } from './agy.js';
import { sessionOptions } from './session-policy.js';
import { authId, sessionTemplate, nativeFullAllowed, policyOf, providerDenied, type GatewayState, type KeyRecord } from './state.js';

type Frame = Record<string, unknown>;
type Restorable = Pick<Job, 'keyId' | 'sessionId' | 'message'>;

/** 说明文字有改动时加一：已有会话的下一条消息会重新附上一次新说明。 */
const GUIDANCE_VERSION = 'g5';

const INBOUND = new Set(['chat.send', 'chat.edit-send', 'chat.abort', 'chat.stop-task', 'chat.subscribe', 'chat.unsubscribe', 'chat.permission-response', 'cf.host.register', 'cf.stopAll', 'cf.interject', 'cf.sendNow']);

export interface ChatContext {
  tasks?: import('./tasks.js').Tasks;
  cloud: CloudCli;
  titles?: CloudTitles;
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
  artifactTransfer?: boolean;
  interjections: Interjections;
  stopGuard: StopGuard;
  /** 会话是否还在工作（含这一轮结束后仍在运行的后台任务）；不提供时只看网关自己发起的运行 */
  busy?(sessionId: string): boolean;
  isForking?(sessionId: string): boolean;
  isChanging?(sessionId: string): boolean;
  isBinding?(projectPath: string): boolean;
  loadNativeModels?(key: KeyRecord): Promise<unknown>;
  knownModelLimit?(model: string, key: KeyRecord): number | undefined;
  /** 当前缓存的额度：客户端连上时先推一次 */
  quota?(): unknown;
  /** 停止单个后台任务后的复查时间（毫秒），测试时缩短 */
  taskStopSteps?: number[];
  /** Antigravity 对话（网关直接驱动 agy，不经 CloudCLI） */
  agy?: AgyRuntime;
  native?: NativeCodex;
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
  /** 已没有在线客户端的 Key → 到期后停止它的任务 */
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  /** 每个会话最近一次发送的选项（模型、推理强度、权限模式），插话改作下一条消息时沿用 */
  readonly lastOptions = new Map<string, { keyId: string; options: Frame }>();
  /** 立即发送正在等旧轮次停止，还没有进入 admission。 */
  readonly waitingToSend = new Map<symbol, string>();
  /** 每个会话最近派发的消息 ID：CloudCLI 以"已有一轮在运行"拒绝时据此告诉客户端是哪一条没发出去 */
  readonly lastDispatch = new Map<string, { clientMessageId: string; at: number }>();
  /** 正在复查的"停止后台任务"（会话 + 任务） */
  private readonly taskGuards = new Set<string>();
  /** 刚派发、还没看到第一条事件的会话 → 发起它的 Key。CloudCLI 只把新一轮推给发起它的连接，看到第一条事件后把同 Key 的其他设备接上 */
  private readonly starting = new Map<string, { keyId: string; title?: string; key?: KeyRecord }>();

  /** 因客户端离线等原因被取消的排队消息：等客户端回来打开这个对话时，还给它放回输入框 */
  private readonly returned = new Map<string, Frame>();

  private readonly runContexts = new Map<string, { keyId: string; value: RunContext; draft?: Restorable }>();

  constructor(readonly ctx: ChatContext) {}

  contextChanged() {
    this.broadcast({ kind: 'cf_context_changed', contextRevision: this.ctx.state.contextRevision });
  }

  /** 保留当轮参数。管理端后来收紧上限时，只通知重查策略，不改写进行中的轮次。 */
  runContext(keyId: string, sessionId: string) {
    const entry = this.runContexts.get(sessionId);
    if (entry?.keyId !== keyId) return;
    if (!(this.ctx.busy?.(sessionId) ?? this.ctx.admission.isActive(sessionId))) {
      this.runContexts.delete(sessionId);
      return;
    }
    return entry.value;
  }

  contextFrame(sessionId: string, value: RunContext) {
    const { contextManaged: _internal, ...publicValues } = value;
    if (value.engine === 'agy') publicValues.modelAutoCompactTokenLimit ??= AGY_AUTO_COMPACT_TOKENS;
    return { kind: 'cf_run_context', sessionId, ...publicValues };
  }

  announceContext(keyId: string, sessionId: string, value: RunContext, job?: Job) {
    const draft = job && { keyId, sessionId, message: job.message };
    this.runContexts.set(sessionId, { keyId, value, draft });
    this.notifyWatchers(keyId, sessionId, this.contextFrame(sessionId, value));
  }

  pruneContexts() {
    for (const [id, entry] of this.runContexts) this.runContext(entry.keyId, id);
  }

  /** 发给这把 Key 打开着这个对话的设备 */
  notifyWatchers(keyId: string, sessionId: string, frame: Frame, except?: Bridge): void {
    for (const b of this.bridges) if (b !== except && b.key.id === keyId && b.clientOpen() && b.watches(sessionId)) b.notify(frame);
  }

  /** 排队情况，连同排队中的消息本身（刚切回来或重连的客户端据此恢复显示） */
  queuedFrame(job: Job, info: QueueInfo): Frame {
    return { kind: 'cf_queued', sessionId: job.sessionId, ...info, ...job.message };
  }

  /** 客户端打开对话或重连时：告诉它这个对话有没有消息在排队 */
  queueState(keyId: string, sessionId: string): Frame {
    const queued = this.ctx.admission.queuedOf(sessionId);
    if (queued?.job.keyId === keyId) return this.queuedFrame(queued.job, queued.info);
    const returned = this.returned.get(keyId + ":" + sessionId);
    if (!returned) return { kind: 'cf_not_queued', sessionId };
    this.returned.delete(keyId + ":" + sessionId);
    return returned;
  }

  /** 新消息发出后，之前没还回去的那条就不用再还了 */
  forgetReturned(keyId: string, sessionId: string): void {
    this.returned.delete(keyId + ":" + sessionId);
  }

  /** 排队的消息被取消（不是用户自己点的）：在线的设备立即放回输入框；离线的留到下次打开这个对话时 */
  giveBack(job: Restorable, reason: string): void {
    const frame: Frame = { kind: 'cf_canceled', sessionId: job.sessionId, ...job.message, restore: true, reason };
    this.notifyWatchers(job.keyId, job.sessionId, frame);
    this.returned.set(job.keyId + ":" + job.sessionId, frame);
    if (this.returned.size > 200) this.returned.delete(this.returned.keys().next().value!);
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
    client.once('close', (code) => {
      this.bridges.delete(bridge);
      if ([...this.bridges].some((b) => b.key.id === key.id)) return;
      this.ctx.tunnels.scheduleStop(key.id);
      // 手机掉线（锁屏、切到后台、网络切换）很常见，而且手机没有本机远程控制：任务照常在服务器上跑，回来再看结果
      // 桌面端明确选择保留云端任务才使用 4010。普通掉线和崩溃仍走原宽限期。
      if (mobile || code === 4010) return;
      // 这把 Key 已没有在线客户端：超过宽限期仍未重连就停止它的任务
      // （电脑关机、睡眠、客户端被强制结束时，本机远程控制已不可用，任务继续跑没有意义）
      clearTimeout(this.offlineTimers.get(key.id));
      const timer = setTimeout(() => {
        this.offlineTimers.delete(key.id);
        if ([...this.bridges].some((b) => b.key.id === key.id)) return;
        const n = this.stopKey(key.id, '客户端离线');
        if (n) this.ctx.log(`Key ${key.id} 的客户端已离线超过 ${Math.round((this.ctx.offlineStopMs ?? 45_000) / 1000)} 秒，停止了 ${n} 个任务`);
      }, this.ctx.offlineStopMs ?? 45_000);
      timer.unref?.();
      this.offlineTimers.set(key.id, timer);
    });
    void bridge.start();
  }

  /** 撤销时立即断掉所有终端。关闭本机控制时终止现有隧道并让客户端重取策略。 */
  policyChanged(key: KeyRecord, reconnect: boolean, restrict = false) {
    if (!nativeFullAllowed(policyOf(key)) || providerDenied(key, 'codex')) {
      for (const { sessionId } of this.ctx.admission.cancelQueuedOf(key.id, true)) {
        this.notifyAll(key.id, { kind: 'cf_canceled', sessionId });
      }
    }
    if (key.revokedAt || restrict) this.stopKey(key.id, key.revokedAt ? 'Key 已撤销' : '原生会话访问策略已变化');
    for (const b of this.bridges) {
      if (b.key.id !== key.id) continue;
      if (key.revokedAt || reconnect) {
        this.ctx.tunnels.dropPeer(b);
        b.close(key.revokedAt ? 4001 : 1012, key.revokedAt ? 'key revoked' : 'key policy changed');
      } else b.notify({ kind: 'cf_policy', policy: policyOf(key) });
    }
    if (key.revokedAt || !policyOf(key).host) this.ctx.tunnels.scheduleStop(key.id, 0);
  }

  /** 停止这把 Key 的全部任务：取消排队中的消息和未送达的插话，停止运行中的任务并复查确认。返回涉及的任务数。 */
  stopKey(keyId: string, reason = '停止全部任务'): number {
    this.ctx.tasks?.cancel(keyId);
    const canceled = this.ctx.admission.cancelQueuedOf(keyId);
    for (const job of canceled) this.giveBack(job, reason);
    const running = this.ctx.admission.activeOf(keyId);
    this.ctx.interjections.dropForKey(keyId);
    for (const sessionId of running) {
      if (this.ctx.native?.has(sessionId)) this.ctx.native.cancel(sessionId);
      else if (this.ctx.agy?.has(sessionId)) this.ctx.agy.cancel(sessionId);
      else this.ctx.stopGuard.stop(sessionId, keyId, reason);
    }
    // 这一轮已结束、只剩后台任务（后台命令、子代理、工作流）的对话也要停：不等结果，不耽误回复客户端
    void this.stopBackgroundOf(keyId, new Set(running), reason);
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
   * 每半秒查一次 CloudCLI 的运行列表，最多等 timeoutMs。同时交给停止兜底：CloudCLI 停不下来时由它
   * 结束 Claude 进程（最晚约 26 秒），所以这里要等得比它久，不然停下来之前就先放弃了这条消息。
   *
   * 这一轮已经结束、只剩后台任务时不必等：CloudCLI 开始新的一轮时会自己停掉旧进程的后台任务并接管会话。
   */
  async stopAndWait(sessionId: string, keyId: string, timeoutMs = 40_000): Promise<boolean> {
    const queued = this.ctx.admission.cancelQueued(sessionId, keyId);
    if (queued) this.notifyWatchers(keyId, sessionId, { kind: 'cf_canceled', sessionId, ...queued.message, restore: true });
    const local = this.ctx.native?.has(sessionId) ? this.ctx.native : this.ctx.agy;
    if (local?.has(sessionId)) {
      if (!local.cancel(sessionId)) return true;
      const end = Date.now() + timeoutMs;
      while (local.isRunning(sessionId) && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
      return !local.isRunning(sessionId);
    }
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
   * 而且这一轮已经结束、要停的就是剩下的全部后台任务，交给停止兜底结束这个会话的 Claude 进程。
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
    for (const b of this.bridges) {
      if (frame.kind === 'cf_quota' && policyOf(b.key).nativeOnly) continue;
      if (b.clientOpen()) b.notify(frame);
    }
  }

  /** 是否有任何客户端在线。 */
  anyOnline(): boolean {
    return [...this.bridges].some((b) => b.clientOpen());
  }

  /** 发给这把 Key 的全部在线客户端。 */
  notifyAll(keyId: string, frame: Frame): void {
    for (const b of this.bridges) if (b.key.id === keyId && b.clientOpen()) b.notify(frame);
  }

  /**
   * 没赶上这一轮的插话：请一台设备作为下一条消息代发（优先打开着这个对话的，避免多端重复发送）。
   * 其他打开着这个对话的设备也告诉一声（不带内容，不会代发），否则当初发插话的那台会一直显示"发送中"。
   */
  fallbackInterject(keyId: string, sessionId: string, frame: Frame): boolean {
    const online = [...this.bridges].reverse().filter((b) => b.key.id === keyId && b.clientOpen());
    const bridge = online.find((b) => b.watches(sessionId)) ?? online[0];
    if (!bridge) return false;
    this.notifyWatchers(keyId, sessionId, { kind: frame.kind, sessionId, clientMessageIds: frame.clientMessageIds }, bridge);
    bridge.notify(frame);
    return true;
  }

  /** 同一把 Key 当前在线的连接（最新的优先）。 */
  liveBridge(keyId: string): Bridge | undefined {
    return [...this.bridges].reverse().find((b) => b.key.id === keyId && b.upstreamOpen());
  }

  /** 这把 Key 的电脑此刻在线且本机远程控制已就绪（手机发消息时据此决定能否让 Claude 操作电脑）。 */
  hostOnline(keyId: string): boolean {
    return [...this.bridges].some((b) => b.key.id === keyId && !b.mobile && b.hostRegistered && b.clientOpen());
  }

  /** 该 Key 最新登记了本机的在线电脑客户端（回连数据经它的主连接传输）。 */
  hostPeer(keyId: string): TunnelPeer | undefined {
    return [...this.bridges].reverse().find((b) => b.key.id === keyId && b.hostRegistered && b.clientOpen());
  }

  /** 这条消息已派发：等它的第一条事件出现后，让同 Key 的其他设备也收到这一轮。 */
  runDispatched(sessionId: string, keyId: string, title?: string) {
    const record = { keyId, title, key: title ? this.ctx.state.byId(keyId) : undefined };
    this.starting.set(sessionId, record);
    // 万一迟迟没有事件（发送被拒等），不要一直挂着
    setTimeout(() => {
      if (this.starting.get(sessionId) === record) this.starting.delete(sessionId);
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
  observe(frame: Frame, source?: Bridge, local = false) {
    const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : null;
    if (!sessionId) return;
    this.ctx.tasks?.observe(frame);
    if (!local && (frame.kind === 'session_upserted' || frame.kind === 'complete')) this.ctx.ownership?.invalidate?.();
    const starter = this.starting.get(sessionId);
    if (starter && (frame.kind === 'protocol_error' || frame.kind === 'error' ||
        (frame.kind === 'complete' && (frame.aborted || frame.exitCode)))) {
      this.starting.delete(sessionId);
    } else if (starter && (frame.kind === 'complete' ||
        (typeof frame.seq === 'number' && frame.kind !== 'chat_subscribed' && frame.kind !== 'session_upserted'))) {
      this.starting.delete(sessionId);
      this.attachOthers(sessionId, starter.keyId, source);
      if (starter.title && starter.key && this.ctx.titles) {
        void this.ctx.titles.set(starter.key, sessionId, starter.title, true)
          .catch(() => this.ctx.log('自动命名暂时失败，保留原会话名'));
      }
    }
    if (frame.kind === 'complete') {
      this.runContexts.delete(sessionId);
      this.ctx.admission.release(sessionId);
      this.ctx.interjections.sessionFinished(sessionId, frame.aborted === true);
    }
    // 压缩完成（手动 /compact 或自动）：CloudCLI 把它规整成带 compact 字段的消息
    const compact = frame.compact as { phase?: string } | undefined;
    if (compact && typeof compact === 'object' && compact.phase === 'done') this.ctx.state.clearContext(sessionId);
    if (frame.kind === 'protocol_error' && (frame.code === 'SESSION_NOT_FOUND' || frame.code === 'UNSUPPORTED_PROVIDER')) {
      this.runContexts.delete(sessionId);
      this.ctx.admission.release(sessionId);
    }
  }

  /**
   * Antigravity 对话的事件（网关自己产生，不经 CloudCLI）：照常走名额释放等处理，
   * 发给这把 Key 打开了这个对话的设备；列表变化（session_upserted）发给这把 Key 的全部设备。
   */
  localFrame(sessionId: string, keyId: string, frame: Frame) {
    this.observe(frame, undefined, true);
    const s = this.ctx.native?.get(sessionId) ?? this.ctx.agy?.get(sessionId);
    if (!s) return;
    const owner = this.ctx.state.ownerOfProject(s.projectPath);
    if (!owner || owner.id !== keyId || owner.revokedAt || (policyOf(owner).nativeOnly && !this.ctx.native?.has(sessionId))) return;
    if (frame.kind === 'cf_context_rejected') {
      // 原生/AGY 已确认尚未发出请求。恢复草稿，不把内部帧交给客户端或运行重放。
      const run = this.runContexts.get(sessionId);
      if (run?.keyId !== keyId) return;
      this.runContexts.delete(sessionId);
      const error = typeof frame.reason === 'string' ? frame.reason : '模型或上下文策略已变化，请核对后重发';
      if (run.draft) this.giveBack(run.draft, error);
      this.notifyWatchers(keyId, sessionId, {
        kind: 'protocol_error', code: 'INVALID_OPTIONS', error, sessionId, clientMessageId: run.draft?.message?.clientMessageId,
      });
      return;
    }
    if (frame.kind === 'cf_codex_access' && typeof frame.model === 'string' && frame.model) {
      const run = this.runContexts.get(sessionId);
      if (run?.keyId === keyId && run.value.model !== frame.model) {
        run.value = { ...run.value, model: frame.model };
        this.notifyWatchers(keyId, sessionId, this.contextFrame(sessionId, run.value));
      }
    }
    const all = frame.kind === 'session_upserted';
    for (const b of this.bridges) if (b.key.id === keyId && b.clientOpen() && (all || b.watches(sessionId))) b.notify(frame);
  }

  /** 派发连接：断开后下次需要时重建。 */
  async gatewaySender(): Promise<(frame: Frame, confirm?: boolean) => Promise<void>> {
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
    return (frame, confirm = false) => new Promise<void>((resolve, reject) => {
      let timeout: NodeJS.Timeout | undefined;
      const finish = (error?: Error | null) => {
        clearTimeout(timeout);
        socket.off('message', observe);
        socket.off('close', closed);
        if (error) reject(error);
        else resolve();
      };
      const closed = () => finish(new Error('派发连接中断'));
      const observe = (raw: WebSocket.RawData) => {
        let event: Frame;
        try { event = JSON.parse(String(raw)); } catch { return; }
        if (event?.sessionId !== frame.sessionId) return;
        if (event.kind === 'protocol_error' || event.kind === 'error' ||
            (event.kind === 'complete' && (event.aborted || event.error || (event.exitCode != null && event.exitCode !== 0)))) {
          return finish(new UpstreamError(409, '上游拒绝了本次派发，请检查会话状态后重新安排', 'SCHEDULE_REJECTED'));
        }
        if (event.kind === 'complete' || (typeof event.seq === 'number' && event.kind !== 'chat_subscribed' && event.kind !== 'session_upserted')) finish();
      };
      if (confirm) {
        // socket 写入成功不代表 CloudCLI 已接受，等待该会话首个运行事件或明确拒绝。
        socket.on('message', observe);
        socket.once('close', closed);
        timeout = setTimeout(() => finish(new Error('等待派发确认超时')), 30_000);
        timeout.unref();
      }
      try {
        socket.send(JSON.stringify(frame), (error) => { if (error || !confirm) finish(error); });
      } catch (err) { finish(err as Error); }
    });
  }

  async dispatchViaGateway(frame: Frame, check?: () => boolean): Promise<void> {
    const send = await this.gatewaySender();
    if (!check || check()) await send(frame);
  }

  closeAll() {
    for (const t of this.offlineTimers.values()) clearTimeout(t);
    this.offlineTimers.clear();
    void this.dispatcher?.then((socket) => socket.close(), () => undefined);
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
  private heartbeat: NodeJS.Timeout | undefined;
  /** 客户端已登记本机远程控制 */
  hostRegistered = false;
  /** 这台设备订阅过（打开过、发过消息）的会话 */
  private readonly subscribed = new Set<string>();
  /** 老版 CloudCLI 无撤订指令，显式撤订后的上游帧在本连接丢弃。 */
  private readonly detached = new Set<string>();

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
    if (this.clientOpen() && this.hub.ctx.state.byDigest(this.key.digest)) this.client.send(JSON.stringify(frame.kind === 'text' && frame.timestamp == null ? { ...frame, timestamp: new Date().toISOString() } : frame));
  }

  // 本机远程控制的回连数据流经这条主连接传输（见 tunnel.ts）
  sendFrame(frame: Frame) {
    this.send(frame);
  }

  sendData(data: Buffer) {
    if (this.client.readyState === WebSocket.OPEN) this.client.send(data, { binary: true, compress: false }); // 已加密的 SSH 数据，压不动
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
    this.heartbeat = monitorClient(this.client);
    this.client.on('close', () => {
      this.upstream?.close();
      ctx.tunnels.dropPeer(this);
    });
    this.client.on('error', () => undefined);

    // 原生专用 Key 永远不订阅上游的聊天广播，不依赖它接收或投递原生消息。
    if (policyOf(this.key).nativeOnly) {
      this.send({ kind: 'cf_hello', keepTasksOnExit: true, streamResume: true, nativeControls: true, keyId: authId(this.key), limits: ctx.state.limits, policy: policyOf(this.key), artifacts: ctx.artifactTransfer !== false, contextRevision: ctx.state.contextRevision });
      this.upstreamReady();
      return;
    }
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
    // 上游断开就让客户端重连。没有稳定轮次标识时从当前轮的首帧补发。
    this.upstream.on('close', () => this.close(1012, 'upstream closed'));
    this.upstream.on('error', () => undefined);
    for (const frame of this.pending) this.upstream.send(frame);
    this.pending = [];
    let host: Frame | undefined;
    try {
      if (policyOf(this.key).host && !this.mobile) host = { publicKey: ctx.hostSsh.ensureKey(this.key.id), alias: ctx.hostSsh.alias(this.key.id) };
    } catch (error) {
      ctx.log('生成本机远程控制密钥失败：' + (error as Error).message);
    }
    this.send({ kind: 'cf_hello', keepTasksOnExit: true, streamResume: true, nativeControls: true, keyId: authId(this.key), limits: ctx.state.limits, policy: policyOf(this.key), artifacts: ctx.artifactTransfer !== false, contextRevision: ctx.state.contextRevision, host });
    const quota = ctx.quota?.();
    if (quota) this.send({ kind: 'cf_quota', quota });
    this.upstreamReady();
  }

  private forward(frame: Frame) {
    if (policyOf(this.key).nativeOnly) return;
    const text = JSON.stringify(frame);
    if (this.upstreamOpen()) this.upstream!.send(text);
    else this.pending.push(text);
  }

  private async owns(sessionId: unknown): Promise<boolean> {
    if (typeof sessionId !== 'string') return false;
    // Ownership 只缓存会话路径。项目可以转移，Key 可以被撤销，每次用最新归属判断。
    return this.hub.ctx.ownership.ownsSession(this.key, sessionId);
  }

  private reject(frame: Frame, code: string, error: string, effective?: ContextViolation['effective']) {
    const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : null;
    const active = sessionId && this.hub.runContext(this.key.id, sessionId);
    this.send({ kind: 'protocol_error', code, error, effective, sessionId, clientMessageId: frame.clientMessageId,
      ...(active && { isProcessing: true }) });
  }

  private rejectContext(frame: Frame, error: unknown) {
    const violation = error instanceof ContextViolation ? error : new ContextViolation('无法校验上下文，请重新选择模型及设置');
    this.reject(frame, violation.code, violation.message, violation.effective);
  }

  private async handleInbound(raw: string) {
    const { ctx } = this.hub;
    let frame: Frame;
    try {
      frame = JSON.parse(raw) as Frame;
    } catch {
      return this.send({ kind: 'protocol_error', code: 'INVALID_JSON', error: '消息不是有效的 JSON', sessionId: null });
    }
    const type = typeof frame.type === 'string' ? frame.type : '';
    if (type === 'cf.ping') return this.send({ kind: 'cf_pong', at: Date.now() });
    if (!INBOUND.has(type)) return this.reject(frame, 'UNKNOWN_MESSAGE_TYPE', `不支持的消息类型 ${type}`);
    if (!ctx.state.byDigest(this.key.digest)) {
      this.reject(frame, 'KEY_REVOKED', 'Key 已被撤销');
      return this.close(4001, 'key revoked');
    }
    ctx.state.touch(this.key.id);

    if (type === 'cf.host.register') {
      if (this.mobile || !policyOf(this.key).host) return this.reject(frame, 'HOST_DISABLED', '该连接未启用本机远程控制');
      return this.registerHost(frame);
    }
    // 客户端即将退出、睡眠或关机：立即停止这把 Key 的全部任务
    if (type === 'cf.stopAll') {
      const stopped = this.hub.stopKey(this.key.id);
      if (stopped) ctx.log(`Key ${this.key.id} 的客户端请求停止全部任务（${stopped} 个）`);
      return this.send({ kind: 'cf_stopped', count: stopped, requestId: typeof frame.requestId === 'string' ? frame.requestId.slice(0, 80) : undefined });
    }

    if (type === 'chat.unsubscribe') {
      const id = frame.sessionId;
      if (typeof id === 'string' && this.subscribed.delete(id)) {
        if (!ctx.native?.has(id) && !ctx.agy?.has(id)) this.detached.add(id);
        for (const [requestId, session] of this.permissions) if (session === id) this.permissions.delete(requestId);
      }
      return;
    }

    if (type === 'chat.subscribe') {
      const sessions = Array.isArray(frame.sessions) ? (frame.sessions as Frame[]) : [];
      const seen = new Set<string>();
      const upstream: Frame[] = [];
      for (const target of sessions) {
        const id = target?.sessionId;
        if (typeof id !== 'string' || seen.has(id) || !(await this.owns(id))) continue;
        seen.add(id);
        this.detached.delete(id);
        this.subscribed.add(id);
        const tasks = ctx.tasks?.view(this.key,id);
        if (tasks?.length) this.send({kind:'cf_tasks',sessionId:id,tasks});
        this.send(this.hub.queueState(this.key.id, id));
        const context = this.hub.runContext(this.key.id, id);
        if (context) this.send(this.hub.contextFrame(id, context));
        const local = ctx.native?.has(id) ? ctx.native : ctx.agy;
        const lastSeq = Number(target.lastSeq ?? 0) || 0;
        const runId = typeof target.runId === 'string' ? target.runId : undefined;
        if (local?.has(id)) {
          for (const f of local.subscribe(id, lastSeq, runId)) this.send(f);
        } else {
          // CloudCLI 的序号也逐轮归零，但它无法核对 runId。不能把其他轮的游标套上去。
          upstream.push({ sessionId: id, lastSeq: runId === undefined ? lastSeq : 0 });
        }
      }
      if (!upstream.length) return;
      return this.forward({ type, sessions: upstream });
    }

    if (type === 'chat.permission-response') {
      const requestId = frame.requestId;
      if (typeof requestId === 'string' && requestId.startsWith('cx-ask-')) {
        if (!ctx.native?.answer(this.key.id, requestId, frame)) this.reject(frame, 'UNKNOWN_REQUEST', '该权限请求已失效或不属于当前对话');
        return;
      }
      const target = typeof requestId === 'string' ? this.permissions.get(requestId) : undefined;
      if (typeof requestId !== 'string' || !target || !(await this.owns(target)) || (frame.sessionId && frame.sessionId !== target)) return this.reject(frame, 'UNKNOWN_REQUEST', '该权限请求不存在或已处理');
      this.permissions.delete(requestId);
      return this.forward({ ...frame, sessionId: target });
    }

    if (!(await this.owns(frame.sessionId))) return this.reject(frame, 'SESSION_NOT_OWNED', '会话不存在或不属于此 Key');
    const sessionId = frame.sessionId as string;
    this.detached.delete(sessionId);
    this.subscribed.add(sessionId);
    const native = ctx.native?.get(sessionId);
    if (native && type !== 'chat.abort') {
      if (!policyOf(this.key).native || native.archived) return this.reject(frame, 'NATIVE_DISABLED', '原生 Codex 已停用或会话已归档');
      if (type === 'chat.edit-send' || type === 'chat.stop-task') return this.reject(frame, 'UNSUPPORTED', '原生 Codex 暂不支持此操作');
    }

    if (type === 'chat.abort') {
      ctx.tasks?.cancel(this.key.id,sessionId);
      // 还在排队的消息直接取消，不必打扰 CloudCLI。
      // 内容还给点取消的这台设备放回输入框，别的设备只去掉那条消息
      const queued = ctx.admission.cancelQueued(sessionId, this.key.id);
      if (queued) {
        this.hub.notifyWatchers(this.key.id, sessionId, { kind: 'cf_canceled', sessionId, clientMessageId: queued.message?.clientMessageId, restore: false }, this);
        return this.send({ kind: 'cf_canceled', sessionId, ...queued.message, restore: true });
      }
      if (native) { ctx.native!.cancel(sessionId); return; }
      if (ctx.agy?.has(sessionId)) {
        ctx.agy.cancel(sessionId);
        return;
      }
      this.forward(frame);
      // 停止兜底：复查 CloudCLI 是否真的停了，没停就重发、停后台任务，最后结束这个会话的进程
      ctx.stopGuard.stop(sessionId, this.key.id, '用户点击停止', true);
      return;
    }

    if (type === 'chat.stop-task') {
      // Antigravity 没有"这一轮结束后仍在运行的后台任务"
      if (ctx.agy?.has(sessionId)) return this.send({ kind: 'protocol_error', code: 'NO_SUCH_TASK', sessionId, taskId: frame.taskId });
      this.forward(frame);
      if (typeof frame.taskId === 'string' && frame.taskId) this.hub.guardTaskStop(sessionId, frame.taskId, this.key.id);
      return;
    }

    const projectPath = await ctx.ownership.sessionPath(sessionId);
    const provider = poolOf(await ctx.ownership.sessionProvider(sessionId));
    const rawOptions = (frame.options ?? {}) as Frame;
    if (typeof rawOptions !== 'object' || Array.isArray(rawOptions)) return this.reject(frame, 'INVALID_OPTIONS', '发送选项须为对象');
    // 原生 Goal 的查询、暂停和清除只读写已保存目标，不恢复线程或开始模型请求。
    let controlOnly = false;
    if (native && type !== 'cf.interject' && typeof frame.content === 'string') {
      try { controlOnly = ['status', 'pause', 'clear'].includes(parseCommand(frame.content).kind); }
      catch { /* 无效指令不能借用纯控制的豁免，仍按普通请求校验 */ }
    }
    const hasCatalog = native || (provider === 'codex' && ctx.state.cloudContext?.codexContext);
    if (!controlOnly && hasCatalog && typeof rawOptions.model === 'string' && !providerDenied(this.key, provider)) await ctx.loadNativeModels?.(this.key);
    const currentKey = ctx.state.byDigest(this.key.digest);
    if (!projectPath || !currentKey?.projects.includes(projectPath)) return this.reject(frame, 'SESSION_NOT_OWNED', '会话不存在或不属于此 Key');
    // 旧客户端省略版本时在入队前取快照。原生线程只操作 VPS，不依赖电脑目录。
    const folderRevision = native ? undefined : ctx.state.folderRevision(this.key.id, projectPath);
    const denied = providerDenied(currentKey, provider);
    if (denied) return this.reject(frame, 'PROVIDER_DENIED', denied);
    if (!native && ctx.isBinding?.(projectPath)) return this.reject(frame, 'FOLDER_BUSY', '正在修改项目绑定，请核对后重新发送');
    if (!native && rawOptions.folderRevision !== undefined && rawOptions.folderRevision !== folderRevision) {
      return this.reject(frame, 'FOLDER_REVISION_CONFLICT', '本机目录绑定已变化，请刷新项目并确认后重新发送');
    }

    const engine = native ? 'native' : provider;
    const previous = this.hub.lastOptions.get(sessionId);
    const sameBinding = previous?.keyId === currentKey.id && previous.options.folderRevision === folderRevision;
    let requested = rawOptions;
    if (type === 'cf.interject') {
      if (hasCodexContext(rawOptions)) return this.reject(frame, 'INVALID_OPTIONS', '插话不能修改当前轮次的上下文');
      const active = this.hub.runContext(currentKey.id, sessionId);
      if (rawOptions.contextRevision !== undefined && rawOptions.contextRevision !== ctx.state.contextRevision) {
        return this.reject(frame, 'INVALID_OPTIONS', '上下文策略已更新，请核对设置后重发插话');
      }
      requested = active ? { model: active.model, contextRevision: active.contextRevision }
        : sameBinding ? previous.options : {};
    }
    const resolve = (revision = requested.contextRevision): RunContext => controlOnly
      ? { engine: 'native', model: '', contextRevision: ctx.state.contextRevision, contextManaged: false }
      : resolveRunContext(ctx.state, currentKey.id, engine, { ...requested, contextRevision: revision },
          hasCatalog && typeof requested.model === 'string' ? ctx.knownModelLimit?.(requested.model, currentKey) : undefined);
    let initial: RunContext;
    try { initial = resolve(); }
    catch (error) { return this.rejectContext(frame, error); }

    // 原生完全放行单独授权，不继承旧客户端、兼容会话或上次发送的 permissionMode。
    const full = rawOptions.nativeFullAccess;
    if (full !== undefined && typeof full !== 'boolean') return this.reject(frame, 'INVALID_OPTIONS', '原生执行权限无效');
    if (full && (!native || !nativeFullAllowed(policyOf(this.key)))) {
      return this.reject(frame, 'NATIVE_FULL_DENIED', '此会话或 Key 未获原生完全放行授权，请核对管理端策略');
    }

    // 立即发送：先停下这个对话正在做的事（这一轮和后台任务），确认停了再按普通消息发出
    if (type === 'cf.sendNow') {
      const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : '';
      if (!clientMessageId) return this.reject(frame, 'INVALID_MESSAGE', '缺少消息 ID');
      const recent = this.hub.recentFor(this.key.id);
      if (recent.has('now:' + clientMessageId)) return this.send({ kind: 'cf_duplicate', sessionId, clientMessageId });
      recent.add('now:' + clientMessageId);
      this.send({ kind: 'cf_sendnow_stopping', sessionId, clientMessageId });
      // 等待停下可能要几秒：放到后台，不挡住这条连接上的其他消息（心跳、停止、审批答复）
      const waiting = Symbol();
      if (!native) this.hub.waitingToSend.set(waiting, sessionId);
      void this.hub.stopAndWait(sessionId, this.key.id).then((stopped) => {
        if (!stopped) return this.reject({ ...frame, clientMessageId }, 'STOP_FAILED', '没能停下正在运行的任务，这条消息没有发送');
        // 停下了：作为普通消息排进这条连接的处理队列（照常排队、附本机说明、按消息 ID 去重）
        this.inbound = this.inbound
          .then(() => this.handleInbound(JSON.stringify({ ...frame, type: 'chat.send', clientMessageId, options: { ...rawOptions, folderRevision, contextRevision: initial.contextRevision } })))
          .catch((error) => this.send({ kind: 'protocol_error', code: 'GATEWAY_ERROR', error: (error as Error).message, sessionId: null }));
        return this.inbound;
      }).catch(() => this.reject(frame, 'STOP_FAILED', '无法确认上轮状态，未发送'))
        .finally(() => this.hub.waitingToSend.delete(waiting));
      return;
    }

    if (type === 'cf.interject') {
      const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : '';
      const content = typeof frame.content === 'string' ? frame.content.trim().slice(0, 20_000) : '';
      if (!clientMessageId || !content) return this.reject(frame, 'INVALID_INTERJECTION', '插话内容为空');
      const recent = this.hub.recentFor(this.key.id);
      if (recent.has(clientMessageId)) return this.send({ kind: 'cf_interject_queued', sessionId, clientMessageId });
      recent.add(clientMessageId);
      this.send({ kind: 'cf_interject_queued', sessionId, clientMessageId });
      if (native) {
        // 不自动回退成新轮次。轮次刚结束时让用户决定是否重新发送。
        void ctx.native!.steer(sessionId, this.key.id, content, clientMessageId).then((ok) => {
          if (ok) this.hub.notifyAll(this.key.id, { kind: 'cf_interject_delivered', sessionId, clientMessageIds: [clientMessageId], items: [{ id: clientMessageId, clientMessageId, text: content }] });
          else this.reject(frame, 'STEER_FAILED', '本轮未接收插话，请确认当前状态再发送。');
        });
        return;
      }
      // 只复用同 Key、同绑定版本的选项。即使没有历史选项，多设备代发也必须沿用插话时的版本。
      const options = {
        ...(sameBinding && previous.options.contextRevision === initial.contextRevision ? previous.options : {}),
        folderRevision, contextRevision: initial.contextRevision,
      };
      // 真的空闲了（没有在跑的一轮，也没有后台任务）：直接请客户端作为普通消息发出。
      // 只剩后台任务时仍按插话处理：等后台任务结束、Claude 接着工作时送到，不会打断它们。
      if (!(ctx.busy ? ctx.busy(sessionId) : ctx.admission.isActive(sessionId))) {
        return this.send({ kind: 'cf_interject_fallback', sessionId, clientMessageIds: [clientMessageId], content, options });
      }
      // Antigravity：这一轮进行中直接再发一条，agy 在当前步骤之后看到它并接着做
      if (ctx.agy?.has(sessionId)) {
        if (await ctx.agy.steer(sessionId, content, clientMessageId)) return this.hub.notifyAll(this.key.id, { kind: 'cf_interject_delivered', sessionId, clientMessageIds: [clientMessageId], items: [{ id: clientMessageId, clientMessageId, text: content }] });
        return this.reject(frame, 'STEER_FAILED', '本轮未接收插话，请确认当前状态再发送。');
      }
      const waiting = Symbol();
      this.hub.waitingToSend.set(waiting, sessionId);
      const hostAllowed = policyOf(currentKey).host;
      const valid = () => ctx.state.byDigest(currentKey.digest) === currentKey && currentKey.projects.includes(projectPath) &&
        !providerDenied(currentKey, provider) && !policyOf(currentKey).nativeOnly && policyOf(currentKey).host === hostAllowed &&
        ctx.state.folderRevision(currentKey.id, projectPath) === folderRevision && ctx.state.contextRevision === initial.contextRevision;
      try {
        if (!await ctx.interjections.submit(currentKey.id, sessionId, content, clientMessageId, { options, valid })) {
          return this.reject(frame, 'ACCESS_CHANGED', '项目权限、本机目录或上下文策略已变化，请检查后重新发送插话');
        }
      } finally { this.hub.waitingToSend.delete(waiting); }
      return;
    }

    // chat.send / chat.edit-send
    const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : undefined;
    const recent = this.hub.recentFor(this.key.id);
    if (clientMessageId && recent.has(clientMessageId)) return this.send({ kind: 'cf_duplicate', sessionId, clientMessageId });
    if (clientMessageId) recent.add(clientMessageId);

    // 电脑上的项目必须先绑定本机文件夹（手机不需要）；说明有变化（或编辑重发）时附在这条消息后面
    const folder = ctx.state.folderOf(this.key.id, projectPath);
    if (!native && !folder && !this.mobile && policyOf(this.key).host) return this.reject({ ...frame, clientMessageId }, 'FOLDER_REQUIRED', '请先为这个项目选择本机文件夹');
    const policy = policyOf(currentKey);
    const host = !native && policy.host && !(provider === 'codex' && policy.codexWorkspaceOnly) ? this.key.host : undefined;
    let content = typeof frame.content === 'string' ? frame.content : '';
    const original = content;
    let signature: string | undefined;
    // 斜杠命令（/compact、/review 等）：命令后面的文字会被当成它的参数，不能附加说明
    const slashCommand = content.trimStart().startsWith('/');
    if (!native && !slashCommand) {
      let guidance: string;
      let local;

      // 手机在绑定了文件夹的项目里发消息，且这把 Key 的电脑在线：同样让 Claude 去操作电脑（隔空指挥）
      if (host && folder && (!this.mobile || this.hub.hostOnline(this.key.id))) {
        const alias = ctx.hostSsh.alias(this.key.id);
        signature = [GUIDANCE_VERSION, folder, alias, host.hostname, host.port].join('|');
        local = { host: host.hostname, folder, ssh: 'ssh -F ' + ctx.hostSsh.configPath(this.key.id) + ' ' + alias };
        guidance = hostGuidance(host, folder, ctx.hostSsh.configPath(this.key.id), alias);
      } else {
        // 手机，或电脑还没装好本机远程控制：只提醒不要把文件留在服务器上；项目绑定了电脑文件夹但电脑不在线时说明一句
        const pcOffline = Boolean(folder) && this.mobile;
        signature = `${GUIDANCE_VERSION}|${pcOffline ? 'server-pc-offline' : 'server'}`;
        guidance = serverGuidance(pcOffline);
      }
      const template = sessionTemplate(this.key, sessionId);
      guidance = guidanceFor(template, guidance, projectPath ?? '', local);
      signature = [this.key.id, folderRevision, template ? 'custom' : signature].join('|');
      if (template || type === 'chat.edit-send' || ctx.state.contextOf(sessionId) !== signature) content = `${content}\n\n${guidance}`;
      else signature = undefined;
      if (projectPath) content = projectInput(content, this.key.projectPrompts?.[projectPath]);
    }

    if (policy.restrictReads && ['files', 'attachments', 'images'].some((k) => {
      const items = (frame.options as Frame | null)?.[k];
      return Array.isArray(items) && items.length > 0;
    })) return this.reject(frame, 'ASSETS_DISABLED', '此 Key 已限制项目外读取，请移除附件后重发。');
    const options = sessionOptions(currentKey, provider,
      controlOnly ? { ...rawOptions, model: undefined, effort: undefined } : rawOptions, ctx.uploads);
    const outbound: Frame = { type, sessionId, content, options };
    // 编辑定位信息不属于模型参数。其它未识别字段不能透传给上游。
    if (type === 'chat.edit-send') for (const name of ['messageId', 'targetMessageId', 'messageIndex', 'index']) {
      if (typeof frame[name] === 'string' || Number.isSafeInteger(frame[name])) outbound[name] = frame[name];
    }

    const keyId = this.key.id;

    if (native && ctx.native!.isRunning(sessionId)) return this.reject(frame, 'RUN_IN_PROGRESS', '请等当前任务结束，或使用插话');
    if (ctx.isChanging?.(sessionId)) return this.reject(frame, 'SESSION_BUSY', '正在更新目标，请稍后重新发送');
    if (ctx.isForking?.(sessionId)) return this.reject(frame, 'SESSION_FORKING', '正在分叉，请稍后重新发送');
    this.hub.forgetReturned(keyId, sessionId);
    const list = (kind: 'image' | 'file', value: unknown) => (Array.isArray(value) ? (value as Frame[]) : []).map((d) => ({ path: d.path, name: d.name, size: d.size, mimeType: d.mimeType, kind }));
    const attachments = [...list('image', options.images), ...list('file', options.files), ...list('file', options.attachments)];
    const access = () => {
      const current = ctx.state.byDigest(this.key.digest);
      if (!current?.projects.includes(projectPath) || providerDenied(current, provider) ||
          (full && !nativeFullAllowed(policyOf(current))) || (!native && policyOf(current).nativeOnly) ||
          (native && (!policyOf(current).native || native.archived || !!policy.restrictReads !== !!policyOf(current).restrictReads)) ||
          (!native && (policy.host !== policyOf(current).host || folderRevision !== ctx.state.folderRevision(keyId, projectPath))) ||
          (host && ((provider === 'codex' && policyOf(current).codexWorkspaceOnly) || host !== current.host))) return;
      return current;
    };
    let waited = false;
    const job: Job = {
      keyId, nativeFullAccess: full === true,
      sessionId,
      provider,
      enqueuedAt: Date.now(),
      message: { clientMessageId, content: original, attachments },
      dispatch: () => {
        // 消息可能已经排队很久。实际派发前重新校验，不能携带已经失效的本机说明或权限。
        const current = access();
        if (!current) {
          queueMicrotask(() => ctx.admission.release(sessionId));
          if (waited) this.hub.giveBack(job, '项目归属或权限已变更，请检查后重新发送');
          return this.reject(frame, 'ACCESS_CHANGED', '项目归属或权限已变更，请检查后重新发送');
        }
        let context: RunContext;
        try { context = resolve(initial.contextRevision); }
        catch (error) {
          queueMicrotask(() => ctx.admission.release(sessionId));
          if (waited) this.hub.giveBack(job, (error as Error).message);
          return this.rejectContext(frame, error);
        }
        if (waited) this.hub.notifyWatchers(keyId, sessionId, { kind: 'cf_dispatched', sessionId, clientMessageId });
        outbound.options = applyCloudContext(ctx.state, sessionOptions(current, provider, options, ctx.uploads), context);
        if (!native) {
          const { images: _i, files: _f, attachments: _a, ...remembered } = options;
          this.hub.lastOptions.set(sessionId, { keyId, options: {
            ...remembered, folderRevision, contextRevision: context.contextRevision,
            ...requestedContext(rawOptions, context),
          } });
        }
        // 真正发出后才记下"已注入"，被拒或排队取消的消息不影响下一条
        if (signature) ctx.state.setContext(sessionId, signature);
        // 新的一轮开始：之前针对这个会话的停止复查作废
        ctx.stopGuard.cancel(sessionId);
        if (native) {
          const { engine: _engine, model: _model, ...settings } = context;
          const nativeOptions: Frame = { ...outbound.options as Frame, ...settings };
          if (full === true) nativeOptions.nativeFullAccess = true;
          if (!ctx.native!.send(sessionId, current, original, nativeOptions)) {
            return this.reject(frame, 'RUN_IN_PROGRESS', '原生会话正在运行');
          }
          this.hub.announceContext(keyId, sessionId, context, job);
          this.send({ kind: 'cf_dispatched', sessionId, clientMessageId });
          return;
        }
        if (provider === 'agy' && ctx.agy) {
          // Antigravity：网关直接交给 agy，事件由 localFrame 推给这把 Key 打开了这个对话的设备
          const target = this.clientOpen() ? this : (this.hub.liveBridge(keyId) ?? this);
          target.send({ kind: 'cf_dispatched', sessionId, clientMessageId });
          const files = (list: unknown) => (Array.isArray(list) ? (list as Frame[]).map((d) => ({ path: String(d.path), name: typeof d.name === 'string' ? d.name : undefined })) : []);
          const started = ctx.agy.send(sessionId, keyId, {
            text: content,
            display: original,
            images: files(options.images),
            files: [...files(options.files), ...files(options.attachments)],
            model: typeof options.model === 'string' ? options.model : undefined,
            effort: typeof options.effort === 'string' ? options.effort : undefined,
            contextRevision: context.contextRevision, contextManaged: context.contextManaged,
            modelAutoCompactTokenLimit: context.modelAutoCompactTokenLimit,
          });
          if (started) this.hub.announceContext(keyId, sessionId, context, job);
          else target.send({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: '这个对话还在运行', sessionId, clientMessageId });
          return;
        }
        // 优先用发起者自己的连接，这样流式事件直接送达；发起者已掉线则改用同 Key 的其他连接或网关自有连接。
        const target = this.clientOpen() && this.upstream?.readyState !== WebSocket.CLOSED ? this : this.hub.liveBridge(keyId);
        this.hub.runDispatched(sessionId, keyId, current.pendingTitles?.[sessionId] === projectPath ? shortTitle(original, options) : undefined);
        // CloudCLI 的实时事件里没有用户消息：别的设备打开着这个对话时，由网关告诉它们发了什么，不必等这一轮结束
        this.hub.notifyWatchers(keyId, sessionId, { kind: 'cf_user_message', sessionId, clientMessageId, content: original, attachments }, this);
        if (clientMessageId) this.hub.lastDispatch.set(sessionId, { clientMessageId, at: Date.now() });
        if (target) {
          target.forward(outbound);
          this.hub.announceContext(keyId, sessionId, context);
        } else void this.hub.dispatchViaGateway(outbound, () => {
          if (access()) {
            try {
              this.hub.announceContext(keyId, sessionId, resolve(initial.contextRevision));
              return true;
            } catch (error) {
              this.hub.giveBack(job, (error as Error).message);
              this.rejectContext(frame, error);
            }
          }
          ctx.admission.release(sessionId);
          return false;
        }).catch((error) => {
          ctx.admission.release(sessionId);
          if (access()) this.hub.giveBack(job, '无法确认上游是否收到，请检查会话后手动处理');
          ctx.log('派发失败 ' + sessionId + ': ' + (error as Error).message);
        });
        (target ?? this).send({ kind: 'cf_dispatched', sessionId, clientMessageId });
      },
      canceled: (reason) => this.hub.giveBack(job, reason),
      notify: (info) => this.hub.notifyWatchers(keyId, sessionId, this.hub.queuedFrame(job, info)),
    };
    const result = await ctx.admission.admitAsync(job);
    if (result.status === 'queued') {
      // 中央批准或取消可能与排队应答交错，只发布这次申请仍然有效的最新位置。
      const current = ctx.admission.queuedOf(sessionId);
      if (current?.job !== job) return;
      waited = true;
      this.hub.notifyWatchers(keyId, sessionId, this.hub.queuedFrame(job, current.info));
    }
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
    this.hub.observe(frame, this);
    const sessionId = frame.sessionId;
    // 无会话的帧只放行协议错误（它们是对本连接请求的直接回应）；其余广播一律丢弃。
    if (sessionId === null || sessionId === undefined) {
      if (frame.kind === 'protocol_error') this.send(frame);
      return;
    }
    if (!(await this.owns(sessionId))) return;
    if (this.detached.has(sessionId as string) && frame.kind !== 'session_upserted' && frame.kind !== 'protocol_error') return;
    // 上游自带标识不代表它可以按相同标识续传，客户端只能信任网关管理的回放序列。
    delete frame.runId;
    if (frame.kind === 'protocol_error' && frame.code === 'RUN_IN_PROGRESS' && frame.clientMessageId === undefined) {
      // CloudCLI 的拒绝不带消息 ID：补上刚派发的那条，客户端据此把它放回输入框，而不是悄悄消失
      const last = this.hub.lastDispatch.get(sessionId as string);
      if (last && Date.now() - last.at < 60_000) {
        frame.clientMessageId = last.clientMessageId;
        this.hub.lastDispatch.delete(sessionId as string);
        // 没发出去：别的设备上刚显示的那条也要拿掉
        this.hub.notifyWatchers(this.key.id, sessionId as string, { kind: 'cf_user_message', sessionId, clientMessageId: last.clientMessageId, refused: true }, this);
      }
    }
    // 用户消息的回显只留原话，不带附加的说明
    if (frame.kind === 'text' && frame.role === 'user' && typeof frame.content === 'string') frame.content = stripGuidance(frame.content) || frame.content;
    if (frame.kind === 'permission_request' && typeof frame.requestId === 'string') this.permissions.set(frame.requestId, sessionId as string);
    if (frame.kind === 'chat_subscribed' && Array.isArray(frame.pendingPermissions)) {
      for (const p of frame.pendingPermissions as Frame[]) if (typeof p?.requestId === 'string') this.permissions.set(p.requestId, sessionId as string);
    }
    this.send(frame);
  }
}

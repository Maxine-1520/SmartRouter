import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpsRequest } from 'node:https';
import { connect, type Socket } from 'node:net';
import { gunzip } from 'node:zlib';
import WebSocket from 'ws';
import type { ConnState, Frame, SendOptions } from '../shared/types';
import { SessionSubscriptions } from '../shared/session-subscriptions';
import { ConnectionPolicy, executionChanged, fallbackOptions, interruptedOnReconnect, interruptedSend, POLICY_MISMATCH } from '../shared/key-policy';
import { RaceAgent, raceTls, type RaceTarget } from './race';
import { LETSENCRYPT_ROOTS } from './roots';
import type { Ticket } from './ticket';

export class GatewayHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = 'HTTP_ERROR',
  ) {
    super(message);
  }
}

/** 连接已建好、请求已发出，还没等到网关应答的时限 */
const HANDSHAKE_MS = 8_000;

/** 重连前等多久：第一次 0.5～1 秒，逐次加倍，最多 4～8 秒 */
function backoff(attempt: number): number {
  const ceiling = Math.min(8_000, 1000 * 2 ** Math.min(attempt, 10));
  return Math.round(ceiling / 2 + (Math.random() * ceiling) / 2);
}

interface Outgoing {
  clientMessageId: string;
  frame: Frame;
}

/**
 * 与一台网关的全部通信。可靠性要点：
 * - TLS 只信任 Let's Encrypt 的根证书，并核对证书写的正是 Key 里的 IP；
 * - 建立连接时迟迟不通就同时再试一条，先通的先用（见 race.ts），少受丢包影响；
 * - WebSocket 断线后自动重连（指数退避），重连后按会话和轮次续传，旧网关或无法确认轮次的上游从头补发；
 * - 发出的消息在得到网关确认（已派发/排队/重复）之前留在发件箱，重连后原样重发，网关按消息 ID 去重；
 * - 应用层心跳：20 秒无任何数据就发探测，45 秒无响应主动断开重连，识别丢包造成的半开连接。
 */
export class GatewayClient extends EventEmitter {
  private ws: WebSocket | undefined;
  private running = false;
  private attempts = 0;
  private status: ConnState['status'] = 'disconnected';
  private lastError: string | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private lastTraffic = 0;
  /** 关注中的会话及各轮最后连续收到的序号 */
  private readonly watched = new SessionSubscriptions(frame => this.raw(frame), frame => this.emit('frame', frame));
  private readonly outbox = new Map<string, Outgoing>();
  /** 本机 sshd 端口；登记成功后才接受网关的回连数据流 */
  private hostPort: number | undefined;
  private hostHello: unknown;
  private keepTasksOnExit = false;
  private nativeControls = false;
  private artifacts = false;
  private contextRevision?: number;
  private readonly permissions = new ConnectionPolicy();
  /** 回连数据流：编号（32 位十六进制）→ 本机 sshd 连接 */
  private readonly streams = new Map<string, Socket>();
  /** 只信任 Let's Encrypt 的根证书；Node 默认的主机名校验会核对证书里的 IP 与 Key 里的地址一致。 */
  private readonly target: RaceTarget;
  private readonly agent: RaceAgent;
  /** 放弃正在建立的主连接 */
  private cancelConnect: (() => void) | undefined;

  constructor(
    readonly ticket: Ticket,
    /** 受信根证书（测试时换成测试根证书） */
    private readonly roots: string[] = LETSENCRYPT_ROOTS,
    private readonly surface: 'desktop' | 'vscode' = 'desktop',
  ) {
    super();
    const url = new URL(ticket.origin);
    this.target = { host: url.hostname, port: Number(url.port) || 443, ca: roots };
    this.agent = new RaceAgent(this.target);
  }

  state(): ConnState {
    return { status: this.status, keyId: this.ticket.id, origin: this.ticket.origin, nativeControls: this.nativeControls, artifacts: this.artifacts, contextRevision: this.contextRevision, policy: this.permissions.current, error: this.lastError, attempts: this.attempts, outbox: this.outbox.size };
  }

  private setStatus(status: ConnState['status'], error?: string) {
    this.status = status;
    this.lastError = error;
    this.emit('state', this.state());
  }

  /** HTTPS 请求。只读请求失败时自动重试两次（断线、超时），写请求不重试。 */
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

  private httpOnce<T>(method: string, path: string, body: unknown, timeoutMs: number): Promise<T> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise<T>((resolve, reject) => {
      const req = httpsRequest(
        this.ticket.origin + path,
        {
          method,
          agent: this.agent,
          headers: {
            authorization: 'Bearer ' + this.ticket.secret,
            // 网关 0.21.0 起压缩较大的响应（对话记录一页常有几百 KB）
            'accept-encoding': 'gzip',
            ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks);
            if (res.headers['content-encoding'] === 'gzip') {
              return gunzip(raw, (error, plain) => (error ? reject(new GatewayHttpError(res.statusCode ?? 0, '网关返回的内容解压失败')) : finish(plain)));
            }
            finish(raw);
          });
          const finish = (body: Buffer) => {
            const text = body.toString('utf8');
            let data: unknown = null;
            try {
              data = text ? JSON.parse(text) : null;
            } catch {
              return reject(new GatewayHttpError(res.statusCode ?? 0, '网关返回了无法解析的内容'));
            }
            if ((res.statusCode ?? 0) >= 400) {
              const err = (data as { error?: { code?: string; message?: string } })?.error;
              return reject(new GatewayHttpError(res.statusCode ?? 0, err?.message ?? `网关错误 ${res.statusCode}`, err?.code));
            }
            resolve(data as T);
          };
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error('网关请求超时')));
      req.on('error', reject);
      req.end(payload);
    });
  }

  /** 二进制成果走同一 TLS 代理。只接受已核验的元数据，绝不跟随重定向、自动重试或缓冲完整响应。 */
  async artifactBytes(info: import('../shared/artifacts').ArtifactInfo, preview: boolean, signal: AbortSignal) {
    const project = encodeURIComponent(info.projectId), file = encodeURIComponent(info.fileId);
    const url = this.ticket.origin + '/v1/projects/' + project + '/artifacts/' + file + (preview ? '/preview' : '/download');
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const request = httpsRequest(url, {
        method: 'GET', agent: this.agent, timeout: 45000, signal, headers: {
          authorization: 'Bearer ' + this.ticket.secret, 'accept-encoding': 'identity',
          ...(info.crossProject && { 'x-sr-artifact-project': info.sourceProjectId }),
        },
      }, resolve);
      request.on('timeout', () => request.destroy(new Error('文件传输超时，请重试')));
      request.on('error', reject);
      request.end();
    });
    if (response.statusCode !== 200) {
      const parts: Buffer[] = [];
      let length = 0;
      for await (const part of response) {
        length += part.length;
        if (length > 8192) break;
        parts.push(part);
      }
      let message = '无法获取文件，请核对项目权限和文件版本';
      try {
        const details = JSON.parse(Buffer.concat(parts).toString('utf8'))?.error;
        if (typeof details?.message === 'string') message = details.message.slice(0, 300);
      } catch { /* 网关以外的错误页不进入界面 */ }
      throw new GatewayHttpError(response.statusCode ?? 0, message);
    }
    if (response.headers['content-length'] !== String(info.size) ||
        !['identity', undefined].includes(response.headers['content-encoding'])) {
      response.destroy();
      throw Error('文件长度或编码已变化，请重新获取');
    }
    return response;
  }

  /** 上传原始字节（附件）。不自动重试，失败由用户重新上传。 */
  upload<T>(path: string, data: Buffer, timeoutMs = 120_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const req = httpsRequest(
        this.ticket.origin + path,
        { method: 'POST', agent: this.agent, headers: { authorization: 'Bearer ' + this.ticket.secret, 'content-type': 'application/octet-stream', 'content-length': data.length }, timeout: timeoutMs },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            let body: { error?: { message?: string } } & Record<string, unknown> = {};
            try {
              body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              /* 非 JSON */
            }
            if ((res.statusCode ?? 0) >= 400) return reject(new GatewayHttpError(res.statusCode ?? 0, body.error?.message ?? '上传失败'));
            resolve(body as T);
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('上传超时')));
      req.on('error', reject);
      req.end(data);
    });
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  private endAuthorization(reason: string) {
    this.outbox.clear();
    this.watched.clear();
    this.artifacts = this.nativeControls = false;
    this.contextRevision = undefined;
    this.hostHello = this.hostPort = undefined;
    this.stop(reason);
  }

  leaveView() { this.watched.leaveView(); }

  canKeepTasks() {
    return this.keepTasksOnExit && this.status === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  /** 正常关闭握手，等网关回送约定的关闭码再退出进程。 */
  async detach(timeoutMs = 2500): Promise<boolean> {
    const ws = this.ws;
    if (!ws || !this.canKeepTasks()) return false;
    this.running = false;
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      ws.once('close', code => {
        clearTimeout(timer);
        resolve(code === 4010);
      });
      ws.close(4010, 'keep cloud tasks');
    });
  }

  stop(error?: string) {
    this.running = false;
    clearTimeout(this.retryTimer);
    clearInterval(this.watchdog);
    this.dropSocket();
    this.setStatus('disconnected', error);
  }

  /** 丢弃当前连接且不触发重连（先摘掉监听，免得旧连接的 close 再安排一次重连）。 */
  private dropSocket() {
    this.cancelConnect?.();
    this.cancelConnect = undefined;
    const ws = this.ws;
    if (!ws) return;
    this.ws = undefined;
    ws.removeAllListeners();
    ws.on('error', () => undefined);
    ws.terminate();
    for (const local of this.streams.values()) local.destroy();
    this.streams.clear();
  }

  /**
   * 系统网络恢复：立即重连，不等退避。
   * wake=true（电脑从睡眠中唤醒）：睡眠前的连接多半已经失效但还没被发现，
   * 直接断开重连，并清零退避计数，不等心跳超时。
   */
  nudge(wake = false) {
    if (!this.running) return;
    if (wake) {
      this.attempts = 0;
      if (this.ws && this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastTraffic > 5_000) {
        this.lastError = '电脑已唤醒，正在重新连接';
        this.ws.terminate(); // close 事件会立即安排重连（退避已清零）
        return;
      }
    }
    // 只在"正等着退避重连"时提前重连。已有连接正在建立或已连上就不再另开一条：
    // 唤醒时 resume、解锁、网络恢复几乎同时到来，若各开一条，同一台电脑的两条连接到网关后
    // 会被当成"另一台电脑登录"互相挤下线（误报"这把 Key 已在另一台电脑上使用"）。
    if (this.status === 'reconnecting' && !this.ws) {
      clearTimeout(this.retryTimer);
      this.connect();
    }
  }

  /**
   * 退出、睡眠、关机前：请网关立即停止这把 Key 的全部任务，并丢弃还没送出的消息
   * （醒来后只重新连上，不自动继续）。最多等 timeoutMs 毫秒确认；没连上或超时则由网关的掉线宽限期兜底。
   */
  stopAll(timeoutMs = 1_500): Promise<boolean> {
    const dropped = [...this.outbox.values()];
    this.outbox.clear();
    for (const item of dropped) {
      this.emit('frame', { kind: 'cf_canceled', sessionId: item.frame.sessionId, clientMessageId: item.clientMessageId });
    }
    if (dropped.length) this.emit('state', this.state());
    const requestId = randomUUID();
    if (!this.raw({ type: 'cf.stopAll', requestId })) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(false), timeoutMs);
      const onFrame = (frame: Frame) => {
        if (frame.kind === 'cf_stopped' && frame.requestId === requestId) done(true);
      };
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.off('frame', onFrame);
        resolve(ok);
      };
      this.on('frame', onFrame);
    });
  }

  private connect() {
    if (!this.running) return;
    if (this.status === 'reconnecting') this.agent.dropIdle();
    this.setStatus(this.attempts === 0 && this.status !== 'reconnecting' ? 'connecting' : 'reconnecting', this.lastError);
    clearTimeout(this.retryTimer);
    this.dropSocket(); // 任何时候本机只保留一条连接
    const ws = new WebSocket(this.ticket.origin.replace(/^https/, 'wss') + (this.surface === 'vscode' ? '/v1/ws?client=vscode' : '/v1/ws'), {
      headers: { authorization: 'Bearer ' + this.ticket.secret },
      handshakeTimeout: HANDSHAKE_MS,
      createConnection: ((_options: unknown, done: (error: Error | null, socket?: Socket) => void) => {
        this.cancelConnect = raceTls(this.target, (error, socket) => {
          this.cancelConnect = undefined;
          socket?.setTimeout(HANDSHAKE_MS); // 只管握手阶段，连上后 ws 会取消它
          done(error, socket);
        });
      }) as unknown as WebSocket.ClientOptions['createConnection'],
    });
    this.ws = ws;
    let opened = false;
    ws.on('open', () => {
      opened = true;
      this.lastTraffic = Date.now();
    });
    ws.on('message', (raw, isBinary) => {
      this.lastTraffic = Date.now();
      if (isBinary) return this.streamData(raw as Buffer);
      let frame: Frame;
      try {
        frame = JSON.parse(String(raw)) as Frame;
      } catch {
        return;
      }
      this.onFrame(frame);
    });
    ws.on('ping', () => (this.lastTraffic = Date.now()));
    ws.on('pong', () => (this.lastTraffic = Date.now()));
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) {
        // Key 被撤销或无效：重试没有意义。
        res.resume();
        this.endAuthorization('Key 无效或已被撤销');
      } else {
        // 别的应答（网关正在重启等）：关掉这条，照常重连
        this.lastError = `网关暂时无法连接（${res.statusCode}）`;
        ws.terminate();
      }
    });
    ws.on('error', (error) => (this.lastError = error.message));
    ws.on('close', (code, reason) => {
      clearInterval(this.watchdog);
      // 回连数据流随主连接一起断开
      for (const local of this.streams.values()) local.destroy();
      this.streams.clear();
      if (this.ws !== ws) return;
      this.ws = undefined;
      if (!this.running) return;
      if (code === 4001 || code === 1008) return this.endAuthorization('Key 已被撤销');
      if (code === 4002) {
        // 同一把 Key 在另一台电脑上登录了：不自动重连，免得两台电脑来回把对方挤下线
        this.running = false;
        return this.setStatus('disconnected', '这把 Key 已在另一台电脑上使用，本机已断开。需要时点"连接"重新登录（另一台会下线）');
      }
      if (opened) this.attempts = 0;
      const delay = backoff(this.attempts++);
      this.setStatus('reconnecting', this.lastError ?? (reason.toString() || '连接已断开'));
      this.retryTimer = setTimeout(() => this.connect(), delay);
    });
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const idle = Date.now() - this.lastTraffic;
      if (idle > 45_000) {
        this.lastError = '连接无响应，正在重连';
        ws.terminate();
      } else if (idle > 20_000) ws.send(JSON.stringify({ type: 'cf.ping' }));
    }, 5_000);
  }

  private onFrame(frame: Frame) {
    // 握手前只接受身份应答和连接级错误，不能用未验证来源的帧更新缓存或确认发件箱。
    if (this.status !== 'connected' && frame.kind !== 'cf_hello' &&
        !(frame.kind === 'protocol_error' && frame.sessionId == null && frame.clientMessageId == null)) return;
    if (frame.kind === 'cf_hello' || frame.kind === 'cf_policy') {
      const previous = this.permissions.current;
      if (!this.permissions.accept(frame, this.ticket.id, this.surface === 'vscode')) return this.stop(POLICY_MISMATCH);
      if (executionChanged(previous, this.permissions.current)) {
        const pending = [...this.outbox.values()];
        this.outbox.clear();
        for (const item of pending) this.emit('frame', interruptedSend(item.frame));
      }
      if (frame.kind === 'cf_hello' || !this.permissions.current?.host) {
        this.hostPort = undefined;
        this.hostHello = undefined;
        for (const local of this.streams.values()) local.destroy();
        this.streams.clear();
      }
      if (frame.kind === 'cf_policy') this.emit('state', this.state());
    }
    if (frame.kind === 'cf_context_changed' || frame.kind === 'cf_hello') {
      const rev = frame.contextRevision;
      if (rev !== undefined && (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0)) return this.stop(POLICY_MISMATCH);
      if (frame.kind === 'cf_context_changed' && rev === undefined) return this.stop(POLICY_MISMATCH);
      this.contextRevision = rev;
      if (frame.kind === 'cf_context_changed') {
        this.emit('state', this.state());
        return;
      }
    }
    if (frame.kind === 'cf_hello') {
      this.keepTasksOnExit = frame.keepTasksOnExit === true;
      this.nativeControls = frame.nativeControls === true;
      this.artifacts = frame.artifacts === true;
      for (const [id, item] of this.outbox) {
        const stopped = interruptedOnReconnect(item.frame, this.contextRevision);
        if (stopped) { this.outbox.delete(id); this.emit('frame', stopped); }
      }
      this.attempts = 0;
      // 重连后也应立即收回已撤销的文件浏览和本机控制权限。
      if (frame.policy) this.emit('frame', { kind: 'cf_policy', policy: frame.policy });
      this.watched.open(frame.streamResume === true);
      this.setStatus('connected');
      this.watched.resubscribe();
      for (const item of this.outbox.values()) this.raw(item.frame);
      // 每次（重）连都重新登记本机远程控制：由主进程确认 sshd 就绪后调用 registerHost
      if (this.surface === 'desktop' && this.permissions.current?.host !== false) {
        this.hostHello = frame.host;
        this.emit('host-hello', frame.host);
      }
      return;
    }
    if (this.surface === 'vscode' && frame.kind?.startsWith('cf_tunnel_')) return;
    if (frame.kind === 'cf_tunnel_open' && typeof frame.streamId === 'string') return this.openStream(frame.streamId);
    if (frame.kind === 'cf_tunnel_close' && typeof frame.streamId === 'string') return void this.streams.get(frame.streamId)?.end();
    if (frame.kind === 'cf_host_ready') this.emit('host-ready', frame);
    const ack = typeof frame.clientMessageId === 'string' ? frame.clientMessageId : undefined;
    // 已派发、排队、重复、被拒都说明网关已收到这条消息，不必再重发。
    if (ack && ['cf_dispatched', 'cf_queued', 'cf_duplicate', 'protocol_error', 'cf_canceled', 'cf_interject_queued'].includes(frame.kind ?? '')) {
      if (this.outbox.delete(ack)) this.emit('state', this.state());
    }
    const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : undefined;
    if (!this.watched.accept(frame)) return;
    if (frame.kind === 'cf_pong') return;
    // 插话没赶上这一轮：网关请本机把它作为下一条普通消息发出（沿用该会话上次的选项）
    if (frame.kind === 'cf_interject_fallback' && sessionId && typeof frame.content === 'string' && frame.content.trim()) {
      // 多端代发也只沿用网关封存的兼容会话选项和原目录版本，不读取当前目录的新版本。
      this.send(sessionId, frame.content, fallbackOptions(frame.options));
    }
    this.emit('frame', frame);
  }

  /** sshd 检查异步完成时，核对是否仍然是同一次获得授权的握手。 */
  acceptsHost(info: unknown): boolean {
    return this.status === 'connected' && this.surface === 'desktop' && this.permissions.current?.host !== false && !!info && info === this.hostHello;
  }

  registerHost(host: { port: number; username: string; hostname: string; hostKey: string }) {
    if (this.surface !== 'desktop' || this.status !== 'connected' || this.permissions.current?.host === false) return;
    this.hostPort = host.port;
    this.raw({ type: 'cf.host.register', username: host.username, hostname: host.hostname, hostKey: host.hostKey });
  }

  /**
   * 网关通知有一条回连：连到本机 sshd，数据经主连接原样转发（二进制帧，前 16 字节是数据流编号）。
   * 不另开连接，对外始终只有一条 WebSocket。
   */
  private openStream(streamId: string) {
    const port = this.hostPort;
    const ws = this.ws;
    if (this.status !== 'connected' || this.permissions.current?.host === false || !port || !ws || !/^[0-9a-f]{32}$/.test(streamId) || this.streams.has(streamId)) return;
    const id = Buffer.from(streamId, 'hex');
    const local = connect(port, '127.0.0.1');
    this.streams.set(streamId, local);
    local.on('connect', () => this.raw({ type: 'cf.tunnel.ready', streamId }));
    local.on('data', (chunk: Buffer) => {
      if (ws.readyState !== WebSocket.OPEN) return local.destroy();
      ws.send(Buffer.concat([id, chunk]), { binary: true, compress: false }); // 已加密的 SSH 数据，压不动
      // 背压：主连接积压太多时暂停读取，降下来再继续
      if (ws.bufferedAmount > 4 * 1024 * 1024) {
        local.pause();
        const wait = setInterval(() => {
          if (local.destroyed || ws.bufferedAmount < 1024 * 1024) {
            clearInterval(wait);
            local.resume();
          }
        }, 20);
      }
    });
    local.on('error', () => undefined);
    local.on('close', () => {
      if (this.streams.get(streamId) !== local) return;
      this.streams.delete(streamId);
      this.raw({ type: 'cf.tunnel.close', streamId });
    });
  }

  private streamData(frame: Buffer) {
    if (frame.length < 16) return;
    this.streams.get(frame.subarray(0, 16).toString('hex'))?.write(frame.subarray(16));
  }

  private raw(frame: Frame): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN || this.status !== 'connected') return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  watch(sessionId: string) {
    // VS Code 的手动刷新按钮还会通过 watch 请求最新审批快照。
    this.watched.watch(sessionId, this.surface === 'vscode');
  }

  unwatch(sessionId: string) {
    this.watched.unwatch(sessionId);
  }

  send(sessionId: string, content: string, options: SendOptions, followUpKey?: string): string {
    if (followUpKey !== undefined && (followUpKey !== this.ticket.id || this.status !== 'connected' ||
        !this.watched.has(sessionId) || options.nativeFullAccess)) throw new Error('会话或执行权限已变化，后续消息已暂停');
    const clientMessageId = randomUUID();
    const frame: Frame = { type: 'chat.send', sessionId, content, options: { ...options, contextRevision: options.contextRevision ?? this.contextRevision }, clientMessageId };
    const stored = followUpKey === undefined ? frame : { ...frame, followUp: true };
    this.watched.watch(sessionId);
    if (!this.raw(frame) && followUpKey !== undefined) throw new Error('连接已断开，后续消息已暂停');
    this.outbox.set(clientMessageId, { clientMessageId, frame: stored });
    this.emit('state', this.state());
    return clientMessageId;
  }

  /** 立即发送：网关先停下这个对话正在做的事，确认停了再按普通消息发出。进发件箱，断线重连后重发，网关去重。 */
  sendNow(sessionId: string, content: string, options: SendOptions): string {
    const clientMessageId = randomUUID();
    const frame: Frame = { type: 'cf.sendNow', sessionId, content, options: { ...options, contextRevision: options.contextRevision ?? this.contextRevision }, clientMessageId };
    this.outbox.set(clientMessageId, { clientMessageId, frame });
    this.watched.watch(sessionId);
    this.raw(frame);
    this.emit('state', this.state());
    return clientMessageId;
  }

  /** 插话：运行中补充信息。与普通消息一样进发件箱，断线重连后重发，网关按消息 ID 去重。 */
  interject(sessionId: string, content: string, folderRevision?: number): string {
    if (folderRevision !== undefined && (!Number.isSafeInteger(folderRevision) || folderRevision < 0)) throw new Error('本机文件夹版本无效，请刷新项目');
    const clientMessageId = randomUUID();
    const frame: Frame = { type: 'cf.interject', sessionId, content, clientMessageId };
    if (folderRevision !== undefined || this.contextRevision !== undefined) frame.options = { folderRevision, contextRevision: this.contextRevision };
    this.outbox.set(clientMessageId, { clientMessageId, frame });
    this.raw(frame);
    this.emit('state', this.state());
    return clientMessageId;
  }

  stopTask(sessionId: string, taskId: string) {
    if (!this.raw({ type: 'chat.stop-task', sessionId, taskId })) this.emit('frame', { kind: 'protocol_error', code: 'OFFLINE', error: '尚未连接，停止指令未发送', sessionId });
  }

  abort(sessionId: string) {
    // 停止请求不进发件箱：断线期间点停止应在重连后由用户重新确认，避免误停新的一轮。
    if (!this.raw({ type: 'chat.abort', sessionId })) this.emit('frame', { kind: 'protocol_error', code: 'OFFLINE', error: '尚未连接，停止指令未发送', sessionId });
  }

  answer(requestId: string, allow: boolean, updatedInput?: unknown, message?: string) {
    if (!this.raw({ type: 'chat.permission-response', requestId, allow, updatedInput, message })) {
      this.emit('frame', { kind: 'protocol_error', code: 'OFFLINE', error: '尚未连接，答复未发送，重连后请再试一次', sessionId: null });
    }
  }
}

import type { CloudContextSupport } from '../../../packages/core/src/context-policy.js';
import type { GatewayConfig } from './server.js';
import { basename, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import WebSocket from 'ws';
import type { GatewayUser, PublicSkills } from '../../../packages/core/src/users.js';
import type { Admission } from './admission.js';
import { accessIdentity, authId, nativeFullAllowed, policyOf, providerDenied, type GatewayState, type KeyRecord } from './state.js';
import { managedProjectPath } from './ownership.js';
import { AdmissionController } from './execution-admission.js';
import { CONTROL_BYTES, ControlPeer } from './execution-control.js';
import { proxyHttp, proxySocket } from './execution-proxy.js';
import { effectiveKey, grantFor, profileFor, projectRoot, unavailable, workerFingerprint, type ExecutionProfile, type Grant } from './execution-profile.js';
import { GATEWAY_VERSION } from './version.js';
import { randomUUID } from 'node:crypto';

interface Controller {
  rollback?: GatewayConfig['rollback'];
  workRoot?: string;
  state: GatewayState;
  admission: Admission;
  catalog(): PublicSkills;
}

type Stream = { id: string; stop(): void };
const security = (key: KeyRecord) => JSON.stringify([key.digest, key.executionRevision, accessIdentity(key), key.projects, key.skillReview]);

/** 只管理一个稳定用户的连接，绝不转发通用 admin RPC。 */
class WorkerLink {
  private readonly socket: WebSocket;
  private readonly lease = randomUUID();
  private readonly slots: AdmissionController;
  private peer?: ControlPeer;
  private closed = false;
  private readonly streams = new Set<Stream>();
  private pending: Promise<void>;
  private grant: Grant;
  online = false;
  cloudContext: CloudContextSupport = {};

  constructor(readonly profile: ExecutionProfile, private readonly ctx: Controller, private readonly retired: () => void) {
    const { state, admission } = ctx;
    this.grant = grantFor(state, profile, ctx.catalog);
    this.socket = new WebSocket('ws+unix://' + profile.socket + ':/control', {
      handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: CONTROL_BYTES,
    });
    this.slots = new AdmissionController(admission, profile.userId, (id, provider, full) => {
      const key = this.current(id);
      const allowed = effectiveKey(key, profile);
      return !providerDenied(allowed, provider) && (!full || nativeFullAllowed(policyOf(allowed)));
    }, payload => this.peer?.notify('admission', payload));
    this.pending = new Promise<void>((resolve, reject) => {
      this.socket.once('error', () => reject(unavailable()));
      this.socket.once('close', () => { this.close(); reject(unavailable()); });
      this.socket.once('open', () => {
        if (this.closed) return reject(unavailable());
        this.peer = new ControlPeer(this.socket, (method, payload) => this.handle(method, payload), () => this.close());
        resolve();
      });
    });
    this.send(this.grant, true);
  }

  private current(id: string) {
    const key = this.ctx.state.byId(id);
    if (this.closed || key.userId !== this.profile.userId || this.ctx.state.byDigest(key.digest) !== key) throw unavailable();
    return key;
  }

  /** 新项目只传单个目录名。控制端构造固定托管路径，用户服务不能提交原有项目或修改其他用户。 */
  private handle(method: string, payload: unknown) {
    if (method === 'admission') return this.slots.handle(payload);
    if (method !== 'created' || !this.online) throw unavailable();
    const { id, auth, leaf } = payload as { id: string; auth: string; leaf: string };
    const key = this.current(id);
    const base = projectRoot(this.profile);
    if (authId(key) !== auth || typeof leaf !== 'string' || leaf.length > 39 || basename(leaf) !== leaf ||
        !managedProjectPath(base, id, join(base, id, leaf))) throw unavailable();
    const path = join(base, id, leaf);
    if (this.ctx.state.ownerOfProject(path) || key.projects.length >= 10_000) throw unavailable();
    this.ctx.state.assignProject(id, path);
    this.grant.keys.find(k => k.id === id)?.projects.push(path);
    return true;
  }

  private send(grant: Grant, initial: boolean) {
    this.online = false;
    const sending = this.pending.then(async () => {
      if (this.closed || !this.peer) throw unavailable();
      const reply = await this.peer.call(initial ? 'start' : 'grant', { grant, lease: this.lease, version: GATEWAY_VERSION, rollback: this.ctx.rollback },
        initial ? 60_000 : 15_000);
      const support: { codexContext?: true; claudeCompact?: true } = {};
      if (reply !== grant.fingerprint) {
        if (!reply || typeof reply !== 'object' || !('fingerprint' in reply) || reply.fingerprint !== grant.fingerprint)
          throw unavailable();
        for (const [key, value] of Object.entries(reply)) {
          if (key === 'fingerprint') continue;
          if (key === 'codexContext' && value === true && this.profile.engines.includes('codex')) support.codexContext = true;
          else if (key === 'claudeCompact' && value === true && this.profile.engines.includes('claude')) support.claudeCompact = true;
          else throw unavailable();
        }
        if (!Object.keys(support).length) throw unavailable();
      }
      if (this.pending === sending && !this.closed) {
        this.cloudContext = support;
        this.online = true;
      }
    });
    this.pending = sending;
    void sending.catch(() => this.close());
  }

  update() {
    const next = grantFor(this.ctx.state, this.profile, this.ctx.catalog);
    if (JSON.stringify(next) === JSON.stringify(this.grant)) return;
    const changed = new Set<string>();
    for (const old of this.grant.keys) {
      const current = next.keys.find(k => k.id === old.id);
      if (!current || security(old) !== security(current) ||
          (old.policy?.publicSkills && this.grant.catalog.revision !== next.catalog.revision)) changed.add(old.id);
    }
    for (const stream of this.streams) if (changed.has(stream.id)) stream.stop();
    this.grant = next;
    this.send(next, false);
  }

  async ready() {
    while (!this.closed && !this.online) await this.pending;
    if (this.closed) throw unavailable();
    return this;
  }

  private track(key: KeyRecord) {
    return (stop: () => void) => {
      const stream = { id: key.id, stop };
      this.streams.add(stream);
      return () => { this.streams.delete(stream); };
    };
  }

  private check(key: KeyRecord) {
    if (!this.online || key !== this.current(key.id)) throw unavailable();
  }

  http(key: KeyRecord, req: IncomingMessage, res: ServerResponse) {
    this.check(key);
    if (!res.destroyed) return proxyHttp(this.profile.socket, this.lease, key, req, res, this.track(key));
  }

  socketFor(key: KeyRecord, ws: WebSocket, mobile: boolean) {
    this.check(key);
    proxySocket(this.profile.socket, this.lease, key, ws, mobile, this.track(key));
  }

  async read(method: 'usage' | 'projects' | 'background', input: unknown) {
    await this.ready();
    if (!this.peer) throw unavailable();
    return this.peer.call(method, input);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.online = false;
    this.retired();
    for (const s of this.streams) s.stop();
    this.streams.clear();
    this.slots.close();
    this.peer?.close();
    this.socket.terminate();
  }
}

/** 一个用户至多一条控制连接。重启后主动恢复已授权的服务，从而处理无人在线的定时任务。 */
export class ExecutionPool {
  private readonly links = new Map<string, WorkerLink>();
  private active = false;
  private timer?: NodeJS.Timeout;
  private readonly retryAfter = new Map<string, number>();

  constructor(private readonly ctx: Controller, private readonly profile = profileFor) {}

  userFor(key: KeyRecord): GatewayUser | undefined {
    const user = key.userId && this.ctx.state.user(key.userId);
    return user && user.account ? user : undefined;
  }

  status(user: GatewayUser): NonNullable<GatewayUser['execution']> {
    if (!user.enabled) return { state: 'disabled' };
    if (!user.account) return { state: 'shared' };
    try {
      const profile = this.profile(user);
      const link = this.links.get(user.id);
      const online = link?.online && workerFingerprint(link.profile) === workerFingerprint(profile);
      return { state: online ? 'online' : 'offline', engines: [...profile.engines], uid: profile.uid,
        ...(online && link.cloudContext) };
    } catch { return { state: 'pending' }; }
  }

  projectRoot(user: GatewayUser) {
    return projectRoot(this.profile(user));
  }

  private connect(user: GatewayUser) {
    if (!this.active || !user.enabled || !user.account) throw unavailable();
    const current = this.links.get(user.id);
    try {
      const p = this.profile(user);
      if (p.legacyWorkRoot && this.ctx.workRoot !== p.legacyWorkRoot) throw unavailable();
      if (current) {
        if (workerFingerprint(current.profile) === workerFingerprint(p)) return current;
        current.close();
      }
      if ((this.retryAfter.get(user.id) ?? 0) > Date.now()) throw unavailable();
      // 不允许两个稳定用户共享一个系统身份、私有目录或监听端点。
      for (const other of this.links.values()) {
        if (p.uid === other.profile.uid || p.gid === other.profile.gid || p.root === other.profile.root ||
            p.socket === other.profile.socket) throw unavailable();
      }
      const next = new WorkerLink(p, this.ctx, () => {
        if (this.links.get(user.id) !== next) return;
        this.links.delete(user.id);
        this.retryAfter.set(user.id, Date.now() + 2000);
      });
      this.links.set(user.id, next);
      return next;
    } catch {
      current?.close();
      throw unavailable();
    }
  }

  async effective(key: KeyRecord, user: GatewayUser) {
    const link = await this.connect(user).ready();
    if (this.ctx.state.byDigest(key.digest) !== key) throw unavailable();
    return effectiveKey(key, link.profile);
  }

  async http(key: KeyRecord, user: GatewayUser, req: IncomingMessage, res: ServerResponse) {
    const link = await this.connect(user).ready();
    return link.http(key, req, res);
  }

  attach(key: KeyRecord, user: GatewayUser, ws: WebSocket, mobile: boolean) {
    ws.on('error', () => ws.terminate());
    ws.pause();
    void (async () => {
      const link = await this.connect(user).ready();
      link.socketFor(key, ws, mobile);
    })().catch(() => ws.close(1013, 'User service unavailable'));
  }

  async read(user: GatewayUser, method: 'usage' | 'projects' | 'background', input?: unknown) {
    return this.connect(user).read(method, input);
  }

  refresh(changed = true) {
    if (!this.active) return;
    const { state } = this.ctx;
    const users = state.directory.users;
    // 仅剩已撤销 Key 的已启用用户仍需在线核账、处理停用和确认恢复权限。
    // 整体停用用户或删除最后一把 Key 才移除整条控制连接。
    const issued = new Set(state.keys().filter(k => k.userId).map(k => k.userId));
    for (const [id, link] of this.links) {
      if (!issued.has(id) || !users.some(u => u.enabled && u.account && u.id === id)) link.close();
    }
    for (const user of users) {
      if (!user.enabled || !user.account || !issued.has(user.id)) continue;
      try {
        const link = this.connect(user);
        if (changed) link.update();
      } catch { this.links.get(user.id)?.close(); }
    }
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.refresh();
    this.timer = setInterval(() => this.refresh(false), 10_000);
    this.timer.unref();
  }

  close() {
    this.active = false;
    clearInterval(this.timer);
    for (const link of this.links.values()) link.close();
    this.retryAfter.clear();
  }
}

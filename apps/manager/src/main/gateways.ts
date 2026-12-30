import { isIPv4 } from 'node:net';
import {
  GatewayOpError,
  adminPrefix,
  gatewayAdmin,
  installGateway,
  issueKey,
  rotateKey,
  ticketAuthId,
  probeGateway,
  readSessionFacts,
  refreshTicket,
  type GatewayInfo,
  type GatewayManifest,
} from '@claudefans/core';
import bundle from '../../../gateway/dist/claudefans-gateway.mjs?raw';
import { GATEWAY_VERSION } from '../../../gateway/src/version';
import type { CloudProjectView, GatewayKeyView, GatewayLimits, GatewayStatusView, GatewayUsageView, KeyPatch } from '@shared/types';
import type { Fleet } from './fleet';
import type { TicketStore } from './store';
import type { ContextPolicy } from '../shared/context';
import { contextRequest, type ContextRequest } from './context';
import { checkedOwner, checkedReview, confirmedKey, confirmedSkills, confirmedUsers, requireOwner } from './users';
import { EXECUTION_MIN_VERSION, hardLimits, supportsExecution, supportsUsers, toMutation, toChange, USERS_MIN_VERSION, type IssuedKey, type KeyOwner, type KeyReview, type PublicChange, type UserMutation } from '../shared/users';

export const BUNDLED_GATEWAY_VERSION = GATEWAY_VERSION;

/** 版本号逐段按数字比较 */
export function olderThan(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** 每台服务器上的网关：安装/更新、Key 签发与管理、项目划拨。全部经已有的 SSH 连接完成。 */
export class GatewayService {
  private readonly prefixes = new Map<string, { at: number; value: string }>();
  private readonly manifests = new Map<string, { at: number; value: GatewayManifest }>();
  /** 同一台服务器的网关操作串行执行，避免安装与管理请求交错 */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly fleet: Fleet,
    private readonly tickets: TicketStore,
  ) {}

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.locks.set(id, next);
    return next;
  }

  private async prefix(id: string, maxAge = 5 * 60_000): Promise<string> {
    const cached = this.prefixes.get(id);
    if (cached && Date.now() - cached.at < maxAge) return cached.value;
    const { ssh } = this.fleet.connection(id);
    const value = adminPrefix(await readSessionFacts(ssh));
    if (value === null) throw new GatewayOpError('root_required', '登录账户不是 root，也没有免密 sudo，无法管理网关。');
    this.prefixes.set(id, { at: Date.now(), value });
    return value;
  }

  private async manifest(id: string, maxAge = 60_000): Promise<GatewayManifest> {
    const cached = this.manifests.get(id);
    if (cached && Date.now() - cached.at < maxAge) return cached.value;
    const probe = await probeGateway(this.fleet.connection(id).ssh, await this.prefix(id));
    if (probe.blocked) throw new GatewayOpError('installation_blocked', probe.blocked);
    if (!probe.installed || !probe.manifest) throw new GatewayOpError('not_installed', '这台服务器还没有安装 SmartRouter 网关。');
    this.manifests.set(id, { at: Date.now(), value: probe.manifest });
    return probe.manifest;
  }

  private admin<T>(id: string, request: Record<string, unknown>, idempotent = false): Promise<T> {
    return this.serial(id, async () => {
      const prefix = await this.prefix(id);
      return gatewayAdmin<T>(this.fleet.connection(id).ssh, prefix, await this.manifest(id), request, { idempotent });
    });
  }

  /**
   * 只发一条远程命令：登录方式和网关位置直接用记住的，不管记了多久。
   * 万一已经变了（换了登录账户、网关重装过），命令没有应答，就重新查一次再发。只用于重复执行也无妨的操作。
   */
  private direct<T>(id: string, request: Record<string, unknown>): Promise<T> {
    return this.serial(id, async () => {
      const send = async () =>
        gatewayAdmin<T>(this.fleet.connection(id).ssh, await this.prefix(id, Infinity), await this.manifest(id, Infinity), request, { idempotent: true });
      try {
        return await send();
      } catch (error) {
        if (!(error instanceof GatewayOpError) || error.code !== 'admin_unreachable') throw error;
        this.prefixes.delete(id);
        this.manifests.delete(id);
        return send();
      }
    });
  }

  async status(id: string): Promise<GatewayStatusView> {
    const view: GatewayStatusView = { serverId: id, bundledVersion: BUNDLED_GATEWAY_VERSION, installed: false, active: false, legacy: false, cloudcli: false, needsUpdate: false };
    try {
      const probe = await probeGateway(this.fleet.connection(id).ssh, await this.prefix(id));
      Object.assign(view, { installed: probe.installed, active: probe.active, legacy: probe.legacy, cloudcli: probe.cloudcli,
        executionOnly: probe.executionOnly, blocked: probe.blocked });
      if (probe.blocked) {
        this.manifests.delete(id);
        view.error = probe.blocked;
        return view;
      }
      if (probe.manifest) {
        this.manifests.set(id, { at: Date.now(), value: probe.manifest });
        view.version = probe.manifest.version;
        view.origin = probe.manifest.origin;
        view.port = probe.manifest.port;
        if (olderThan(BUNDLED_GATEWAY_VERSION, probe.manifest.version)) {
          view.blocked = '已安装版本比本机管理端内置的网关更新，不能直接降级。';
        }
      }
      view.needsUpdate = probe.legacy || (probe.installed && olderThan(probe.manifest?.version ?? '0', BUNDLED_GATEWAY_VERSION));
      if (probe.installed && probe.active) {
        const [status, keys] = await Promise.all([
          this.admin<NonNullable<GatewayStatusView['runtime']> & { tls?: GatewayStatusView['tls'] }>(id, { op: 'status' }, true),
          this.admin<GatewayKeyView[]>(id, { op: 'keys.list' }, true),
        ]);
        if (probe.executionOnly && !probe.manifest?.executionOnly) {
          view.active = false;
          view.error = '已配置独立控制模式，请排空旧任务并重新安装使配置生效。';
          return view;
        }
        view.runtime = { active: status.active, queued: status.queued, limits: status.limits, byProvider: status.byProvider, memoryWaiting: status.memoryWaiting, perKey: status.perKey };
        view.tls = status.tls;
        // 本机是否保存了这把 Key 的完整凭证（以前签发的、或在别的电脑上签发的没有）
        view.keys = keys.map(k => {
        let saved = this.tickets.has(id, k.id);
        if (saved && k.authId) {
          try { saved = ticketAuthId(this.tickets.get(id, k.id) ?? '') === k.authId; }
          catch { saved = false; }
        }
        return { ...k, saved };
      });
      }
    } catch (error) {
      view.error = (error as Error).message;
    }
    return view;
  }

  install(id: string, cloudcli?: { username: string; password: string }) {
    return this.serial(id, async () => {
      const { ssh, host } = this.fleet.connection(id);
      if (!isIPv4(host)) throw new GatewayOpError('host_not_ip', '网关证书按 IP 签发，请用 IP 地址添加这台服务器。');
      const prefix = await this.prefix(id);
      this.manifests.delete(id);
      const probe = await probeGateway(ssh, prefix);
      if (probe.blocked || (probe.manifest && olderThan(BUNDLED_GATEWAY_VERSION, probe.manifest.version))) {
        throw new GatewayOpError('installation_blocked', probe.blocked || '禁止直接降级网关，请先核对兼容性。');
      }
      const result = await installGateway(ssh, prefix, { bundle, version: BUNDLED_GATEWAY_VERSION, host, cloudcli,
        expectedExecutionOnly: probe.executionOnly === true });
      this.manifests.set(id, { at: Date.now(), value: result.manifest });
      return { version: result.manifest.version, origin: result.manifest.origin, log: result.log };
    });
  }

  private saveTicket(id: string, issued: IssuedKey): IssuedKey {
    try {
      this.tickets.set(id, issued.id, issued.ticket);
      return issued;
    } catch {
      // 签发或轮换已经在网关成功，必须让管理员有一次手动保存的机会。
      return { ...issued, saved: false };
    }
  }

  issue(id: string, note: string, name: string, owner?: string) {
    return this.serial(id, async () => {
      const { ssh } = this.fleet.connection(id);
      const prefix = await this.prefix(id);
      const manifest = await this.manifest(id);
      if (supportsUsers(manifest.version)) {
        const current = confirmedUsers(await gatewayAdmin(ssh, prefix, manifest, { op: 'users.list' }, { idempotent: true }));
        if (owner !== undefined && !current.users.some(u => u.id === owner && u.enabled)) throw Error('请选择启用中的用户');
        if (owner === undefined && current.users.length) throw Error('创建用户后，签发 Key 必须指定所属用户');
      } else if (owner !== undefined) throw Error('请先升级网关到 ' + USERS_MIN_VERSION);
      const issued = await issueKey(ssh, prefix, manifest, note.slice(0, 120), name.slice(0, 40), owner);
      return this.saveTicket(id, issued);
    });
  }

  /** 写操作一律单次提交，使用打开编辑器时的快照版本。每台服务器复用原管理队列。 */
  private userAdmin<T>(id: string, run: (
    send: <R>(body: Record<string, unknown>, read?: boolean) => Promise<R>,
    manifest: GatewayManifest, prefix: string,
  ) => Promise<T>) {
    return this.serial(id, async () => {
      const manifest = await this.manifest(id);
      if (!supportsUsers(manifest.version)) throw Error('请先升级网关到 ' + USERS_MIN_VERSION);
      const prefix = await this.prefix(id);
      return run((body, read = false) => gatewayAdmin(this.fleet.connection(id).ssh, prefix, manifest, body,
        { idempotent: read }), manifest, prefix);
    });
  }

  users(id: string) {
    return this.userAdmin(id, async send => confirmedUsers(await send({ op: 'users.list' }, true)));
  }

  saveUser(id: string, input: UserMutation) {
    return this.userAdmin(id, async (send, manifest) => {
      const value = toMutation(input);
      if (hardLimits.some(field => value.limits?.[field] !== undefined)) {
        if (!value.account) throw Error('CPU、内存和磁盘限制需要独立 Linux 账号');
        if (!supportsExecution(manifest.version)) throw Error('请先升级网关到 ' + EXECUTION_MIN_VERSION);
      }
      return confirmedUsers(await send({ op: 'users.save', ...value }), value);
    });
  }

  bindUser(id: string, owner: KeyOwner) {
    return this.userAdmin(id, async send => {
      const target = checkedOwner(owner);
      requireOwner(await send({ op: 'keys.list' }, true), target, 'bind');
      return confirmedKey(await send({ op: 'keys.bindUser', ...target }), target);
    });
  }

  rotate(id: string, owner: KeyOwner, name: string) {
    return this.userAdmin(id, async (send, manifest, prefix) => {
      const target = checkedOwner(owner);
      requireOwner(await send({ op: 'keys.list' }, true), target, 'rotate');
      const issued = await rotateKey(this.fleet.connection(id).ssh, prefix, manifest, target.id, target.userId, target.revision, name.slice(0, 40));
      return this.saveTicket(id, issued);
    });
  }

  approveSkills(id: string, owner: KeyReview, path: string) {
    return this.userAdmin(id, async send => {
      const target = checkedReview(owner);
      requireOwner(await send({ op: 'keys.list' }, true), target, 'review', path);
      return confirmedKey(await send({ op: 'keys.approveSkills', id: target.id, revision: target.revision, path }), target, path);
    });
  }

  publicSkills(id: string) {
    return this.userAdmin(id, async send => confirmedSkills(await send({ op: 'skills.public' }, true)));
  }

  publishSkill(id: string, input: PublicChange) {
    return this.userAdmin(id, async send => {
      const change = toChange(input);
      return confirmedSkills(await send({ op: 'skills.publish', ...change }), change);
    });
  }

  async updateKey(id: string, keyId: string, patch: KeyPatch) {
    if (patch.policy?.restrictReads && !patch.policy.nativeOnly) throw Error('限制项目外读取需要启用仅原生模式');
    if ((patch.policy?.publicSkills || patch.policy?.personalSkills) && (!patch.policy.nativeOnly || patch.policy.restrictReads)) {
      throw Error('公共和个人技能仅限未限制项目外读取的原生 Key');
    }
    const updated = await this.direct<GatewayKeyView>(id, { ...patch, op: 'keys.update', id: keyId });
    // 0.31.0 以前的网关不认识 providers，会直接忽略：不能让界面以为已经改好了
    if (patch.providers && !Array.isArray(updated?.providers)) throw new Error('这台服务器的网关版本过旧，不支持设置 Key 的可用类型，请先更新网关');
    if (patch.providers && (updated.providers!.length !== patch.providers.length ||
      patch.providers.some(provider => !updated.providers!.includes(provider)))) throw Error('网关未确认相同的对话类型，请刷新后核对');
    if (patch.policy && (!updated?.policy || Object.entries(patch.policy).some(([k, v]) => updated.policy?.[k as keyof NonNullable<KeyPatch['policy']>] !== v))) {
      throw new Error('网关没有确认生效，请先更新到支持 Key 策略的版本');
    }
    return updated;
  }

  resetUsage(id: string, keyId: string) {
    return this.admin(id, { op: 'keys.resetUsage', id: keyId });
  }

  async deleteKey(id: string, keyId: string) {
    const result = await this.admin(id, { op: 'keys.delete', id: keyId });
    this.tickets.remove(id, keyId);
    return result;
  }

  /**
   * 本机保存的完整凭证；没有保存过时返回 undefined。
   * 网关升级到 0.18.0 以后，旧格式（cf1.）的 Key 按网关当前地址转成新格式（秘密不变，项目与对话都保留），
   * 并更新本机保存的版本；网关还没升级或连不上时返回原样保存的凭证。
   */
  async savedTicket(id: string, keyId: string): Promise<string | undefined> {
    // 不能在轮换前读出旧票据，等轮换提交后再用旧票据覆盖新记录。
    return this.serial(id, async () => {
      const saved = this.tickets.get(id, keyId);
      if (!saved) return;
      let manifest: GatewayManifest;
      try { manifest = await this.manifest(id); }
      catch { return saved; }
      const { ssh } = this.fleet.connection(id);
      const prefix = await this.prefix(id);
      if (supportsUsers(manifest.version)) {
        const keys = await gatewayAdmin<GatewayKeyView[]>(ssh, prefix, manifest, { op: 'keys.list' }, { idempotent: true });
        const key = keys.find(k => k.id === keyId);
        if (!key || key.revokedAt || (key.authId ?? key.id) !== ticketAuthId(saved)) {
          throw Error('Key 已撤销或在其他管理端轮换，请刷新后核对');
        }
      }
      try {
        const info = await gatewayAdmin<GatewayInfo>(ssh, prefix, manifest, { op: 'gateway.info' }, { idempotent: true });
        if (!info.tls) return saved;
        const fresh = refreshTicket(saved, info.origin ?? manifest.origin ?? null);
        if (fresh !== saved) this.tickets.set(id, keyId, fresh);
        return fresh;
      } catch { return saved; }
    });
  }

  projects(id: string) {
    return this.admin<CloudProjectView[]>(id, { op: 'cloudcli.projects' }, true);
  }

  assign(id: string, keyId: string, path: string) {
    return this.admin(id, { op: 'keys.assignProject', id: keyId, path });
  }

  unassign(id: string, keyId: string, path: string) {
    return this.admin(id, { op: 'keys.unassignProject', id: keyId, path });
  }

  usage(id: string, days: number) {
    return this.admin<GatewayUsageView>(id, { op: 'usage.summary', days, tz: new Date().getTimezoneOffset() }, true);
  }

  private context(id: string, request: ContextRequest) {
    return this.serial(id, async () => {
      const manifest = await this.manifest(id);
      const prefix = await this.prefix(id);
      return contextRequest(manifest.version, request, (body, idempotent) =>
        gatewayAdmin(this.fleet.connection(id).ssh, prefix, manifest, body, { idempotent }));
    });
  }

  getContext(id: string) {
    return this.context(id, { op: 'context.get' });
  }

  updateContext(id: string, policy: ContextPolicy) {
    return this.context(id, { op: 'context.update', policy });
  }

  setLimits(id: string, limits: GatewayLimits) {
    return this.admin(id, { op: 'limits.set', limits });
  }
}

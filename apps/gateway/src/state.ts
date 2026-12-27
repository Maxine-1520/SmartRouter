import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface KeyRecord {
  /** sha256(secret) 的前 16 位十六进制，用于展示与管理 */
  id: string;
  /** sha256(secret) 十六进制；网关只保存摘要，不保存秘密本身 */
  digest: string;
  note: string;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
  /** 归属于此 Key 的 CloudCLI 项目绝对路径 */
  projects: string[];
  /** 项目路径 → 客户端电脑上绑定的文件夹（Windows 绝对路径） */
  folders?: Record<string, string>;
  /** 客户端电脑的本机远程控制信息 */
  host?: HostRecord;
  /** 已用额度归零的时间：用量统计只算这之后的记录（对话记录本身不删） */
  usageResetAt?: number;
  /** 未指定表示兼容旧版不受限的 Key；空数组表示管理员尚未开放 Codex。 */
  providers?: Provider[];
  /** 显式选择仅在 VPS 上工作的项目；未绑定文件夹的旧记录不会被自动转换。 */
  serverOnlyProjects?: string[];
}

export type Provider = 'codex';
const PROVIDERS: Provider[] = ['codex'];

/** 这把 Key 能用的对话类型。 */
export function providersOf(key: Pick<KeyRecord, 'providers'>): Provider[] {
  return key.providers === undefined || (Array.isArray(key.providers) && key.providers.includes('codex')) ? ['codex'] : [];
}

/** 不允许时给出原因（客户端直接显示），允许时返回 undefined。 */
export function providerDenied(key: Pick<KeyRecord, 'providers'>): string | undefined {
  return providersOf(key).length ? undefined : '这把 Key 没有开通 Codex，请联系管理员';
}

export interface HostRecord {
  /** 网关在 VPS 本机回环地址上为这把 Key 固定分配的端口 */
  port: number;
  username: string;
  hostname: string;
  /** 客户端 sshd 的主机公钥（known_hosts 一行的类型与内容） */
  hostKey: string;
  updatedAt: number;
}

const HOST_PORT_BASE = 47100;
const HOST_PORT_MAX = 47999;
const MAX_CONTEXTS = 5000;

export interface Limits {
  /** 兼容旧管理端的总量字段，与下面的 Codex 限额始终一致。 */
  total: number;
  perKey: number;
  /** 整台服务器同时运行的 Codex 对话数 */
  codexTotal: number;
  /** 单个 Key 同时运行的 Codex 对话数 */
  codexPerKey: number;
  /** 排队上限 */
  queue: number;
}

interface StateFile {
  version: 1;
  keys: KeyRecord[];
  limits: Limits;
  /** 独立聊天目录归属于项目本身。移交给另一把 Key 后仍不能改绑本机。 */
  standaloneProjects?: Record<string, string | null>;
  /** 会话 → 最近一次注入的本机说明签名；签名变化时下一条消息重新注入 */
  contexts?: Record<string, string>;
}

/** 用量折算人民币的固定汇率：1 美元 = 7 元（管理端与客户端一致，不提供修改） */
export const USD_CNY = 7;

/** Windows 绝对路径（盘符或 UNC），不含控制字符与引号。 */
export function validFolder(value: unknown): string {
  let folder = typeof value === 'string' ? value.trim().replace(/[\\/]+$/, '') : '';
  if (/^[A-Za-z]:$/.test(folder)) folder += '\\'; // 盘符根目录保留结尾的反斜杠
  if (!folder || folder.length > 260 || /[\x00-\x1f"<>|?*]/.test(folder.slice(2)) || !/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/.test(folder + '\\')) {
    throw new Error('请选择本机的文件夹（Windows 绝对路径）');
  }
  return folder;
}

export const DEFAULT_LIMITS: Limits = { total: 4, perKey: 1, codexTotal: 4, codexPerKey: 1, queue: 12 };

export function digestOf(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function atomicWrite(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(temp, 'w', mode);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

/** 网关的全部持久状态。数据量很小（几十把 Key），用一个 JSON 文件原子替换即可。 */
export class GatewayState {
  private readonly path: string;
  private data: StateFile;

  constructor(stateDir: string) {
    this.path = join(stateDir, 'state.json');
    this.data = existsSync(this.path)
      ? (JSON.parse(readFileSync(this.path, 'utf8')) as StateFile)
      : { version: 1, keys: [], limits: { ...DEFAULT_LIMITS } };
    // 老网关可能存有多组独立并发数、授权列表。优先沿用原 Codex 限额，绝不扩大一把 Key 的权限。
    const stored: Partial<Limits> = this.data.limits ?? {};
    const total = stored.codexTotal ?? stored.total ?? DEFAULT_LIMITS.codexTotal;
    const perKey = stored.codexPerKey ?? stored.perKey ?? DEFAULT_LIMITS.codexPerKey;
    this.data.limits = { total, perKey, codexTotal: total, codexPerKey: perKey, queue: stored.queue ?? DEFAULT_LIMITS.queue };
    for (const k of this.data.keys) k.providers = providersOf(k);
  }

  private save() {
    atomicWrite(this.path, JSON.stringify(this.data, null, 2));
  }

  get limits(): Limits {
    return { ...this.data.limits };
  }

  setLimits(next: Partial<Limits>): Limits {
    const total = next.codexTotal ?? next.total ?? this.data.limits.codexTotal;
    const perKey = next.codexPerKey ?? next.perKey ?? this.data.limits.codexPerKey;
    const merged = { total, perKey, codexTotal: total, codexPerKey: perKey, queue: next.queue ?? this.data.limits.queue };
    for (const [name, value] of Object.entries(merged)) {
      if (!Number.isInteger(value) || value < (name === 'queue' ? 0 : 1) || value > 1000) throw new Error(`限额 ${name} 无效`);
    }
    this.data.limits = merged;
    this.save();
    return this.limits;
  }

  keys(): KeyRecord[] {
    return this.data.keys.map((k) => ({ ...k, projects: [...k.projects], ...(k.providers ? { providers: [...k.providers] } : {}) }));
  }

  byDigest(digest: string): KeyRecord | undefined {
    const key = this.data.keys.find((k) => k.digest === digest);
    return key && !key.revokedAt ? key : undefined;
  }

  byId(id: string): KeyRecord {
    const key = this.data.keys.find((k) => k.id === id);
    if (!key) throw new Error('Key 不存在');
    return key;
  }

  /**
   * 按摘要登记 Key。幂等：同一摘要重复登记直接返回原记录，
   * 这样管理端在网络中断后用同一摘要重试，不会产生重复或孤儿 Key。
   */
  issue(digest: string, note = ''): KeyRecord {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Key 摘要格式无效');
    if (note.length > 120) throw new Error('备注最多 120 字');
    const existing = this.data.keys.find((k) => k.digest === digest);
    if (existing) return { ...existing };
    if (this.data.keys.length >= 500) throw new Error('Key 数量已达上限');
    const record: KeyRecord = { id: digest.slice(0, 16), digest, note, createdAt: Date.now(), revokedAt: null, lastUsedAt: null, projects: [], providers: ['codex'] };
    this.data.keys.push(record);
    this.save();
    return { ...record };
  }

  update(id: string, patch: { note?: string; revoked?: boolean; providers?: unknown }): KeyRecord {
    const key = this.byId(id);
    if (patch.note !== undefined && patch.note.length > 120) throw new Error('备注最多 120 字');
    if (patch.providers !== undefined) {
      const list = patch.providers;
      if (!Array.isArray(list) || list.some((p) => !PROVIDERS.includes(p as Provider))) throw new Error('仅支持 Codex');
      key.providers = PROVIDERS.filter((p) => list.includes(p));
    }
    if (patch.note !== undefined) key.note = patch.note;
    if (patch.revoked !== undefined) key.revokedAt = patch.revoked ? (key.revokedAt ?? Date.now()) : null;
    this.save();
    return { ...key };
  }

  /** 已用额度归零：之后的用量统计从此刻算起。 */
  resetUsage(id: string, now = Date.now()): KeyRecord {
    const key = this.byId(id);
    key.usageResetAt = now;
    this.save();
    return { ...key };
  }

  /** 只能删除已撤销的 Key，避免误删正在使用的 Key。 */
  remove(id: string): void {
    const key = this.byId(id);
    if (!key.revokedAt) throw new Error('请先撤销再删除');
    this.data.keys = this.data.keys.filter((k) => k.id !== id);
    this.save();
  }

  /** 把项目划归某把 Key。一个项目同一时间只属于一把 Key。 */
  assignProject(id: string, path: string, mode?: 'serverOnly' | 'standalone'): KeyRecord {
    const key = this.byId(id);
    const owner = this.ownerOfProject(path);
    if (owner && owner.id !== id) throw new Error(`该项目已属于 Key ${owner.id}`);
    if (mode && owner) throw new Error('不能将已有项目改为新项目');
    if (!key.projects.includes(path)) key.projects.push(path);
    if (mode === 'standalone') (this.data.standaloneProjects ??= {})[path] = null;
    if (mode === 'serverOnly') key.serverOnlyProjects = [...new Set([...(key.serverOnlyProjects ?? []), path])];
    this.save();
    return { ...key };
  }

  unassignProject(id: string, path: string): KeyRecord {
    const key = this.byId(id);
    key.projects = key.projects.filter((p) => p !== path);
    delete key.folders?.[path];
    key.serverOnlyProjects = key.serverOnlyProjects?.filter((p) => p !== path);
    this.save();
    return { ...key };
  }

  setFolder(id: string, projectPath: string, folder: string): KeyRecord {
    const key = this.byId(id);
    if (!key.projects.includes(projectPath)) throw new Error('项目不属于此 Key');
    if (this.isStandalone(projectPath)) throw new Error('独立聊天不能绑定本机文件夹');
    key.folders = { ...(key.folders ?? {}), [projectPath]: validFolder(folder) };
    key.serverOnlyProjects = key.serverOnlyProjects?.filter((p) => p !== projectPath);
    this.save();
    return { ...key };
  }

  isStandalone(projectPath: string): boolean {
    return Object.hasOwn(this.data.standaloneProjects ?? {}, projectPath);
  }

  standaloneSession(projectPath: string): string | null | undefined {
    return this.data.standaloneProjects?.[projectPath];
  }

  startStandalone(projectPath: string, sessionId: string): void {
    if (this.data.standaloneProjects?.[projectPath] !== null) throw new Error('独立聊天已建立或目录无效');
    this.data.standaloneProjects[projectPath] = sessionId;
    this.save();
  }

  isServerOnly(id: string, projectPath: string): boolean {
    const key = this.byId(id);
    return key.projects.includes(projectPath) && (this.isStandalone(projectPath)
      || (!key.folders?.[projectPath] && key.serverOnlyProjects?.includes(projectPath) === true));
  }

  folderOf(id: string, projectPath: string): string | undefined {
    if (this.isStandalone(projectPath)) return undefined;
    return this.data.keys.find((k) => k.id === id)?.folders?.[projectPath];
  }

  /** 登记客户端电脑；端口首次分配后固定不变，SSH 配置因此稳定。 */
  setHost(id: string, host: Omit<HostRecord, 'port' | 'updatedAt'>): HostRecord {
    const key = this.byId(id);
    let port = key.host?.port;
    if (!port) {
      const used = new Set(this.data.keys.map((k) => k.host?.port).filter(Boolean));
      for (let p = HOST_PORT_BASE; p <= HOST_PORT_MAX && !port; p++) if (!used.has(p)) port = p;
      if (!port) throw new Error('本机远程控制端口已用完');
    }
    key.host = { ...host, port, updatedAt: Date.now() };
    this.save();
    return { ...key.host };
  }

  contextOf(sessionId: string): string | undefined {
    return this.data.contexts?.[sessionId];
  }

  /** 上下文被压缩后，之前注入的本机说明可能已被概括掉：下一条消息重新附上。 */
  clearContext(sessionId: string) {
    if (!this.data.contexts?.[sessionId]) return;
    const contexts = { ...this.data.contexts };
    delete contexts[sessionId];
    this.data.contexts = contexts;
    this.save();
  }

  setContext(sessionId: string, signature: string) {
    const contexts = { ...(this.data.contexts ?? {}) };
    delete contexts[sessionId];
    contexts[sessionId] = signature;
    const ids = Object.keys(contexts);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_CONTEXTS))) delete contexts[old];
    this.data.contexts = contexts;
    this.save();
  }

  ownerOfProject(path: string): KeyRecord | undefined {
    return this.data.keys.find((k) => k.projects.includes(path));
  }

  /** 记录最近使用时间；只在跨分钟时写盘，避免频繁写文件。 */
  touch(id: string): void {
    const key = this.data.keys.find((k) => k.id === id);
    if (!key) return;
    const now = Date.now();
    if (!key.lastUsedAt || now - key.lastUsedAt > 60_000) {
      key.lastUsedAt = now;
      this.save();
    }
  }
}

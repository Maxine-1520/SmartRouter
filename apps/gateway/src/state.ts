import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validArtifactPolicy, type ArtifactPolicy } from '../../../packages/core/src/artifacts.js';
import { emptyContextPolicy, validateContextPolicy, type ContextPolicy } from '../../../packages/core/src/context-policy.js';

export interface ProjectPrompt { before: string; after: string }
export function promptText(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4000 || value.includes('\0')) throw new Error('提示词须为 4000 字以内的文本');
  return value.trim();
}

export function sessionTemplate(key: KeyRecord, session: string) {
  const overrides = key.sessionTemplates;
  return overrides && Object.hasOwn(overrides, session) ? overrides[session] : key.guidanceTemplate;
}

export interface KeyRecord {
  sessionTemplates?: Record<string,string>;
  guidanceTemplate?: string;
  projectPrompts?: Record<string, ProjectPrompt>;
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
  /** 解除目录或收回项目后也保留版本，旧请求不能因同一路径重新出现而恢复有效。 */
  folderRevisions?: Record<string, number>;
  /** 客户端电脑的本机远程控制信息 */
  host?: HostRecord;
  /** 已用额度归零的时间：用量统计只算这之后的记录（对话记录本身不删） */
  usageResetAt?: number;
  /** 能用的对话类型（0.31.0 起由管理端设置）；没有这一项 = 全都能用（以前签发的 Key） */
  providers?: Provider[];
  policy?: KeyPolicy;
}

/** 明确区分网关接口权限与 Linux 进程隔离。旧 Key 保持原行为，新增能力需手动开启。 */
export interface KeyPolicy extends ArtifactPolicy {
  codexWorkspaceOnly: boolean;
  host: boolean;
  files: boolean;
  projectSkills?: boolean;
  native: boolean;
  /** 受限模式仅开放本 Key 的原生线程。 */
  nativeOnly?: boolean;
  /** 为沙箱命令请求最小系统读取和单个项目访问。依赖 Codex 命名权限配置。 */
  restrictReads?: boolean;
  /** 仅允许此 Key 显式申请原生 Full Access。缺省关闭，不决定某一轮的执行权限。 */
  nativeFullAccess?: boolean;
}

const LEGACY_POLICY: KeyPolicy = { codexWorkspaceOnly: false, host: true, files: false, native: false };

export function policyOf(key: Pick<KeyRecord, 'policy'>): KeyPolicy {
  if (key.policy?.nativeOnly && nativeFullAllowed(key.policy)) return { ...key.policy };
  if (key.policy?.nativeOnly || key.policy?.restrictReads) return {
    nativeOnly: true, host: false, native: true, codexWorkspaceOnly: true, files: key.policy.files === true,
    ...(key.policy.restrictReads ? { restrictReads: true } : key.policy.projectSkills ? { projectSkills: true } : {}),
    ...(key.policy.artifactDownload !== undefined && { artifactDownload: key.policy.artifactDownload }),
    ...(key.policy.artifactPreview !== undefined && { artifactPreview: key.policy.artifactPreview }),
    ...(key.policy.artifactMaxBytes !== undefined && { artifactMaxBytes: key.policy.artifactMaxBytes }),
    ...(!key.policy.restrictReads && key.policy.artifactCrossProject !== undefined && { artifactCrossProject: key.policy.artifactCrossProject }),
  };
  return { ...(key.policy ?? LEGACY_POLICY) };
}

export function nativeFullAllowed(p: KeyPolicy): boolean {
  return p.nativeFullAccess === true && p.native === true && p.codexWorkspaceOnly === false &&
    !p.restrictReads && (!p.nativeOnly || p.host === false);
}

function parsePolicy(value: unknown): KeyPolicy {
  const fields = Object.keys(LEGACY_POLICY);
  if (value && typeof value === 'object') {
    for (const k of ['nativeOnly', 'restrictReads', 'nativeFullAccess', 'projectSkills', 'artifactDownload', 'artifactPreview', 'artifactCrossProject']) {
      if (Object.hasOwn(value, k)) fields.push(k);
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length + Number(Object.hasOwn(value, 'artifactMaxBytes')) ||
      fields.some((k) => typeof (value as Record<string, unknown>)[k] !== 'boolean')) {
    throw new Error('Key 策略需要完整的布尔选项');
  }
  const policy = value as KeyPolicy;
  if (!validArtifactPolicy(policy) || (Object.hasOwn(policy, 'artifactMaxBytes') && policy.artifactMaxBytes === undefined)) {
    throw new Error('成果传输需要开启 VPS 文件浏览；请检查跨项目权限、读取限制和单文件大小上限');
  }
  if (policy.projectSkills && policy.restrictReads) throw new Error('限制读取时不能管理项目技能');
  if (policy.nativeFullAccess && !nativeFullAllowed(policy)) {
    throw new Error('原生完全放行要求开启原生 Codex，不得同时强制工作区、限制读取，或在仅原生模式下开启本机回连');
  }
  if (policy.nativeOnly && !policy.nativeFullAccess && (!policy.native || policy.host || !policy.codexWorkspaceOnly)) {
    throw new Error('仅原生模式要求开启原生 Codex、限制在工作区并关闭本机回连');
  }
  if (policy.restrictReads && !policy.nativeOnly) throw new Error('限制项目外读取需要启用仅原生模式');
  return { ...policy };
}

export type Provider = 'claude' | 'codex' | 'agy';
export const PROVIDERS: Provider[] = ['claude', 'codex', 'agy'];
const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };

/** 这把 Key 能用的对话类型。 */
export function providersOf(key: Pick<KeyRecord, 'providers' | 'policy'>): Provider[] {
  const allowed = key.providers ? PROVIDERS.filter((p) => key.providers!.includes(p)) : [...PROVIDERS];
  return policyOf(key).nativeOnly ? allowed.filter((p) => p === 'codex') : allowed;
}

/** 不允许时给出原因（客户端直接显示），允许时返回 undefined。 */
export function providerDenied(key: Pick<KeyRecord, 'providers' | 'policy'>, provider: Provider): string | undefined {
  return providersOf(key).includes(provider) ? undefined : `这把 Key 没有开通 ${PROVIDER_LABEL[provider]}，请联系管理员`;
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
  /** 整台服务器同时运行的 Claude 对话数（字段名沿用 0.27.0 以前的整机并发） */
  total: number;
  /** 单个 Key 同时运行的 Claude 对话数 */
  perKey: number;
  /** 整台服务器同时运行的 Codex 对话数（0.28.0 起与 Claude 分开算） */
  codexTotal: number;
  /** 单个 Key 同时运行的 Codex 对话数 */
  codexPerKey: number;
  /** 整台服务器同时运行的 Antigravity 对话数（0.35.0 起） */
  agyTotal: number;
  /** 单个 Key 同时运行的 Antigravity 对话数 */
  agyPerKey: number;
  /** 排队上限 */
  queue: number;
  /** 内存保护：整机内存占用到这个百分比后，新消息先排队（0.43.0 起）；0 = 关闭 */
  memoryPercent: number;
}

interface StateFile {
  version: 1;
  keys: KeyRecord[];
  limits: Limits;
  /** 会话 → 最近一次注入的本机说明签名；签名变化时下一条消息重新注入 */
  contexts?: Record<string, string>;
  /** 模型上下文策略独立于 Key 的布尔开关；旧版状态缺省保持兼容行为。 */
  contextPolicy?: ContextPolicy;
}

/** 用量折算人民币的固定汇率：1 美元 = 7 元（管理端与客户端一致，不提供修改） */
export const USD_CNY = 7;

/** Windows 绝对路径（盘符或 UNC），不含控制字符与引号。 */
export function validFolder(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().replaceAll('/', '\\') : '';
  const drive = /^[A-Za-z]:\\/.test(raw);
  const unc = /^\\\\[^\\]+\\[^\\]+/.test(raw);
  const parts = raw.slice(drive ? 3 : 2).replace(/\\+$/, '').split('\\');
  const root = drive && parts.length === 1 && parts[0] === '';
  const folder = root ? raw.slice(0, 3) : raw.replace(/\\+$/, '');
  if ((!drive && !unc) || folder.length > 260 || (!root && parts.some((p) =>
    !p || /[\x00-\x1f:"<>|?*]|[. ]$/.test(p) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)))) {
    throw new Error('请选择本机的文件夹（Windows 绝对路径）');
  }
  return folder;
}

export const DEFAULT_LIMITS: Limits = { total: 4, perKey: 2, codexTotal: 5, codexPerKey: 2, agyTotal: 2, agyPerKey: 1, queue: 12, memoryPercent: 80 };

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

  constructor(stateDir: string, private readonly accessChanged?: (keyId: string) => void) {
    this.path = join(stateDir, 'state.json');
    this.data = existsSync(this.path)
      ? (JSON.parse(readFileSync(this.path, 'utf8')) as StateFile)
      : { version: 1, keys: [], limits: { ...DEFAULT_LIMITS } };
    if (this.data.contextPolicy !== undefined) this.data.contextPolicy = this.checkContextPolicy(this.data.contextPolicy);
    // 0.27.0 以前只有一组并发数（Claude、Codex 合算）：升级后 Codex 先沿用同样的数值；0.35.0 新增的 Antigravity 也一样
    const stored: Partial<Limits> = this.data.limits ?? {};
    const { total, perKey } = stored;
    this.data.limits = {
      ...DEFAULT_LIMITS,
      ...(total === undefined ? {} : { codexTotal: total, agyTotal: total }),
      ...(perKey === undefined ? {} : { codexPerKey: perKey, agyPerKey: perKey }),
      ...stored,
    };
  }

  private save() {
    atomicWrite(this.path, JSON.stringify(this.data, null, 2));
  }

  get contextPolicy(): ContextPolicy {
    return this.data.contextPolicy ? structuredClone(this.data.contextPolicy) : emptyContextPolicy();
  }

  get contextRevision(): number {
    return this.data.contextPolicy?.revision ?? 0;
  }

  private checkContextPolicy(input: unknown) {
    const policy = validateContextPolicy(input);
    for (const id of Object.keys(policy.keys)) {
      if (!this.data.keys.some((key) => key.id === id)) throw new Error('上下文策略引用了不存在的 Key：' + id);
    }
    return policy;
  }

  setContextPolicy(input: unknown): ContextPolicy {
    const policy = this.checkContextPolicy(input);
    if (policy.revision !== this.contextRevision) throw new Error('上下文策略版本已变化，请重新加载后再保存');
    const next = this.checkContextPolicy({ ...policy, revision: policy.revision + 1 });
    const data = { ...this.data, contextPolicy: structuredClone(next) };
    atomicWrite(this.path, JSON.stringify(data, null, 2));
    this.data = data;
    return next;
  }

  get limits(): Limits {
    return { ...this.data.limits };
  }

  setLimits(next: Partial<Limits>): Limits {
    const merged = { ...this.data.limits };
    for (const name of Object.keys(DEFAULT_LIMITS) as Array<keyof Limits>) {
      const value = next[name];
      if (value !== undefined) merged[name] = value;
    }
    for (const [name, value] of Object.entries(merged)) {
      if (name === 'memoryPercent') {
        if (!Number.isInteger(value) || (value !== 0 && (value < 50 || value > 95))) throw new Error('内存保护的百分比要在 50 到 95 之间（0 为关闭）');
        continue;
      }
      if (!Number.isInteger(value) || value < (name === 'queue' ? 0 : 1) || value > 1000) throw new Error(`限额 ${name} 无效`);
    }
    this.data.limits = merged;
    this.save();
    return this.limits;
  }

  keys(): KeyRecord[] {
    return this.data.keys.map((k) => ({ ...k, policy: policyOf(k), projects: [...k.projects], ...(k.providers ? { providers: [...k.providers] } : {}) }));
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
    const record: KeyRecord = { id: digest.slice(0, 16), digest, note, createdAt: Date.now(), revokedAt: null, lastUsedAt: null, projects: [] };
    this.data.keys.push(record);
    this.save();
    return { ...record };
  }

  update(id: string, patch: { guidanceSession?: unknown; guidanceTemplate?: unknown; note?: string; revoked?: boolean; providers?: unknown; policy?: unknown }): KeyRecord {
    const key = this.byId(id);
    const policy = patch.policy === undefined ? undefined : parsePolicy(patch.policy);
    if (patch.providers !== undefined && (!Array.isArray(patch.providers) || patch.providers.some((p) => !PROVIDERS.includes(p as Provider)))) {
      throw new Error('对话类型无效');
    }
    const template = patch.guidanceTemplate === undefined ? undefined : promptText(patch.guidanceTemplate);
    const scope = patch.guidanceSession;
    if (scope !== undefined && (typeof scope !== 'string' || !/^[\w-]{1,160}$/.test(scope) || template === undefined)) throw new Error('无效的会话 ID');
    if (patch.note !== undefined) {
      if (patch.note.length > 120) throw new Error('备注最多 120 字');
      key.note = patch.note;
    }
    if (patch.providers !== undefined) {
      const list = patch.providers as Provider[];
      key.providers = PROVIDERS.filter((p) => list.includes(p));
    }
    if (template !== undefined) {
      if (typeof scope !== 'string') key.guidanceTemplate = template || undefined;
      else if (template) key.sessionTemplates = { ...key.sessionTemplates, [scope]:template };
      else if (key.sessionTemplates) delete key.sessionTemplates[scope];
    }
    if (policy) key.policy = policy;
    if (patch.revoked !== undefined) key.revokedAt = patch.revoked ? (key.revokedAt ?? Date.now()) : null;
    if (patch.revoked !== undefined || patch.providers !== undefined || policy) this.accessChanged?.(id);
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
    this.accessChanged?.(id);
    const data = { ...this.data, keys: this.data.keys.filter((k) => k.id !== id) };
    if (data.contextPolicy && Object.hasOwn(data.contextPolicy.keys, id)) {
      const policy = this.contextPolicy;
      delete policy.keys[id];
      policy.revision++;
      data.contextPolicy = this.checkContextPolicy(policy);
    }
    atomicWrite(this.path, JSON.stringify(data, null, 2));
    this.data = data;
  }

  /** 把项目划归某把 Key。一个项目同一时间只属于一把 Key。 */
  assignProject(id: string, path: string): KeyRecord {
    const key = this.byId(id);
    const owner = this.ownerOfProject(path);
    if (owner && owner.id !== id) throw new Error(`该项目已属于 Key ${owner.id}`);
    if (!key.projects.includes(path)) key.projects.push(path);
    this.save();
    return { ...key };
  }

  unassignProject(id: string, path: string): KeyRecord {
    const key = this.byId(id);
    if (!key.projects.includes(path)) return { ...key };
    this.accessChanged?.(id);
    key.folderRevisions = { ...key.folderRevisions, [path]: this.folderRevision(id, path) + 1 };
    key.projects = key.projects.filter((p) => p !== path);
    if (key.folders) delete key.folders[path];
    if (key.projectPrompts) delete key.projectPrompts[path];
    this.save();
    return { ...key };
  }

  setPrompt(id: string, path: string, before: unknown, after: unknown) {
    const key = this.byId(id);
    if (key.revokedAt || !key.projects.includes(path)) throw new Error('项目不属于此 Key');
    const prompt = { before: promptText(before), after: promptText(after) };
    if (prompt.before || prompt.after) key.projectPrompts = { ...key.projectPrompts, [path]: prompt };
    else if (key.projectPrompts) delete key.projectPrompts[path];
    this.save();
  }

  /** 没有版本字段的旧绑定视为首版，新项目从 0 开始。 */
  folderRevision(id: string, path: string): number {
    const key = this.byId(id);
    return key.folderRevisions?.[path] ?? (key.folders?.[path] ? 1 : 0);
  }

  setFolder(id: string, path: string, folder: string | null, expectedRevision = 0): KeyRecord {
    const key = this.byId(id);
    if (key.revokedAt || !key.projects.includes(path) || !policyOf(key).host) throw new Error('项目或本机回连权限已变更');
    const revision = this.folderRevision(id, path);
    if (!Number.isSafeInteger(revision + 1) || revision < 0 || expectedRevision !== revision) throw new Error('绑定版本已变化');
    const folders = { ...key.folders };
    if (folder === null) delete folders[path];
    else folders[path] = validFolder(folder);
    const folderRevisions = { ...key.folderRevisions, [path]: revision + 1 };
    // 落盘成功后才让在线连接看到新绑定。失败不能留下半更新的内存状态。
    const next = { ...key, folders, folderRevisions };
    const keys = this.data.keys.map((k) => k === key ? next : k);
    atomicWrite(this.path, JSON.stringify({ ...this.data, keys }, null, 2));
    Object.assign(key, { folders, folderRevisions });
    return next;
  }

  folderOf(id: string, projectPath: string): string | undefined {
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

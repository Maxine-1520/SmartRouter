import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_ARTIFACT_BYTES, validArtifactPolicy, type ArtifactPolicy } from '../../../packages/core/src/artifacts.js';
import { emptyContextPolicy, validateContextPolicy, type CloudContextSupport, type ContextPolicy } from '../../../packages/core/src/context-policy.js';

import type { GatewayUser, GatewayUsers } from '../../../packages/core/src/users.js';
import { saveUser, staleDirectory, userId, validateUsers } from './gateway-users.js';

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
  /** 按最近置顶排序，不改变 projects 中记录的划入次序。 */
  pinnedProjects?: string[];
  /** 普通区从上到下的顺序。置顶期间保留原位置。 */
  manualOrder?: string[];
  /** Only new, as-yet unnamed CloudCLI sessions. Do not retitle imported history. */
  pendingTitles?: Record<string, string>;
  pinRevision?: number;
  /** 显式用户映射。旧 Key 不按备注、目录或名称推断归属。 */
  userId?: string;
  /** 即使停用和恢复都发生在执行服务离线时，也不得重投先前的任务。 */
  executionRevision?: number;
  /** 执行服务见过的中央项目收回次数，与本地目录绑定版本分别保存。 */
  projectEpochs?: Record<string, number>;
  /** 项目移交后，须管理员复核该项目的技能。 */
  skillReview?: string[];
  /** 首张票据摘要的前 16 位，项目、用量和会话始终使用这个 ID。 */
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
  personalSkills?: boolean;
  publicSkills?: boolean;
  native: boolean;
  /** 受限模式仅开放本 Key 的原生线程。 */
  nativeOnly?: boolean;
  /** 为沙箱命令请求最小系统读取和单个项目访问。依赖 Codex 命名权限配置。 */
  restrictReads?: boolean;
  /** 仅允许此 Key 显式申请原生 Full Access。缺省关闭，不决定某一轮的执行权限。 */
  nativeFullAccess?: boolean;
}

const LEGACY_POLICY: KeyPolicy = { codexWorkspaceOnly: false, host: true, files: false, native: false };

export const authId = (key: Pick<KeyRecord, 'digest'>) => key.digest.slice(0, 16);

function mappedPolicy(key?: KeyRecord): KeyPolicy {
  return { native: true, nativeOnly: true, codexWorkspaceOnly: true, host: false, files: false,
    ...(key?.policy?.restrictReads && { restrictReads: true }) };
}

export function policyOf(key: Pick<KeyRecord, 'policy'>): KeyPolicy {
  if (key.policy?.nativeOnly && nativeFullAllowed(key.policy)) return { ...key.policy };
  if (key.policy?.nativeOnly || key.policy?.restrictReads) return {
    nativeOnly: true, host: false, native: true, codexWorkspaceOnly: true, files: key.policy.files === true,
    ...(key.policy.restrictReads ? { restrictReads: true } : key.policy.projectSkills ? { projectSkills: true } : {}),
    ...(!key.policy.restrictReads && key.policy.personalSkills && { personalSkills: true }),
    ...(!key.policy.restrictReads && key.policy.publicSkills && { publicSkills: true }),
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

export function parsePolicy(value: unknown): KeyPolicy {
  const fields = Object.keys(LEGACY_POLICY);
  if (value && typeof value === 'object') {
    for (const k of ['nativeOnly', 'restrictReads', 'nativeFullAccess', 'projectSkills', 'personalSkills', 'publicSkills', 'artifactDownload', 'artifactPreview', 'artifactCrossProject']) {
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
  if ((policy.projectSkills || policy.personalSkills || policy.publicSkills) && policy.restrictReads) throw new Error('限制读取时不能管理项目技能');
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

/** 管理端重新保存同一策略时保留连接、队列和计划。忽略字段顺序和缺省的关选项。 */
export function accessIdentity(key: KeyRecord) {
  const policy = policyOf(key);
  const flags = Object.entries(policy).filter(([, v]) => v === true).map(([k]) => k).sort();
  return JSON.stringify([key.revokedAt, providersOf(key), flags, policy.artifactMaxBytes ?? DEFAULT_ARTIFACT_BYTES]);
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

export interface ExecutionSnapshot {
  user: GatewayUser;
  keys: KeyRecord[];
  limits: Limits;
  contextPolicy: ContextPolicy;
}

interface MigrationBatch {
  batchId: string;
  account: string;
  keyIds: string[];
  pending: boolean;
}

interface StateFile {
  migration?: { version: 1; users: Record<string, MigrationBatch> };
  version: 1;
  keys: KeyRecord[];
  directory?: GatewayUsers;
  retiredAuthIds?: string[];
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
  const temp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', mode);
  try {
    try {
      // writeFileSync loops on short writes, including a partially exhausted disk quota.
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* retain initial error */ }
    throw error;
  }
}

/** 网关的全部持久状态。数据量很小（几十把 Key），用一个 JSON 文件原子替换即可。 */
export class GatewayState {
  private readonly path: string;
  private data: StateFile;

  constructor(stateDir: string, private readonly accessChanged?: (keyId: string) => void, readonly cloudContext: CloudContextSupport = {}) {
    if (existsSync(join(stateDir, '.migration.json'))) throw Error('迁移尚未完成，请先核对离线迁移记录');
    this.path = join(stateDir, 'state.json');
    this.data = existsSync(this.path)
      ? (JSON.parse(readFileSync(this.path, 'utf8')) as StateFile)
      : { version: 1, keys: [], limits: { ...DEFAULT_LIMITS } };
    if (this.data.directory !== undefined) validateUsers(this.data.directory);
    for (const key of this.data.keys) {
      if (key.userId !== undefined) {
        if (!userId(key.userId) || !this.user(key.userId) || (!parsePolicy(key.policy).nativeOnly && !this.user(key.userId).account)) {
          throw Error('Key 用户映射或策略无效');
        }
      } else if (key.policy?.personalSkills || key.policy?.publicSkills) throw Error('个人及公共技能必须绑定用户');
      if (key.skillReview !== undefined && (!Array.isArray(key.skillReview) ||
          key.skillReview.some(p => typeof p !== 'string' || !key.projects.includes(p)))) throw Error('项目技能审核记录无效');
    }
    if (this.data.migration !== undefined) this.validateMigration(this.data.migration);
    if (this.data.contextPolicy !== undefined) this.data.contextPolicy = this.checkContextPolicy(this.data.contextPolicy, 'stored');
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

  /** 迁移归属只由停服期间的工具写入，不能由管理端或执行服务指定。 */
  private validateMigration(value: NonNullable<StateFile['migration']>) {
    if (!value || value.version !== 1 || !value.users || typeof value.users !== 'object' ||
        Array.isArray(value.users) || !Object.keys(value.users).length) throw Error('迁移版本或批次无效');
    const batches = new Set<string>(), keys = new Set<string>();
    for (const [id, batch] of Object.entries(value.users)) {
      const user = this.user(id);
      if (!user.account || !batch || user.account !== batch.account || typeof batch.pending !== 'boolean' ||
          (batch.pending && user.enabled) || typeof batch.batchId !== 'string' || !/^[a-f0-9]{32}$/.test(batch.batchId) ||
          batches.has(batch.batchId) || !Array.isArray(batch.keyIds) || !batch.keyIds.length) throw Error('迁移状态与用户不符');
      batches.add(batch.batchId);
      for (const keyId of batch.keyIds) {
        const current = this.data.keys.filter(k => k.id === keyId);
        if (!userId(keyId) || keys.has(keyId) || (current.length
          ? current.length !== 1 || current[0]!.userId !== id
          : !this.data.retiredAuthIds?.includes(keyId))) throw Error('迁移 Key 归属不符');
        keys.add(keyId);
      }
    }
  }

  get requiresIsolation() { return !!this.data.migration; }

  migrationStatus(id: string) {
    const record = this.data.migration?.users[id];
    return record && (record.pending ? 'pending' as const : 'isolated' as const);
  }

  private save(patch: Partial<StateFile>) {
    const data = { ...this.data, ...patch };
    atomicWrite(this.path, JSON.stringify(data, null, 2));
    this.data = data;
  }

  /** 已有连接持有原对象。配额不足或写盘失败时，不得先行扩大它的权限。 */
  private saveKey(next: KeyRecord, advance = false) {
    const active = this.byId(next.id);
    const directory = advance ? this.directory : this.data.directory;
    if (advance && directory) directory.revision++;
    const keys = this.data.keys.map(k => k === active ? next : k);
    atomicWrite(this.path, JSON.stringify({ ...this.data, directory, keys }, null, 2));
    this.data.directory = directory;
    Object.assign(active, next);
  }

  get directory(): GatewayUsers {
    return structuredClone(this.data.directory ?? { revision: 0, users: [] });
  }

  user(id: string): GatewayUser {
    const user = this.data.directory?.users.find(u => u.id === id);
    if (!user) throw Error('用户不存在');
    return structuredClone(user);
  }

  /** 中央网关持有的映射是唯一授权来源。用户进程只保留本地生成的项目设置及连接信息。 */
  installExecution(snapshot: ExecutionSnapshot) {
    const { user, limits, contextPolicy } = snapshot;
    const directory = validateUsers({ users: [user], revision: 0 });
    if (!user.enabled || !user.account || snapshot.keys.length > 500) throw Error('执行服务未获授权');
    const old = new Map(this.data.keys.map(k => [k.id, k]));
    const keys = snapshot.keys.map(key => {
      if (key.userId !== user.id || !userId(key.id) || !/^[a-f0-9]{16}0{48}$/.test(key.digest)) throw Error('执行服务身份无效');
      parsePolicy(key.policy);
      const prev = old.get(key.id);
      const next = { ...key };
      if (prev?.userId === user.id && prev.createdAt === key.createdAt) {
        next.host = prev.host;
        next.folderRevisions = { ...prev.folderRevisions };
        const kept = new Set(next.projects);
        for (const path of prev.projects) {
          if (kept.has(path) && (prev.projectEpochs?.[path] ?? 0) === (next.projectEpochs?.[path] ?? 0)) continue;
          // 断线期间可能收回并重新分配同一条路径。旧目录、草稿版本与提示词都必须失效。
          kept.delete(path);
          next.folderRevisions[path] = this.folderRevision(key.id, path) + 1;
        }
        if (prev.pendingTitles) next.pendingTitles = Object.fromEntries(Object.entries(prev.pendingTitles).filter(([,p]) => kept.has(p)));
        if (prev.manualOrder) {
          next.manualOrder = prev.manualOrder.filter(p => kept.has(p));
          next.pinRevision = prev.pinRevision;
        }
        if (prev.pinnedProjects) {
          next.pinnedProjects = prev.pinnedProjects.filter(p => kept.has(p));
          next.pinRevision = (prev.pinRevision ?? 0) + Number(next.pinnedProjects.length !== prev.pinnedProjects.length);
        }
        if (prev.folders) next.folders = Object.fromEntries(Object.entries(prev.folders).filter(([p]) => kept.has(p)));
        if (prev.projectPrompts) next.projectPrompts = Object.fromEntries(Object.entries(prev.projectPrompts).filter(([p]) => kept.has(p)));
      }
      return next;
    });
    const data: StateFile = { version: 1, directory, keys, limits, contextPolicy: validateContextPolicy(contextPolicy, 'stored'), contexts: this.data.contexts };
    atomicWrite(this.path, JSON.stringify(data, null, 2));
    // 保留身份和权限均未变化的 Key 引用，避免编辑其他 Key 时中断本轮。
    data.keys = data.keys.map(next => {
      const prev = old.get(next.id);
      if (!prev || prev.digest !== next.digest || prev.revokedAt !== next.revokedAt ||
          prev.executionRevision !== next.executionRevision || prev.userId !== user.id ||
          JSON.stringify(prev.projects) !== JSON.stringify(next.projects)) return next;
      return Object.assign(prev, next);
    });
    this.data = data;
  }

  userLimit(id: string) {
    const mapped = this.data.keys.find(k => k.id === id)?.userId;
    const user = mapped && this.data.directory?.users.find(u => u.id === mapped);
    return user ? { userId: user.id, concurrency: user.limits.concurrency } : undefined;
  }

  private commitUsers(directory: GatewayUsers, affected: KeyRecord[], retiredAuthIds = this.data.retiredAuthIds) {
    const changes = new Map(affected.map(k => [k.id, k]));
    const data = { ...this.data, directory, retiredAuthIds, keys: this.data.keys.map(k => changes.get(k.id) ?? k) };
    atomicWrite(this.path, JSON.stringify(data, null, 2));
    this.data = data;
    for (const id of changes.keys()) this.accessChanged?.(id);
  }

  saveUser(input: Record<string, unknown>) {
    const next = saveUser(this.directory, input);
    const id = input.userId;
    const affected: KeyRecord[] = [];
    if (typeof id === 'string') {
      const previous = this.user(id), user = next.users.find(u => u.id === id)!;
      const migration = this.migrationStatus(id);
      if (migration === 'pending') throw Error('此用户正在等待迁移恢复核验，暂不能修改或启用');
      if (migration && user.account !== previous.account) throw Error('已迁移用户的 Linux 账户不能直接变更');
      const keys = this.data.keys.filter(k => k.userId === id);
      if (user.account !== previous.account && keys.some(k => k.projects.length || k.host || !policyOf(k).nativeOnly || previous.account)) {
        throw Error('用户已有项目或回连，变更 Linux 账户须先停用并完成迁移预检');
      }
      if (user.enabled !== previous.enabled || user.account !== previous.account ||
          JSON.stringify(previous.limits) !== JSON.stringify(user.limits)) {
        affected.push(...keys.map(k => ({ ...structuredClone(k), executionRevision: (k.executionRevision ?? 0) + 1 })));
      }
    }
    this.commitUsers(next, affected);
    return this.directory;
  }

  private editIdentity(key: KeyRecord, revision: unknown, retired?: string[]) {
    const directory = this.directory;
    if (directory.revision !== revision) throw staleDirectory();
    directory.revision++;
    this.commitUsers(directory, [key], retired);
    return structuredClone(key);
  }

  bindUser(id: string, target: unknown, revision: unknown) {
    if (!userId(target) || !this.user(target).enabled) throw Error('请选择已启用的用户');
    const key = this.byId(id);
    if (key.userId || key.host || key.projects.length || Object.keys(key.folders ?? {}).length || Object.keys(key.folderRevisions ?? {}).length) {
      throw Error('已有归属、项目或回连，请使用迁移预检，不允许直接改绑');
    }
    return this.editIdentity({ ...key, userId: target, policy: mappedPolicy(key) }, revision);
  }

  /** 保留项目路径与历史所用的稳定 ID。握手使用新票据对应的认证 ID。 */
  rotate(id: string, digest: unknown, revision: unknown) {
    const key = this.byId(id);
    if (!key.userId || !this.user(key.userId).enabled || key.revokedAt) throw Error('仅可轮换已启用用户的有效 Key');
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw Error('Key 摘要无效');
    if (digest === key.digest) return structuredClone(key); // 管理端丢失应答，使用同一摘要重试
    this.checkAuthId(digest);
    return this.editIdentity({ ...key, digest, lastUsedAt: null }, revision,
      [...(this.data.retiredAuthIds ?? []), authId(key)]);
  }

  private checkAuthId(digest: string) {
    const next = digest.slice(0, 16);
    if (this.data.keys.some(k => k.id === next || authId(k) === next) || this.data.retiredAuthIds?.includes(next)) {
      throw Error('该凭据已存在或已退役');
    }
  }

  approveSkills(id: string, path: unknown, revision: unknown) {
    const key = this.byId(id);
    if (typeof path !== 'string' || !key.projects.includes(path) || !key.skillReview?.includes(path)) throw Error('项目不在当前 Key 的待审核列表');
    return this.editIdentity({ ...key, skillReview: key.skillReview.filter(p => p !== path) }, revision);
  }

  get contextPolicy(): ContextPolicy {
    return this.data.contextPolicy ? structuredClone(this.data.contextPolicy) : emptyContextPolicy();
  }

  get contextRevision(): number {
    return this.data.contextPolicy?.revision ?? 0;
  }

  private checkContextPolicy(input: unknown, mode: 'write' | 'stored' = 'write') {
    const policy = validateContextPolicy(input, mode);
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
    this.save({ limits: merged });
    return this.limits;
  }

  keys(): KeyRecord[] {
    return this.data.keys.map((k) => ({ ...k, policy: policyOf(k), projects: [...k.projects], ...(k.providers ? { providers: [...k.providers] } : {}) }));
  }

  byDigest(digest: string): KeyRecord | undefined {
    const key = this.data.keys.find((k) => k.digest === digest);
    return key && !key.revokedAt && (!key.userId || this.data.directory?.users.some(u => u.id === key.userId && u.enabled)) ? key : undefined;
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
  issue(digest: string, note = '', target?: unknown): KeyRecord {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Key 摘要格式无效');
    if (note.length > 120) throw new Error('备注最多 120 字');
    const existing = this.data.keys.find((k) => k.digest === digest);
    if (existing) {
      if (existing.userId !== target) throw Error('该 Key 已绑定不同的用户');
      return structuredClone(existing);
    }
    this.checkAuthId(digest);
    if (target !== undefined || this.data.directory?.users.length) {
      if (!userId(target) || !this.user(target).enabled) throw Error('请选择已启用的用户后签发 Key');
    }
    if (this.data.keys.length >= 500) throw new Error('Key 数量已达上限');
    const record: KeyRecord = { id: digest.slice(0, 16), digest, note, createdAt: Date.now(), revokedAt: null, lastUsedAt: null, projects: [] };
    if (userId(target)) {
      record.userId = target;
      record.policy = mappedPolicy();
      record.providers = ['codex'];
      const directory = this.directory;
      directory.revision++;
      const data = { ...this.data, directory, keys: [...this.data.keys, record] };
      atomicWrite(this.path, JSON.stringify(data, null, 2));
      this.data = data;
    } else {
      this.save({ keys: [...this.data.keys, record] });
    }
    return structuredClone(record);
  }

  update(id: string, patch: { guidanceSession?: unknown; guidanceTemplate?: unknown; note?: string; revoked?: boolean; providers?: unknown; policy?: unknown }): KeyRecord {
    const key = structuredClone(this.byId(id));
    const policy = patch.policy === undefined ? undefined : parsePolicy(patch.policy);
    if (policy && key.userId && !policy.nativeOnly && !this.user(key.userId).account) throw Error('此用户暂未配置独立兼容执行服务，需保持仅原生模式');
    if (policy && key.userId && !policy.nativeOnly && (policy.personalSkills || policy.publicSkills)) throw Error('个人及公共技能需要开启仅原生模式');
    if (policy && !key.userId && (policy.personalSkills || policy.publicSkills)) throw Error('请先为 Key 绑定用户');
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
    const security = accessIdentity(key) !== accessIdentity(this.byId(id));
    if (security && key.userId) key.executionRevision = (key.executionRevision ?? 0) + 1;
    this.saveKey(key);
    if (security) this.accessChanged?.(id);
    return { ...key };
  }

  /** 已用额度归零：之后的用量统计从此刻算起。 */
  resetUsage(id: string, now = Date.now()): KeyRecord {
    const key = { ...this.byId(id), usageResetAt: now };
    this.saveKey(key);
    return { ...key };
  }

  /** 只能删除已撤销的 Key，避免误删正在使用的 Key。 */
  remove(id: string): void {
    const key = this.byId(id);
    if (!key.revokedAt) throw new Error('请先撤销再删除');
    this.accessChanged?.(id);
    const data = { ...this.data, keys: this.data.keys.filter((k) => k.id !== id) };
    if (key.userId || key.skillReview?.length) {
      data.directory = this.directory;
      data.directory.revision++;
      data.retiredAuthIds = [...new Set([...(this.data.retiredAuthIds ?? []), id, authId(key)])];
    }
    if (data.contextPolicy && Object.hasOwn(data.contextPolicy.keys, id)) {
      const policy = this.contextPolicy;
      delete policy.keys[id];
      policy.revision++;
      data.contextPolicy = this.checkContextPolicy(policy, 'stored');
    }
    atomicWrite(this.path, JSON.stringify(data, null, 2));
    this.data = data;
  }

  /** 把项目划归某把 Key。一个项目同一时间只属于一把 Key。 */
  assignProject(id: string, path: string, review = false): KeyRecord {
    const key = this.byId(id);
    const owner = this.ownerOfProject(path);
    if (owner && owner.id !== id) throw new Error(`该项目已属于 Key ${owner.id}`);
    if (!key.projects.includes(path)) {
      const next = { ...key, projects: [...key.projects, path] };
      if (review) next.skillReview = [...(key.skillReview ?? []), path];
      this.saveKey(next, review || !!this.data.directory);
    }
    return { ...key };
  }

  unassignProject(id: string, path: string): KeyRecord {
    const key = structuredClone(this.byId(id));
    if (!key.projects.includes(path)) return { ...key };
    key.folderRevisions = { ...key.folderRevisions, [path]: this.folderRevision(id, path) + 1 };
    if (key.userId && this.user(key.userId).account) key.executionRevision = (key.executionRevision ?? 0) + 1;
    key.projects = key.projects.filter((p) => p !== path);
    if (key.pendingTitles) key.pendingTitles = Object.fromEntries(Object.entries(key.pendingTitles).filter(([,p]) => p !== path));
    if (key.manualOrder) key.manualOrder = key.manualOrder.filter(p => p !== path);
    if (key.pinnedProjects?.includes(path)) {
      key.pinnedProjects = key.pinnedProjects.filter(p => p !== path);
      key.pinRevision = (key.pinRevision ?? 0) + 1;
    }
    if (key.skillReview) key.skillReview = key.skillReview.filter(p => p !== path);
    if (key.folders) delete key.folders[path];
    if (key.projectPrompts) delete key.projectPrompts[path];
    this.saveKey(key, true);
    this.accessChanged?.(id);
    return { ...key };
  }

  pendingTitle(key: KeyRecord, id: string, path?: string) {
    if (this.byDigest(key.digest) !== key || (path && !key.projects.includes(path))) return;
    if (!path && !Object.hasOwn(key.pendingTitles ?? {}, id)) return;
    const pendingTitles = { ...key.pendingTitles };
    if (path) pendingTitles[id] = path;
    else delete pendingTitles[id];
    this.saveKey({ ...key, pendingTitles });
  }

  normalOrder(key: KeyRecord) {
    const owned = new Set(key.projects);
    const previous = (key.manualOrder ?? []).filter(p => owned.delete(p));
    return [...Array.from(owned).reverse(), ...previous];
  }

  moveProject(key: KeyRecord, path: string, anchor: string, after: boolean) {
    if (this.byDigest(key.digest) !== key) throw Error('项目归属已变化');
    const pinned = key.pinnedProjects ?? [];
    const top = pinned.includes(path);
    const list = top ? [...pinned] : this.normalOrder(key);
    if (top !== pinned.includes(anchor) || path === anchor || !list.includes(path) || !list.includes(anchor)) return false;
    list.splice(list.indexOf(path), 1);
    list.splice(list.indexOf(anchor) + Number(after), 0, path);
    this.saveKey({ ...key, ...(top ? { pinnedProjects: list } : { manualOrder: list }), pinRevision: (key.pinRevision ?? 0) + 1 });
    return true;
  }

  setPinned(key: KeyRecord, path: string, pinned: boolean) {
    if (this.byDigest(key.digest) !== key || !key.projects.includes(path)) throw Error('项目归属已变化');
    const previous = key.pinnedProjects ?? [];
    if (previous.includes(path) === pinned) return false;
    const pinnedProjects = pinned ? [path, ...previous] : previous.filter(p => p !== path);
    this.saveKey({ ...key, pinnedProjects, pinRevision: (key.pinRevision ?? 0) + 1 });
    return true;
  }

  setPrompt(id: string, path: string, before: unknown, after: unknown) {
    const key = this.byId(id);
    if (key.revokedAt || !key.projects.includes(path)) throw new Error('项目不属于此 Key');
    const prompt = { before: promptText(before), after: promptText(after) };
    const projectPrompts = { ...key.projectPrompts };
    if (prompt.before || prompt.after) projectPrompts[path] = prompt;
    else delete projectPrompts[path];
    this.saveKey({ ...key, projectPrompts });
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
    const record = { ...host, port, updatedAt: Date.now() };
    this.saveKey({ ...key, host: record });
    return { ...record };
  }

  contextOf(sessionId: string): string | undefined {
    return this.data.contexts?.[sessionId];
  }

  /** 上下文被压缩后，之前注入的本机说明可能已被概括掉：下一条消息重新附上。 */
  clearContext(sessionId: string) {
    if (!this.data.contexts?.[sessionId]) return;
    const contexts = { ...this.data.contexts };
    delete contexts[sessionId];
    this.save({ contexts });
  }

  setContext(sessionId: string, signature: string) {
    const contexts = { ...(this.data.contexts ?? {}) };
    delete contexts[sessionId];
    contexts[sessionId] = signature;
    const ids = Object.keys(contexts);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_CONTEXTS))) delete contexts[old];
    this.save({ contexts });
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
      this.saveKey({ ...key, lastUsedAt: now });
    }
  }
}

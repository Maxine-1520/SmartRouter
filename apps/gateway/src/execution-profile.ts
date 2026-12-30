import { createRequire } from 'node:module';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validAccount, parseUserLimits, type GatewayUser, type UserLimits, type PublicSkills } from '../../../packages/core/src/users.js';
import { userId } from './gateway-users.js';
import { authId, digestOf, parsePolicy, policyOf, providersOf, type ExecutionSnapshot, type GatewayState, type KeyRecord } from './state.js';
import { managedProjectPath } from './ownership.js';
import { unavailable } from './execution-control.js';
export { unavailable };

export const engineIds = ['native', 'codex', 'claude', 'agy'] as const;
export type Engine = typeof engineIds[number];
export interface ExecutionProfile {
  version: 1;
  userId: string;
  account: string;
  uid: number;
  gid: number;
  sharedGid: number;
  root: string;
  /** 将私有 projects 挂到本服务内的旧工作根，线程 cwd 和历史路径不改变。 */
  legacyWorkRoot?: string;
  socket: string;
  limits: UserLimits;
  engines: Engine[];
  cloudcliEntry: string;
  codexBin?: string;
  claudeBin?: string;
  agyBin?: string;
}

export interface Grant extends ExecutionSnapshot {
  catalog: PublicSkills;
  fingerprint: string;
}

export const workerFile = (id: string) => '/etc/smartrouter/workers/' + id + '.json';
export const executionRoot = (id: string) => '/srv/smartrouter/users/' + id;
export const projectRoot = (profile: ExecutionProfile) => profile.legacyWorkRoot ?? join(profile.root,'projects');
export const workerFingerprint = (p: ExecutionProfile) => digestOf(JSON.stringify(p));
const validNum = (n: number) => Number.isSafeInteger(n) && n > 0 && n < 0xffff_ffff;
const validPath = (p: string) => typeof p === 'string' && /^\/[a-zA-Z0-9/_.@+-]+$/.test(p) && posix.resolve(p) === p;

export function parseProfile(raw: unknown): ExecutionProfile {
  const p = raw as ExecutionProfile;
  if (!p || p.version !== 1 || !userId(p.userId) || !validAccount(p.account) ||
      !validNum(p.uid) || !validNum(p.gid) || !validNum(p.sharedGid) || p.gid === p.sharedGid ||
      (p.legacyWorkRoot !== undefined && (typeof p.legacyWorkRoot !== 'string' ||
        !/^\/home\/[a-z][a-z0-9_-]{0,30}\/claudefans-projects$/.test(p.legacyWorkRoot))) ||
      p.root !== executionRoot(p.userId) || p.socket !== '/run/smartrouter/' + p.userId + '.sock' ||
      !Array.isArray(p.engines) || new Set(p.engines).size !== p.engines.length || p.engines.some(e => !engineIds.includes(e)) ||
      !validPath(p.cloudcliEntry) || (p.engines.some(e => e === 'codex' || e === 'native') && !p.codexBin) ||
      (p.engines.includes('agy') && !p.agyBin) || (p.engines.includes('claude') && !p.claudeBin) ||
      [p.agyBin, p.claudeBin, p.codexBin].some(bin => bin !== undefined && !validPath(bin)) ||
      Object.keys(p).some(k => !['version','userId','account','uid','gid','sharedGid','root','legacyWorkRoot','socket','limits','engines',
        'cloudcliEntry','codexBin','claudeBin','agyBin'].includes(k))) throw unavailable();
  const limits = parseUserLimits(p.limits);
  if (limits.concurrency !== undefined) throw unavailable();
  return p;
}

function protectedPath(path: string) {
  if (process.platform !== 'linux' || realpathSync.native(path) !== path) throw unavailable();
  for (let dir = dirname(path); dir !== '/'; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) throw unavailable();
  }
  return lstatSync(path);
}

export function readProfile(path: string) {
  const stat = protectedPath(path);
  if (!stat.isFile() || stat.uid !== 0 || stat.size > 16_384 || stat.nlink !== 1 || (stat.mode & 0o022)) throw unavailable();
  const p = parseProfile(JSON.parse(readFileSync(path, 'utf8')));
  if (workerFile(p.userId) !== path) throw unavailable();
  return p;
}

/** 只能连接 systemd 为该用户提供的套接字。用户本人不能替换或直接连接。 */
export function profileFor(user: GatewayUser) {
  try {
    const p = readProfile(workerFile(user.id));
    verifyMapping(p, user);
    const socket = protectedPath(p.socket);
    if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o777) !== 0o600 ||
        p.uid === socket.uid || process.getgroups?.().includes(p.gid)) throw unavailable();
    return p;
  } catch { throw unavailable(); }
}

export function verifyMapping(p: ExecutionProfile, user: GatewayUser) {
  const { concurrency: _central, ...limits } = user.limits;
  if (!user.enabled || p.userId !== user.id || p.account !== user.account || !isDeepStrictEqual(limits, p.limits)) throw unavailable();
}

/** CloudCLI 1.37.7 自行解析 SDK，兼容对话不会读取网关原生启动参数。 */
export function cloudCodexPaths(entry: string, arch: string = process.arch) {
  const provider = join(dirname(entry),'modules','providers','list','codex','codex-runtime.provider.js');
  const fromProvider = createRequire(provider);
  const roots = fromProvider.resolve.paths('@openai/codex-sdk') ?? [];
  const sdk = roots.map(root => join(root,'@openai','codex-sdk','package.json')).find(existsSync);
  if (!sdk || (arch !== 'x64' && arch !== 'arm64')) throw unavailable();
  const runtime = join(dirname(sdk),'dist','index.js');
  const fromSdk = createRequire(runtime);
  const codex = fromSdk.resolve('@openai/codex/package.json');
  const launcher = fromProvider.resolve('@openai/codex/bin/codex.js');
  if (launcher !== join(dirname(codex), 'bin', 'codex.js')) throw unavailable();
  const platform = createRequire(codex).resolve('@openai/codex-linux-' + arch + '/package.json');
  const triple = arch === 'x64' ? 'x86_64-unknown-linux-musl' : 'aarch64-unknown-linux-musl';
  const vendor = join(dirname(platform), 'vendor', triple);
  const manifest = join(vendor,'codex-package.json');
  return { executable: join(vendor,'bin','codex'), provider, runtime, manifest, metadata: [
    provider, sdk, runtime, launcher, codex, platform, manifest,
  ] };
}

export function trustedFile(path: string) {
  const file = protectedPath(path);
  if (!file.isFile() || file.uid !== 0 || file.mode & 0o022) throw unavailable();
  return file;
}

function checkCloudInstallation(p: ExecutionProfile) {
  const manifest = resolve(dirname(p.cloudcliEntry), '..', '..', 'package.json');
  if (trustedFile(manifest).size > 256 * 1024) throw unavailable();
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  if (pkg.name !== '@cloudcli-ai/cloudcli' || pkg.version !== '1.37.7') throw unavailable();
  if (!p.engines.includes('codex')) return;
  const { executable, metadata } = cloudCodexPaths(p.cloudcliEntry);
  for (const path of metadata) trustedFile(path);
  const cli = trustedFile(p.codexBin!);
  const runtime = trustedFile(executable);
  if (cli.dev !== runtime.dev || cli.ino !== runtime.ino || !(cli.mode & 0o001)) throw unavailable();
}

/** 启动时验证实际进程身份、文件归属和权限。systemd 的 ExecStartPre 另行核对 cgroup 和磁盘硬限额。 */
export function checkIdentity(p: ExecutionProfile) {
  const groups = process.getgroups?.() ?? [];
  if (process.platform !== 'linux' || p.uid !== process.getuid?.() || p.uid !== process.geteuid?.() ||
      p.gid !== process.getgid?.() || p.gid !== process.getegid?.() || !groups.includes(p.sharedGid) ||
      groups.some(id => id !== p.gid && id !== p.sharedGid) ||
      (process.env.LISTEN_FDS && process.env.LISTEN_FDS !== '1') ||
      (process.env.LISTEN_PID && process.env.LISTEN_PID !== String(process.pid))) throw unavailable();
  const status = readFileSync('/proc/self/status', 'utf8');
  if (!/^NoNewPrivs:\s+1$/m.test(status) || !/^CapEff:\s+0+$/m.test(status)) throw unavailable();
  for (const path of [p.cloudcliEntry, p.codexBin, p.agyBin, p.claudeBin]) {
    if (!path) continue;
    const file = protectedPath(path);
    if (!file.isFile() || file.uid !== 0 || file.mode & 0o022) throw unavailable();
  }
  checkCloudInstallation(p);
  protectedPath(p.root);
  if (p.legacyWorkRoot) {
    const privateRoot = lstatSync(join(p.root, 'projects'), { bigint:true });
    const alias = protectedPath(p.legacyWorkRoot);
    const bound = lstatSync(p.legacyWorkRoot, { bigint:true });
    if (!alias.isDirectory() || privateRoot.dev !== bound.dev || privateRoot.ino !== bound.ino) throw unavailable();
  }
  for (const path of [p.root, join(p.root,'home'), join(p.root,'projects'), join(p.root,'state')]) {
    const entry = lstatSync(path);
    if (realpathSync.native(path) !== path || !entry.isDirectory() || entry.uid !== p.uid || entry.gid !== p.gid ||
        (entry.mode & 0o777) !== 0o700) throw unavailable();
  }
}

function enginesFor(key: KeyRecord): Engine[] {
  const policy = policyOf(key);
  return providersOf(key).flatMap((p): Engine[] =>
    p === 'codex' ? policy.nativeOnly ? ['native'] : policy.native ? ['native','codex'] : ['codex'] : [p]);
}

/** 已有授权可以离线收紧。扩展兼容服务、主机权限及执行引擎时核对刚读到的实际注册信息。 */
export function checkUserChange(key: KeyRecord, patch: Record<string, unknown>, status: GatewayUser['execution']) {
  const policy = patch.policy === undefined ? policyOf(key) : parsePolicy(patch.policy);
  const providers = (patch.providers ?? key.providers) as KeyRecord['providers'];
  if (providers && !Array.isArray(providers)) throw Error('对话类型无效');
  const old = enginesFor(key);
  const requested = enginesFor({ ...key, policy, providers });
  const prior = policyOf(key);
  const expanded = (prior.nativeOnly && !policy.nativeOnly) || (!prior.host && policy.host) ||
    (!prior.nativeFullAccess && policy.nativeFullAccess) || (key.revokedAt && patch.revoked === false);
  if (!expanded && requested.every(e => old.includes(e))) return;
  const restoreReadOnly = key.revokedAt && patch.revoked === false && !requested.length && !old.length &&
    !(!prior.host && policy.host) && !(prior.nativeOnly && !policy.nativeOnly) && !(!prior.nativeFullAccess && policy.nativeFullAccess);
  if (!status || status.state !== 'online' || (!requested.length && !restoreReadOnly) ||
      requested.some(engine => !status.engines?.includes(engine))) {
    throw Error('执行服务未在线或所选引擎尚未核准，无法扩展权限。请刷新后核对。');
  }
}

/** 令牌、完整摘要、管理员和其他用户的数据不得出现在执行服务的策略中。 */
export function effectiveKey(key: KeyRecord, p: ExecutionProfile): KeyRecord {
  if (key.userId !== p.userId || !userId(key.id) ||
      key.projects.some(path => resolve(path) !== path || !managedProjectPath(projectRoot(p), key.id, path))) throw unavailable();
  const policy = policyOf(key);
  const providers = providersOf(key).filter(id => p.engines.includes(id === 'codex' && policy.nativeOnly ? 'native' : id));
  if (!p.engines.includes('native')) {
    if (!policy.nativeOnly) policy.native = false;
    else policy.codexWorkspaceOnly = true;
    delete policy.nativeFullAccess;
  }
  return {
    id: key.id, userId: key.userId, digest: authId(key) + '0'.repeat(48),
    policy, providers, note: key.note, createdAt: key.createdAt, revokedAt: key.revokedAt,
    lastUsedAt: null, projects: [...key.projects], skillReview: key.skillReview,
    projectEpochs: Object.fromEntries(key.projects.filter(path => key.folderRevisions?.[path])
      .map(path => [path, key.folderRevisions![path]!])),
    usageResetAt: key.usageResetAt, guidanceTemplate: key.guidanceTemplate,
    sessionTemplates: key.sessionTemplates, executionRevision: key.executionRevision,
  };
}

export function grantFor(state: GatewayState, p: ExecutionProfile, catalog: () => PublicSkills): Grant {
  const user = state.user(p.userId);
  verifyMapping(p, user);
  const keys = state.keys().filter(k => k.userId === user.id).map(k => effectiveKey(k, p));
  const own = new Set(keys.map(k => k.id));
  const contextPolicy = state.contextPolicy;
  // 任意 Key 开启的引擎策略会改变全服默认授权。保留该事实，不把外部用户、模型或数值交给此 UID。
  const managed = new Set(Object.values(contextPolicy.keys).flat().map(rule => rule.engine));
  for (const id of Object.keys(contextPolicy.keys)) if (!own.has(id)) delete contextPolicy.keys[id];
  for (const row of [...contextPolicy.server, ...Object.values(contextPolicy.keys).flat()]) managed.delete(row.engine);
  for (const engine of managed) contextPolicy.server.push({ engine, model: '*' });
  return {
    user, keys, contextPolicy, limits: state.limits, fingerprint: workerFingerprint(p),
    catalog: keys.some(k => !k.revokedAt && policyOf(k).publicSkills) ? catalog() : { revision: 0, skills: [] },
  };
}

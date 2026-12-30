import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import installScript from '../../../vps/gateway/install_gateway.py?raw';
import probeScript from '../../../vps/gateway/gateway_probe.py?raw';
import { quote, runPython } from './remote.js';
import { SshError, type SshSupervisor } from './ssh/supervisor.js';

export interface GatewayManifest {
  version: string;
  user: string;
  home: string;
  node: string;
  bundle: string;
  config: string;
  port: number;
  origin: string;
  installedAt: number;
  executionOnly?: boolean;
}

export interface GatewayProbe {
  installed: boolean;
  active: boolean;
  /** 未装成系统服务、手动运行中的旧实例 */
  legacy: boolean;
  cloudcli: boolean;
  executionOnly?: boolean;
  blocked?: string;
  manifest?: GatewayManifest;
}

export class GatewayOpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const SAFE_PATH = /^\/[A-Za-z0-9._\/-]+$/;
const SAFE_USER = /^[a-z_][a-z0-9_-]{0,31}$/;

function checkManifest(m: GatewayManifest): GatewayManifest {
  // 清单来自服务器上的 root 文件，但拼进命令前仍逐项校验，防止被篡改的清单注入命令
  if (!SAFE_USER.test(m.user) || ![m.node, m.bundle, m.config].every((p) => SAFE_PATH.test(p))) {
    throw new GatewayOpError('manifest_invalid', '服务器上的网关清单格式异常，请重新安装网关。');
  }
  return m;
}

export function probeGateway(ssh: SshSupervisor, prefix: string): Promise<GatewayProbe> {
  return runPython<GatewayProbe>(ssh, probeScript, { prefix, timeoutMs: 20_000 });
}

export interface InstallOptions {
  bundle: string;
  version: string;
  /** 客户端访问网关的公网 IP，缺省监听 443 与 80 */
  host: string;
  cloudcli?: { username: string; password: string };
  /** 来自服务器预检，只做一致性检查，不切换执行模式。 */
  expectedExecutionOnly?: boolean;
}

/**
 * 上传到单次使用的路径，安装器核验摘要与版本。安装失败后保留现场，恢复前须核对兼容性。
 */
export async function installGateway(ssh: SshSupervisor, prefix: string, opts: InstallOptions): Promise<{ manifest: GatewayManifest; log: string[] }> {
  const sha256 = createHash('sha256').update(opts.bundle).digest('hex');
  if (opts.expectedExecutionOnly && opts.cloudcli) throw new GatewayOpError('invalid_config', '独立控制网关不使用共享登录信息');
  const upload = '/tmp/claudefans-gateway-upload-' + randomBytes(16).toString('hex') + '.mjs';
  const uploaded = await ssh.exec(`${prefix}sh -c ${quote(`umask 077; set -C; cat > ${upload}`)}`, { stdin: opts.bundle, timeoutMs: 120_000 });
  if (uploaded.code !== 0) throw new GatewayOpError('upload_failed', '网关程序上传失败，未启动安装。');
  const args = JSON.stringify({ bundle: upload, sha256, version: opts.version, host: opts.host,
    expectedExecutionOnly: opts.expectedExecutionOnly, ...(opts.cloudcli && { cloudcli: opts.cloudcli }) });
  // 安装器会等网关向 Let's Encrypt 申请证书（最多约 4 分钟）
  // 即使在仍需共享登录的旧模式，参数也只经过 SSH 标准输入。首行 JSON 是数据，不拼接进脚本。
  const loader = 'import sys; install_args = sys.stdin.buffer.readline(); exec(compile(sys.stdin.buffer.read(), "<gateway-installer>", "exec"))';
  const result = await ssh.exec(`${prefix}python3 -I -c ${quote(loader)}`, { stdin: args + '\n' + installScript, timeoutMs: 360_000 });
  const lines = result.stdout.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const log = lines.filter((l) => !l.startsWith('CF_RESULT:') && !l.startsWith('CF_ERROR:'));
  const ok = lines.find((l) => l.startsWith('CF_RESULT:'));
  if (ok) {
    const manifest = checkManifest(JSON.parse(ok.slice(10)) as GatewayManifest);
    if (manifest.version !== opts.version || (opts.expectedExecutionOnly !== undefined &&
        manifest.executionOnly !== opts.expectedExecutionOnly)) {
      throw new GatewayOpError('installation_unconfirmed', '网关安装版本或执行模式回执不符，请重新核对服务状态。');
    }
    return { manifest, log };
  }
  const err = lines.find((l) => l.startsWith('CF_ERROR:'));
  if (err) {
    const e = JSON.parse(err.slice(9)) as { code: string; message: string };
    throw new GatewayOpError(e.code, e.message);
  }
  throw new GatewayOpError('unexpected', `安装器未返回确认结果（退出码 ${result.code}），请重新检查服务器状态`);
}

/** 解开 `gzip | base64` 传回来的输出。解不开时返回空字符串，由调用方按"没有响应"处理。 */
function unpack(stdout: string): string {
  try {
    return gunzipSync(Buffer.from(stdout, 'base64'), { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 调用网关的本机管理通道（以工作用户身份运行网关程序的 admin 子命令，请求经标准输入传入）。
 * 回复先在服务器上压缩再传：用量明细有几百 KB，压缩后只剩几十 KB。
 * 不要改用 SSH 自带的压缩：OpenSSH 往外发时只做最弱的一档（约省四成），
 * 而且 ssh2 开了压缩后，断线时会抛出接不住的异常，正在执行的命令也不会结束。
 */
export async function gatewayAdmin<T = unknown>(
  ssh: SshSupervisor,
  prefix: string,
  manifest: GatewayManifest,
  request: Record<string, unknown>,
  opts: { idempotent?: boolean } = {},
): Promise<T> {
  const m = checkManifest(manifest);
  const command = `${prefix}runuser -u ${quote(m.user)} -- ${quote(m.node)} ${quote(m.bundle)} admin --config ${quote(m.config)} | gzip -c | base64 -w0`;
  const result = await ssh.exec(command, { stdin: JSON.stringify(request), timeoutMs: 40_000, retryOnDisconnect: opts.idempotent ?? false });
  const stdout = unpack(result.stdout);
  const line = stdout.split('\n').pop() ?? '';
  let reply: { value?: T; error?: string };
  try {
    reply = JSON.parse(line) as { value?: T; error?: string };
  } catch {
    throw new GatewayOpError('admin_unreachable', (result.stderr || stdout).trim().split('\n').pop() || '网关管理通道没有响应，网关可能没有运行。');
  }
  if (reply.error) throw new GatewayOpError('admin_error', reply.error);
  return reply.value as T;
}

/** 网关证书状态（0.18.0 起由 Let's Encrypt 签发） */
export interface GatewayTls {
  state: 'ok' | 'pending' | 'error';
  notAfter?: string;
  error?: string;
}

export interface GatewayInfo {
  version: string;
  origin: string | null;
  tls?: GatewayTls;
}

/**
 * 接入凭证（Key，0.18.0 起）：cf2. + base64url(JSON {u: 网关地址, k: 秘密, n: 服务器名称})。
 * 客户端只信任 Let's Encrypt 的根证书并核对 IP，Key 里不再带证书。
 */
export function makeTicket(origin: string, secret: string, name: string): string {
  return 'cf2.' + Buffer.from(JSON.stringify({ u: origin, k: secret, n: name })).toString('base64url');
}

/** 只有支持用户归属的运行中网关才可签发或轮换用户 Key，防止旧版静默忽略 userId。 */
function requireUsers(version: string) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match || !(Number(match[1]) > 0 || Number(match[2]) >= 54)) {
    throw new GatewayOpError('gateway_outdated', '用户 Key 需要网关 0.54.0 或更高版本');
  }
}

const accountKey = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
const keyDigest = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** 本机保存的票据是否仍对应网关当前凭据，轮换不改变稳定 Key ID。 */
export function ticketAuthId(ticket: string): string | undefined {
  const m = /^cf[12]\.(.+)$/s.exec(ticket.trim());
  if (!m) return;
  try {
    const { k } = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8'));
    if (typeof k === 'string' && /^[A-Za-z0-9_-]{43}$/.test(k)) return keyDigest(k).slice(0, 16);
  } catch { /* 非当前格式 */ }
}

async function ticketOrigin(ssh: SshSupervisor, prefix: string, manifest: GatewayManifest, mapped: boolean) {
  if (mapped) requireUsers(manifest.version);
  const info = await gatewayAdmin<GatewayInfo>(ssh, prefix, manifest, { op: 'gateway.info' }, { idempotent: true });
  if (mapped) requireUsers(info.version);
  if (!info.tls) throw new GatewayOpError('gateway_outdated', '这台网关版本过旧（0.18.0 以前），新版客户端连不上。请先点"更新网关"，再签发 Key。');
  const origin = info.origin ?? manifest.origin;
  if (!origin) throw new GatewayOpError('origin_missing', '网关没有配置公网地址，请重新安装网关。');
  return origin;
}

type IssuedRecord = { id: string; userId?: string; authId?: string };

/**
 * 签发 Key：秘密只在本机生成，服务器只登记摘要；按摘要登记是幂等的，
 * 网络中断时用同一摘要重试即可，不会出现"服务器上有 Key、本机却没拿到"的情况。
 */
export async function issueKey(ssh: SshSupervisor, prefix: string, manifest: GatewayManifest, note: string, name: string, userId?: string): Promise<{ id: string; ticket: string }> {
  if (userId !== undefined && !accountKey(userId)) throw Error('用户 ID 无效');
  const origin = await ticketOrigin(ssh, prefix, manifest, userId !== undefined);
  const secret = randomBytes(32).toString('base64url');
  const digest = keyDigest(secret);
  let record: IssuedRecord | undefined;
  for (let attempt = 0; attempt < 3 && !record; attempt++) {
    try {
      record = await gatewayAdmin<IssuedRecord>(ssh, prefix, manifest, {
        op: 'keys.issue', digest, note, ...(userId !== undefined && { userId }),
      }, { idempotent: true });
    } catch (error) {
      if (!(error instanceof SshError) || attempt === 2) throw error;
    }
  }
  if (!record || (userId !== undefined &&
      (record.userId !== userId || !accountKey(record.id) || record.authId !== digest.slice(0, 16)))) {
    throw Error('网关未确认相同的 Key 凭据和用户归属，请刷新后核对');
  }
  return { id: record.id, ticket: makeTicket(origin, secret, name) };
}

/** 轮换只提交一次。若应答中断，通过认证 ID 确认是否已落地，不重复使票据失效。 */
export async function rotateKey(ssh: SshSupervisor, prefix: string, manifest: GatewayManifest,
  id: string, userId: string, revision: number, name: string): Promise<{ id: string; ticket: string }> {
  if (!accountKey(id) || !accountKey(userId) || !Number.isSafeInteger(revision) || revision < 0) throw Error('轮换目标或用户版本无效');
  const origin = await ticketOrigin(ssh, prefix, manifest, true);
  const secret = randomBytes(32).toString('base64url');
  const digest = keyDigest(secret);
  const matches = (record?: IssuedRecord) => record?.id === id && record.userId === userId && record.authId === digest.slice(0, 16);
  let record: IssuedRecord | undefined;
  try {
    record = await gatewayAdmin<IssuedRecord>(ssh, prefix, manifest, { op: 'keys.rotate', id, digest, revision });
  } catch (error) {
    if (!(error instanceof SshError) && !(error instanceof GatewayOpError && error.code === 'admin_unreachable')) throw error;
    const keys = await gatewayAdmin<IssuedRecord[]>(ssh, prefix, manifest, { op: 'keys.list' }, { idempotent: true });
    record = keys.find(matches);
  }
  if (!matches(record)) throw Error('未确认新票据，请刷新 Key 状态后核对');
  return { id, ticket: makeTicket(origin, secret, name) };
}

/**
 * 按网关当前的地址重建已保存的 Key：旧的 cf1.（带自签名证书）转成 cf2.，网关地址变了就换成新地址。
 * Key 的秘密不变，所以同一把 Key 的项目与对话都还在，只需在客户端重新粘贴一次。
 * 无法解析时原样返回。
 */
export function refreshTicket(ticket: string, origin: string | null): string {
  const m = /^cf([12])\.(.+)$/s.exec(ticket.trim());
  if (!m) return ticket;
  try {
    const data = JSON.parse(Buffer.from(m[2]!, 'base64url').toString('utf8')) as { u: string; k: string; n?: string };
    if (typeof data.u !== 'string' || typeof data.k !== 'string') return ticket;
    const next = makeTicket(origin ?? data.u, data.k, data.n ?? '');
    return m[1] === '2' && next === ticket.trim() ? ticket : next;
  } catch {
    return ticket;
  }
}

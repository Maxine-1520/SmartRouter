import { randomBytes } from 'node:crypto';
import { parseUserLimits, validAccount, type GatewayUser, type GatewayUsers } from '../../../packages/core/src/users.js';

export const userId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
export const staleDirectory = () => Error('用户列表已变化，请刷新后重新核对');

function name(input: unknown) {
  if (typeof input !== 'string' || !input.trim() || input.length > 60 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(input)) {
    throw Error('用户名须为 1 至 60 个字符的单行文本');
  }
  return input.trim();
}

export function validateUsers(dir: GatewayUsers) {
  if (!dir || !Array.isArray(dir.users) || !Number.isSafeInteger(dir.revision) || dir.revision < 0 || dir.users.length > 500) {
    throw Error('用户目录无效');
  }
  const accounts = new Set<string>(), ids = new Set<string>(), names = new Set<string>();
  for (const u of dir.users) {
    if (!u || !userId(u.id) || ids.has(u.id) || !Number.isSafeInteger(u.createdAt) || u.createdAt < 0 || typeof u.enabled !== 'boolean') {
      throw Error('用户身份无效或重复');
    }
    ids.add(u.id);
    const normalized = name(u.name).normalize('NFKC').toLowerCase();
    if (names.has(normalized)) throw Error('用户名称重复，请核对用户 ID');
    names.add(normalized);
    parseUserLimits(u.limits);
    if (u.account !== undefined) {
      if (!validAccount(u.account) || accounts.has(u.account)) throw Error('Linux 账户名无效或已绑定其他用户');
      accounts.add(u.account);
    }
  }
  return dir;
}

export function saveUser(dir: GatewayUsers, request: Record<string, unknown>): GatewayUsers {
  if (request.revision !== dir.revision) throw staleDirectory();
  if (request.userId !== undefined && !userId(request.userId)) throw Error('用户 ID 无效');
  if (typeof request.enabled !== 'boolean') throw Error('请指定用户启停状态');
  if (request.account !== undefined && !validAccount(request.account)) throw Error('Linux 账户名无效');
  if (Object.keys(request).some(k => !['op','name','userId','revision','enabled','account','limits'].includes(k))) throw Error('未知的用户设置');
  const old = dir.users.find(u => u.id === request.userId);
  if (!old && request.userId !== undefined) throw Error('用户不存在');
  const next: GatewayUser = {
    id: old?.id ?? randomBytes(8).toString('hex'),
    name: name(request.name), enabled: request.enabled, createdAt: old?.createdAt ?? Date.now(),
    limits: request.limits === undefined ? old?.limits ?? {} : parseUserLimits(request.limits),
    ...(request.account && { account: request.account }),
  };
  if (!next.account && Object.keys(next.limits).some(k => k !== 'concurrency')) {
    throw Error('CPU、内存和磁盘限制要求映射独立 Linux 账号');
  }
  const users = old ? dir.users.map(u => u === old ? next : u) : [...dir.users, next];
  return validateUsers({ revision: dir.revision + 1, users });
}

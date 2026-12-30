/** 账户由管理通道显式建立。客户端不提交 Linux 账户、UID、HOME 或启动参数。 */
export interface UserLimits {
  concurrency?: number;
  cpuPercent?: number;
  memoryMiB?: number;
  diskMiB?: number;
}
export interface GatewayUser {
  id: string;
  name: string;
  enabled: boolean;
  createdAt: number;
  account?: string;
  limits: UserLimits;
  /** 仅查询。等待离线核验时，用户必须保持停用。 */
  migration?: 'isolated' | 'pending';
  /** 查询时附加服务状态，写入请求不能指定该字段。 */
  execution?: {
    state: 'shared' | 'pending' | 'offline' | 'online' | 'disabled';
    engines?: Array<'native' | 'codex' | 'claude' | 'agy'>;
    uid?: number;
    codexContext?: true;
    claudeCompact?: true;
  };
}
export interface GatewayUsers { revision: number; users: GatewayUser[] }
export interface UserMutation {
  userId?: string;
  revision: number;
  name: string;
  enabled: boolean;
  account?: string;
  limits?: UserLimits;
}
export interface PublicSkill { name: string; description: string; instructions: string }
export interface PublicSkills { revision: number; skills: PublicSkill[] }

export function validAccount(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,30}$/.test(value) &&
    !['root', 'nobody', 'daemon', 'bin', 'sys', 'sync', 'adm', 'sudo', 'systemd', 'sshd', 'sr-shared'].includes(value);
}

export const userLimitBounds = {
  concurrency: [1, 500], cpuPercent: [1, 65536], memoryMiB: [64, 1048576], diskMiB: [64, 16777216],
} as const;

export function parseUserLimits(value: unknown): UserLimits {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('用户资源限制无效');
  const limits: UserLimits = {};
  for (const [field, v] of Object.entries(value)) {
    if (!Object.hasOwn(userLimitBounds, field)) throw Error('无法识别的用户资源限制');
    const k = field as keyof UserLimits;
    const [min, max] = userLimitBounds[k];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
      throw Error(field + ' 范围为 ' + min + ' 至 ' + max);
    }
    limits[k] = v;
  }
  return limits;
}

export function parsePublicSkill(value: unknown): PublicSkill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('技能格式无效');
  const { name, description, instructions } = value as PublicSkill;
  if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) throw Error('技能名称须为 1 至 64 个小写字母或数字，单词之间可用短横线');
  if (typeof description !== 'string' || !description.trim() || description.length > 1024 || /[\x00-\x1f\x7f]/.test(description)) {
    throw Error('技能描述须为 1 至 1024 个字符的单行文本');
  }
  if (typeof instructions !== 'string' || !instructions.trim() || instructions.length > 128000 || instructions.includes('\0')) {
    throw Error('技能说明须为 1 至 128000 个字符的文本');
  }
  return { name, description: description.trim(), instructions: instructions.trim() };
}

import { parsePublicSkill, parseUserLimits, userLimitBounds, validAccount } from '../../../../packages/core/src/users';
import type { GatewayUser, GatewayUsers, PublicSkill, PublicSkills, UserLimits, UserMutation } from '../../../../packages/core/src/users';
import { gatewayAtLeast } from './context';

export { parsePublicSkill, userLimitBounds, validAccount };
export type { GatewayUser, GatewayUsers, PublicSkill, PublicSkills, UserLimits, UserMutation };
export const EXECUTION_MIN_VERSION = '0.55.0';
export const supportsExecution = (version?: string) => gatewayAtLeast(version, EXECUTION_MIN_VERSION);
export const hardLimits = ['cpuPercent', 'memoryMiB', 'diskMiB'] as const;
export const USERS_MIN_VERSION = '0.54.0';
export const supportsUsers = (version?: string) => gatewayAtLeast(version, USERS_MIN_VERSION);
export type PublicChange = { revision: number; skill: PublicSkill } | { revision: number; remove: string };
export type IssuedKey = { id: string; ticket: string; saved?: boolean };
export type KeyReview = { id: string; userId?: string; revision: number };
export type KeyOwner = KeyReview & { userId: string };

export function userId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{16}$/.test(value)) throw Error('用户或 Key ID 无效');
  return value;
}

export function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('无效版本，请刷新后重试');
  return value;
}

export function toMutation(input: UserMutation): UserMutation {
  if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 60 ||
      /[\x00-\x1f\x7f]/.test(input.name)) throw Error('用户名须为 1 至 60 个字符的单行文本');
  if (typeof input.enabled !== 'boolean') throw Error('用户状态无效');
  if (input.account !== undefined && (!validAccount(input.account) || input.account === 'sr-shared')) throw Error('Linux 账号请使用小写字母开头的 1 至 31 位字母、数字、短横线或下划线，不可使用保留名称');
  return {
    revision: revision(input.revision), name: input.name.trim(), enabled: input.enabled,
    ...(input.userId !== undefined && { userId: userId(input.userId) }),
    ...(input.account !== undefined && { account: input.account }),
    ...(input.limits !== undefined && { limits: parseUserLimits(input.limits) }),
  };
}

export function toChange(change: PublicChange): PublicChange {
  if (!change || typeof change !== 'object' || ('remove' in change) === ('skill' in change)) throw Error('请选择一项技能操作');
  const rev = revision(change.revision);
  if ('skill' in change) return { revision: rev, skill: parsePublicSkill(change.skill) };
  const { name } = parsePublicSkill({ name: change.remove, description: '-', instructions: '-' });
  return { revision: rev, remove: name };
}

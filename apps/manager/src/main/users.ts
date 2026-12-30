import { isDeepStrictEqual } from 'node:util';
import { parseUserLimits } from '../../../../packages/core/src/users';
import {
  parsePublicSkill, revision, toMutation, userId, type GatewayUser, type GatewayUsers, type KeyOwner, type KeyReview, type PublicChange,
  type PublicSkills, type UserMutation,
} from '../shared/users';
import type { GatewayKeyView } from '../shared/types';

const mismatch = () => Error('网关未确认相同的内容及版本，请重新读取后核对');

function confirmedExecution(row: GatewayUser): GatewayUser['execution'] {
  if (row.execution === undefined) return;
  if (!row.execution || !['shared', 'pending', 'offline', 'online', 'disabled'].includes(row.execution.state)) throw mismatch();
  const { state, engines, uid } = row.execution;
  if (uid !== undefined && (!Number.isSafeInteger(uid) || uid <= 0 || uid >= 0xffffffff)) throw mismatch();
  if (state === 'online' && (!row.account || !row.enabled)) throw mismatch();
  if (engines !== undefined && (!Array.isArray(engines) || new Set(engines).size !== engines.length ||
    engines.some(id => !['native', 'codex', 'agy', 'claude'].includes(id)))) throw mismatch();
  return { state, ...(uid !== undefined && { uid }), ...(engines && { engines: [...engines] }) };
}

export function confirmedUsers(data: GatewayUsers, saved?: UserMutation): GatewayUsers {
  const rev = revision(data?.revision);
  if (!Array.isArray(data.users) || (saved && rev !== saved.revision + 1)) throw mismatch();
  const seen = new Set<string>();
  const users = data.users.map(row => {
    const id = userId(row.id);
    if (seen.has(id) || !Number.isSafeInteger(row.createdAt)) throw mismatch();
    seen.add(id);
    const { name, enabled, account } = toMutation({ ...row, revision: rev });
    const execution = saved ? undefined : confirmedExecution(row);
    return { id, name, enabled, createdAt: row.createdAt, ...(account && { account }), limits: parseUserLimits(row.limits),
      ...(execution && { execution }) };
  });
  if (saved && !users.some(u => (!saved.userId || saved.userId === u.id) && u.name === saved.name &&
      u.enabled === saved.enabled && u.account === saved.account && (!saved.limits || isDeepStrictEqual(saved.limits, u.limits)))) {
    throw mismatch();
  }
  return { revision: rev, users };
}

export function confirmedSkills(data: PublicSkills, change?: PublicChange): PublicSkills {
  const rev = revision(data?.revision);
  if (!Array.isArray(data.skills) || (change && rev !== change.revision + 1)) throw mismatch();
  const skills = data.skills.map(parsePublicSkill);
  if (new Set(skills.map(s => s.name)).size !== skills.length) throw mismatch();
  if (change && ('skill' in change ? !skills.some(s => isDeepStrictEqual(s, change.skill)) : skills.some(s => s.name === change.remove))) {
    throw mismatch();
  }
  return { revision: rev, skills };
}

export function checkedOwner(value: KeyOwner): KeyOwner {
  return { id: userId(value?.id), userId: userId(value?.userId), revision: revision(value?.revision) };
}

export function checkedReview(value: KeyReview): KeyReview {
  return { id: userId(value?.id), revision: revision(value?.revision),
    ...(value.userId !== undefined && { userId: userId(value.userId) }) };
}

export function requireOwner(keys: GatewayKeyView[], target: KeyReview, action: 'bind' | 'rotate' | 'review', path?: string) {
  const key = keys.find(k => k.id === target.id);
  if (!key || key.revokedAt) throw Error('Key 不存在或已撤销，请刷新后重试');
  if (action === 'bind') {
    if (key.userId) throw Error('这把 Key 已有归属，不能改绑');
    if (key.projects.length) throw Error('已有项目的 Key 需要通过迁移工具处理');
  } else if (key.userId !== target.userId) throw Error('用户归属已变化，请刷新后重试');
  if (action === 'review' && (!path || typeof path !== 'string' || !key.skillReview?.includes(path) || !key.projects.includes(path))) {
    throw Error('待审核项目已变化，请刷新后重试');
  }
}

export function confirmedKey(key: GatewayKeyView, target: KeyReview, path?: string) {
  if (key?.id !== target.id || key.userId !== target.userId || (!path && target.userId && (!key.policy?.nativeOnly || key.policy.host)) ||
      (path && (!key.projects.includes(path) || key.skillReview?.includes(path)))) throw mismatch();
  return key;
}

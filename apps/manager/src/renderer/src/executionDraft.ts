import type { GatewayKeyView, KeyPolicy, KeyProvider, UserUsageView } from '../../shared/types';
import { hardLimits, userLimitBounds, type GatewayUser, type UserLimits } from '../../shared/users';

export const fields = ['concurrency', ...hardLimits] as const;
export const limitLabels = {
  concurrency: '用户并发数', cpuPercent: 'CPU 上限（%）', memoryMiB: '内存上限（MiB）', diskMiB: '磁盘上限（MiB）',
};
export type LimitDraft = Record<keyof UserLimits, string>;
export function initialLimits(limits?: UserLimits): LimitDraft {
  return Object.fromEntries(fields.map(field => [field, String(limits?.[field] ?? '')])) as LimitDraft;
}

export function readLimits(draft: LimitDraft, account?: string): UserLimits {
  const result: UserLimits = {};
  for (const field of fields) {
    const raw = draft[field];
    if (!raw) continue;
    const [min, max] = userLimitBounds[field];
    const value = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw Error(limitLabels[field] + '须为 ' + min + ' 至 ' + max + ' 的整数');
    }
    if (field !== 'concurrency' && !account) throw Error('请先填写 Linux 账号，或清除 CPU、内存和磁盘限制');
    result[field] = value;
  }
  return result;
}

export const engineLabels = { native: '原生 Codex', codex: 'CloudCLI Codex', claude: 'Claude', agy: 'Antigravity' };
export const stateLabels = { shared: '共享账号', pending: '待部署或配置不符', offline: '执行服务离线', online: '执行服务在线', disabled: '用户停用' };
export const allProviders: KeyProvider[] = ['claude', 'codex', 'agy'];

export function verifiedEngines(owner?: GatewayUser) {
  return owner?.enabled && owner.account && owner.execution?.state === 'online' ? owner.execution.engines ?? [] : [];
}

/** 原生与兼容 Codex 共用一个 provider 位，兼容模式下同时开放时需要两项授权。 */
export function allowedProviders(owner: GatewayUser | undefined, policy: KeyPolicy): KeyProvider[] {
  const engines = verifiedEngines(owner);
  if (policy.nativeOnly) return engines.includes('native') ? ['codex'] : [];
  return allProviders.filter(p => engines.includes(p) && (p !== 'codex' || !policy.native || engines.includes('native')));
}

export function currentProviders(key: GatewayKeyView): KeyProvider[] {
  const enabled = key.providers ?? allProviders;
  return key.policy?.nativeOnly ? enabled.filter(p => p === 'codex') : enabled;
}

export function userTotals(row: UserUsageView, period: 'totals' | 'today') {
  const values = [row[period], row.codex[period], row.agy[period]];
  return {
    tokens: values.reduce((n, t) => n + t.input + t.output + t.cacheRead + t.cacheWrite, 0),
    requests: values.reduce((n, t) => n + t.requests, 0),
    cost: values.reduce((n, t) => n + t.costCny, 0),
  };
}

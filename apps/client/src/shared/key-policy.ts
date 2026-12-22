import type { Frame, KeyPolicy } from './types';

/** 只接受完整策略，不能把缺失或类型不明的限制当成“允许”。 */
export function validKeyPolicy(input: unknown): input is KeyPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const p = input as Partial<KeyPolicy>;
  return typeof p.host === 'boolean' && typeof p.files === 'boolean' && typeof p.native === 'boolean' &&
    typeof p.codexWorkspaceOnly === 'boolean' && (p.nativeOnly === undefined || typeof p.nativeOnly === 'boolean') &&
    (!p.nativeOnly || (p.native && p.codexWorkspaceOnly && !p.host));
}

/** 桌面和手机可首次连接旧网关。一个连接实例见过新策略后，不再接受无策略的重连。 */
export class ConnectionPolicy {
  current?: KeyPolicy;

  accept(frame: Frame, keyId: string, required = false): boolean {
    const hello = frame.kind === 'cf_hello';
    if (hello && frame.keyId !== keyId) return false;
    if (hello && !this.current && !required && frame.policy === undefined) return true;
    if (!validKeyPolicy(frame.policy)) return false;
    this.current = frame.policy;
    return true;
  }
}

export const POLICY_MISMATCH = '网关没有返回匹配的 Key 身份和权限策略，已断开。请核对网关版本。';

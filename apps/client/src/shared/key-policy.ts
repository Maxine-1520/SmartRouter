import { validArtifactPolicy } from './artifacts';
import type { Frame, KeyPolicy, SendOptions } from './types';

/** 只接受完整策略，不能把缺失或类型不明的限制当成“允许”。 */
export function validKeyPolicy(input: unknown): input is KeyPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const p = input as Partial<KeyPolicy>;
  return [p.projectSkills, p.personalSkills, p.publicSkills].every(v => v === undefined || typeof v === 'boolean') &&
    (!(p.personalSkills || p.publicSkills) || (p.nativeOnly === true && !p.restrictReads)) &&
    (!p.restrictReads || !p.projectSkills) &&
    typeof p.host === 'boolean' && typeof p.files === 'boolean' && typeof p.native === 'boolean' &&
    typeof p.codexWorkspaceOnly === 'boolean' && (p.nativeOnly === undefined || typeof p.nativeOnly === 'boolean') &&
    (p.nativeFullAccess === undefined || typeof p.nativeFullAccess === 'boolean') &&
    (!p.nativeFullAccess || (p.native && !p.codexWorkspaceOnly && !p.restrictReads)) &&
    (!p.nativeOnly || (p.native && (p.codexWorkspaceOnly || !!p.nativeFullAccess) && !p.host)) &&
    (p.restrictReads === undefined || typeof p.restrictReads === 'boolean') &&
    (!p.restrictReads || !!p.nativeOnly) && validArtifactPolicy(p as KeyPolicy);
}

export function canUseNativeFull(policy: KeyPolicy | undefined) {
  return validKeyPolicy(policy) && policy.nativeFullAccess === true;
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

/** 权限或执行位置变化时，旧消息必须经用户重新确认。纯文件预览开关不改变执行方式。 */
export function executionChanged(previous: KeyPolicy | undefined, next: KeyPolicy | undefined): boolean {
  if (!previous || !next) return false;
  return !!previous.publicSkills !== !!next.publicSkills || !!previous.personalSkills !== !!next.personalSkills ||
    !!previous.projectSkills !== !!next.projectSkills || previous.host !== next.host || previous.native !== next.native ||
    previous.codexWorkspaceOnly !== next.codexWorkspaceOnly ||
    !!previous.nativeFullAccess !== !!next.nativeFullAccess ||
    !!previous.nativeOnly !== !!next.nativeOnly || !!previous.restrictReads !== !!next.restrictReads;
}

/** 权限选择仅在本次连接中有效。断线时无法确认的全权限发送不能在重连后自动补发。 */
export function interruptedOnReconnect(frame: Frame, revision?: number): Frame | undefined {
  const requested = (frame.options as SendOptions | undefined)?.contextRevision;
  if (requested !== undefined && requested !== revision) {
    return { ...interruptedSend(frame), error: '上下文策略已变化，未自动重发。请核对历史和设置后重新发送。' };
  }
  if (frame.followUp) return { ...interruptedSend(frame), error: '后续消息送达状态未知，未自动重发。请先核对历史。' };
  if ((frame.options as Frame | undefined)?.nativeFullAccess !== true) return;
  return { ...interruptedSend(frame), error: '断线前的原生完全放行消息未自动重发。请先核对历史和运行状态。' };
}

export function interruptedSend(frame: Frame): Frame {
  return { kind: 'protocol_error', code: 'ACCESS_CHANGED', sessionId: frame.sessionId, clientMessageId: frame.clientMessageId,
    error: '执行权限已变化，未自动重发。请核对历史和当前授权后再决定是否发送。' };
}

export function fallbackOptions(value: unknown): SendOptions {
  const { model, effort, permissionMode, folderRevision, contextRevision, modelContextWindow, modelAutoCompactTokenLimit } = (value ?? {}) as SendOptions;
  return { model, effort, permissionMode, folderRevision, contextRevision, modelContextWindow, modelAutoCompactTokenLimit };
}

export const POLICY_MISMATCH = '网关没有返回匹配的 Key 身份和权限策略，已断开。请核对网关版本。';

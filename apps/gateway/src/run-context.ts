import {
  effectiveContext, resolveContext, type ContextEngine, type EffectiveContext,
} from '../../../packages/core/src/context-policy.js';
import { UpstreamError } from './cloudcli.js';
import type { GatewayState } from './state.js';

type Frame = Record<string, unknown>;

export interface RunContext {
  engine: ContextEngine;
  model: string;
  modelContextWindow?: number;
  modelAutoCompactTokenLimit?: number;
  contextRevision: number;
  contextManaged: boolean;
}

export class ContextViolation extends UpstreamError {
  constructor(message: string, readonly effective?: EffectiveContext) {
    super(400, message, 'INVALID_OPTIONS');
  }
}

export function modelName(engine: ContextEngine, value: unknown) {
  if (value === undefined || value === '') return undefined;
  // 兼容 Claude 的长窗口模型标识。模型必须与传给引擎的值相同，不能检查 A 后退回默认 B。
  const allowed = engine === 'claude' ? /^[a-z0-9._/-]{1,150}(?:\[1m\])?$/i : /^[a-z0-9._/-]{1,150}$/i;
  if (typeof value !== 'string' || !allowed.test(value)) throw new ContextViolation('模型标识无效，请重新选择模型');
  return value;
}

export function effectiveFor(state: GatewayState, keyId: string, engine: ContextEngine, model: unknown, knownLimit?: number) {
  return effectiveContext(state.contextPolicy, keyId, engine, modelName(engine, model), knownLimit);
}

/** 每次都从原始请求解析。策略注入的默认值不能在复核时被当成用户主动覆盖。 */
export function resolveRunContext(
  state: GatewayState, keyId: string, engine: ContextEngine, options: unknown, knownLimit?: number,
): RunContext {
  if (options != null && (typeof options !== 'object' || Array.isArray(options))) throw new ContextViolation('发送选项须为对象');
  const raw = (options ?? {}) as Frame;
  const model = modelName(engine, raw.model);
  const effective = effectiveFor(state, keyId, engine, model, knownLimit);
  try {
    const values = resolveContext(effective, {
      modelContextWindow: raw.modelContextWindow,
      modelAutoCompactTokenLimit: raw.modelAutoCompactTokenLimit,
      contextRevision: raw.contextRevision,
    });
    return { engine, model: model ?? '', contextRevision: effective.revision, contextManaged: effective.managed, ...values };
  } catch (error) {
    const range = effective.maxWindow ? '（窗口上限 ' + effective.maxWindow + '）' : '';
    throw new ContextViolation((error as Error).message + range, effective);
  }
}

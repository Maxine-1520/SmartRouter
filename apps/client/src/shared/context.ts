import { effectiveContext, emptyContextPolicy, resolveContext } from '../../../../packages/core/src/context-policy';
import type { ContextEngine, EffectiveContext } from './types';
import { hasCodexContext, type CodexContextOptions } from './codex-controls';

export const preferenceKey = (origin: string | undefined, key: string, engine: ContextEngine, model: string) =>
  'smartrouter.context.v2.' + JSON.stringify([origin, key, engine, model]);

export function legacyContext(engine: ContextEngine, model: string, nativeControls: boolean): EffectiveContext {
  const effective = effectiveContext(emptyContextPolicy(), '', engine, model);
  const allowed = engine === 'native' && nativeControls;
  return { ...effective, canWindow: allowed, canCompact: allowed, compactSupported: allowed, windowSupported: allowed };
}

/** 防止把上一个模型、旧版本或不完整的成功响应用于下一轮。 */
export function checkEffective(e: EffectiveContext, engine: ContextEngine, model: string, revision: number) {
  const validFlag = (x: unknown) => typeof x === 'boolean';
  const validNumber = (x: unknown) => x === undefined || typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
  if (!e || e.engine !== engine || e.model !== model || e.revision !== revision ||
      ![e.canWindow, e.canCompact, e.managed, e.windowSupported, e.compactSupported].every(validFlag) ||
      ![e.maxWindow, e.modelLimit, e.defaultWindow, e.defaultCompact].every(validNumber) ||
      (engine === 'codex' && (e.windowSupported !== e.compactSupported || (!e.managed && (e.canWindow || e.canCompact)))) ||
      (engine === 'claude' && (e.windowSupported || (!e.managed && e.canCompact))) ||
      (e.canWindow && (!e.windowSupported || !['native', 'codex'].includes(engine))) ||
      (e.canCompact && (!e.compactSupported || !['native', 'codex', 'agy', 'claude'].includes(engine))) ||
      ![e.reason, e.windowSource, e.compactSource].every(x => x === undefined || typeof x === 'string')) {
    throw Error('上下文策略与当前模型或版本不符，请刷新后重试');
  }
  return e;
}

export function contextError(e: EffectiveContext, value: CodexContextOptions) {
  try { resolveContext(e, value); }
  catch (err) { return (err as Error).message; }
}

/** 只保留当前授权下合法的覆盖。降低窗口后失效的阈值不应顺带删掉仍可用的窗口。 */
export function cleanOverrides(e: EffectiveContext, raw: string | null) {
  const empty: CodexContextOptions = {};
  if (raw === null) return { value: empty, changed: false };
  try {
    const { modelContextWindow, modelAutoCompactTokenLimit } = JSON.parse(raw);
    const original = { modelContextWindow, modelAutoCompactTokenLimit };
    if (hasCodexContext(original) && !contextError(e, original)) return { value: original, changed: false };
    for (const v of [{ modelContextWindow }, { modelAutoCompactTokenLimit }]) {
      if (hasCodexContext(v) && !contextError(e, v)) return { value: v, changed: true };
    }
  } catch { /* 损坏的偏好不能影响默认设置 */ }
  return { value: empty, changed: true };
}

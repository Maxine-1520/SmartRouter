export { effectiveContext, validateContextPolicy } from '../../../../packages/core/src/context-policy';
export type { ContextEngine, ContextPolicy, ContextRule, EffectiveContext } from '../../../../packages/core/src/context-policy';

export const CONTEXT_MIN_VERSION = '0.52.0';

export function supportsContext(version?: string) {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  const actual = version.split('.').map(Number);
  const required = CONTEXT_MIN_VERSION.split('.').map(Number);
  if (!actual.every(Number.isSafeInteger)) return false;
  for (let i = 0; i < required.length; i++) {
    if (actual[i] !== required[i]) return actual[i]! > required[i]!;
  }
  return true;
}

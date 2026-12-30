export { effectiveContext, validateContextPolicy } from '../../../../packages/core/src/context-policy';
export type { CloudContextSupport, ContextEngine, ContextPolicy, ContextRule, EffectiveContext } from '../../../../packages/core/src/context-policy';

export const CONTEXT_MIN_VERSION = '0.52.0';

export function supportsContext(version?: string) {
  return gatewayAtLeast(version, CONTEXT_MIN_VERSION);
}

export function gatewayAtLeast(version: string | undefined, minimum: string) {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  const actual = version.split('.').map(Number);
  const required = minimum.split('.').map(Number);
  if (!actual.every(Number.isSafeInteger)) return false;
  for (let i = 0; i < required.length; i++) {
    if (actual[i] !== required[i]) return actual[i]! > required[i]!;
  }
  return true;
}

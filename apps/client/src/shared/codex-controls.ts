import { codexContextError, type CodexContextOptions } from '../../../../packages/core/src/codexContext';
import type { ModelOption } from './types';

export { codexContextError, hasCodexContext, type CodexContextOptions } from '../../../../packages/core/src/codexContext';

export const contextKey = (key: string, model: string) => 'smartrouter.context.v1.' + JSON.stringify([key, model]);

export function readContext(model: string, raw: string | null): CodexContextOptions {
  try {
    const { modelContextWindow, modelAutoCompactTokenLimit } = JSON.parse(raw ?? '{}');
    const value = { modelContextWindow, modelAutoCompactTokenLimit };
    return codexContextError({ model, ...value }) ? {} : value;
  } catch { return {}; }
}

export function reasoningLevels(model: ModelOption | undefined, native: boolean) {
  const values = [...new Set(model?.effort?.values?.map(e => e.value).filter(Boolean))];
  const levels = values.filter(v => v !== 'persistent');
  const fallback = model?.effort?.default;
  return { levels, fallback: fallback && levels.includes(fallback) ? fallback : undefined,
    canPersist: native && values.includes('persistent') };
}

export function parseTokens(text: string) {
  const input = text.trim();
  return !input ? undefined : /^\d+$/.test(input) ? Number(input) : NaN;
}

import { codexContextError, hasCodexContext, type CodexContextOptions } from '../../../../../../packages/core/src/codexContext';
import type { SendOptions } from '@shared/types';

export type ModelLimit = CodexContextOptions & { model:string };
export interface UsageSample { used: number; limit: number }
export type ContextTarget = { model?:string; sample?:UsageSample };

const validNumber = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/;
function parse(value: string) {
  const text = value.normalize('NFKC').trim();
  if (!text) return undefined;
  return validNumber.test(text) ? Number(text.replaceAll(',', '')) : NaN;
}

export function parseContext(model: string, window: string, limit: string) {
  const entry = { model, modelContextWindow:parse(window), modelAutoCompactTokenLimit:parse(limit) };
  return { entry, error:codexContextError(entry) };
}

// Only a preview in Settings. Never store these numbers or apply them to
// the usage meter. An actual model may reserve a different fraction.
export function previewWindow(size?: number) {
  if (!size || !Number.isSafeInteger(size) || size < 1) return;
  return {
    estimated: Number(BigInt(size) * 95n / 100n),
    maxThreshold: Number(BigInt(size) * 90n / 100n),
  };
}

export function readContextEntries(raw: string | null) {
  const saved = new Map<string,ModelLimit>();
  try {
    const list: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(list)) return saved;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const { model, modelContextWindow, modelAutoCompactTokenLimit } = item;
      const entry: ModelLimit = { model, modelContextWindow, modelAutoCompactTokenLimit };
      if (hasCodexContext(entry) && !codexContextError(entry)) saved.set(model,entry);
    }
  } catch { /* The default is determined by the server. */ }
  return saved;
}

export function changeContext(saved: ReadonlyMap<string,ModelLimit>, entry: ModelLimit) {
  const next = new Map(saved);
  const error = codexContextError(entry);
  if (error) throw new Error(error);
  if (hasCodexContext(entry)) next.set(entry.model,entry);
  else next.delete(entry.model);
  return next;
}

// A first-message handoff or a restored draft can still contain a previous request's values.
// Rebuild the payload for this exact model and key, then snapshot it for queues and schedules.
export function withContext<T extends Pick<SendOptions,'model'>>(prefs: T, entry?: ModelLimit): T & CodexContextOptions {
  const options: T & CodexContextOptions = { ...prefs };
  delete options.modelContextWindow;
  delete options.modelAutoCompactTokenLimit;
  if (entry && entry.model === prefs.model && !codexContextError(entry)) {
    if (entry.modelContextWindow !== undefined) options.modelContextWindow = entry.modelContextWindow;
    if (entry.modelAutoCompactTokenLimit !== undefined) options.modelAutoCompactTokenLimit = entry.modelAutoCompactTokenLimit;
  }
  return options;
}

export function usageDetails(used: number, limit: number) {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit < 1) return;
  const tokens = Math.max(0, Math.round(used));
  const size = Math.round(limit);
  const ratio = Math.min(1, tokens / size);
  return { tokens, size, ratio, percent:Math.round(ratio * 100), remaining:Math.max(0, size - tokens) };
}

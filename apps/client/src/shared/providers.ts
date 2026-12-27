import type { Project, QuotaView, UsageSummary, ModelOption } from './types';

/** Never interpret a legacy gateway's default provider or its top-level stats as Codex. */
export function codexProjects(projects: Project[]): Project[] {
  return projects.map((p) => ({
    ...p,
    ...(p.standalone ? { displayName:'独立对话' } : {}),
    sessions: (p.sessions ?? []).filter((s) => s.provider === 'codex'),
    ...(p.sessionMeta ? { sessionMeta: { ...p.sessionMeta, nextOffset: p.sessionMeta.nextOffset ?? p.sessions?.length ?? 0 } } : {}),
  }));
}

export function normalizeUsage(data: unknown): UsageSummary {
  const raw = data as { codex?: UsageSummary } | undefined;
  if (!raw?.codex?.totals || !raw.codex.today) throw new Error('此网关还没有提供 Codex 用量，请更新网关。');
  return raw.codex;
}

export function normalizeQuota(data: unknown): QuotaView {
  const raw = data as { codex?: QuotaView } | undefined;
  return raw?.codex ?? { state: 'unavailable', at: Date.now(), reason: '尚未获取 Codex 额度' };
}

/** Honor the server default for new installs without mutating its model catalogue. */
export function codexModels(data?: { OPTIONS?: ModelOption[]; DEFAULT?: string | { value?: string } }): ModelOption[] {
  const choices = Array.isArray(data?.OPTIONS) ? data.OPTIONS.filter((v) => v && typeof v.value === 'string' && v.value) : [];
  const value = typeof data?.DEFAULT === 'object' ? data.DEFAULT?.value : data?.DEFAULT;
  const i = choices.findIndex((v) => v.value === value);
  return i > 0 ? [choices[i]!, ...choices.slice(0,i), ...choices.slice(i+1)] : choices;
}

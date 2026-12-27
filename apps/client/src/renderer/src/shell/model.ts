import type { Project, SessionSummary } from '@shared/types';

export const standaloneDraft: Project = {
  projectId: '@standalone', displayName: '无项目', path: '', serverOnly: true, standalone: true,
};

export function resolveSelection(projects: Project[], requested: string | undefined, previous: string, standalone: boolean) {
  const lookup = (id: string | undefined) => id === standaloneDraft.projectId && standalone
    ? standaloneDraft : projects.find((p) => p.projectId === id);
  const selected = lookup(previous);
  return lookup(requested) ?? (selected?.standalone && standalone ? standaloneDraft : selected) ??
    projects.find((p) => !p.standalone) ?? (standalone ? standaloneDraft : undefined);
}

export type SideChat = { parent: string; draftId:string; projectId: string; id?: string; seed?: { id: string; text: string } };

export type Page = 'chat' | 'skills' | 'scheduled' | 'library' | 'activity' | 'archive';
export type Location = { page: Page; projectId?: string; sessionId?: string };
export type RouteHistory = { entries: Location[]; at: number };
export type RouteAction =
  | { type: 'open'; to: Location; replace?: boolean }
  | { type: 'step'; delta: number }
  | { type: 'forget'; projectId?: string; sessionId?: string };

export function navigate(state: RouteHistory, action: RouteAction): RouteHistory {
  const { entries, at } = state;
  if (action.type === 'step') {
    return { entries, at: Math.max(0, Math.min(entries.length - 1, at + action.delta)) };
  }
  if (action.type === 'forget') {
    const remove = (l: Location) =>
      Boolean((action.sessionId && l.sessionId === action.sessionId) || (action.projectId && l.projectId === action.projectId));
    const kept = entries.filter((l) => !remove(l));
    if (!kept.length) return { entries: [{ page: 'chat' }], at: 0 };
    return { entries: kept, at: Math.max(0, entries.slice(0, at + 1).filter((l) => !remove(l)).length - 1) };
  }
  const here = entries[at]!;
  const { to } = action;
  if (here.page === to.page && here.projectId === to.projectId && here.sessionId === to.sessionId) return state;
  const next = [...entries.slice(0, at + (action.replace ? 0 : 1)), to].slice(-80);
  return { entries: next, at: next.length - 1 };
}

// A CloudCLI placeholder can be present even when 'summary' contains a rename.
function explicitTitle(s: SessionSummary) {
  return [s.title, s.summary].map((value) => value?.trim()).find((value) =>
    value && !/^(?:untitled(?: session| chat| conversation)?|new (?:session|chat|conversation)|新对话|未命名(?:会话|对话)?)$/i.test(value));
}

const cleanTitle = (value: string) => value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/gu, ' ').trim();
export const sessionTitle = (s: SessionSummary) =>
  Array.from(cleanTitle(explicitTitle(s) ?? '')).slice(0, 150).join('') || '新对话';

/** Derive a short hint only from a confirmed first prompt. Never write it back to the server or disk. */
export function promptTitle(text: string) {
  const line = text.slice(0, 2048).split(/\r?\n/)
    .map((part) => part.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*]\s+)/, '').trim())
    .find((part) => part && !/^(?:[\x60~]{3}|<[^>]+>|【计划模式】|请查看附件。[ \t]*$)/.test(part));
  if (!line) return '';
  const words = cleanTitle(line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(?:sk-[a-zA-Z0-9_-]{12,}|Bearer\s+\S+|(?:api[_ -]?key|password|token|密钥|密码)\s*[:=：]\s*\S+)/gi, '•••'));
  const letters = Array.from(words);
  return letters.length > 48 ? letters.slice(0, 47).join('').trimEnd() + '…' : words;
}

export function withThreadTitles(projects: Project[], titles: ReadonlyMap<string,string>) {
  if (!titles.size) return projects;
  return projects.map((p) => {
    if (!p.sessions?.some((s) => titles.has(s.id) && !explicitTitle(s))) return p;
    return { ...p, sessions:p.sessions.map((s) => {
      const fallback = titles.get(s.id);
      return fallback && !explicitTitle(s) ? { ...s, title:fallback } : s;
    }) };
  });
}

export type Thread = { project: Project; session: SessionSummary };

export function recentThreads(projects: Project[]): Thread[] {
  const clock = (s: SessionSummary) => Date.parse(s.lastActivity ?? '') || 0;
  return projects.flatMap((project) => (project.sessions ?? []).map((session) => ({ project, session })))
    .sort((a, b) => clock(b.session) - clock(a.session));
}

export function relativeTime(iso?: string | null, now = Date.now()): string {
  const date = Date.parse(iso ?? '');
  if (!Number.isFinite(date)) return '';
  const minutes = Math.max(0, Math.trunc((now - date) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + '分';
  if (minutes < 1440) return Math.trunc(minutes / 60) + '小时';
  if (minutes < 10080) return Math.trunc(minutes / 1440) + '天';
  return new Date(date).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

export function addPage(project: Project, page: { sessions: SessionSummary[]; hasMore?: boolean; total?: number; nextOffset?: number }) {
  const loaded = project.sessions ?? [];
  const seen = new Set(loaded.map((s) => s.id));
  const offset = project.sessionMeta?.nextOffset ?? loaded.length;
  const nextOffset = page.nextOffset ?? offset + page.sessions.length;
  const more = page.sessions.filter((s) => {
    if (seen.has(s.id) || s.provider !== 'codex') return false;
    seen.add(s.id);
    return true;
  });
  return {
    ...project, sessions: [...loaded, ...more],
    sessionMeta: { nextOffset, total: page.total ?? project.sessionMeta?.total ?? nextOffset, hasMore: Boolean(page.hasMore && nextOffset > offset) },
  };
}

/** Keep older pages while a new conversation moves to the front. Drop archived IDs explicitly. */
export function mergeRefresh(current: Project[], fresh: Project[]): Project[] {
  return fresh.map((p) => {
    const old = current.find((q) => q.projectId === p.projectId);
    if (!old || !p.sessionMeta?.hasMore || !old.sessionMeta) return p;
    const seen = new Set(p.sessions?.map((s) => s.id));
    const previous = old.sessions ?? [];
    const overlap = previous.findIndex((s) => seen.has(s.id));
    if (overlap < 0) return p;
    let start = previous.length;
    while (start > 0 && !seen.has(previous[start - 1]!.id)) start--;
    const tail = previous.slice(start);
    if (!tail.length) return p;
    const nextOffset = Math.max(p.sessionMeta.nextOffset ?? 0, (old.sessionMeta.nextOffset ?? previous.length) + p.sessionMeta.total - old.sessionMeta.total);
    return { ...p, sessions: [...(p.sessions ?? []), ...tail], sessionMeta: { ...p.sessionMeta, nextOffset, hasMore: nextOffset < p.sessionMeta.total } };
  });
}

export function toggle(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter((s) => s !== id) : [id, ...ids].slice(0, 500);
}

export function loadLocal<T>(key: string, initial: T): T {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(initial)) return (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : initial) as T;
    return value != null && typeof value === typeof initial ? value as T : initial;
  } catch { return initial; }
}

export function saveLocal(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Session preferences still work in memory. */ }
}

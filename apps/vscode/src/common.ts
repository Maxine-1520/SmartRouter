import type { Project, SessionSummary } from '../../client/src/shared/types';

export interface PublicProject {
  projectId: string;
  name: string;
  sessions: SessionSummary[];
  offset: number;
  hasMore: boolean;
  pinned?: boolean;
  projectOrder?: number;
  pinRevision?: number;
}

export interface FileEntry { name: string; directory: boolean }
export type Inspection = { type: 'directory'; entries: FileEntry[]; truncated: boolean } | { type: 'file'; content: string };

export function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(value)) throw new Error('无效的网关标识。');
  return value;
}

export function projectView(raw: Project): PublicProject {
  const sessions = raw.sessions ?? [];
  const list = sessions.filter((s) => s.provider === 'codex').map((s) => ({
    id: id(s.id), title: s.title, summary: s.summary, provider: 'codex', engine: s.engine,
  }));
  return { projectId: id(raw.projectId), name: raw.displayName,
    ...(typeof raw.pinned === 'boolean' && { pinned: raw.pinned, projectOrder: raw.projectOrder, pinRevision: raw.pinRevision }),
    sessions: list, offset: sessions.length, hasMore: !!raw.sessionMeta?.hasMore };
}

export function pathFor(projectId: string, path: string) {
  if (path && (path.length > 1600 || path.split('/').some((p) => !p || /^[.]|[\\:\x00-\x1f]/.test(p)))) throw new Error('文件路径不受支持。');
  return '/v1/projects/' + id(projectId) + '/files?path=' + encodeURIComponent(path);
}

export function quoteSelection(name: string, start: number, end: number, selection: string) {
  const file = name.split(/[\\/]/).pop() ?? '';
  if (!selection.trim() || selection.length > 24000) throw new Error('请先选取不超过 24,000 个字符的内容。');
  if (!file || /^(?:\.env|id_rsa|id_ed25519|credentials|secrets?)\b|\.(key|pem|p12|pfx|jks)$/i.test(file)) {
    throw new Error('请勿分享密钥、凭据或环境变量文件。');
  }
  const delimiter = '`'.repeat(Math.max(3, ...Array.from(selection.matchAll(/`+/g), ([s]) => s.length + 1)));
  return '选区 · ' + file.replace(/[\r\n]/g, ' ') + ' · L' + start + '–' + end + '\n' + delimiter + '\n' + selection + '\n' + delimiter;
}

export function safeLabel(value: unknown) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ').slice(0, 160);
}

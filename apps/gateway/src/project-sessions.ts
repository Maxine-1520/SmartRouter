import { UpstreamError, type CloudCli } from './cloudcli.js';
import type { NativeHistory } from './native-history.js';
import type { CloudProject } from './ownership.js';

type Item = { id: string; lastActivity?: string | null };
type Summary = { sessions: Item[]; total: number };
type Snapshot = { threads: number; size: number; read: Promise<Summary> };
const byActivity = (a: Item, b: Item) =>
  (Date.parse(String(b.lastActivity ?? '')) || 0) - (Date.parse(String(a.lastActivity ?? '')) || 0);

/** 原生线程也可能被 CloudCLI 的目录扫描收录。只保留应用 ID，绝不从原生 ID 提供第二个入口。 */
export class ProjectSessions {
  // 与 Ownership 的项目快照同寿命。只缓存列表需要的摘要和总数，不保留历史、用户绑定或提示词。
  private readonly previews = new WeakMap<CloudProject, Snapshot>();

  constructor(private readonly cloud: CloudCli, private readonly native: Pick<NativeHistory, 'isThread' | 'threadCount'>) {}

  private fetch(p: CloudProject, limit: number, offset: number) {
    return this.cloud.request<Partial<Summary> & {hasMore?: boolean}>('GET',
      `/api/projects/${p.projectId}/sessions?limit=${limit}&offset=${offset}`);
  }

  private async collect(p: CloudProject, threads: number, size: number): Promise<Summary> {
    // 原始分页每次最多 200 项。即使重复项出现在后面几页，也须准确计算总数。
    const sessions: Item[] = [];
    let from = 0, total = 0, hidden = 0;
    do {
      const result = await this.fetch(p, 200, from);
      const rows = result.sessions ?? [];
      total = result.total ?? (from + rows.length);
      for (const row of rows) {
        if (this.native.isThread(row.id)) hidden++;
        else if (sessions.length < size) sessions.push(row);
      }
      from += rows.length;
      if (!rows.length || (hidden >= threads && sessions.length >= size)) break;
    } while (from < total);
    return { sessions, total: Math.max(0, total - hidden) };
  }

  private snapshot(p: CloudProject, size: number) {
    const threads = this.native.threadCount();
    const cached = this.previews.get(p);
    if (cached && cached.threads === threads && cached.size >= size) return cached.read;
    const read = this.collect(p, threads, size);
    if (size <= 200) {
      const current = { threads, size, read };
      this.previews.set(p, current);
      void read.catch(() => { if (this.previews.get(p) === current) this.previews.delete(p); });
    }
    return read;
  }

  /** 采集首屏或多页摘要期间也可能登记新线程。旧快照不能把已收录的原生入口交还客户端。 */
  private async stable<T>(read: () => Promise<T>) {
    for (let i = 0; i < 3; i++) {
      const threads = this.native.threadCount();
      const value = await read();
      if (threads === this.native.threadCount()) return value;
    }
    throw new UpstreamError(503, '会话列表正在更新，请稍后重试', 'SESSIONS_CHANGED');
  }

  preview(p: CloudProject, local: Item[]) {
    return this.stable(() => this.readPreview(p, local));
  }

  private async readPreview(p: CloudProject, local: Item[]): Promise<CloudProject> {
    const original = Array.isArray(p.sessions) ? p.sessions as Item[] : [];
    const shown = original.filter(s => !this.native.isThread(s.id));
    const threads = this.native.threadCount();
    if (!local.length && !threads && original.length === shown.length) return p;
    const size = Math.max(20, original.length);
    const count = p.sessionMeta?.total ?? original.length;
    const page = threads && count > original.length
      ? await this.snapshot(p, size)
      : { sessions: shown, total: Math.max(0, count - (original.length - shown.length)) };
    const total = page.total + local.length;
    const sessions = [...page.sessions, ...local].sort(byActivity).slice(0, size);
    return { ...p, sessions, sessionMeta: { total, hasMore: total > sessions.length } };
  }

  page(p: CloudProject, local: Item[], offset: number, limit: number) {
    return this.stable(() => this.readPage(p, local, offset, limit));
  }

  private async readPage(p: CloudProject, local: Item[], offset: number, limit: number) {
    if (!local.length && !this.native.threadCount()) return this.fetch(p, limit, offset);
    const end = offset + limit;
    const page = await this.snapshot(p, Math.max(20, end));
    const total = page.total + local.length;
    const sessions = [...page.sessions, ...local].sort(byActivity).slice(offset, end);
    return { sessions, total, hasMore: end < total };
  }
}

import { UpstreamError, type CloudCli } from './cloudcli.js';
import type { NativeHistory } from './native-history.js';
import type { CloudProject } from './ownership.js';

type Item = { id: string; lastActivity?: string | null };
type Summary = { sessions: Item[]; total: number };
const STRIDE = 64;
type Index = { head: Item[]; hidden: number[]; anchors: string[]; stride: number; total: number };
type Snapshot = { threads: number; read: Promise<Index | undefined> };
const byActivity = (a: Item, b: Item) =>
  (Date.parse(String(b.lastActivity ?? '')) || 0) - (Date.parse(String(a.lastActivity ?? '')) || 0);

/** 原生线程也可能被 CloudCLI 的目录扫描收录。只保留应用 ID，绝不从原生 ID 提供第二个入口。 */
export class ProjectSessions {
  // 与 Ownership 的项目快照同寿命。只缓存列表需要的摘要和总数，不保留历史、用户绑定或提示词。
  private readonly previews = new WeakMap<CloudProject, Snapshot>();

  private readonly counts = new WeakMap<CloudProject, { threads: number; hidden: number }>();

  constructor(private readonly cloud: CloudCli, private readonly native: Pick<NativeHistory, 'isThread' | 'threadCount'> &
    Partial<Pick<NativeHistory, 'threadIds'>>) {}

  private fetch(p: CloudProject, limit: number, offset: number) {
    return this.cloud.request<Partial<Summary> & {hasMore?: boolean}>('GET',
      `/api/projects/${p.projectId}/sessions?limit=${limit}&offset=${offset}`);
  }

  /** 同一批项目共享线程归属查询。只有查询次数少于逐项目翻页时才做，无法核对则照常过滤。 */
  async prepare(projects: CloudProject[]) {
    const threads = this.native.threadCount();
    if (!threads || threads > 12 || !this.native.threadIds) return;
    const targets = projects.filter(p => (p.sessionMeta?.total ?? 0) > (p.sessions?.length ?? 0) &&
      this.counts.get(p)?.threads !== threads);
    const pages = targets.reduce((n,p) => n + Math.ceil(p.sessionMeta!.total / 200), 0);
    if (threads >= pages) return;
    const ids = [...this.native.threadIds()];
    if (ids.length !== threads || !ids.every(id => /^[\w-]{8,80}$/.test(id))) return;
    const totals = new Map<string, number>();
    try {
      for (let i = 0; i < ids.length; i += 4) {
        await Promise.all(ids.slice(i,i+4).map(async id => {
          const row = await this.cloud.data<{ sessionId?: string; isArchived?: boolean;
            project?: { projectId?: string; path?: string } }>('GET', '/api/providers/sessions/' + id);
          // 详情也能通过 provider 内部 ID 查询，必须校验返回的是同一条应用记录。
          if (row.sessionId !== id || typeof row.isArchived !== 'boolean') throw Error('unknown session');
          if (row.isArchived) return;
          const project = row.project;
          if (!project?.path || !project.projectId ||
              targets.some(p => (p.projectId === project.projectId) !== (p.path === project.path))) throw Error('unknown project');
          totals.set(project.projectId, (totals.get(project.projectId) ?? 0) + 1);
        }));
      }
    } catch { return; }
    if (threads !== this.native.threadCount()) return;
    for (const p of targets) {
      const hidden = totals.get(p.projectId) ?? 0;
      if (hidden < (p.sessions ?? []).filter(s => this.native.isThread((s as Item).id)).length ||
          hidden > p.sessionMeta!.total) return;
    }
    for (const p of targets) this.counts.set(p, { threads, hidden: totals.get(p.projectId) ?? 0 });
  }

  private count(p: CloudProject) {
    const threads = this.native.threadCount();
    if (!threads) return 0;
    const cached = this.counts.get(p);
    return cached?.threads === threads ? cached.hidden : undefined;
  }

  /** 只缓存首屏、隐藏行号和稀疏定位 ID。相邻页重读一行，拒绝拼接不同排序下的结果。 */
  private async collect(p: CloudProject, threads: number): Promise<Index | undefined> {
    const head: Item[] = [], hidden: number[] = [], anchors: string[] = [];
    let from = 0, total = 0, stride = STRIDE;
    let previous: string | undefined;
    do {
      const overlap = from > 0 && stride > 1 ? 1 : 0;
      const result = await this.fetch(p, 200, from - overlap);
      const rows = result.sessions ?? [];
      if (!from) {
        total = result.total ?? rows.length;
        // 定位间隔不能大于上游实际的分页上限，否则深页请求可能读不到目标行。
        stride = Math.max(1, Math.min(STRIDE, rows.length));
      } else {
        if (result.total !== undefined && result.total !== total) return;
        // 单行上限无法在同一页重叠。先取新行，再核对上一行，保证每轮向前推进。
        const boundary = overlap ? result : await this.fetch(p, 1, from - 1);
        if (boundary.sessions?.[0]?.id !== previous ||
            (boundary.total !== undefined && boundary.total !== total)) return;
      }
      const next = from + rows.length - overlap;
      if (next > total || (next <= from && from < total)) return;
      for (let i = overlap; i < rows.length; i++) {
        const row = rows[i]!;
        if (threads && from % stride === 0) anchors.push(row.id);
        if (this.native.isThread(row.id)) hidden.push(from);
        else if (head.length < 200) head.push(row);
        from++;
      }
      previous = rows.at(-1)?.id;
    } while (threads && from < total);
    return { head, hidden, anchors, stride, total: total - hidden.length };
  }

  private snapshot(p: CloudProject) {
    const threads = this.native.threadCount();
    const cached = this.previews.get(p);
    if (cached && cached.threads === threads) return cached.read;
    const read = this.collect(p, threads);
    const current = { threads, read };
    this.previews.set(p, current);
    void read.catch(() => { if (this.previews.get(p) === current) this.previews.delete(p); });
    return read;
  }

  /** 合并 N 条本地会话后，上游可见行只需 [offset-N, offset+limit)。用隐藏行号换算首尾原始偏移。 */
  private async slice(p: CloudProject, index: Index, start: number, end: number) {
    end = Math.min(end, index.total);
    if (start >= end) return [];
    if (end <= index.head.length) return index.head.slice(start, end);
    const raw = (visible: number) => {
      let low = 0, high = index.hidden.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (index.hidden[middle]! - middle <= visible) low = middle + 1;
        else high = middle;
      }
      return visible + low;
    };
    const sessions: Item[] = [];
    const last = raw(end - 1);
    while (sessions.length < end - start) {
      // 每次从下一条可见记录开始。大段连续重复行可直接跳过，无需逐条 GET。
      const visible = start + sessions.length;
      const from = raw(visible);
      const anchor = index.anchors.length ? Math.floor(from / index.stride) * index.stride : from;
      let skipped = from - visible;
      while (skipped > 0 && index.hidden[skipped-1]! >= anchor) skipped--;
      const result = await this.fetch(p, Math.min(200, last - anchor + 1), anchor);
      const rows = result.sessions ?? [];
      if (rows.length <= from - anchor || (result.total != null && result.total !== index.total + index.hidden.length)) return;
      // 同一总数下，旧别名也可能移动到窗口另一侧。核对窗口前的定位行和隐藏位置，失配时重建快照。
      if (index.anchors.length && rows[0]?.id !== index.anchors[anchor / index.stride]) return;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const hidden = this.native.isThread(row.id);
        if (hidden !== (index.hidden[skipped] === anchor + i)) return;
        if (hidden) skipped++;
        else if (anchor + i >= from) sessions.push(row);
      }
    }
    return sessions;
  }

  /** 采集首屏或多页摘要期间也可能登记新线程。旧快照不能把已收录的原生入口交还客户端。 */
  private async stable<T>(read: () => Promise<T | undefined>) {
    for (let i = 0; i < 3; i++) {
      const threads = this.native.threadCount();
      const value = await read();
      if (value !== undefined && threads === this.native.threadCount()) return value;
    }
    throw new UpstreamError(503, '会话列表正在更新，请稍后重试', 'SESSIONS_CHANGED');
  }

  preview(p: CloudProject, local: Item[]) {
    return this.stable(() => this.readPreview(p, local));
  }

  private async readPreview(p: CloudProject, local: Item[]): Promise<CloudProject | undefined> {
    const original = Array.isArray(p.sessions) ? p.sessions as Item[] : [];
    const shown = original.filter(s => !this.native.isThread(s.id));
    const count = p.sessionMeta?.total ?? original.length;
    const current = this.previews.get(p);
    const hasIndex = current && current.threads === this.native.threadCount();
    const hidden = hasIndex ? undefined : count <= original.length ? original.length - shown.length : this.count(p);
    if (!local.length && hidden === 0 && original.length === shown.length) return p;
    const size = Math.max(20, original.length);
    if (hidden !== undefined && shown.length >= Math.min(size, count - hidden)) {
      const total = Math.max(0,count - hidden) + local.length;
      return { ...p, sessions: [...shown, ...local].sort(byActivity).slice(0,size),
        sessionMeta:{total,hasMore:total > size} };
    }
    const page = await this.readPage(p,local,0,size);
    if (!page?.sessions || page.total === undefined) return;
    return { ...p, sessions: page.sessions, sessionMeta: { total:page.total, hasMore:page.total > page.sessions.length } };
  }

  page(p: CloudProject, local: Item[], offset: number, limit: number) {
    return this.stable(() => this.readPage(p, local, offset, limit));
  }

  private async readPage(p: CloudProject, local: Item[], offset: number, limit: number) {
    // 即使总数不变，归档恢复也能在请求窗口前插入别名。深页先更新此前「零别名」的推断。
    if (offset > 0 && this.counts.has(p) && this.count(p) === 0) {
      this.counts.delete(p);
      await this.prepare([p]);
    }
    if (!local.length && this.count(p) === 0) {
      const result = await this.fetch(p, limit, offset);
      if ((!this.counts.has(p) || p.sessionMeta?.total === result.total) &&
          !(result.sessions ?? []).some(s => this.native.isThread(s.id))) return result;
      this.counts.delete(p);
    }
    const index = this.counts.has(p) && this.count(p) === 0 && p.sessionMeta
      ? { head: (p.sessions ?? []) as Item[], hidden: [], anchors: [], stride: STRIDE, total: p.sessionMeta.total }
      : await this.snapshot(p);
    const start = Math.max(0, offset - local.length), end = offset + limit;
    const rows = index && await this.slice(p, index, start, end);
    if (!index || !rows) {
      this.previews.delete(p);
      this.counts.delete(p);
      return;
    }
    const total = index.total + local.length;
    const sessions = [...rows, ...local].sort(byActivity).slice(offset - start, end - start);
    return { sessions, total, hasMore: end < total };
  }
}

/** 每个网关、Key 和权限范围独立。持久化的只有未读标识，权限请求由订阅恢复。 */
export type AlertRow = { sessionId: string; projectId: string; pending: boolean; unread: boolean };

export class Inbox {
  private rows: AlertRow[] = [];
  private listeners = new Set<() => void>();
  constructor(private key?: string) {
    try {
      const saved: unknown = key && JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(saved)) for (const row of saved.slice(0,200)) {
        if (typeof row?.sessionId === 'string' && typeof row.projectId === 'string') {
          this.rows.push({ sessionId: row.sessionId, projectId: row.projectId, pending: false, unread: true });
        }
      }
    } catch { /* 隐私浏览模式下仍可用内存 */ }
  }
  snapshot = () => this.rows;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private publish(rows: AlertRow[]) {
    this.rows = rows;
    if (this.key) try {
      localStorage.setItem(this.key, JSON.stringify(rows.filter(x => x.unread).slice(0,200)
        .map(({sessionId,projectId}) => ({sessionId,projectId}))));
    } catch { /* 存储受限 */ }
    this.listeners.forEach(f => f());
  }
  update(sessionId: string, projectId: string, change: Partial<Pick<AlertRow,'pending'|'unread'>>) {
    const old = this.rows.find(x => x.sessionId === sessionId);
    const next = { sessionId, projectId: projectId || old?.projectId || '', pending: old?.pending ?? false, unread: old?.unread ?? false, ...change };
    if (!!old?.pending === next.pending && !!old?.unread === next.unread && (!old || old.projectId === next.projectId)) return;
    const rows = this.rows.filter(x => x !== old);
    if (next.pending || next.unread) rows.unshift(next);
    this.publish(rows);
  }
  remove(matches: (item: AlertRow) => boolean) {
    const rows = this.rows.filter(x => !matches(x));
    if (rows.length !== this.rows.length) this.publish(rows);
  }
}

import type { ArchivedSession, Project, SessionSummary } from '../shared/types';
import type { GatewayClient } from './gateway';

interface Page {
  sessions: SessionSummary[];
  hasMore?: boolean;
  total?: number;
  nextOffset?: number;
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w-]{1,512}$/.test(id);
}

/**
 * Older gateways can serve several engines through the same Key. Keep the
 * decision next to the connection, never trusting a renderer-supplied provider.
 * A session's provider is immutable. Unlabelled old entries are not Codex.
 */
export class CodexSessions {
  private readonly allowed = new Map<string, boolean>();
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly watching = new Set<string>();

  constructor(private readonly client: Pick<GatewayClient, 'http' | 'watch' | 'unwatch'>) {}

  private remember(id: string, value: boolean): boolean {
    if (!validId(id)) return false;
    if (this.allowed.size >= 20_000) this.allowed.delete(this.allowed.keys().next().value!);
    this.allowed.set(id, value);
    return value;
  }

  projects(list: Project[]) {
    for (const p of list) this.record(p.sessions ?? []);
  }

  archived(list: ArchivedSession[]) {
    return list.filter((s) => this.remember(s.sessionId, s.provider === 'codex'));
  }

  private record(list: SessionSummary[]): SessionSummary[] {
    return list.filter((s) => this.remember(s.id, s.provider === 'codex'));
  }

  async page(projectId: string, offset = 0): Promise<Page> {
    if (!validId(projectId)) throw new Error('项目标识无效');
    let cursor = Math.max(0, Math.trunc(Number(offset)) || 0);
    // Keep the gateway cursor separate from the filtered number of rows.
    // Skip entirely hidden pages, but bound each user gesture on old servers.
    for (let i = 0; ; i++) {
      const page = await this.client.http<Page>('GET', `/v1/projects/${encodeURIComponent(projectId)}/sessions?limit=50&offset=${cursor}`);
      const next = page.nextOffset ?? cursor + page.sessions.length;
      const hasMore = next > cursor && (page.hasMore ?? next < (page.total ?? 0));
      const sessions = this.record(page.sessions);
      if (sessions.length || !hasMore || i >= 9) {
        return { sessions, hasMore, nextOffset: next };
      }
      cursor = next;
    }
  }

  async create(projectId: string, initialMessage?: string) {
    if (!validId(projectId)) throw new Error('项目标识无效');
    const session = await this.client.http<{ sessionId: string; provider?: string }>('POST', '/v1/sessions', {
      projectId,
      provider: 'codex',
      ...(typeof initialMessage === 'string' && initialMessage.trim() ? { initialMessage: Array.from(initialMessage.trim()).slice(0, 45).join('') } : {}),
    });
    if (!validId(session.sessionId) || (session.provider !== undefined && session.provider !== 'codex')) {
      throw new Error('网关未创建 Codex 对话，请更新网关并检查授权');
    }
    if (!session.provider) await this.require(session.sessionId);
    else this.remember(session.sessionId, true);
    return { sessionId: session.sessionId };
  }

  created(id: string) {
    if (!this.remember(id, true)) throw new Error('对话标识无效');
  }

  known(id: string) {
    return this.allowed.get(id);
  }

  async isCodex(id: string): Promise<boolean> {
    if (!validId(id)) return false;
    const known = this.known(id);
    if (known !== undefined) return known;
    const pending = this.pending.get(id);
    if (pending) return pending;
    const promise = this.client.http<{ provider?: string }>('GET', `/v1/sessions/${encodeURIComponent(id)}`)
      .then((s) => this.remember(id, s.provider === 'codex'))
      .finally(() => this.pending.delete(id));
    this.pending.set(id, promise);
    return promise;
  }

  async require(id: string) {
    if (!(await this.isCodex(id))) throw new Error('仅支持 Codex 对话');
  }

  watch(id: string) {
    if (!validId(id)) return;
    this.watching.add(id);
    if (this.known(id)) return this.client.watch(id);
    void this.isCodex(id).then((ok) => {
      if (ok && this.watching.has(id)) this.client.watch(id);
    }).catch(() => { /* history will report a failed request */ });
  }

  unwatch(id: string) {
    this.watching.delete(id);
    if (this.known(id)) this.client.unwatch(id);
  }

  async filter<T extends { sessionId: string }>(items: T[]): Promise<T[]> {
    let cursor = 0;
    const keep = new Set<string>();
    const worker = async () => {
      while (cursor < items.length) {
        const { sessionId } = items[cursor++]!;
        if (await this.isCodex(sessionId).catch(() => false)) keep.add(sessionId);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
    return items.filter((item) => keep.has(item.sessionId));
  }
}

import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { atomicWrite } from './state.js';
import { JsonlHistory } from './jsonl-history.js';
import type { NativeFrame } from './codex-channel.js';

export interface NativeSession {
  id: string;
  projectPath: string;
  keyId: string;
  threadId?: string;
  title?: string;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  context?: { used: number; total: number };
  access?: 'readOnly' | 'workspaceWrite' | 'dangerFullAccess';
  approval?: 'never' | 'on-request';
}

/** 原生会话的应用 ID 在本地生成。外部只能凭应用 ID 操作，不能指定 Codex 线程 ID。 */
export class NativeHistory {
  private readonly index: string;
  private readonly pages = new JsonlHistory();
  private readonly dir: string;
  private readonly sessions: Record<string, NativeSession>;
  // CloudCLI 会扫描同一 HOME 下的原生 rollout，并以内部线程 ID 生成另一条记录。
  // 归档后也必须保留这个标识，防止另一条入口重新公开已归档的历史。
  private readonly threads = new Set<string>();
  private readonly projectsWithThreads = new Map<string, number>();

  constructor(stateDir: string, private readonly historyIndex = true) {
    this.dir = join(stateDir, 'native-codex');
    this.index = join(this.dir, 'sessions.json');
    this.sessions = existsSync(this.index) ? JSON.parse(readFileSync(this.index, 'utf8')) : {};
    for (const session of Object.values(this.sessions)) this.rememberThread(session);
  }

  private rememberThread(s: NativeSession) {
    if (!s.threadId || this.threads.has(s.threadId)) return;
    this.threads.add(s.threadId);
    this.projectsWithThreads.set(s.projectPath, this.threadCount(s.projectPath) + 1);
  }

  isThread(id: string) { return this.threads.has(id); }
  threadCount(path: string) { return this.projectsWithThreads.get(path) ?? 0; }

  get(id: string): NativeSession | undefined {
    return /^cx-[0-9a-f-]{36}$/.test(id) ? this.sessions[id] : undefined;
  }

  has(id: string) { return !!this.get(id); }

  private path(id: string) { return join(this.dir, id + '.jsonl'); }

  save(s: NativeSession) {
    this.rememberThread(s);
    s.updatedAt = Date.now();
    atomicWrite(this.index, JSON.stringify(this.sessions));
  }

  create(keyId: string, projectPath: string, fork?: { source: NativeSession; threadId: string }): NativeSession {
    const id = 'cx-' + randomUUID();
    const session: NativeSession = { id, keyId, projectPath, createdAt: Date.now(), updatedAt: Date.now() };
    if (fork) {
      session.threadId = fork.threadId;
      session.title = ('分支 · ' + (fork.source.title || 'Codex')).slice(0, 200);
      if (existsSync(this.path(fork.source.id))) copyFileSync(this.path(fork.source.id), this.path(id));
    }
    this.sessions[id] = session;
    try { this.save(session); } catch (err) { delete this.sessions[id]; throw err; }
    return session;
  }

  list(projectPath: string, keyId: string) {
    return Object.values(this.sessions)
      .filter((s) => s.projectPath === projectPath && s.keyId === keyId && !s.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => ({ id: s.id, provider: 'codex' as const, engine: 'native', summary: s.title ?? '原生 Codex', lastActivity: new Date(s.updatedAt).toISOString() }));
  }

  details(s: NativeSession) {
    return {
      sessionId: s.id, provider: 'codex', engine: 'native', project: { path: s.projectPath },
      summary: s.title ?? '', lastActivity: new Date(s.updatedAt).toISOString(), access: s.access, approval: s.approval,
    };
  }

  /** 只保存最终用户可见的条目，不落盘中间增量、审批请求和原始 RPC。 */
  record(s: NativeSession, frame: NativeFrame) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const entry = { ...frame, provider: 'codex', timestamp: frame.timestamp ?? new Date().toISOString() };
    appendFileSync(this.path(s.id), JSON.stringify(entry) + '\n', { mode: 0o600 });
  }

  private async *read(s: NativeSession) {
    const path = this.path(s.id);
    if (!existsSync(path)) return;
    const file = createReadStream(path, { encoding: 'utf8' });
    try {
      for await (const line of createInterface({ input: file, crlfDelay: Infinity })) {
        try {
          const frame = JSON.parse(line) as NativeFrame;
          yield { ...frame, sessionId: s.id } as NativeFrame;
        } catch { /* 忽略异常中断留下的最后一行 */ }
      }
    } finally { file.destroy(); }
  }

  async history(s: NativeSession, limit: number, offset: number) {
    const page = this.historyIndex && await this.pages.page(this.path(s.id), limit, offset);
    if (page) {
      // 分支的文件复制自源会话，响应必须使用分支 ID。
      const messages = page.messages.map((frame) => ({ ...frame, sessionId: s.id }) as NativeFrame);
      return { ...page, messages, tokenUsage: s.context };
    }

    // 关闭索引或文件读取中发生变化时，保留旧的两次顺序读取。
    let total = 0;
    for await (const _ of this.read(s)) total++;
    const end = Math.max(0, total - offset);
    const start = Math.max(0, end - limit);
    const messages: NativeFrame[] = [];
    let i = 0;
    for await (const frame of this.read(s)) {
      if (i >= end) break;
      if (i++ >= start) messages.push(frame);
    }
    return { messages, total, hasMore: start > 0, tokenUsage: s.context };
  }

  async search(keyId: string, projects: Set<string>, query: string) {
    const hits: Array<{ projectPath: string; sessionId: string; snippet: string }> = [];
    const q = query.toLowerCase();
    for (const s of Object.values(this.sessions)) {
      if (s.archived || s.keyId !== keyId || !projects.has(s.projectPath)) continue;
      for await (const row of this.read(s)) {
        if (row.kind !== 'text' || typeof row.content !== 'string') continue;
        const where = row.content.toLowerCase().indexOf(q);
        if (where < 0) continue;
        hits.push({ projectPath: s.projectPath, sessionId: s.id, snippet: row.content.slice(Math.max(0, where - 40), where + 120) });
        break;
      }
      if (hits.length >= 100) break;
    }
    return hits;
  }
}

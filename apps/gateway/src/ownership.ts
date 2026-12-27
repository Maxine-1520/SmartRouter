import { existsSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { UpstreamError, type CloudCli } from './cloudcli.js';
import type { GatewayState, KeyRecord } from './state.js';

interface SessionSummary {
  id: string;
  provider: 'codex';
  summary?: string;
  lastActivity?: string;
  messageCount?: number;
}

interface SessionPage {
  sessions?: unknown[];
  sessionMeta?: { hasMore: boolean; total: number };
  hasMore?: boolean;
  total?: number;
}

const validSessionId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{8,80}$/.test(value);
function codexSummary(value: unknown): value is SessionSummary {
  const row = value as Partial<SessionSummary> | null;
  return row?.provider === 'codex' && validSessionId(row.id);
}

/** 旧数据里同一项目可有不同服务的记录。必须先按明确的 provider 过滤，再计算分页。 */
function visibleSessions(rows: unknown[]) {
  return rows.filter(codexSummary);
}

export interface CloudProject {
  projectId: string;
  path: string;
  displayName: string;
  isStarred?: boolean;
  sessions?: unknown[];
  sessionMeta?: { hasMore: boolean; total: number };
}

export class NotFound extends UpstreamError {
  constructor(what: string) {
    super(404, `${what}不存在或不属于此 Key`, 'NOT_FOUND');
  }
}

/** 项目名只允许作为单级目录名。 */
export function validProjectName(name: unknown): string {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value || value.length > 64 || value === '.' || value === '..' || /[\/\\\0\r\n]/.test(value)) {
    throw new UpstreamError(400, '项目名须为 1–64 个字符，不能包含斜杠或换行', 'INVALID_NAME');
  }
  return value;
}

/**
 * 回答"这个项目/会话属于哪把 Key"。归属以项目路径为准：
 * 会话属于其所在项目的 Key，因此在 CloudCLI 网页端对同一项目新开的会话，客户端同样能看到并续聊。
 */
export class Ownership {
  private projectsCache: { at: number; list: CloudProject[] } | undefined;
  /** CloudCLI 会话一经创建，所属项目与 provider 均不会改变。只缓存已验证的 Codex 会话。 */
  private readonly sessionPaths = new Map<string, string>();
  private readonly pages = new WeakMap<CloudProject, Promise<SessionSummary[]>>();

  constructor(
    private readonly cloud: CloudCli,
    private readonly state: GatewayState,
    private readonly workRoot: string,
  ) {}

  async allProjects(maxAgeMs = 3_000): Promise<CloudProject[]> {
    if (this.projectsCache && Date.now() - this.projectsCache.at < maxAgeMs) return this.projectsCache.list;
    const list = await this.cloud.request<CloudProject[]>('GET', '/api/projects?sessionsLimit=20');
    this.projectsCache = { at: Date.now(), list: Array.isArray(list) ? list : [] };
    return this.projectsCache.list;
  }

  invalidate() {
    this.projectsCache = undefined;
  }

  /** 这把 Key 的项目，新建的在前（Key 按划归顺序记录项目路径：客户端新建即划归，管理端划过来的按划入时间算）。 */
  async ownedProjects(key: KeyRecord): Promise<CloudProject[]> {
    const projects = await this.allProjects();
    const current = this.state.byDigest(key.digest);
    if (current?.id !== key.id) return [];
    const order = new Map(current.projects.map((path, i) => [path, i]));
    return projects.filter((p) => order.has(p.path)).sort((a, b) => order.get(b.path)! - order.get(a.path)!);
  }

  async project(key: KeyRecord, projectId: string): Promise<CloudProject> {
    if (!/^[\w-]{1,512}$/.test(projectId)) throw new NotFound('项目');
    const found = (await this.ownedProjects(key)).find((p) => p.projectId === projectId);
    if (found) return found;
    // 缓存可能过期，强制刷新一次再判定。
    this.invalidate();
    const retry = (await this.ownedProjects(key)).find((p) => p.projectId === projectId);
    if (!retry) throw new NotFound('项目');
    return retry;
  }

  async createProject(key: KeyRecord, rawName: unknown, mode?: 'serverOnly' | 'standalone'): Promise<CloudProject> {
    const name = validProjectName(rawName);
    const dir = this.newProjectDir(key, name);
    mkdirSync(dirname(dir), { recursive: true, mode: 0o755 });
    // 最后一层独占创建，任何已存在的目录都不能被新聊天复用。
    mkdirSync(dir, { mode: 0o755 });
    const result = await this.cloud.request<{ project?: CloudProject }>('POST', '/api/projects/create-project', { path: dir, customName: name });
    this.invalidate();
    const project = result.project ?? (await this.allProjects(0)).find((p) => p.path === dir);
    if (project?.path !== dir || !/^[\w-]{1,512}$/.test(project.projectId)) throw new UpstreamError(502, 'CloudCLI 没有返回有效项目', 'INVALID_PROJECT');
    if (!this.state.byDigest(key.digest)) throw new NotFound('项目');
    this.state.assignProject(key.id, dir, mode);
    return project;
  }

  /** 分页偏移量只计算 Codex 会话。缓存依附 3 秒项目快照，避免翻页时跨服务混排、漏项或重复。 */
  async page(project: CloudProject, offset: number, limit: number) {
    let pending = this.pages.get(project);
    if (!pending) {
      pending = this.loadSummaries(project);
      this.pages.set(project, pending);
      pending.catch(() => this.pages.delete(project));
    }
    const all = await pending;
    const sessions = all.slice(offset, offset + limit);
    const sessionMeta = { hasMore: offset + sessions.length < all.length, total: all.length };
    return { projectId: project.projectId, sessions, sessionMeta, ...sessionMeta };
  }

  private async loadSummaries(project: CloudProject) {
    const rows = new Map<string, SessionSummary>();
    let page: SessionPage = project;
    let offset = 0;
    for (;;) {
      const items = Array.isArray(page.sessions) ? page.sessions : [];
      for (const item of visibleSessions(items)) rows.set(item.id, item);
      offset += items.length;
      const total = page.sessionMeta?.total ?? page.total;
      const more = page.sessionMeta?.hasMore ?? page.hasMore ?? (total !== undefined && total > offset);
      if (!more || !items.length || (total !== undefined && offset >= total)) break;
      if (offset > 1_000_000) throw new UpstreamError(502, 'CloudCLI 分页异常', 'INVALID_PAGE');
      // CloudCLI 最大页长 200。排除已归档或其他服务的会话时也必须递增原始偏移。
      page = await this.cloud.request<SessionPage>('GET', `/api/projects/${encodeURIComponent(project.projectId)}/sessions?limit=200&offset=${offset}`);
    }
    return [...rows.values()];
  }

  async archivedProjects(key: KeyRecord): Promise<CloudProject[]> {
    const { projects: rows } = await this.cloud.data<{ projects: CloudProject[] }>('GET', '/api/projects/archived');
    const owned = new Set(this.state.byId(key.id).projects);
    return rows.filter((project) => owned.has(project.path)).map((project) => {
      const sessions = visibleSessions(project.sessions ?? []);
      return { ...project, sessions, sessionMeta: { total: sessions.length, hasMore: false } };
    });
  }

  /** 目录前缀便于识别，随机后缀避免同名、中文或已归档项目复用工作目录。 */
  private newProjectDir(key: KeyRecord, name: string): string {
    const slug = name
      .normalize('NFKD')
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/, '');
    for (;;) {
      const dir = resolve(join(this.workRoot, key.id, `${slug || 'p'}-${randomBytes(3).toString('hex')}`));
      if (!existsSync(dir) && !this.state.ownerOfProject(dir) && !this.state.isStandalone(dir)) return dir;
    }
  }

  /** 不接受内部 thread id 作为应用会话 id，也不把缺少 provider 的旧记录推断成 Codex。 */
  async sessionPath(sessionId: string): Promise<string | null> {
    if (!validSessionId(sessionId)) return null;
    const cached = this.sessionPaths.get(sessionId);
    if (cached) return cached;
    try {
      const details = await this.cloud.data<{ sessionId: string; provider?: string; project?: { path?: string } | null }>('GET', `/api/providers/sessions/${sessionId}`);
      const path = details?.project?.path;
      if (details?.sessionId !== sessionId || details.provider !== 'codex' || !path) return null;
      this.rememberSession(sessionId, path);
      return path;
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    }
  }

  knownPath(sessionId: string) {
    return this.sessionPaths.get(sessionId);
  }

  rememberSession(sessionId: string, projectPath: string) {
    if (!validSessionId(sessionId)) throw new UpstreamError(502, 'CloudCLI 未返回有效的会话 ID', 'INVALID_SESSION');
    if (this.sessionPaths.size >= 10_000) this.sessionPaths.clear();
    this.sessionPaths.set(sessionId, projectPath);
  }

  async ownsSession(key: KeyRecord, sessionId: string): Promise<boolean> {
    const path = await this.sessionPath(sessionId);
    const current = this.state.byDigest(key.digest);
    return path !== null && current?.id === key.id && current.projects.includes(path);
  }

  async assertSession(key: KeyRecord, sessionId: string): Promise<void> {
    if (!(await this.ownsSession(key, sessionId))) throw new NotFound('会话');
  }
}

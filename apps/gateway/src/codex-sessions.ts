import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { UpstreamError, type CloudCli } from './cloudcli.js';
import { codexLauncher, withCodexAppServer, type CodexCall } from './codex-rpc.js';
import { NotFound, type Ownership } from './ownership.js';
import { providerDenied, type GatewayState, type KeyRecord } from './state.js';

interface Context {
  cloud: CloudCli;
  ownership: Ownership;
  state: GatewayState;
  config: { codexBin?: string | false; codexHome?: string };
  busy(sessionId: string): boolean;
}

const STATUSES = ['active', 'paused', 'blocked', 'budgetLimited', 'usageLimited', 'complete'];
const natural = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** 只读，不 resume，不启动 turn。只返回界面需要的字段，绝不返回原始会话记录。 */
export async function readGoal(call: CodexCall, threadId: string, project: string) {
  const info = await call('thread/read', { threadId, includeTurns: false }) as { thread?: { id?: unknown; cwd?: unknown } };
  const thread = info?.thread;
  if (thread?.id !== threadId || typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd) || resolve(thread.cwd) !== resolve(project)) {
    throw new NotFound('Codex 对话');
  }
  const result = await call('thread/goal/get', { threadId }) as { goal?: Record<string, unknown> | null };
  const g = result?.goal;
  if (g === null) return null;
  if (!g || g.threadId !== threadId || typeof g.objective !== 'string' ||
      typeof g.status !== 'string' || !STATUSES.includes(g.status) ||
      !natural(g.tokensUsed) || !natural(g.timeUsedSeconds) || !(g.tokenBudget === null || natural(g.tokenBudget))) {
    throw new Error('Codex 目标响应格式异常');
  }
  return { objective: g.objective, status: g.status, tokensUsed: g.tokensUsed, tokenBudget: g.tokenBudget, timeUsedSeconds: g.timeUsedSeconds };
}

/** 两个窄接口。客户端只能传应用会话 ID，不能指定线程、项目路径、命令或 RPC 参数。 */
export class CodexSessions {
  private readonly pending = new Map<string, 'goal' | 'fork'>();

  constructor(private readonly ctx: Context) {}

  isForking(id: string) {
    return this.pending.get(id) === 'fork';
  }

  async run(key: KeyRecord, id: string, action: 'goal' | 'fork') {
    const { ownership, state } = this.ctx;
    await ownership.assertSession(key, id);
    const project = await ownership.sessionPath(id);
    if (!project || await ownership.sessionProvider(id) !== 'codex') throw new NotFound('Codex 对话');
    const verify = () => {
      const current = state.byDigest(key.digest);
      if (!current || !current.projects.includes(project)) throw new NotFound('会话');
      const denied = providerDenied(current, 'codex');
      if (denied) throw new UpstreamError(403, denied, 'PROVIDER_DENIED');
    };
    verify();
    // 两种操作都会临时启动 app-server，避免小内存 VPS 因刷新或双击而并发启动过多进程。
    if (this.pending.has(id) || this.pending.size >= 2) throw new UpstreamError(429, 'Codex 会话操作正在进行，请稍后重试', 'CODEX_BUSY');
    this.pending.set(id, action);
    try {
      const result = action === 'goal' ? await this.goal(id, project) : await this.fork(id, project, verify);
      verify();
      return result;
    } finally {
      this.pending.delete(id);
    }
  }

  private async goal(id: string, project: string) {
    const { cloud, config } = this.ctx;
    const launcher = codexLauncher(config.codexBin);
    if (!launcher) throw new UpstreamError(501, '网关找不到 Codex 程序，无法读取目标', 'CODEX_UNAVAILABLE');
    const home = config.codexHome ?? join(homedir(), '.codex');
    try {
      const { sessionId: threadId } = await cloud.data<{ sessionId: string }>('GET', `/api/providers/sessions/${id}/provider-id`);
      if (typeof threadId !== 'string' || !threadId) throw new Error('Missing thread id');
      const goal = await withCodexAppServer(launcher, home, config.codexHome !== undefined,
        (call) => readGoal(call, threadId, project), 12_000);
      return { ready: true, goal };
    } catch (err) {
      if (err instanceof NotFound) throw err;
      if (err instanceof UpstreamError && err.code === 'PROVIDER_SESSION_ID_NOT_AVAILABLE') return { ready: false, goal: null };
      throw new UpstreamError(502, '无法读取 Codex 目标，请确认对话已保存且 Codex 支持 Goal', 'CODEX_GOAL_FAILED');
    }
  }

  private async fork(id: string, project: string, verify: () => void) {
    const { cloud, ownership, busy } = this.ctx;
    const running = await cloud.data<{ sessions: Array<{ sessionId: string }> }>('GET', '/api/providers/sessions/running');
    if (!Array.isArray(running?.sessions) || running.sessions.some((s) => s.sessionId === id) || busy(id)) {
      throw new UpstreamError(409, '请等当前对话和排队任务结束后再分叉', 'SESSION_BUSY');
    }
    verify();
    // 让 CloudCLI 同时创建原生线程和应用会话，绝不直接复制文件或改写 CloudCLI 数据库。
    let result: { sessionId: string; provider: string; projectPath: string };
    try {
      result = await cloud.data('POST', `/api/providers/sessions/${id}/fork`, {});
    } catch (err) {
      if (err instanceof UpstreamError && err.code === 'FORK_SOURCE_NOT_READY') {
        throw new UpstreamError(409, '这个对话还没有可复制的记录', err.code);
      }
      if (err instanceof UpstreamError && (err.status === 404 || err.code === 'FORK_NOT_SUPPORTED')) {
        throw new UpstreamError(501, '当前 CloudCLI 不支持 Codex 分叉或原对话已不存在', 'FORK_UNAVAILABLE');
      }
      throw new UpstreamError(502, '分叉结果未确认，请刷新对话列表后再决定是否重试', 'FORK_UNCONFIRMED');
    }
    const next = result?.sessionId;
    if (typeof next !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(next) || next === id ||
        result.provider !== 'codex' || result.projectPath !== project) {
      throw new UpstreamError(502, '未能核对新对话的归属，请刷新列表', 'FORK_MISMATCH');
    }
    ownership.rememberSession(next, project, 'codex');
    ownership.invalidate();
    return { sessionId: next };
  }
}

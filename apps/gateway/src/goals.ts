import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { CodexRpcError, codexLauncher, withCodexAppServer } from './codex-rpc.js';
import { UpstreamError, type CloudCli } from './cloudcli.js';
import { NotFound, type Ownership } from './ownership.js';
import { providerDenied, type GatewayState, type KeyRecord } from './state.js';

const statuses = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);
type Goal = {
  objective: string;
  status: string;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
};
type Change = { objective?: string; status?: 'active' | 'paused'; tokenBudget?: number | null };
type Json = Record<string, unknown>;

export function goalChange(raw: unknown, creating: boolean): Change {
  const fields = creating ? ['objective', 'tokenBudget'] : ['objective', 'status', 'tokenBudget'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(field => !fields.includes(field))) {
    throw new UpstreamError(400, '目标参数无效', 'INVALID_GOAL');
  }
  const { objective, status, tokenBudget } = raw as Json;
  const change: Change = {};
  if (creating || objective !== undefined) {
    if (typeof objective !== 'string' || !objective.trim() || [...objective.trim()].length > 4000) {
      throw new UpstreamError(400, '目标须为 1–4000 个字符', 'INVALID_GOAL');
    }
    change.objective = objective.trim();
  }
  if (status !== undefined) {
    if (status !== 'active' && status !== 'paused') throw new UpstreamError(400, '目标只可设为进行中或已暂停', 'INVALID_GOAL');
    change.status = status;
  }
  if (tokenBudget !== undefined) {
    if (tokenBudget !== null && (typeof tokenBudget !== 'number' || !Number.isSafeInteger(tokenBudget) || tokenBudget < 1)) {
      throw new UpstreamError(400, '目标的 token 预算须为正安全整数', 'INVALID_GOAL');
    }
    change.tokenBudget = tokenBudget;
  }
  if (!Object.keys(change).length) throw new UpstreamError(400, '请填写要更改的目标参数', 'INVALID_GOAL');
  return change;
}

function asGoal(reply: unknown, threadId: string): Goal | null {
  const goal = (reply as { goal?: Goal & { threadId: string } })?.goal;
  if (goal === null) return null;
  if (!goal || goal.threadId !== threadId || typeof goal.objective !== 'string' || !statuses.has(goal.status) ||
      ![goal.tokensUsed, goal.timeUsedSeconds, goal.createdAt, goal.updatedAt].every(n => Number.isSafeInteger(n) && n >= 0) ||
      (goal.tokenBudget !== null && (!Number.isSafeInteger(goal.tokenBudget) || goal.tokenBudget < 1))) {
    throw new UpstreamError(502, 'Codex 返回了无效的目标信息', 'INVALID_GOAL_RESPONSE');
  }
  const { objective, status, tokenBudget, tokensUsed, timeUsedSeconds, createdAt, updatedAt } = goal;
  return { objective, status, tokenBudget, tokensUsed, timeUsedSeconds, createdAt, updatedAt };
}

/** 不接收客户端指定的 threadId，不启动 turn，也不持有跨会话的 App Server。 */
export class CodexGoals {
  private readonly writes = new Set<string>();
  constructor(
    private readonly state: GatewayState,
    private readonly ownership: Ownership,
    private readonly cloud: CloudCli,
    private readonly busy: (sessionId: string) => boolean,
    private readonly home?: string,
    private readonly bin?: string | false,
  ) {}

  changing(sessionId: string) {
    return this.writes.has(sessionId);
  }

  async threadId(sessionId: string) {
    const record = await this.cloud.data<{ sessionId?: unknown }>('GET', '/api/providers/sessions/' + encodeURIComponent(sessionId) + '/provider-id')
      .catch((error: unknown) => {
        if (error instanceof UpstreamError && error.status === 409 && error.code === 'PROVIDER_SESSION_ID_NOT_AVAILABLE') return null;
        throw error;
      });
    if (record === null) return null;
    if (typeof record.sessionId !== 'string' || !/^[\w-]{8,80}$/.test(record.sessionId)) throw new NotFound('会话');
    return record.sessionId;
  }

  async request(key: KeyRecord, sessionId: string, method: 'GET' | 'PUT' | 'DELETE', body: unknown) {
    await this.ownership.assertSession(key, sessionId);
    const project = this.ownership.knownPath(sessionId);
    const writing = method !== 'GET';
    const change = method === 'PUT' ? goalChange(body, false) : undefined;
    const check = () => {
      const current = this.state.byDigest(key.digest);
      if (!current || current.id !== key.id || providerDenied(current)) throw new UpstreamError(403, '此 Key 无权使用 Codex', 'PROVIDER_DENIED');
      if (!project || !current.projects.includes(project)) throw new NotFound('会话');
      if (writing && this.busy(sessionId)) throw new UpstreamError(409, '请先停止当前任务或等它结束，再修改目标', 'GOAL_BUSY');
    };
    check();
    if (writing && this.changing(sessionId)) throw new UpstreamError(409, '正在保存目标，请稍后重试', 'GOAL_BUSY');
    if (writing) this.writes.add(sessionId);
    try {
      const threadId = await this.threadId(sessionId);
      check();
      if (!threadId) {
        if (method === 'PUT') throw new UpstreamError(409, '请在发送第一条消息时创建目标', 'GOAL_THREAD_REQUIRED');
        return { goal: null };
      }
      const launcher = codexLauncher(this.bin);
      if (!launcher) throw new UpstreamError(503, '此服务器尚未安装 Codex', 'GOALS_UNAVAILABLE');
      return await withCodexAppServer(launcher, this.home ?? join(homedir(), '.codex'), !!this.home, async call => {
        // thread/read 只读元数据。调用 thread/resume 可能会在 CloudCLI 之外自动启动目标。
        const { thread } = await call('thread/read', { threadId, includeTurns: false }) as { thread?: Json };
        if (!project || thread?.id !== threadId || typeof thread.cwd !== 'string' || !thread.cwd ||
            relative(project, thread.cwd) || thread.ephemeral || thread.threadSource === 'subagent') throw new NotFound('会话');
        // 编辑重发会更换底层原生线程，避免读写原先那条已被替换的记录。
        if (await this.threadId(sessionId) !== threadId) throw new UpstreamError(409, '会话已发生变化，请刷新后重试', 'GOAL_THREAD_CHANGED');
        check();
        const user = { threadId, origin: 'user' };
        if (method === 'DELETE') {
          await call('thread/goal/clear', user);
          check();
          return { goal: null };
        }
        const result = method === 'GET' ? await call('thread/goal/get', { threadId }) : await call('thread/goal/set', { ...user, ...change });
        check();
        return { goal: asGoal(result, threadId) };
      });
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      if (error instanceof CodexRpcError && /locked|in use|writer lock|busy/i.test(error.rpcMessage)) {
        throw new UpstreamError(409, 'Codex 会话正在使用中，请先停止任务再修改目标', 'GOAL_BUSY');
      }
      throw new UpstreamError(502, 'Codex 未能处理目标，请确认已启用目标功能并刷新会话后重试', 'GOALS_UNAVAILABLE');
    } finally {
      if (writing) this.writes.delete(sessionId);
    }
  }
}

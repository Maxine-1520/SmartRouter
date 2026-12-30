import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { UpstreamError, type CloudCli } from './cloudcli.js';
import { codexLauncher, withCodexAppServer, type CodexCall } from './codex-rpc.js';
import { NotFound, type Ownership } from './ownership.js';
import type { NativeCodex } from './native-codex.js';
import { managedRoot } from './project-files.js';
import { accessRequest, verifiedAccess } from './native-access.js';
import { policyOf, providerDenied, type GatewayState, type KeyRecord } from './state.js';

import type { UserEnvironment } from './user-environment.js';
import { prepareNativeSkills, skillLaunchArgs } from './skills.js';

interface Context {
  environment?(key: KeyRecord): UserEnvironment | undefined;
  cloud: CloudCli;
  ownership: Ownership;
  state: GatewayState;
  config: { codexBin?: string | false; codexHome?: string; workRoot: string };
  native: NativeCodex;
  busy(sessionId: string): boolean;
}

const STATUSES = ['active', 'paused', 'blocked', 'budgetLimited', 'usageLimited', 'complete'];
const natural = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** 只读，不 resume，不启动 turn。只返回界面需要的字段，绝不返回原始会话记录。 */
export async function readGoal(call: CodexCall, threadId: string, project: string) {
  await checkThread(call, threadId, project);
  const result = await call('thread/goal/get', { threadId }) as { goal?: Record<string, unknown> | null };
  return validatedGoal(result, threadId);
}

async function checkThread(call: CodexCall, threadId: string, project: string) {
  const info = await call('thread/read', { threadId, includeTurns: false }) as { thread?: { id?: unknown; cwd?: unknown } };
  const thread = info?.thread;
  if (thread?.id !== threadId || typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd) || resolve(thread.cwd) !== resolve(project)) {
    throw new NotFound('Codex 对话');
  }
}

function validatedGoal(result: { goal?: Record<string, unknown> | null }, threadId: string) {
  const g = result?.goal;
  if (g === null) return null;
  if (!g || g.threadId !== threadId || typeof g.objective !== 'string' ||
      typeof g.status !== 'string' || !STATUSES.includes(g.status) ||
      !natural(g.tokensUsed) || !natural(g.timeUsedSeconds) || !(g.tokenBudget === null || natural(g.tokenBudget))) {
    throw new Error('Codex 目标响应格式异常');
  }
  return { objective: g.objective, status: g.status, tokensUsed: g.tokensUsed, tokenBudget: g.tokenBudget, timeUsedSeconds: g.timeUsedSeconds };
}

export type GoalChange = { action: 'pause' | 'resume' | 'clear'; revision: string };

function snapshot(threadId: string, result: { goal?: Record<string, unknown> | null }) {
  const goal = validatedGoal(result, threadId);
  const revision = goal ? createHash('sha256').update(JSON.stringify([threadId, goal, result.goal?.createdAt, result.goal?.updatedAt])).digest('hex') : undefined;
  return { ready: true, goal, revision };
}

/** 只改已保存的兼容 Goal，不加载线程、不发消息、不代替 CloudCLI 执行任务。 */
export async function compatibleGoal(call: CodexCall, threadId: string, project: string, change?: GoalChange, beforeWrite?: () => Promise<void>) {
  await checkThread(call, threadId, project);
  const get = async () => snapshot(threadId, await call('thread/goal/get', { threadId }) as { goal?: Record<string, unknown> | null });
  if (!change) return get();
  if (!beforeWrite) throw new Error('missing authorization check');
  await beforeWrite();
  const current = await get();
  const goal = current.goal;
  if (!goal || current.revision !== change.revision) throw new UpstreamError(409, '目标已变化，请刷新后重试', 'GOAL_CHANGED');
  const { action } = change;
  if ((action === 'pause' && goal.status !== 'active') ||
      (action === 'resume' && !['active', 'paused', 'blocked'].includes(goal.status))) {
    throw new UpstreamError(409, '当前目标状态不支持该操作，请刷新', 'GOAL_STATE');
  }
  const args = { threadId, origin: 'user' };
  if (action === 'clear') {
    const reply = await call('thread/goal/clear', args) as { cleared?: boolean };
    const check = await get();
    if (!reply?.cleared || check.goal !== null) throw new Error('goal clear not confirmed');
    return check;
  }
  const status = action === 'pause' ? 'paused' : 'active';
  if (goal.status === status) return current;
  const reply = await call('thread/goal/set', { ...args, status }) as { goal?: Record<string, unknown> | null };
  const check = await get();
  for (const g of [validatedGoal(reply, threadId), check.goal]) {
    if (g?.status !== status || g.objective !== goal.objective || g.tokenBudget !== goal.tokenBudget) {
      throw new Error('goal update not confirmed');
    }
  }
  return check;
}

/** 客户端不能指定线程、项目路径、命令或 RPC 参数。 */
export class CodexSessions {
  private readonly pending = new Map<string, 'goal' | 'fork' | 'control'>();
  private readonly queries = new Map<string, { keyId: string; value: ReturnType<CodexSessions['goal']> }>();

  constructor(private readonly ctx: Context) {}

  isForking(id: string) {
    return this.pending.get(id) === 'fork';
  }

  isChanging(id: string) {
    return this.pending.get(id) === 'control';
  }

  async run(key: KeyRecord, id: string, action: 'goal' | 'fork' | GoalChange) {
    const { ownership, state } = this.ctx;
    await ownership.assertSession(key, id);
    const project = await ownership.sessionPath(id);
    if (!project || await ownership.sessionProvider(id) !== 'codex') throw new NotFound('Codex 对话');
    const verify = () => {
      const current = state.byDigest(key.digest);
      if (!current || !current.projects.includes(project)) throw new NotFound('会话');
      const owned = this.ctx.native.get(id);
      if (!owned && policyOf(current).nativeOnly) throw new NotFound('会话');
      if (owned && (owned.keyId !== key.id || !policyOf(current).native)) throw new NotFound('原生会话');
      const denied = providerDenied(current, 'codex');
      if (denied) throw new UpstreamError(403, denied, 'PROVIDER_DENIED');
    };
    verify();
    // 桌面端和插件同时读同一目标时，共用一次 RPC。每个请求分别校验归属。
    const query = this.queries.get(id);
    if (action === 'goal' && query?.keyId === key.id) {
      const result = await query.value;
      verify();
      return result;
    }
    if (typeof action === 'object' && this.ctx.native.get(id)) throw new NotFound('兼容会话');
    if (this.pending.has(id) || this.pending.size >= 2) throw new UpstreamError(429, 'Codex 会话操作正在进行，请稍后重试', 'CODEX_BUSY');
    this.pending.set(id, typeof action === 'object' ? 'control' : action);
    try {
      const start = () => {
        if (action === 'fork') return this.fork(id, project, verify);
        const value = this.goal(id, project, action === 'goal' ? undefined : action, verify);
        if (action === 'goal') this.queries.set(id, { keyId: key.id, value });
        return value;
      };
      const result = await start();
      verify();
      return result;
    } finally {
      this.queries.delete(id);
      this.pending.delete(id);
    }
  }

  private async goal(id: string, project: string, change: GoalChange | undefined, verify: () => void) {
    const { cloud, config } = this.ctx;
    const launcher = codexLauncher(config.codexBin);
    if (!launcher) throw new UpstreamError(501, '网关找不到 Codex 程序，无法读取目标', 'CODEX_UNAVAILABLE');
    const localOwner = this.ctx.native.get(id)?.keyId;
    const env = localOwner ? this.ctx.environment?.(this.ctx.state.byId(localOwner)) : undefined;
    const home = env?.codexHome ?? config.codexHome ?? join(homedir(), '.codex');
    try {
      const local = this.ctx.native.get(id);
      if (local && !local.threadId) return { ready: false, goal: null };
      const { sessionId: threadId } = local ? { sessionId: local.threadId } : await cloud.data<{ sessionId: string }>('GET', `/api/providers/sessions/${id}/provider-id`);
      if (typeof threadId !== 'string' || !threadId) throw new Error('Missing thread id');
      const beforeWrite = async () => {
        const { sessions } = await cloud.data<{ sessions: Array<{ sessionId: string }> }>('GET', '/api/providers/sessions/running');
        if (!Array.isArray(sessions) || sessions.some((s) => s.sessionId === id) || this.ctx.busy(id)) {
          throw new UpstreamError(409, '请先停止任务或等对话空闲，再操作目标', 'SESSION_BUSY');
        }
        verify();
      };
      return await withCodexAppServer(launcher, home, config.codexHome !== undefined, async (call) => {
        if (local) return { ready: true, goal: await readGoal(call, threadId, project) };
        return compatibleGoal(async (method, params) => {
          if (method === 'thread/goal/set' || method === 'thread/goal/clear') {
            verify();
            if (this.ctx.busy(id)) throw new UpstreamError(409, '会话正在运行', 'SESSION_BUSY');
          }
          return call(method, params);
        }, threadId, project, change, beforeWrite);
      }, change ? 25_000 : 12_000, !!change, env?.env);
    } catch (err) {
      if (err instanceof NotFound) throw err;
      if (change) {
        if (err instanceof UpstreamError && ['SESSION_BUSY', 'GOAL_STATE', 'GOAL_CHANGED', 'PROVIDER_DENIED'].includes(err.code)) throw err;
        throw new UpstreamError(502, '未确认 Goal 操作结果，请先刷新目标并检查 Codex 版本', 'GOAL_UNCONFIRMED');
      }
      if (err instanceof UpstreamError && err.code === 'PROVIDER_SESSION_ID_NOT_AVAILABLE') return { ready: false, goal: null };
      throw new UpstreamError(502, '无法读取 Codex 目标，请确认对话已保存且 Codex 支持 Goal', 'CODEX_GOAL_FAILED');
    }
  }

  private async fork(id: string, project: string, verify: () => void) {
    const { cloud, ownership, busy } = this.ctx;
    const { native, config } = this.ctx;
    const source = native.get(id);
    if (source) {
      if (busy(id)) throw new UpstreamError(409, '请等当前对话结束后再分叉', 'SESSION_BUSY');
      const launcher = codexLauncher(config.codexBin);
      const threadId = source.threadId;
      if (!launcher || !threadId) throw new UpstreamError(409, '尚无可复制的原生对话', 'FORK_UNAVAILABLE');
      const root = await managedRoot(config.workRoot, source.keyId, project);
      const restricted = () => !!policyOf(this.ctx.state.byId(source.keyId)).restrictReads;
      const restrictReads = restricted();
      try {
        const key = this.ctx.state.byId(source.keyId);
        const env = this.ctx.environment?.(key);
        const args = await skillLaunchArgs(launcher, key, root, env, config.codexHome);
        verify();
        const next = await withCodexAppServer(args, env?.codexHome ?? config.codexHome ?? join(homedir(), '.codex'), !!config.codexHome, async (call) => {
          const skills = await prepareNativeSkills(call, key, root, env, '');
          await checkThread(call, threadId, root);
          verify();
          if (restricted() !== restrictReads) throw new NotFound('项目');
          const request = accessRequest(root, true, true, restrictReads, false, this.ctx.config.codexBin);
          const config = { ...skills.config, ...('config' in request ? request.config : {}) };
          const result = await call('thread/fork', { ...request, ...(Object.keys(config).length && { config }), threadId, excludeTurns: true, deferGoalContinuation: true }) as { thread?: { id?: string; cwd?: string } };
          const nextId = result?.thread?.id;
          if (!nextId || nextId === threadId || result.thread?.cwd !== root || !verifiedAccess(request, result)) throw new Error('invalid fork');
          await skills.verify();
          return nextId;
        }, 16_000, true, env?.env);
        verify();
        if (restricted() !== restrictReads) throw new NotFound('项目');
        return { sessionId: native.create(source.keyId, project, { source, threadId: next }).id };
      } catch {
        throw new UpstreamError(502, '原生分叉未确认，请检查会话列表。', 'FORK_UNCONFIRMED');
      }
    }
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

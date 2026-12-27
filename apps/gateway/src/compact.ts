import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { codexContextError, hasCodexContext, type CodexContextOptions } from '../../../packages/core/src/codexContext.js';
import type { Admission } from './admission.js';
import { UpstreamError, supportsCodexContext, supportsCodexGoals, type CloudCli } from './cloudcli.js';
import { CodexRpcError, codexLauncher, withCodexAppServer } from './codex-rpc.js';
import type { CodexGoals } from './goals.js';
import { NotFound, type Ownership } from './ownership.js';
import { providerDenied, type GatewayState, type KeyRecord } from './state.js';

type Options = CodexContextOptions & { model: string };
type Identity = { threadId: string; project: string };
const unavailable = () => new UpstreamError(409, '请先更新网关、CloudCLI 和 Codex，再压缩上下文', 'COMPACT_UNAVAILABLE');
const changed = () => new UpstreamError(409, '会话已变化，刷新后再试', 'COMPACT_THREAD_CHANGED');
const busy = () => new UpstreamError(409, '请等会话空闲并处理完队列，再压缩上下文', 'COMPACT_BUSY');
const cancelled = () => new UpstreamError(409, '已取消压缩，请刷新确认最新上下文', 'COMPACT_CANCELLED');

function requestOptions(body: unknown): Options {
  const valid = new Set(['confirmed', 'model', 'modelContextWindow', 'modelAutoCompactTokenLimit']);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !valid.has(k))) {
    throw new UpstreamError(400, '压缩请求无效', 'INVALID_COMPACT');
  }
  const { confirmed, model, modelContextWindow, modelAutoCompactTokenLimit } = body as Options & { confirmed?: unknown };
  if (confirmed !== true) throw new UpstreamError(400, '请先确认使用模型压缩上下文', 'COMPACT_CONFIRMATION_REQUIRED');
  if (typeof model !== 'string' || !model || model.length > 256 || model.trim() !== model) {
    throw new UpstreamError(400, '请先选择模型', 'INVALID_MODEL');
  }
  const options = { model, modelContextWindow, modelAutoCompactTokenLimit };
  const error = codexContextError(options);
  if (error) throw new UpstreamError(400, error, 'INVALID_CONTEXT_WINDOW');
  return options;
}

// thread/compact/start acknowledges scheduling, not completion. Keep the writer
// lock until the corresponding compaction item AND turn have actually finished.
export async function compactThread(
  launcher: string[], home: string | undefined, { threadId, project }: Identity, options: Options,
  confirm: () => Promise<void>, signal: AbortSignal, timeout = 135_000, beforeStart?: () => void,
): Promise<void> {
  let listening = false;
  let turnId: string | undefined;
  let itemId: string | undefined;
  let completed = false;
  let finish!: (ok: boolean) => void;
  const result = new Promise<boolean>(resolve => { finish = resolve; });
  const onNotice = (method: string, raw: unknown) => {
    const event = raw as { threadId?: string; turnId?: string; turn?: { id: string; status: string; error?: unknown };
      item?: { type: string; id: string }; willRetry?: boolean } | undefined;
    if (!listening || event?.threadId !== threadId) return;
    const { turn, item } = event;
    if (method === 'turn/started' && turn?.id && !turnId) turnId = turn.id;
    if (!turnId) return;
    if (event.turnId === turnId && item?.type === 'contextCompaction' && item.id) {
      if (method === 'item/started') itemId = item.id;
      if (method === 'item/completed' && item.id === itemId) completed = true;
    }
    if (method === 'error' && event.turnId === turnId && !event.willRetry) finish(false);
    if (method === 'turn/completed' && turn?.id === turnId) {
      finish(completed && turn.status === 'completed' && !turn.error);
    }
  };
  await withCodexAppServer(launcher, home ?? join(homedir(), '.codex'), !!home, async call => {
    const { thread } = await call('thread/read', { threadId, includeTurns: false }) as {
      thread?: { id: string; cwd: string; ephemeral?: boolean; threadSource?: string };
    };
    if (thread?.id !== threadId || typeof thread.cwd !== 'string' || !thread.cwd ||
        relative(project, thread.cwd) || thread.ephemeral || thread.threadSource === 'subagent') throw new NotFound('会话');
    // Resuming a thread with an active goal may itself kick off work. Never
    // launch a goal here or let compaction bypass the normal admission path.
    const { goal } = await call('thread/goal/get', { threadId }) as { goal?: null | { status: string; threadId: string } };
    if (goal !== null && (goal?.threadId !== threadId || !['paused','complete','blocked','usageLimited','budgetLimited'].includes(goal.status))) {
      throw new UpstreamError(409, '请先暂停当前目标再压缩上下文', 'COMPACT_ACTIVE_GOAL');
    }
    await confirm();
    const config = {
      ...(options.modelContextWindow !== undefined && { model_context_window: options.modelContextWindow }),
      ...(options.modelAutoCompactTokenLimit !== undefined && { model_auto_compact_token_limit: options.modelAutoCompactTokenLimit }),
    };
    const resumed = await call('thread/resume', {
      threadId, excludeTurns: true, model: options.model, cwd: project, approvalPolicy: 'never', sandbox: 'read-only',
      ...(Object.keys(config).length && { config }),
    }) as { thread?: { id: string }; model?: string };
    if (resumed?.thread?.id !== threadId || (resumed.model && resumed.model !== options.model)) throw changed();
    await confirm();
    // The subprocess may still write a summary if the connection drops after
    // the request. Reattach workspace guidance on the next ordinary turn.
    beforeStart?.();
    listening = true;
    await call('thread/compact/start', { threadId });
    if (!await result) throw new UpstreamError(502, 'Codex 未能完成压缩，刷新上下文后再试', 'COMPACT_FAILED');
    await confirm();
  }, timeout, { signal, waitForClose: true, onNotice });
}

// These are read-only lookups. A stalled upstream must not hold a concurrency
// slot after the user cancels. Only the caller may proceed to start a writer.
async function preflight<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  let fail!: (e: Error) => void;
  const interrupted = new Promise<never>((_, reject) => { fail = reject; });
  const abort = () => fail(cancelled());
  if (signal.aborted) throw cancelled();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => fail(new UpstreamError(504, '无法确认当前会话状态，请稍后再试', 'COMPACT_TIMEOUT')), 20_000);
  try { return await Promise.race([read(), interrupted]); }
  finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

interface Dependencies {
  state: GatewayState;
  ownership: Ownership;
  admission: Admission;
  goals: CodexGoals;
  cloud: CloudCli;
  busy(id: string): boolean;
  home?: string;
  bin?: string | false;
}

export class CodexCompactions {
  private readonly jobs = new Map<string, { keyId: string; path: string; control: AbortController }>();
  constructor(private readonly deps: Dependencies) {}

  activeFor(key: KeyRecord) {
    return [...this.jobs].filter(([,job]) => job.keyId === key.id && key.projects.includes(job.path))
      .map(([sessionId,job]) => ({ sessionId, path: job.path }));
  }

  cancelAll(keyId?: string, path?: string) {
    for (const job of this.jobs.values()) {
      if ((!keyId || job.keyId === keyId) && (!path || job.path === path)) job.control.abort();
    }
  }

  async cancel(key: KeyRecord, sessionId: string) {
    await this.deps.ownership.assertSession(key, sessionId);
    const job = this.jobs.get(sessionId);
    if (!job || job.keyId !== key.id) return { cancelled: false };
    job.control.abort();
    return { cancelled: true };
  }

  async run(key: KeyRecord, sessionId: string, body: unknown, control: AbortController) {
    const { state, cloud, ownership, admission, goals, busy: isBusy, home, bin } = this.deps;
    const options = requestOptions(body);
    await ownership.assertSession(key, sessionId);
    const project = ownership.knownPath(sessionId);
    if (!project) throw new NotFound('会话');
    const { signal } = control;
    const check = () => {
      if (signal.aborted) throw cancelled();
      const current = state.byDigest(key.digest);
      if (!current || current.id !== key.id || providerDenied(current)) throw new UpstreamError(403, '此 Key 无权使用 Codex', 'PROVIDER_DENIED');
      if (!current.projects.includes(project)) throw new NotFound('会话');
      if (goals.changing(sessionId)) throw busy();
    };
    check();
    if (isBusy(sessionId) || admission.isQueued(sessionId)) throw busy();
    const release = admission.reserveExclusive(key.id, sessionId, () => control.abort());
    if (!release) throw new UpstreamError(429, 'Codex 并发名额已满，请稍后再压缩', 'COMPACT_LIMIT');
    this.jobs.set(sessionId, { keyId: key.id, path: project, control });
    try {
      const launcher = codexLauncher(bin);
      if (!launcher) throw unavailable();
      const { threadId, running, scheduled, status } = await preflight(signal, async () => {
        const [threadId, running, scheduled, status] = await Promise.all([
          goals.threadId(sessionId),
          cloud.data<{ sessions: { sessionId: string }[] }>('GET', '/api/providers/sessions/running'),
          cloud.data<{ sessionId: string; status: string; scheduledFor: string }[]>('GET', '/api/scheduled-messages?sessionId=' + encodeURIComponent(sessionId)),
          cloud.codexStatus(),
          cloud.checkCodexModel(options.model),
        ]);
        return { threadId, running, scheduled, status };
      });
      check();
      if (!supportsCodexGoals(status) || (hasCodexContext(options) && !supportsCodexContext(status))) throw unavailable();
      if (!Array.isArray(running?.sessions) || running.sessions.some(r => r.sessionId === sessionId)) throw busy();
      // CloudCLI also owns its own scheduler and can start a turn without
      // calling Admission. Leave room for timeout and shutdown.
      if (!Array.isArray(scheduled) || scheduled.some(item =>
        item.sessionId === sessionId && !['sent','failed','cancelled','canceled'].includes(item.status) &&
        !(Date.parse(item.scheduledFor) > Date.now() + 180_000))) {
        throw new UpstreamError(409, '这段对话有即将发送的定时消息，请稍后再压缩', 'COMPACT_SCHEDULED');
      }
      if (!threadId) throw new UpstreamError(409, '当前对话尚无可供压缩的上下文', 'COMPACT_EMPTY');
      check();
      await compactThread(launcher, home, { project, threadId }, options, async () => {
        if (await goals.threadId(sessionId) !== threadId) throw changed();
        check();
      }, signal, 135_000, () => state.clearContext(sessionId));
      check();
      return { compacted: true };
    } catch (error) {
      if (signal.aborted) throw cancelled();
      if (error instanceof UpstreamError || error instanceof NotFound) throw error;
      if (error instanceof CodexRpcError && /locked|in use|writer lock|busy/i.test(error.rpcMessage)) throw busy();
      throw new UpstreamError(502, '未收到 Codex 压缩完成的确认，请刷新会话后再试', 'COMPACT_UNCONFIRMED');
    } finally {
      this.jobs.delete(sessionId);
      release();
    }
  }
}

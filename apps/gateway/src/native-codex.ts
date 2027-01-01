import { shortTitle } from './session-title.js';
import { codexContextError, hasCodexContext } from '../../../packages/core/src/codexContext.js';
import { nativeModels } from './native-models.js';
import { randomUUID } from 'node:crypto';
import { CodexChannel, type NativeFrame as Frame, type NativeChannel, type ChannelHandlers } from './codex-channel.js';
import { accessRequest, verifiedAccess } from './native-access.js';
import { RunReplay } from './run-replay.js';
import { NativeApprovals } from './native-approvals.js';
import { NativeHistory, type NativeSession } from './native-history.js';
import { goalCommand, modelInput, NativeInputError, parseCommand } from './native-commands.js';
import { codexLauncher } from './codex-rpc.js';
import { guidanceFor, projectInput, serverGuidance } from './hostssh.js';
import { managedRoot } from './project-files.js';
import { sessionTemplate, nativeFullAllowed, policyOf, providerDenied, type GatewayState, type KeyRecord } from './state.js';

import type { UserEnvironment } from './user-environment.js';
import { prepareNativeSkills, skillLaunchArgs } from './skills.js';

interface Config {
  environment?(key: KeyRecord): UserEnvironment | undefined;
  stateDir: string;
  historyIndex?: boolean;
  workRoot: string;
  state: GatewayState;
  codexHome?: string;
  codexBin?: string | false;
  open?(root: string, handlers: ChannelHandlers): NativeChannel;
  emit(id: string, keyId: string, frame: Frame): void;
}

interface Run {
  session: NativeSession;
  key: KeyRecord;
  rpc?: NativeChannel;
  skills?: Awaited<ReturnType<typeof prepareNativeSkills>>;
  approvals?: NativeApprovals;
  started: boolean;
  restrictReads: boolean;
  fullAccess: boolean;
  firstTurn: Promise<void>;
  ready(): void;
  turnId?: string;
  compact: boolean;
  compacted: boolean;
  canceling: boolean;
  cancelTimer?: NodeJS.Timeout;
  continuation?: NodeJS.Timeout;
  contextRevision: number;
  goalActive?: boolean;
  replay: RunReplay;
  model?: string;
  plan?: Frame;
  diff?: string | false;
}

const trim = (x: unknown, n = 4000) => typeof x === 'string' ? x.slice(0, n) : '';
const items = (x: unknown) => Array.isArray(x) ? x as Frame[] : [];
class ContextRejected extends NativeInputError {}
const sandboxError = 'Codex 返回的工作目录、沙箱或审批策略与请求不符，已停止。';

/** 网关独占新建的 cx-* 线程。每个运行中会话独立持有一个 stdio 连接，结束后释放 VPS 内存。 */
export class NativeCodex extends NativeHistory {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly cfg: Config) { super(cfg.stateDir, cfg.historyIndex); }

  available() { return Boolean(this.cfg.open || codexLauncher(this.cfg.codexBin)); }
  isRunning(id: string) { return this.runs.has(id); }
  running() { return [...this.runs].map(([sessionId, run]) => ({ sessionId, keyId: run.key.id })); }

  private authorized(run: Run): boolean {
    const key = this.cfg.state.byDigest(run.key.digest);
    return !!key && key.id === run.session.keyId && key.projects.includes(run.session.projectPath) &&
      policyOf(key).native && (!run.fullAccess || nativeFullAllowed(policyOf(key))) &&
      !!policyOf(key).restrictReads === run.restrictReads && !providerDenied(key, 'codex') && !run.session.archived;
  }

  private live(run: Run) { return this.runs.get(run.session.id) === run; }

  private emit(run: Run, frame: Frame, replay = true) {
    if (!this.live(run)) return;
    const value = replay ? run.replay.push(frame) : { ...frame, sessionId: run.session.id };
    this.cfg.emit(run.session.id, run.key.id, value);
  }

  subscribe(id: string, lastSeq: number, runId?: string): Frame[] {
    const run = this.runs.get(id);
    if (!run) return RunReplay.idle(id);
    const frames = run.replay.subscribe(lastSeq, runId, run.approvals?.list());
    if (run.plan) frames.push({ ...run.plan, sessionId: id });
    return frames;
  }

  private entry(run: Run, value: Frame) {
    const frame = { id: randomUUID(), turnId: run.turnId, timestamp: new Date().toISOString(), ...value };
    this.record(run.session, frame);
    this.emit(run, frame);
  }

  send(id: string, key: KeyRecord, display: string, options: Frame): boolean {
    const session = this.get(id);
    if (!session || session.keyId !== key.id || this.runs.has(id)) return false;
    let ready!: () => void;
    const firstTurn = new Promise<void>((resolve) => { ready = resolve; });
    const contextRevision = typeof options.contextRevision === 'number' ? options.contextRevision : this.cfg.state.contextRevision;
    const run: Run = { key, session, ready, firstTurn, contextRevision, fullAccess: false, restrictReads: !!policyOf(key).restrictReads, started: false, canceling: false, compact: false, compacted: false,
      replay: new RunReplay(id) };
    this.runs.set(id, run);
    void this.start(run, display, options).catch((err) => {
      if (err instanceof ContextRejected) this.emit(run, { kind: 'cf_context_rejected', reason: err.message }, false);
      this.finish(run, err instanceof NativeInputError ? err.message :
        run.restrictReads && !run.started ? '受限线程未能启动，请检查 Codex 版本、登录和系统沙箱对命名权限配置的支持。'
          : 'Codex 原生操作失败，请检查服务器版本、登录状态与项目目录。');
    });
    return true;
  }

  private requireLive(run: Run) {
    if (!this.live(run) || run.canceling || !this.authorized(run)) throw new NativeInputError('本轮已停止或权限已变更。');
    if (run.contextRevision !== this.cfg.state.contextRevision) throw new ContextRejected('上下文策略已更新，请确认设置后重试。');
  }

  private async start(run: Run, display: string, options: Frame) {
    const { session: s } = run;
    this.requireLive(run);
    const command = parseCommand(display);
    const contextError = codexContextError(options);
    if (contextError) throw new NativeInputError(contextError);
    if (options.nativeFullAccess === true) {
      if (!nativeFullAllowed(policyOf(run.key))) throw new NativeInputError('管理员未授权此 Key 使用原生完全放行。');
      // 只有显式选择的普通轮次和 Goal 可以全权限运行，控制命令不会启动全权限线程。
      run.fullAccess = command.kind === 'turn' || command.kind === 'goal' || command.kind === 'resume';
    }
    if ((run.restrictReads || (command.kind !== 'turn' && command.kind !== 'plan')) &&
        ['images', 'files', 'attachments'].some((k) => items(options[k]).length)) throw new NativeInputError(
      run.restrictReads ? '限制项目外读取时不接受附件，请使用文本或选区。' : '此指令不接受附件，请分开发送。');
    if (['compact', 'pause', 'resume', 'clear', 'status'].includes(command.kind) && !s.threadId) {
      throw new NativeInputError('该对话尚未建立原生线程。');
    }
    const root = await managedRoot(this.cfg.workRoot, run.key.id, s.projectPath);
    this.requireLive(run);
    const environment = this.cfg.environment?.(run.key);
    if (run.key.userId && !environment) throw new NativeInputError('用户执行环境未就绪，请管理员核对映射。');
    const base = codexLauncher(this.cfg.codexBin);
    const launcher = base && await skillLaunchArgs(base, run.key, root, environment, this.cfg.codexHome);
    this.requireLive(run);
    if (!launcher && !this.cfg.open) throw new NativeInputError('找不到 Codex 可执行文件。');
    const handlers: ChannelHandlers = {
      event: (method, params, id) => this.event(run, method, params, id),
      closed: () => this.finish(run, 'Codex 连接已中断。请查看历史，确认结果后再重试。'),
    };
    const rpc = run.rpc = this.cfg.open?.(root, handlers) ?? new CodexChannel(launcher!, root, environment?.codexHome ?? this.cfg.codexHome, handlers, environment?.env);
    run.approvals = new NativeApprovals(rpc, root, (frame) => this.emit(run, frame, false));
    await rpc.request('initialize', { clientInfo: { name: 'smartrouter_gateway', version: '1' }, capabilities: { experimentalApi: true } });
    this.requireLive(run);
    const skills = run.skills = await prepareNativeSkills(
      (method, params) => rpc.request(method, params as Frame), run.key, root, environment, display);
    this.requireLive(run);
    const model = typeof options.model === 'string' ? options.model : undefined;
    const effort = typeof options.effort === 'string' ? options.effort : undefined;
    if (effort && !/^(none|minimal|low|medium|high|xhigh)$/.test(effort) &&
        ['turn', 'plan', 'goal', 'resume'].includes(command.kind)) {
      const list = await nativeModels((method, params) => rpc.request(method, params as Frame));
      this.requireLive(run);
      if (!list.some(m => m.value === model && m.effort.values.some(v => v.value === effort))) {
        throw new NativeInputError('当前模型不支持该推理强度，请重新选择。');
      }
    }
    const original = s.threadId;
    if (original) {
      const thread = (await rpc.request('thread/read', { threadId: original, includeTurns: false })).thread as Frame;
      if (thread?.id !== original || thread.cwd !== root) throw new NativeInputError(sandboxError);
      // 恢复活动目标会触发 Codex 自行续跑。控制指令只操作已验证的已保存线程，不 resume。
      this.requireLive(run);
      if (['pause', 'clear', 'status'].includes(command.kind)) {
        const action = await goalCommand(rpc, original, command);
        this.requireLive(run);
        this.entry(run, { kind: 'text', role: 'user', content: display });
        this.entry(run, { kind: 'text', role: 'assistant', content: action.message });
        return this.finish(run);
      }
      const prior = (await rpc.request('thread/goal/get', { threadId: original })).goal as Frame | null;
      if (prior?.status === 'active') {
        if (command.kind !== 'resume' && command.kind !== 'goal') {
          throw new NativeInputError('上次保留了活动目标。请先用 /goal pause 暂停，或用 /goal resume 继续。');
        }
        // 用户明确要求重新开始，先阻止恢复时自动启动旧目标，避免它和新的 turn/start 竞争。
        const paused = (await rpc.request('thread/goal/set', { threadId: original, status: 'paused', origin: 'user' })).goal as Frame;
        if (paused?.status !== 'paused') throw new NativeInputError('原目标状态未确认，未开始新任务。');
      }
    }
    this.requireLive(run);
    const request = accessRequest(root, command.kind === 'plan' || command.kind === 'review', policyOf(run.key).codexWorkspaceOnly, run.restrictReads, run.fullAccess, this.cfg.codexBin);
    const context = hasCodexContext(options) || Object.keys(skills.config).length ? { config: {
      ...skills.config,
      ...('config' in request ? request.config : {}),
      ...(options.modelContextWindow !== undefined && { model_context_window: options.modelContextWindow }),
      ...(options.modelAutoCompactTokenLimit !== undefined && { model_auto_compact_token_limit: options.modelAutoCompactTokenLimit }),
    } } : {};
    const settings = { ...request, ...context, model, developerInstructions: guidanceFor(sessionTemplate(run.key, s.id), serverGuidance(), root) };
    const result = original
      ? await rpc.request('thread/resume', { ...settings, threadId: original, excludeTurns: true })
      : await rpc.request('thread/start', settings);
    this.requireLive(run);
    if (options.contextManaged && model && trim(result.model).toLowerCase() !== model.toLowerCase()) {
      throw new ContextRejected('Codex 未确认受管模型，已停止。请重新选择模型。');
    }
    const thread = result.thread as Frame;
    const checked = verifiedAccess(request, result);
    if (!checked || typeof thread?.id !== 'string' || !thread.id || (original && thread.id !== original) ||
        thread.cwd !== root) throw new NativeInputError(sandboxError);
    const { access, approval: policy } = checked;
    await skills.verify();
    this.requireLive(run);
    const threadId = s.threadId = thread.id;
    s.access = access;
    s.approval = policy;
    run.model = trim(result.model) || model;
    s.model = run.model;
    if (!s.title) s.title = shortTitle(display, options);
    this.save(s);
    this.emit(run, { kind: 'cf_codex_access', access, approval: policy, model: run.model, restrictReads: run.restrictReads });
    this.entry(run, { kind: 'text', role: 'user', content: display, images: options.images, files: options.files });
    this.emit(run, { kind: 'session_upserted' }, false);
    run.started = true;
    if (command.kind === 'compact') {
      run.compact = true;
      this.emit(run, { kind: 'text', id: randomUUID(), role: 'assistant', content: '', compact: { phase: 'running', trigger: 'manual' } });
      await rpc.request('thread/compact/start', { threadId });
      return;
    }
    let response: Frame;
    if (command.kind === 'review') {
      const target = command.instructions ? { type: 'custom', instructions: command.instructions } : { type: 'uncommittedChanges' };
      response = await rpc.request('review/start', { threadId, delivery: 'inline', target });
    } else {
      let text: string;
      if (command.kind === 'turn' || command.kind === 'plan') text = command.text;
      else {
        const action = await goalCommand(rpc, threadId, command);
        this.requireLive(run);
        if (action.message) {
          this.entry(run, { kind: 'text', role: 'assistant', content: action.message });
          return this.finish(run);
        }
        text = action.text!;
        run.goalActive = true;
      }
      const collaborationMode = run.model ? { mode: command.kind === 'plan' ? 'plan' : 'default',
        settings: { model: run.model, reasoning_effort: effort ?? result.reasoningEffort ?? null, developer_instructions: null } } : undefined;
      response = await rpc.request('turn/start', { threadId, input: [...modelInput(projectInput(text, run.key.projectPrompts?.[s.projectPath]), options), ...skills.input], model, effort, collaborationMode });
    }
    const turnId = (response.turn as Frame | undefined)?.id;
    if (!this.live(run)) return;
    if (typeof turnId !== 'string' || !turnId || (run.turnId && turnId !== run.turnId)) throw new NativeInputError('轮次 ID 未确认，已停止。');
    this.beginTurn(run, turnId);
  }

  /** RPC 的回复与 turn/started 可能以任意顺序到达，每轮只通知一次。 */
  private beginTurn(run: Run, turnId: string) {
    if (run.turnId || !turnId || !this.live(run)) return;
    if (run.continuation && run.contextRevision !== this.cfg.state.contextRevision) {
      return this.finish(run, '上下文策略已更新，已停止目标续跑。请确认设置后再继续。');
    }
    clearTimeout(run.continuation);
    run.continuation = undefined;
    run.turnId = turnId;
    run.ready();
    this.emit(run, { kind: 'cf_codex_turn' }, false);
  }

  private event(run: Run, method: string, p: Frame, requestId?: string | number) {
    if (!this.live(run)) return;
    const s = run.session;
    if (!this.authorized(run)) {
      if (!run.canceling) this.cancel(s.id);
      if (method === 'turn/completed') this.finish(run);
      return;
    }
    if (!run.started || !s.threadId || p.threadId !== s.threadId) {
      if (requestId !== undefined) run.rpc?.reply(requestId);
      return;
    }
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      const goal = p.goal as Frame | undefined;
      run.goalActive = method === 'thread/goal/updated' && goal?.status === 'active';
      this.emit(run, { kind: 'cf_codex_goal', status: goal?.status, used: goal?.tokensUsed, budget: goal?.tokenBudget }, false);
      if (!run.goalActive && run.continuation) this.finish(run);
      return;
    }
    if (method === 'turn/started') {
      const id = (p.turn as Frame)?.id;
      if (typeof id === 'string') this.beginTurn(run, id);
      return;
    }
    if (requestId !== undefined) {
      if (!run.turnId || p.turnId !== run.turnId || run.canceling) return run.rpc?.reply(requestId);
      const allow = !policyOf(run.key).codexWorkspaceOnly && s.approval === 'on-request' && s.access === 'workspaceWrite';
      run.approvals?.request(method, p, requestId, allow);
      return;
    }
    if (method === 'serverRequest/resolved') return run.approvals?.resolved(p.requestId);
    if (method === 'turn/completed') {
      const turn = p.turn as Frame;
      if (!run.turnId || turn?.id !== run.turnId) return;
      // App Server 反复发送本轮完整补丁。仅保留最新版本，只在本轮结束时交给已授权的在线终端。
      const owner = this.cfg.state.byDigest(run.key.digest);
      if (run.diff !== undefined && owner && this.authorized(run) && policyOf(owner).files) {
        this.emit(run, { kind: 'cf_codex_diff', diff: run.diff || undefined, tooLarge: run.diff === false }, false);
      }
      run.diff = undefined;
      if (turn.status === 'interrupted') run.canceling = true;
      const failure = turn.status === 'failed' ? 'Codex 本轮执行失败。请检查模型可用性和登录状态。'
        : run.compact && !run.compacted ? '没有收到压缩完成事件。' : undefined;
      if (!failure && !run.canceling && run.goalActive) {
        if (run.contextRevision !== this.cfg.state.contextRevision) {
          return this.finish(run, '上下文策略已更新，已停止目标续跑。请确认设置后再继续。');
        }
        // App Server 自己启动下一轮，不能在这里补发 turn/start。短暂等待以兼容只保存目标的版本。
        run.approvals?.clear();
        run.turnId = undefined;
        run.continuation = setTimeout(() => this.finish(run), 2500);
        run.continuation.unref();
        return;
      }
      return this.finish(run, failure);
    }
    if (p.turnId !== run.turnId || !run.turnId || run.canceling) return;
    if (method === 'turn/diff/updated') {
      const current = this.cfg.state.byDigest(run.key.digest);
      run.diff = current && policyOf(current).files && typeof p.diff === 'string' && p.diff
        ? Buffer.byteLength(p.diff) <= 256 * 1024 ? p.diff : false
        : undefined;
    } else if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') {
      if (typeof p.delta === 'string') this.emit(run, { kind: 'stream_delta', content: p.delta });
    } else if (method === 'turn/plan/updated') {
      const plan = items(p.plan).slice(0, 40).map((x) => ({ step: trim(x.step, 600), status: trim(x.status, 30) }));
      this.emit(run, run.plan = { kind: 'cf_codex_plan', plan }, false);
    } else if (method === 'thread/tokenUsage/updated') {
      const info = p.tokenUsage as Frame;
      const used = (info?.last as Frame)?.totalTokens;
      const total = info?.modelContextWindow;
      if (typeof used === 'number' && typeof total === 'number' && total > 0) s.context = { used, total };
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = p.item as Frame;
      if (typeof item?.id !== 'string') return;
      const done = method === 'item/completed';
      if (item.type === 'agentMessage' || item.type === 'plan' || item.type === 'exitedReviewMode') {
        const text = trim(item.type === 'exitedReviewMode' ? item.review : item.text, 256_000);
        if (done && text) this.entry(run, { id: item.id, kind: 'text', role: 'assistant', model: run.model, content: text, phase: item.type === 'plan' || item.phase === 'commentary' ? 'progress' : item.phase === 'final_answer' ? 'final' : undefined });
      } else if (item.type === 'contextCompaction' && done) {
        run.compacted = true;
        this.entry(run, { id: item.id, kind: 'text', role: 'assistant', content: '', compact: { phase: 'done', trigger: run.compact ? 'manual' : 'auto' } });
      } else if (['commandExecution', 'fileChange', 'collabAgentToolCall', 'mcpToolCall', 'webSearch'].includes(String(item.type))) {
        const paths = items(item.changes).slice(0, 40).map((v) => trim(v.path, 500));
        if (!done) {
          const toolInput = { command: trim(item.command) || undefined, tool: trim(item.tool, 120) || undefined, paths: paths.length ? paths : undefined };
          this.entry(run, { kind: 'tool_use', id: item.id, toolId: item.id, toolName: item.type, toolInput });
        } else {
          const content = trim(item.aggregatedOutput, 3800) || paths.join('\n').slice(0, 3800) || trim(item.status, 80) || '已结束';
          const isError = item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
          this.entry(run, { kind: 'tool_result', toolId: item.id, toolResult: { content, isError } });
        }
      }
    }
  }

  async steer(id: string, keyId: string, text: string, clientMessageId: string = randomUUID()): Promise<boolean> {
    const run = this.runs.get(id);
    if (!run || run.key.id !== keyId || run.canceling) return false;
    // cf_dispatched 先于 turn/started 到达，首轮插话绑定原运行对象，绝不投递给重开的轮次。
    if (!run.turnId) await run.firstTurn;
    if (!this.live(run) || !run.rpc || !run.turnId || run.canceling || run.compact || !this.authorized(run)) return false;
    const expectedTurnId = run.turnId;
    try {
      const selected = await run.skills?.steer(text);
      if (!this.live(run) || run.canceling || !this.authorized(run) || run.turnId !== expectedTurnId) return false;
      const { turnId } = await run.rpc.request('turn/steer', { threadId: run.session.threadId, expectedTurnId, input: [...modelInput(text, {}), ...(selected ?? [])] });
      if (turnId !== expectedTurnId || !this.authorized(run)) return false;
      this.record(run.session, { kind: 'text', role: 'user', id: 'ij-' + clientMessageId, clientMessageId, interject: true, content: text });
      return true;
    } catch { return false; }
  }

  answer(keyId: string, requestId: string, frame: Frame): boolean {
    for (const run of this.runs.values()) {
      if (run.key.id !== keyId || run.canceling || !this.authorized(run) ||
          (frame.sessionId !== undefined && frame.sessionId !== run.session.id)) continue;
      if (run.approvals?.answer(requestId, frame.allow === true, frame.updatedInput)) return true;
    }
    return false;
  }

  cancel(id: string): boolean {
    const run = this.runs.get(id);
    if (!run) return false;
    if (run.canceling) return true;
    run.canceling = true;
    run.approvals?.clear();
    if (run.turnId && run.rpc) {
      run.cancelTimer = setTimeout(() => this.finish(run), 6000);
      run.cancelTimer.unref();
      void run.rpc.request('turn/interrupt', { threadId: run.session.threadId, turnId: run.turnId })
        .catch(() => this.finish(run));
    } else this.finish(run);
    return true;
  }

  enforce(keyId: string) {
    for (const run of this.runs.values()) {
      if (run.key.id !== keyId) continue;
      const current = this.cfg.state.byDigest(run.key.digest);
      if (!current || !policyOf(current).files) run.diff = undefined;
      if (!current || !this.authorized(run) || (policyOf(current).codexWorkspaceOnly && run.session.approval !== 'never')) {
        this.cancel(run.session.id);
      }
    }
  }

  private finish(run: Run, reason?: string) {
    if (!this.live(run)) return;
    clearTimeout(run.cancelTimer);
    clearTimeout(run.continuation);
    run.approvals?.clear();
    try {
      if (run.compact && !run.compacted) {
        this.entry(run, { kind: 'text', role: 'assistant', content: '', compact: { phase: 'failed', trigger: 'manual' } });
      }
      if (reason && !run.canceling) this.entry(run, { kind: 'error', content: reason });
      this.save(run.session);
    } catch {
      this.emit(run, { kind: 'error', content: '保存历史失败，请检查服务器剩余空间。' });
    }
    this.runs.delete(run.session.id);
    run.ready();
    run.rpc?.close();
    this.cfg.emit(run.session.id, run.key.id, run.replay.push({ kind: 'complete', aborted: run.canceling }));
    this.cfg.emit(run.session.id, run.key.id, { kind: 'session_upserted', sessionId: run.session.id });
  }

  close() {
    for (const run of this.runs.values()) { run.canceling = true; this.finish(run); }
  }
}

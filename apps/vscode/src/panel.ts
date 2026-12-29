import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { applyFrame, emptyChat, fromHistory, addUserMessage } from '../../client/src/shared/chat';
import { nativeAccessLabel, nativeFullWarning, codexPanelFor, compatibleAction, compatibleConfirm, continuation, goalDrafts, goalConfirmation } from '../../client/src/shared/codex';
import type { Frame, CodexGoalResult, GoalAction, HistoryPage, ModelOption, SendOptions } from '../../client/src/shared/types';
import { GatewayHttpError, type GatewayClient } from '../../client/src/main/gateway';
import { id, safeLabel } from './common';
import { canUseNativeFull, validKeyPolicy } from '../../client/src/shared/key-policy';

type Change = { kind: string; [key: string]: unknown };

function markup(web: vscode.Webview, base: vscode.Uri) {
  const local = (name: string) => web.asWebviewUri(vscode.Uri.joinPath(base, name)).toString();
  const nonce = randomBytes(24).toString('base64');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'none'; font-src ${web.cspSource}; style-src ${web.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'none'; base-uri 'none'; form-action 'none';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="stylesheet" href="${local('dist/math.css')}">
    <link rel="stylesheet" href="${local('media/chat.css')}">
    </head><body>
    <header><div><strong id="name">SmartRouter</strong><span id="place"></span></div>
    <nav><button id="changes" title="在只读编辑器中查看最近一轮报告的补丁" hidden>差异</button><button id="goal" title="查看已保存的 Goal">目标</button><button id="fork">分叉</button><button id="reload">刷新</button></nav></header>
    <div id="target" role="status" hidden></div>
    <div id="notice" role="status" hidden></div>
    <main id="scroll"><button id="more" hidden>查看更多历史</button><section id="messages"></section><article id="stream" aria-live="polite"></article></main>
    <footer>
      <details id="plan" hidden><summary></summary><ol></ol></details>
      <section id="requests"></section>
      <div class="meta"><span id="status">正在连接…</span><span id="usage"></span></div>
      <div class="compose"><textarea id="prompt" aria-label="输入消息" placeholder="输入任务，Ctrl+Enter 发送" rows="4" maxlength="100000"></textarea>
      <div class="tools"><select aria-label="模型" id="model"><option value="">默认模型</option></select>
        <select aria-label="推理强度" id="effort"><option value="">默认强度</option></select>
        <button id="mode" type="button" title="查看 Codex 执行权限" disabled>权限</button>
        <span class="grow"></span><button id="stop" hidden>停止</button><button class="primary" id="send" disabled>发送</button>
      </div></div>
      <div id="hint"></div>
    </footer><script nonce="${nonce}" src="${local('dist/view.js')}"></script></body></html>`;
}

export class ChatPanel implements vscode.Disposable {
  private state = emptyChat();
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private initialized = false;
  private closed = false;
  private revision = 0;
  private limit = 60;
  private hasMore = false;
  private busyAction = false;
  private models: ModelOption[] = [];
  private timer?: NodeJS.Timeout;
  private readonly drafts = new Map<string, string>();
  private pending = '';
  private goalOpen = false;
  private goalBusy = false;
  private goalTimer?: NodeJS.Timeout;
  private savedGoal?: CodexGoalResult;
  private access = '';
  private plan: unknown = [];
  private diff = '';
  private readonly selections: string[] = [];
  private readonly route: string;
  private readonly native: boolean;

  constructor(extension: vscode.Uri, private readonly client: GatewayClient, readonly session: string,
    private readonly project: string, title: string, private readonly refresh: () => void,
    private readonly openFork: (id: string) => void, private readonly forget: () => void, focus: () => void,
    private readonly showDiff: (diff: string) => Promise<void>,
    private readonly prefs?: vscode.Memento, private readonly redrawAccess?: () => void,
    private readonly newCloudChat?: () => Promise<void>) {
    this.route = '/v1/sessions/' + id(session);
    this.native = session.startsWith('cx-');
    this.panel = vscode.window.createWebviewPanel('smartrouter.chat', safeLabel(title) || 'Codex', vscode.ViewColumn.Beside, {
      enableScripts: true, retainContextWhenHidden: true, enableCommandUris: false,
      localResourceRoots: ['dist', 'media'].map((f) => vscode.Uri.joinPath(extension, f)),
    });
    this.disposables.push(this.panel.onDidChangeViewState(({ webviewPanel }) => { if (webviewPanel.active) focus(); }));
    this.disposables.push(this.panel.onDidDispose(() => this.dispose()));
    this.disposables.push(this.panel.webview.onDidReceiveMessage((m) => {
      if (!m || typeof m !== 'object' || typeof m.kind !== 'string') return;
      void this.message(m as Change).catch((e) => this.warn(e));
    }));
    this.panel.webview.html = markup(this.panel.webview, extension);
  }

  get title() { return safeLabel(this.project) + ' · ' + this.panel.title; }
  reveal() { this.panel.reveal(); }

  insert(text: string) {
    this.reveal();
    if (!this.initialized) this.selections.push(text);
    else this.post({ kind: 'insert', text });
  }

  private post(info: Change) { if (!this.closed) void this.panel.webview.postMessage(info); }
  private warn(err: unknown) { this.post({ kind: 'notice', text: err instanceof Error ? err.message : '操作失败，请重试。' }); }

  // 仅扩展宿主持有已确认的授权。Webview 不能通过发送参数提权。
  static accessPreference(ticket: GatewayClient['ticket']) {
    return 'cloudcli.full.' + ticket.origin + '.' + ticket.id;
  }
  private get prefId() { return ChatPanel.accessPreference(this.client.ticket); }
  private allowsCloudFull() {
    const policy = this.client.state().policy;
    // 旧 Key 没有可选的 nativeOnly 字段。只在校验完整策略后接受旧格式。
    return !!this.prefs && vscode.workspace.isTrusted && validKeyPolicy(policy) &&
      !policy.codexWorkspaceOnly && !policy.nativeOnly;
  }
  // 仅保留在这个面板的宿主对象中。关闭、断线或管理员收回授权后须重新选择。
  private nativeGrant = false;
  private permissionEpoch = 0;
  private mayChoose() {
    return this.native ? vscode.workspace.isTrusted && canUseNativeFull(this.client.state().policy) : this.allowsCloudFull();
  }
  private full() {
    return this.mayChoose() && (this.native ? this.nativeGrant : this.prefs?.get(this.prefId) === true);
  }
  private onConnection = () => {
    if (this.native && (!this.online() || !this.mayChoose())) {
      this.nativeGrant = false;
      this.permissionEpoch++;
    }
    this.draw();
  };
  accessChanged() { this.draw(); }

  private accessLabel() {
    if (!this.native) return this.full() ? '下次发送 · 完全放行' : '请求工作区写入';
    if (this.state.running && this.access) return '本轮 · ' + this.access;
    if (this.full()) return '下次发送 · 原生完全放行';
    return this.access ? '上轮 · ' + this.access : '原生工作区沙箱';
  }

  private async explainAccess() {
    const policy = this.client.state().policy;
    const title = (this.native ? '原生 Codex 执行权限' : 'CloudCLI 执行权限') + ' · ' + safeLabel(this.project);
    const details = [this.accessLabel()];
    if (this.native) {
      details.push('此原生对话在 VPS 项目中运行。启用完全放行需要网关 0.42.0 或更高版本，并在管理端的 Key 策略中勾选“允许原生 Codex 完全放行”。');
    }
    if (!validKeyPolicy(policy)) details.push('尚未取得有效的 Key 策略，请重新连接后再试。');
    else if (policy.nativeOnly) details.push('管理员为这把 Key 开启了“仅限原生 Codex”，无法创建 CloudCLI 对话。');
    else if (policy.codexWorkspaceOnly) details.push('管理员已为这把 Key 开启“强制 Codex 仅写工作区，禁止提权审批”。');
    else if (!vscode.workspace.isTrusted) details.push('此工作区尚未受信任。');
    const create = '新建 CloudCLI 对话';
    const allowNew = this.native && this.newCloudChat && this.allowsCloudFull();
    if (allowNew) {
      details.push('可以在同一项目中另开 CloudCLI 对话。两个对话共用文件，聊天记录、草稿和 Goal 各自独立。新建时不会发送消息。');
      details.push(this.prefs?.get(this.prefId) === true
        ? '这把 Key 已在插件中选择完全放行，发送前请核对权限。'
        : '新对话默认请求工作区写入。需要完全放行时，请在新对话中点击“工作区写入”并确认。');
    }
    const answer = await vscode.window.showInformationMessage(title,
      { modal: true, detail: details.join('\n\n') }, ...(allowNew ? [create] : []));
    if (!allowNew || answer !== create || !this.online()) return;
    if (!this.allowsCloudFull()) throw new Error('Key 权限已变化，请重新查看权限。');
    await this.newCloudChat?.();
  }

  private changingAccess = false;
  async changeAccess() {
    if (this.changingAccess || !this.online()) return;
    this.changingAccess = true;
    try {
      if (!this.mayChoose()) await this.explainAccess();
      else if (this.native) await this.toggleNativeAccess();
      else await this.toggleCloudAccess();
    } finally { this.changingAccess = false; }
  }

  private async toggleNativeAccess() {
    if (this.nativeGrant) this.nativeGrant = false;
    else {
      const epoch = this.permissionEpoch;
      const accept = '启用原生完全放行';
      const answer = await vscode.window.showWarningMessage('在当前原生对话中启用 Full Access？', {
        modal: true, detail: this.title + '\n\n' + nativeFullWarning + ' 已运行及排队的任务保持原权限。',
      }, accept);
      if (answer !== accept || !this.online() || !this.mayChoose() || epoch !== this.permissionEpoch) return;
      this.nativeGrant = true;
    }
    this.draw();
  }

  private async toggleCloudAccess() {
    if (!this.prefs || !this.mayChoose()) return;
    const full = this.full();
    if (!full) {
      const title = '允许此 Key 的兼容会话完全放行';
      const answer = await vscode.window.showWarningMessage('在 VS Code 中启用完全放行？', {
        modal: true, detail: '将关闭 Codex 文件沙箱并跳过逐项审批，可能访问服务器及已绑定的电脑。仅用于可信的个人项目。此选择会在本机按网关和 Key 保存，适用于该 Key 的所有 CloudCLI 会话。已发出和排队的任务不变。',
      }, title);
      if (answer !== title || !this.online() || !this.mayChoose()) return;
    }
    await this.prefs.update(this.prefId, full ? undefined : true);
    this.redrawAccess?.();
    this.draw();
  }

  private draw = () => {
    if (this.timer || !this.initialized || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const { items, streaming, permissions, running, queuePosition, tokenUsage } = this.state;
      this.post({ kind: 'chat', items, streaming, permissions, running, queuePosition, tokenUsage, access: this.accessLabel(),
        full: this.full(), canChoose: this.mayChoose(), background: !!this.state.background.length, plan: this.plan, changes: !!this.diff, hasMore: this.hasMore, online: this.online(), pending: !!this.pending });
    }, 65);
  };

  private online() { return !this.closed && this.client.state().status === 'connected'; }

  private onFrame = (frame: Frame) => {
    if (this.closed) return;
    if ((frame.kind === 'cf_policy' && !(frame.policy as { files?: boolean })?.files) ||
        (frame.kind === 'cf_projects_changed' && frame.removed)) {
      this.diff = '';
      this.draw();
    }
    if (frame.kind === 'cf_policy') this.onConnection();
    if (frame.sessionId !== this.session) return;
    if (this.goalOpen && ['cf_goal_changed', 'cf_codex_goal', 'complete', 'cf_dispatched'].includes(String(frame.kind))) this.nextGoal(750);
    if (frame.kind === 'cf_codex_diff' && this.native) {
      this.diff = typeof frame.diff === 'string' ? frame.diff : '';
      if (frame.tooLarge) this.warn(new Error('本轮差异超过 256 KiB，请查看项目文件。'));
    }
    if (frame.kind === 'cf_dispatched' && this.native) this.access = '';
    if (frame.kind === 'cf_codex_access' && this.native) {
      this.diff = '';
      this.access = nativeAccessLabel(frame);
    }
    if (frame.kind === 'cf_codex_plan') this.plan = frame.plan;
    if (frame.kind === 'complete') this.plan = [];
    if (frame.kind === 'cf_codex_goal' && !this.goalOpen) {
      this.post({ kind: 'notice', text: 'Goal · ' + (frame.status ?? '已清除') + ' · ' + (frame.used ?? 0) + (frame.budget ? ' / ' + frame.budget : '') + ' tokens' });
    }
    const mid = frame.clientMessageId;
    if (typeof mid === 'string' && mid === this.pending &&
        ['cf_queued', 'cf_dispatched', 'cf_duplicate', 'cf_interject_queued', 'protocol_error'].includes(String(frame.kind))) this.pending = '';
    if (frame.kind === 'protocol_error' && typeof mid === 'string') {
      const text = this.drafts.get(mid);
      if (text) { this.post({ kind: 'insert', text }); this.drafts.delete(mid); }
    }
    if (frame.kind === 'complete') { this.pending = ''; this.drafts.clear(); }
    this.state = applyFrame(this.state, frame);
    if (this.state.needsReload) {
      this.state.needsReload = false;
      void this.reload().catch((e) => this.warn(e));
    }
    if (frame.kind === 'session_upserted') this.refresh();
    this.draw();
  };

  private async reload() {
    const revision = ++this.revision;
    const page = await this.client.http<HistoryPage>('GET', this.route + '/messages?limit=' + this.limit + '&offset=0');
    if (revision !== this.revision || this.closed) return;
    const items = fromHistory(page.messages);
    this.state.items = [...items, ...this.state.items.filter((i) => i.type === 'user' && i.pending && !items.some((j) => j.type === 'user' && j.text === i.text))];
    this.state.tokenUsage = page.tokenUsage;
    this.hasMore = page.hasMore && this.limit < 500;
    this.draw();
  }

  private async init() {
    if (this.initialized) return;
    this.initialized = true;
    this.client.on('frame', this.onFrame);
    this.client.on('state', this.onConnection);
    this.post({ kind: 'init', native: this.native, project: this.project });
    this.draw();
    for (const text of this.selections.splice(0)) this.insert(text);
    this.client.watch(this.session);
    const models = this.client.http<{ models?: { OPTIONS?: ModelOption[] } }>('GET', '/v1/models?provider=codex').then((data) => {
      this.models = data.models?.OPTIONS ?? [];
      this.post({ kind: 'models', models: this.models });
    }).catch(() => undefined);
    await Promise.all([models, this.reload()]);
  }

  async checkAccess() {
    try { await this.client.http('GET', this.route); }
    catch (err) {
      if (this.closed) return;
      if (err instanceof GatewayHttpError && [401, 403, 404].includes(err.status)) this.dispose();
      else this.warn(new Error('网关暂时无法核对当前项目，请刷新。'));
    }
  }

  private nextGoal(ms: number) {
    clearTimeout(this.goalTimer);
    if (!this.closed && this.goalOpen) this.goalTimer = setTimeout(() => void this.goal().catch(e => this.warn(e)), ms);
  }

  private showGoal(result: CodexGoalResult) {
    this.savedGoal = result;
    const { ready, goal, revision } = result;
    const text = !ready ? '还未生成 Codex 线程。' : !goal ? this.state.running ? '运行中，等待 Codex 保存目标。' : '还未设置 Goal。'
      : goal.status + ' · ' + goal.tokensUsed + (goal.tokenBudget ? ' / ' + goal.tokenBudget : '') + ' tokens · ' + goal.timeUsedSeconds + ' 秒\n' + goal.objective;
    this.post({ kind: 'target', text, revision, supported: this.native || !!revision,
      drafts: this.native || goal ? goalDrafts(goal?.status) : [] });
  }

  async goal() {
    this.goalOpen = true;
    if (this.goalBusy) return this.nextGoal(900);
    this.goalBusy = true;
    try {
      const result = await this.client.http<CodexGoalResult>('GET', this.route + '/codex/goal', undefined, 30_000);
      if (this.goalOpen && !this.closed) this.showGoal(result);
    } finally {
      this.goalBusy = false;
      if (this.state.running) this.nextGoal(12000);
    }
  }

  private async changeGoal(action: GoalAction, revision: unknown) {
    const allowed = () => this.online() && this.goalOpen && !this.native && !this.state.running && !this.pending &&
      !this.state.queuePosition && !this.state.background.length && typeof revision === 'string' && !!revision && this.savedGoal?.revision === revision;
    if (this.goalBusy || !allowed() || !this.savedGoal?.goal ||
        !goalDrafts(this.savedGoal.goal.status).some(item => compatibleAction(item.command) === action)) {
      return this.warn(new Error('请先等任务结束并刷新目标。'));
    }
    this.goalBusy = true;
    try {
      const ok = await vscode.window.showWarningMessage(compatibleConfirm(action), { modal: true }, '确认');
      if (ok !== '确认' || !allowed()) return;
      const result = await this.client.http<CodexGoalResult>('POST', this.route + '/codex/goal/control', { action, revision }, 60_000);
      if (!this.closed && this.goalOpen) {
        this.showGoal(result);
        if (action === 'resume' && result.goal?.status === 'active') this.post({kind:'continueGoal', text:continuation});
      }
    } finally { this.goalBusy = false; }
  }

  async fork() {
    if (this.busyAction || this.state.running || this.state.queuePosition || this.pending) return this.warn(new Error('请等待当前任务结束。'));
    this.busyAction = true;
    try {
      const ok = await vscode.window.showWarningMessage('分叉将复制已保存的历史。新对话与原对话共用项目文件。', { modal: true }, '分叉并打开');
      if (!ok || !this.online()) return;
      const data = await this.client.http<{ sessionId: string }>('POST', this.route + '/codex/fork', {}, 60_000);
      if (!this.closed) { this.refresh(); this.openFork(id(data.sessionId)); }
    } finally { this.busyAction = false; }
  }

  private async answer(key: string, allow: boolean) {
    const request = this.state.permissions.find((p) => p.requestId === key);
    if (!request || !this.online()) return;
    let input: unknown;
    if (allow && request.toolName === 'AskUserQuestion') {
      const q = request.input as { questions?: Array<{ question: string; options?: Array<{ label: string }> }> };
      const answers: Record<string, string> = Object.create(null);
      for (const question of q?.questions ?? []) {
        const reply = await vscode.window.showInputBox({ title: safeLabel(question.question), prompt: '请输入答复，可参考对话中的备选项。', ignoreFocusOut: true });
        if (!reply?.trim()) return;
        answers[question.question] = reply.trim();
      }
      input = { ...q, answers };
    } else if (allow) {
      const ok = await vscode.window.showWarningMessage('允许本次操作？', {
        modal: true, detail: request.toolName + '\n' + JSON.stringify(request.input, null, 2),
      }, '允许一次');
      if (!ok) return;
    }
    if (this.online() && this.state.permissions.some((p) => p.requestId === key)) this.client.answer(key, allow, input);
  }

  private async message(m: Change) {
    if (this.closed) return;
    switch (m.kind) {
      case 'ready': return this.init();
      case 'changes': if (this.diff) await this.showDiff(this.diff); return;
      case 'mode': return this.changeAccess();
      case 'goal': return this.goal();
      case 'closeGoal': this.goalOpen = false; clearTimeout(this.goalTimer); return;
      case 'goalAction': {
        const action = typeof m.command === 'string' && compatibleAction(m.command);
        if (action) await this.changeGoal(action, m.revision);
        return;
      }
      case 'fork': return this.fork();
      case 'refresh': this.client.watch(this.session); return this.reload();
      case 'more': this.limit = Math.min(500, this.limit + 60); return this.reload();
      case 'stop': if (this.online()) this.client.abort(this.session); return;
      case 'answer': if (typeof m.key === 'string') await this.answer(m.key, m.allow === true); return;
      case 'send': {
        if (!this.online() || this.pending || this.state.queuePosition) return this.warn(new Error('请等连接或排队任务就绪。'));
        if (typeof m.text !== 'string' || !m.text.trim() || m.text.length > 100000) return;
        const text = m.text.trim();
        const cmd = !this.native && compatibleAction(text) ? 'goal' : codexPanelFor('codex', text);
        if (cmd) this.post({ kind: 'sent', original: m.text });
        if (cmd === 'status') return this.post({ kind: 'notice', text: [this.project, this.native ? '原生 Codex · VPS' : 'CloudCLI · Codex', this.accessLabel(), this.state.running ? '运行中' : '空闲'].join(' · ') });
        if (cmd === 'goal') return this.goal();
        if (cmd === 'fork') return this.fork();
        const isSteer = this.state.running;
        if (isSteer !== (m.steer === true)) return this.warn(new Error('任务状态刚刚改变。请确认后重新发送。'));
        if (isSteer && (/^\//.test(text) || text.length > 20000)) return this.warn(new Error('插话仅支持 20,000 字符以内的普通文本。'));
        const model = this.models.find((x) => x.value === m.model);
        const effort = model?.effort?.values?.find((x) => x.value === m.effort)?.value;
        const full = this.full();
        if (!isSteer && full !== (m.full === true)) return this.warn(new Error('权限已变化，请核对后重新发送。'));
        const options: SendOptions = { model: model?.value, effort,
          permissionMode: full && !this.native ? 'bypassPermissions' : 'acceptEdits',
          ...(this.native && full ? {nativeFullAccess:true} : {}) };
        const confirmation = this.native && goalConfirmation(text);
        if (confirmation) {
          const ok = await vscode.window.showWarningMessage(confirmation, { modal: true }, '确认');
          if (!ok || !this.online() || this.pending || this.state.running !== isSteer || this.full() !== full) return;
        }
        const mid = isSteer ? this.client.interject(this.session, text) : this.client.send(this.session, text, options);
        this.revision++;
        this.pending = mid;
        this.drafts.set(mid, text);
        if (this.drafts.size > 12) this.drafts.delete(this.drafts.keys().next().value!);
        this.state = addUserMessage(this.state, text, mid, undefined, isSteer);
        this.post({ kind: 'sent', original: m.text });
        this.draw();
        return;
      }
    }
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.goalTimer);
    this.client.off('state', this.onConnection);
    this.client.off('frame', this.onFrame);
    this.client.unwatch(this.session);
    for (const item of this.disposables) item.dispose();
    this.panel.dispose();
    this.forget();
  }
}

import * as vscode from 'vscode';
import { GatewayClient } from '../../client/src/main/gateway';
import { validKeyPolicy } from '../../client/src/shared/key-policy';
import { parseTicket } from '../../client/src/main/ticket';
import type { Frame, KeyPolicy, Me, Project, ProjectPins } from '../../client/src/shared/types';
import { RemoteDocuments } from './documents';
import { Projects, Entry, ownerOf } from './projects';
import { ChatPanel } from './panel';
import { id, projectView, quoteSelection, safeLabel, type PublicProject } from './common';

type ChatProject = Pick<PublicProject, 'projectId' | 'name'>;

const secretName = 'smartrouter.cf2';
const trusted = () => {
  if (!vscode.workspace.isTrusted) throw new Error('请先确认工作区可信。');
};
const report = (e: unknown) => void vscode.window.showErrorMessage('SmartRouter · ' + (e instanceof Error ? safeLabel(e.message) : '操作失败，请重试。'));

export function activate(context: vscode.ExtensionContext) {
  let current: GatewayClient | undefined;
  let policy: KeyPolicy | undefined;
  let epoch = 0;
  let saving = false;
  const panels = new Map<string, ChatPanel>();
  let last: ChatPanel | undefined;
  const tree = new Projects(() => current, () => !!policy?.files);
  const docs = new RemoteDocuments((e) => !!policy?.files && ownerOf(e) === current);
  const view = vscode.window.createTreeView('smartrouter.projects', { treeDataProvider: tree, showCollapseAll: true });
  const connected = (value: boolean) => void vscode.commands.executeCommand('setContext', 'smartrouter.connected', value);
  const disconnect = () => {
    epoch++;
    const old = current;
    current = undefined;
    policy = undefined;
    last = undefined;
    for (const panel of panels.values()) panel.dispose();
    docs.clear();
    old?.removeAllListeners();
    old?.stop();
    view.description = undefined;
    tree.refresh();
    connected(false);
  };
  context.subscriptions.push(tree, docs, view, vscode.workspace.registerTextDocumentContentProvider(RemoteDocuments.scheme, docs));

  const attach = async (raw: string, save: boolean) => {
    trusted();
    const pending = ++epoch;
    const ticket = parseTicket(raw);
    const client = new GatewayClient(ticket, undefined, 'vscode');
    const me = await client.http<Me>('GET', '/v1/me');
    if (pending !== epoch) return;
    if (me.keyId !== ticket.id || !validKeyPolicy(me.policy)) throw new Error('需要本分支配套网关 0.40.0，当前网关尚未提供 Key 策略。');
    if (save) {
      saving = true;
      try { await context.secrets.store(secretName, raw.trim()); }
      finally { saving = false; }
    }
    if (pending !== epoch) return;
    disconnect();
    current = client;
    policy = me.policy;
    client.on('state', () => {
      if (client !== current) return;
      const state = client.state();
      if (state.status === 'disconnected') {
        disconnect();
        report(new Error(state.error || '连接已失效，请检查 Key。'));
        return;
      }
      const online = state.status === 'connected';
      view.description = (online ? '在线 · ' : '连接中 · ') + ticket.id.slice(0, 6);
      if (online && !state.outbox) tree.refresh();
    });
    client.on('frame', (f: Frame) => {
      if (current !== client) return;
      if (f.kind === 'cf_policy' && f.policy) {
        policy = f.policy as KeyPolicy;
        if (!policy.files) docs.clear();
        if (policy.nativeOnly) for (const panel of panels.values()) if (!panel.session.startsWith('cx-')) panel.dispose();
        tree.refresh();
      } else if (f.kind === 'cf_projects_changed') {
        if (typeof f.pinRevision === 'number' && Array.isArray(f.pinnedProjectIds)) {
          return tree.updatePins({ pinRevision: f.pinRevision, pinnedProjectIds: f.pinnedProjectIds, orderedProjectIds: Array.isArray(f.orderedProjectIds) ? f.orderedProjectIds : undefined });
        }
        if (f.removed) {
          docs.clear();
          for (const panel of panels.values()) void panel.checkAccess();
        }
        tree.refresh();
      }
    });
    connected(true);
    tree.refresh();
    client.start();
  };

  const command = (name: string, fn: (entry?: Entry) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand('smartrouter.' + name, async (arg?: unknown) => {
      try {
        trusted();
        if (arg instanceof Entry && ownerOf(arg) !== current) throw new Error('Key 已变化，请刷新。');
        await fn(arg instanceof Entry ? arg : undefined);
      } catch (err) { report(err); }
    }));
  };
  const session = () => {
    if (!last) throw new Error('请先从 SmartRouter 侧栏打开 Codex 对话。');
    return last;
  };
  const requireClient = () => {
    if (!current) throw new Error('请先连接 SmartRouter。');
    return current;
  };
  const startChat = async (client: GatewayClient, project: ChatProject, native: boolean) => {
    trusted();
    if (current !== client) return;
    const live = client.state();
    if (live.status !== 'connected' || !validKeyPolicy(live.policy)) throw new Error('请等待网关连接。');
    if (native ? !live.policy.native : live.policy.nativeOnly) throw new Error('Key 权限已变化，请刷新后重新选择。');
    const result = await client.http<{ sessionId: string }>('POST', native ? '/v1/codex/sessions' : '/v1/sessions',
      { projectId: id(project.projectId), provider: 'codex' });
    if (current !== client) return;
    tree.refresh();
    const sid = id(result.sessionId);
    if (sid.startsWith('cx-') !== native) throw new Error('网关返回了不同类型的会话，请刷新项目列表。');
    showChat(client, project, sid, native ? 'Codex 原生 · VPS' : 'Codex · CloudCLI');
  };
  const showChat = (client: GatewayClient, project: ChatProject, sessionId: string, title: string) => {
    if (client !== current) return;
    const sid = id(sessionId);
    const existing = panels.get(sid);
    if (existing) { last = existing; existing.reveal(); return; }
    const panel = new ChatPanel(context.extensionUri, client, sid, project.name, title, () => tree.refresh(),
      (next) => showChat(client, project, next, '分支 · ' + title),
      () => { panels.delete(sid); if (last === panel) last = undefined; },
      () => { if (client === current) last = panel; },
      async (diff) => { if (client === current && policy?.files) await docs.showDiff(diff); },
      context.globalState, () => { for (const p of panels.values()) p.accessChanged(); },
      () => startChat(client, project, false));
    panels.set(sid, panel);
    last = panel;
  };
  command('connect', async () => {
    const raw = await vscode.window.showInputBox({ title: '使用 SmartRouter Key 连接', password: true, ignoreFocusOut: true,
      prompt: '粘贴可信管理端签发的 cf2. 凭证。验证通过后由 VS Code SecretStorage 保存，切换会关闭已有对话面板。' });
    if (raw?.trim()) await attach(raw.trim(), true);
  });
  command('disconnect', async () => {
    let ticket = current?.ticket;
    disconnect();
    if (!ticket) {
      const raw = await context.secrets.get(secretName);
      if (raw) try { ticket = parseTicket(raw); } catch { /* 损坏的凭证仍可忘记 */ }
    }
    if (ticket) await context.globalState.update(ChatPanel.accessPreference(ticket), undefined);
    await context.secrets.delete(secretName);
  });
  command('refresh', async () => {
    const client = requireClient();
    const me = await client.http<Me>('GET', '/v1/me');
    if (client !== current) return;
    if (me.keyId !== client.ticket.id || !validKeyPolicy(me.policy)) {
      disconnect();
      throw new Error('网关身份或权限策略已变化，请检查版本后重新连接。');
    }
    policy = me.policy;
    if (policy.files) docs.refresh(); else docs.clear();
    tree.refresh();
  });
  command('more', (entry) => entry?.kind === 'more' && tree.more(entry));
  command('chat', (entry) => {
    if (entry?.kind === 'chat') showChat(ownerOf(entry), entry.project, entry.value, String(entry.label));
  });
  command('inspect', (entry) => entry && docs.open(entry, false));
  command('compare', (entry) => entry && docs.open(entry, true));
  command('permissions', () => session().changeAccess());
  command('goal', () => session().goal());
  command('fork', () => session().fork());

  command('project', async () => {
    const client = requireClient();
    const name = await vscode.window.showInputBox({ title: '新建 VPS 项目', prompt: '只创建服务器目录，不绑定或上传本机文件夹。' });
    if (!name?.trim() || current !== client) return;
    const data = await client.http<{ project: Project }>('POST', '/v1/projects', { name: name.trim() });
    if (current !== client) return;
    tree.refresh();
    void vscode.window.showInformationMessage('已创建 VPS 项目 · ' + safeLabel(projectView(data.project).name));
  });
  for (const pinned of [true, false]) command(pinned ? 'pin' : 'unpin', async entry => {
    if (entry?.kind !== 'project' || entry.project.pinned === undefined) return;
    const client = ownerOf(entry);
    if (client.state().status !== 'connected') throw Error('尚未连接网关');
    const pins = await client.http<ProjectPins>('PUT', '/v1/projects/' + id(entry.project.projectId) + '/pin', { pinned });
    if (client === current) tree.updatePins(pins);
  });
  command('prompt', async (entry) => {
    const client = requireClient();
    const target = entry?.kind === 'project' ? entry : (await vscode.window.showQuickPick((await tree.roots()).map(e=>
      ({label:String(e.label),entry:e})),{title:'设置项目提示词'}))?.entry;
    if (!target || current !== client || ownerOf(target)!==client) return;
    const pid=id(target.project.projectId);
    const p=(await client.http<{projects:Project[]}>('GET','/v1/projects')).projects.find(x=>x.projectId===pid);
    if(!p || current!==client) return;
    if(p.projectPrompt===undefined) throw new Error('请更新网关至 0.43.0');
    const edit=(title:string,value='')=>vscode.window.showInputBox({title:target.project.name+' · '+title,value,
      prompt:'同一 Key 共享。留空清除，Esc 取消。多行文本可在桌面或网页编辑。',
      validateInput:s=>s.length>4000?'最多 4000 字':undefined});
    if ([p.projectPrompt?.before,p.projectPrompt?.after].some(s=>s?.includes('\n'))) throw new Error('当前为多行提示词，请在桌面或网页编辑以保留换行。');
    const before=await edit('前置提示词',p.projectPrompt?.before);
    if(before===undefined || current!==client)return;
    const after=await edit('后置提示词',p.projectPrompt?.after);
    if(after===undefined || current!==client)return;
    await client.http('PUT','/v1/projects/'+encodeURIComponent(pid)+'/prompt',{before,after});
    void vscode.window.showInformationMessage('已保存项目提示词');
  });
  command('start', async (entry) => {
    const client = requireClient();
    const target = entry?.kind === 'project' ? entry : (await vscode.window.showQuickPick((await tree.roots()).map((e) =>
      ({ label: String(e.label), entry: e })), { title: '选择 SmartRouter 项目' }))?.entry;
    if (!target || current !== client) return;
    const choices = policy?.nativeOnly ? [] : [{ label: 'Codex · CloudCLI', native: false,
      description: policy?.codexWorkspaceOnly ? '工作区写入 · Key 策略限制' : '可切换工作区写入和完全放行' }];
    if (policy?.native) choices.unshift({ label: 'Codex 原生 · VPS', description: policy.nativeFullAccess ? '可切换原生完全放行 · Goal、审阅与直接插话' : '沙箱执行 · 计划、Goal、审阅与直接插话', native: true });
    const choice = await vscode.window.showQuickPick(choices, { title: '选择执行方式 · ' + safeLabel(target.project.name) });
    if (!choice || current !== client) return;
    await startChat(client, target.project, choice.native);
  });
  command('selection', async () => {
    const panel = session();
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty || !['file', RemoteDocuments.scheme].includes(editor.document.uri.scheme)) {
      throw new Error('请在本机或 VPS 文件中选中一段文本。');
    }
    const { selection, document } = editor;
    const end = selection.end.line + (selection.end.character === 0 ? 0 : 1);
    const quoted = quoteSelection(document.uri.path, selection.start.line + 1, end, document.getText(selection));
    const ok = await vscode.window.showInformationMessage('添加到「' + panel.title + '」的草稿？', {
      modal: true, detail: '只加入选中文字与文件名。请在点击发送前检查隐私和凭据。\n' + quoted.slice(0, 340),
    }, '添加到草稿');
    if (ok && panels.get(panel.session) === panel) panel.insert(quoted);
  });

  context.subscriptions.push({ dispose: disconnect });
  context.subscriptions.push(context.secrets.onDidChange(async ({ key }) => {
    if (key !== secretName || !current || saving) return;
    const client = current;
    const next = await context.secrets.get(secretName);
    if (client !== current) return;
    try {
      const ticket = next && parseTicket(next);
      if (!ticket || ticket.id !== client.ticket.id || ticket.origin !== client.ticket.origin) disconnect();
    } catch { disconnect(); }
  }));
  if (vscode.workspace.isTrusted) {
    const initial = epoch;
    void context.secrets.get(secretName).then((key) => {
      if (key && initial === epoch) void attach(key, false).catch(report);
    });
  }
}

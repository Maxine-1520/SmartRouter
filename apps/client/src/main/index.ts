import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { BrowserWindow, Menu, Notification, Tray, app, clipboard, dialog, ipcMain, nativeImage, powerMonitor, shell } from 'electron';
import type { Attachment, ConnState, ContextEngine, EffectiveContext, Interjection, RunningReply, ScheduledMessage, SearchResult, HistoryPage, Frame, Me, ModelOption, PermissionAnswer, Project, Provider, ProviderOption, QuotaView, SendOptions, SessionSummary, UsageSummary } from '../shared/types';
import { runningList } from '../shared/types';
import { diagLog, diagPath, diagStartup, watchWindow } from './diag';
import { GatewayClient, GatewayHttpError } from './gateway';
import { HostBridge } from './hostbridge';
import { KeyStore, MAX_KEYS } from './keys';
import { keepLegacyDataDir, migrateUserData } from './migrate';
import { Settings } from './settings';
import { parseTicket } from './ticket';
import { Connections } from './connections';
import { chooseExit, finishTasks } from './exit';

import { WorkspaceController } from './workspaceIpc';
import { registerArtifactIpc } from './artifact-ipc';
import { registerFolderIpc } from './workspaceBinding';
import { closeBrowserPreview, registerBrowserPreview } from './browserPreview';
import type { Skill } from '../shared/types';

let window: BrowserWindow | undefined;
let workspace: WorkspaceController;
let artifacts: ReturnType<typeof registerArtifactIpc> | undefined;
let projectRevision = 0;
function resetWorkspace() {
  projectRevision++;
  closeBrowserPreview();
  workspace?.reset();
}
let keys: KeyStore;
let client: GatewayClient | undefined;
let bridge: HostBridge;
let connections: Connections;
let settings: Settings;
/** 这次启动是否开着显卡加速（改设置后要重启才生效） */
let gpu = true;
let tray: Tray | undefined;
let quitting = false;
let finished = false;
let systemEnding = false;
/** 对话标题（由界面同步过来），用于完成通知 */
const titles = new Map<string, string>();

/** 保存的 Key 用不了（例如网关升级前的旧格式）时的原因，显示在连接状态里 */
let keyError: string | undefined;
const idle = (): ConnState => ({ status: 'disconnected', keyId: null, attempts: 0, outbox: 0, host: { state: 'offline' }, error: keyError });
const send = (channel: string, payload: unknown) => window?.webContents.send(channel, payload);
const foreground = () => client ? connections.state(client.ticket.id) ?? idle() : idle();
const pushState = () => send('conn:state', foreground());

function requireClient(): GatewayClient {
  if (!client) throw new Error('尚未连接服务器');
  return client;
}

const enc = encodeURIComponent;
const iconPath = () => join(__dirname, '../../resources/icon.png');

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** 托盘图标从启动起就在，"隐藏到托盘"随时有地方回来。 */
function setupTray() {
  if (tray) return;
  try {
    tray = new Tray(nativeImage.createFromPath(iconPath()).resize({ width: 16, height: 16 }));
    tray.setToolTip('SmartRouter Client');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: showWindow },
      { type: 'separator' },
      // 界面卡死时窗口里什么都点不了，托盘菜单仍然可用
      gpu
        ? { label: '关闭显卡加速并重启（界面卡死时用）', click: () => relaunch(false) }
        : { label: '打开显卡加速并重启', click: () => relaunch(true) },
      { label: '打开诊断记录', click: () => openDiagnostics() },
      { type: 'separator' },
      { label: '退出 SmartRouter Client', click: () => app.quit() },
    ]));
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
  } catch {
    tray = undefined;
  }
}

/** 一轮对话结束时，窗口不在前台（最小化、在托盘里或被别的窗口挡住）就弹系统通知。 */
function notifyDone(owner: GatewayClient, frame: { kind?: unknown; sessionId?: unknown; aborted?: unknown }) {
  if (frame.kind !== 'complete' || frame.aborted || typeof frame.sessionId !== 'string') return;
  if (!settings.get().notifyOnDone || !Notification.isSupported()) return;
  if (window && window.isVisible() && window.isFocused() && !window.isMinimized()) return;
  const sessionId = frame.sessionId;
  const n = new Notification({ title: 'Claude 已完成', body: titles.get(sessionId) ?? '一个对话已经回复完毕', icon: iconPath() });
  n.on('click', () => {
    showWindow();
    if (owner === client) send('app:openSession', sessionId);
  });
  n.show();
}

function stopTasks(reason: string, timeoutMs = 1500) {
  if (reason === '关机') systemEnding = true;
  if (!connections || quitting) return;
  void finishTasks(connections.clients(), 'stop', timeoutMs);
}

function exitChoice(restart: boolean) {
  return chooseExit(systemEnding ? 'stop' : settings.get().exitBehavior, connections.clients(), (buttons, detail) =>
    dialog.showMessageBoxSync({
      type: 'question', message: restart ? '重启 SmartRouter？' : '退出 SmartRouter？',
      buttons, detail, defaultId: buttons.length - 1, cancelId: buttons.length - 1,
    }));
}

function exitClient(restart: boolean, mode: 'keep' | 'stop') {
  if (quitting) return;
  quitting = true;
  void finishTasks(connections.clients(), mode).then(failures => {
    if (failures) {
      diagLog('退出时有 ' + failures + ' 个连接未确认任务处理');
      if (mode === 'keep') dialog.showMessageBoxSync({ type: 'warning', message: '有 ' + failures + ' 个连接未确认保留任务，网关可能按掉线处理。' });
    }
    for (const c of connections.clients()) connections.disconnect(c.ticket.id);
    try { bridge.grants.reset(); } catch (e) { diagLog('退出时清理 SSH 授权失败：' + (e as Error).message); }
    finished = true;
    if (restart) {
      app.relaunch();
      app.exit(0);
    } else app.quit();
  });
}

function relaunch(hardwareAcceleration?: boolean) {
  if (quitting) return;
  const mode = exitChoice(true);
  if (mode === 'cancel') return;
  if (hardwareAcceleration !== undefined) settings.set({ hardwareAcceleration });
  exitClient(true, mode);
}

function openDiagnostics() {
  diagLog('打开诊断记录');
  shell.showItemInFolder(diagPath());
}

/** 打包后 OpenSSH 安装包在 resources 目录；开发时在 apps/client/resources。 */
function opensshPayload(): string {
  const packaged = join(process.resourcesPath ?? '', 'openssh', 'OpenSSH-Win64.zip');
  return existsSync(packaged) ? packaged : join(app.getAppPath(), 'resources', 'openssh', 'OpenSSH-Win64.zip');
}

// 中文名时期（SmartRouter客户端）的数据目录照旧用；更早改名前（claudefans 客户端）保存的 Key 与设置复制过来
keepLegacyDataDir('SmartRouter客户端');
migrateUserData('claudefans 客户端', 'keys.json');

if (!app.requestSingleInstanceLock()) app.quit();
else {
  // 显卡加速必须在 ready 之前决定，所以设置在这里就读
  settings = new Settings(app.getPath('userData'));
  gpu = settings.get().hardwareAcceleration;
  if (!gpu) app.disableHardwareAcceleration();
  diagStartup(gpu);
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start).catch((error) => {
    console.error(error);
    app.quit();
  });
}

function createWindow() {
  window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    title: 'SmartRouter Client',
    icon: join(__dirname, '../../resources/icon.png'),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    // 一体式标题栏：系统的最小化/最大化/关闭按钮叠在界面右上角，颜色随主题切换
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#f7f7f7', symbolColor: '#606060', height: 36 },
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.once('ready-to-show', () => window?.show());
  // 卡死、界面进程或显卡进程崩溃时记录诊断信息并提示（可一键关闭显卡加速重启）
  watchWindow(window, { gpu, disableGpuAndRelaunch: () => relaunch(false) });
  // Windows 注销或关机：尽量在进程被结束前通知网关停止任务（来不及也有网关的掉线宽限期兜底）
  window.on('query-session-end', () => void stopTasks('关机'));
  window.on('session-end', () => void stopTasks('关机', 800));
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void window.loadFile(join(__dirname, '../renderer/index.html'));
  window.webContents.on('render-process-gone', () => { artifacts?.reset(); resetWorkspace(); });
  window.webContents.on('did-start-navigation', (_e, _url, inPage, main) => {
    if (main && !inPage) { artifacts?.reset(); resetWorkspace(); }
  });
  // 先问退出方式，等 renderer 的未保存文件检查通过并真正关窗后才处理任务。
  let choice: 'stop' | 'keep' = 'stop';
  window.on('close', event => {
    if (finished || systemEnding) return;
    const mode = exitChoice(false);
    if (mode === 'cancel') event.preventDefault();
    else choice = mode;
  });
  window.on('closed', () => {
    window = undefined;
    artifacts?.reset();
    resetWorkspace();
    exitClient(false, systemEnding ? 'stop' : choice);
  });
}

function onState(c: GatewayClient) {
  if (c.state().status === 'disconnected' && !quitting) {
    try { keys.enable(c.ticket.id, false); } catch (e) { diagLog((e as Error).message); }
  }
  if (client !== c) return;
  artifacts?.refresh();
  if (c.state().status === 'disconnected' || c.state().policy?.host === false) resetWorkspace();
  pushState();
}

function onFrame(c: GatewayClient, frame: Frame) {
  if (c !== client) return;
  if (frame.kind === 'cf_projects_changed' && (frame.removed || frame.removedProject || frame.removedSession)) artifacts?.reset();
  if (frame.kind === 'cf_projects_changed' && (frame.removed || frame.removedProject)) {
    resetWorkspace();
  }
  if (frame.kind === 'cf_projects_changed' && typeof frame.folderProject === 'string' && typeof frame.folderRevision === 'number') {
    projectRevision++;
    workspace.folderChanged(c.ticket.id, frame.folderProject, frame.folderRevision);
  }
  send('chat:frame', frame);
  notifyDone(c, frame);
}

function selectCurrent() {
  const id = keys.current()?.id;
  const next = id ? connections.get(id) : undefined;
  if (next !== client) {
    client?.leaveView();
    artifacts?.reset();
    resetWorkspace();
    titles.clear();
    client = next;
  }
  keyError = undefined;
  pushState();
}

function online(id: string, on: boolean) {
  if (quitting) throw new Error('客户端正在退出');
  const ticket = on ? keys.ticket(id) : undefined;
  keys.enable(id, on);
  if (ticket) connections.connect(ticket);
  else connections.disconnect(id);
  if (id === keys.current()?.id) selectCurrent();
}

async function start() {
  workspace = new WorkspaceController(app.getPath('userData'), () => window, () => client?.ticket.id, app.getAppPath(), () => client?.ticket.origin);
  workspace.register();
  artifacts = registerArtifactIpc(() => window, () => client);
  registerFolderIpc(workspace, () => window, () => client, () => { projectRevision++; });
  app.once('will-quit', registerBrowserPreview(() => window));
  keys = new KeyStore(app.getPath('userData'));
  app.setAppUserModelId('io.github.claudefans.client');
  bridge = new HostBridge(opensshPayload(), join(app.getPath('userData'), 'hostbridge'));
  try { bridge.grants.reset(); } catch (e) { diagLog('清理旧 SSH 授权失败：' + (e as Error).message); }
  connections = new Connections(bridge, onState, onFrame, diagLog);
  const handle = <A extends unknown[], R>(channel: string, fn: (...args: A) => R) => ipcMain.handle(channel, (_e, ...args) => fn(...(args as A)));

  handle('keys:current', () => keys.current());
  handle('keys:list', () => ({
    ...keys.list(),
    connections: Object.fromEntries(connections.clients().map(c => [c.ticket.id, connections.state(c.ticket.id)])),
  }));
  handle('keys:online', (id: string, on: boolean) => online(String(id), on === true));
  handle('keys:set', async (ticket: string, name?: string) => {
    // 先用新 Key 实际连一次，成功后才保存并切换过去
    const parsed = parseTicket(ticket);
    const { keys: kept } = keys.list();
    if (kept.length >= MAX_KEYS && !kept.some((k) => k.id === parsed.id)) throw new Error(`最多保存 ${MAX_KEYS} 把 Key，请先删除一把`);
    const probe = new GatewayClient(parsed);
    try {
      await probe.http('GET', '/v1/me');
    } catch (error) {
      throw new Error('无法用这把 Key 连接网关：' + (error as Error).message);
    }
    if (quitting) throw new Error('客户端正在退出');
    const saved = keys.set(ticket, name);
    connections.connect(parsed);
    selectCurrent();
    return saved;
  });
  handle('keys:use', (id: string) => {
    if (quitting) throw new Error('客户端正在退出');
    const ticket = keys.ticket(String(id));
    keys.use(ticket.id);
    connections.connect(ticket);
    selectCurrent();
  });
  handle('keys:remove', (id?: string) => {
    const target = id ?? keys.current()?.id;
    if (!target) return;
    keys.remove(target);
    connections.disconnect(target);
    selectCurrent();
  });

  handle('conn:connect', () => online(keys.current()?.id ?? '', true));
  handle('conn:disconnect', () => online(keys.current()?.id ?? '', false));
  handle('conn:state', foreground);
  handle('conn:installHostControl', () => connections.install());

  handle('api:me', () => requireClient().http<Me>('GET', '/v1/me'));
  handle('api:projects', async () => {
    const c = requireClient();
    const rev = ++projectRevision;
    const { projects } = await c.http<{ projects: Project[] }>('GET', '/v1/projects');
    if (client === c && rev === projectRevision) workspace.replace(c.ticket.id, c.state().policy?.host === false ? [] : projects);
    return projects;
  });
  handle('api:createProject', async (name: string, folder?: string) => {
    const c = requireClient();
    const selected = folder ? await workspace.selection(c.ticket.id, folder) : undefined;
    if (client !== c) throw new Error('连接已切换');
    const { project } = await c.http<{ project: Project }>('POST', '/v1/projects', { name, folder });
    if (client === c && selected && c.state().policy?.host !== false) {
      projectRevision++;
      workspace.forget(c.ticket.id, project.projectId);
      workspace.bind(c.ticket.id, project, selected);
    }
    return project;
  });
  const skills = (p: string, id?: string) => {
    if (!p || (id !== undefined && !/^[a-f0-9]{64}$/.test(id))) throw new Error('项目或技能无效');
    return '/v1/skills' + (id ? '/' + id : '') + '?projectId=' + enc(p);
  };
  handle('api:skills', async (p: string) => (await requireClient().http<{skills: Skill[]}>('GET', skills(p), undefined, 45000)).skills);
  handle('api:skill', (p: string, id: string) => requireClient().http('GET', skills(p, id), undefined, 45000));
  handle('api:toggleSkill', async (p: string, id: string, enabled: boolean) => (await requireClient().http<{skill: Skill}>('PUT', skills(p, id), { enabled }, 45000)).skill);
  handle('api:createSkill', async (p: string, input: unknown) => (await requireClient().http<{skill: Skill}>('POST', skills(p), input, 45000)).skill);
  handle('api:setPrompt', (projectId: string, before: string, after: string) => requireClient().http('PUT', '/v1/projects/' + enc(projectId) + '/prompt', { before, after }));
  handle('api:moveProject', (id: string, move: unknown, keyId: string, origin?: string) => {
    const c = requireClient();
    if (c.ticket.id !== keyId || c.ticket.origin !== origin || c.state().status !== 'connected') throw new Error('连接已切换');
    return c.http('PUT', '/v1/projects/' + enc(id) + '/order', move);
  });
  handle('api:pinProject', (id: string, pinned: boolean, keyId: string, origin?: string) => {
    const c = requireClient();
    if (c.ticket.id !== keyId || c.ticket.origin !== origin || c.state().status !== 'connected') throw new Error('连接已切换');
    return c.http('PUT', '/v1/projects/' + enc(id) + '/pin', { pinned });
  });
  handle('api:renameProject', (projectId: string, displayName: string) => requireClient().http('PUT', `/v1/projects/${enc(projectId)}`, { displayName }));
  handle('api:deleteProject', (projectId: string) => requireClient().http('DELETE', `/v1/projects/${enc(projectId)}`));
  handle('api:usage', (days: number) => requireClient().http<UsageSummary>('GET', `/v1/usage?days=${days}&tz=${new Date().getTimezoneOffset()}`, undefined, 60_000));
  handle('api:quota', (refresh?: boolean) => requireClient().http<QuotaView>('GET', `/v1/quota${refresh ? '?refresh=1' : ''}`, undefined, 60_000));
  handle('api:refreshQuota', () => requireClient().http<QuotaView>('POST', '/v1/quota/refresh', undefined, 90_000));
  const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv' };
  const uploadBuffer = (name: string, type: string, data: Buffer) => {
    if (data.length > 10 * 1024 * 1024) throw new Error(`${name} 超过 10 MB，无法上传`);
    return requireClient().upload<Attachment>(`/v1/assets?name=${enc(name)}&type=${enc(type)}`, data);
  };
  handle('api:pickAndUpload', async () => {
    const owner = requireClient();
    const r = await dialog.showOpenDialog(window!, { title: '选择要发送的文件', properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    const out: Attachment[] = [];
    const failed: Error[] = [];
    for (const file of r.filePaths.slice(0, 10)) {
      try {
        if (client !== owner) throw new Error('连接已切换，上传取消');
        if (statSync(file).size > 10 * 1024 * 1024) throw new Error(`${basename(file)} 超过 10 MB，无法上传`);
        out.push(await uploadBuffer(basename(file), MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', readFileSync(file)));
      } catch (e) {
        failed.push(e instanceof Error ? e : new Error(String(e)));
      }
    }
    // 个别文件失败不影响其他已经传好的（与手机一致）
    if (failed.length && !out.length) throw failed[0]!;
    if (failed.length) void dialog.showMessageBox(window!, { type: 'warning', message: `有 ${failed.length} 个文件没有上传成功`, detail: failed.map((e) => e.message).join('\n') });
    return out;
  });
  handle('api:uploadBytes', (name: string, type: string, data: Uint8Array) => uploadBuffer(String(name).slice(0, 200), String(type).slice(0, 100), Buffer.from(data)));
  // 聊天记录里图片的缩略图：图片已清理（或网关太旧没有这个接口）时返回 null，界面改显示文件图标
  handle('api:assetImage', (path: string) =>
    requireClient()
      .http<{ dataUrl?: unknown }>('GET', `/v1/assets/image?path=${encodeURIComponent(String(path))}`, undefined, 60_000)
      .then(
        (r) => (typeof r?.dataUrl === 'string' && r.dataUrl.startsWith('data:image/') ? r.dataUrl : null),
        (e) => (e instanceof GatewayHttpError && e.status === 404 ? null : Promise.reject(e)),
      ),
  );
  handle('api:pickFolder', async () => {
    const c = requireClient();
    if (c.state().policy?.host === false) throw new Error('当前 Key 未授权本机回连');
    const result = await dialog.showOpenDialog(window!, { title: '选择这个项目在本机的文件夹', properties: ['openDirectory', 'createDirectory'] });
    if (client !== c || c.state().policy?.host === false) throw new Error('连接或权限已切换，请重新选择');
    const folder = result.canceled ? undefined : result.filePaths[0];
    if (folder) await workspace.pick(c.ticket.id, folder);
    return folder ?? null;
  });
  handle('api:sessions', (projectId: string, offset = 0) =>
    requireClient().http<{ sessions: SessionSummary[]; hasMore?: boolean; total?: number }>('GET', `/v1/projects/${enc(projectId)}/sessions?limit=50&offset=${offset}`));
  handle('api:createSession', (projectId: string, provider?: Provider, engine?: 'native') =>
    requireClient().http<{ sessionId: string }>('POST', engine === 'native' ? '/v1/codex/sessions' : '/v1/sessions', provider && provider !== 'claude' ? { projectId, provider } : { projectId }));
  handle('api:codexGoal', (sessionId: string) => requireClient().http('GET', `/v1/sessions/${enc(sessionId)}/codex/goal`, undefined, 60_000));
  handle('api:changeGoal', (sessionId: string, action: string, revision: string) =>
    requireClient().http('POST', `/v1/sessions/${enc(sessionId)}/codex/goal/control`, { action, revision }, 60_000));
  handle('api:forkCodex', (sessionId: string) => requireClient().http('POST', `/v1/sessions/${enc(sessionId)}/codex/fork`, {}, 90_000));
  handle('api:sessionSummary', async (id: string) => {
    const { summary, title, provider } = await requireClient().http<SessionSummary>('GET','/v1/sessions/'+enc(id));
    return {id,summary,title,provider};
  });
  handle('api:cancelTaskReply', (sid:string, id:string, source:string, keyId:string, origin?:string) => {
    const c = requireClient();
    if (c.ticket.id !== keyId || c.ticket.origin !== origin || c.state().status !== 'connected') throw new Error('连接已切换');
    return c.http('POST','/v1/sessions/'+enc(sid)+'/tasks',{id,source,event:'cancel'});
  });
  handle('api:sessionProvider', async (sessionId: string): Promise<Provider> => {
    const { provider } = await requireClient().http<{ provider?: string }>('GET', `/v1/sessions/${encodeURIComponent(sessionId)}`);
    return provider === 'codex' || provider === 'agy' ? provider : 'claude';
  });
  handle('api:providers', async () => {
    try {
      return (await requireClient().http<{ providers: ProviderOption[] }>('GET', '/v1/providers?agy=1')).providers;
    } catch (error) {
      // 网关 0.24.0 以前只有 Claude
      if (error instanceof GatewayHttpError && error.status === 404) return [{ id: 'claude', label: 'Claude Code', ready: true }] satisfies ProviderOption[];
      throw error;
    }
  });
  handle('api:history', (sessionId: string, page?: { limit?: number; offset?: number; turns?: boolean; process?: string }) => {
    const limit = Math.min(500, Math.max(1, Math.floor(Number(page?.limit) || 150)));
    const offset = Math.max(0, Math.floor(Number(page?.offset) || 0));
    return requireClient().http<HistoryPage>('GET', `/v1/sessions/${enc(sessionId)}/messages?limit=${limit}&offset=${offset}${page?.turns ? '&view=turns' : page?.process ? '&process=' + enc(page.process) : ''}`, undefined, 60_000).catch(error => {
      // Electron 的 invoke 不保留 Error 自定义字段。只为不可访问的会话传递稳定标记。
      if (error instanceof GatewayHttpError && [401, 403, 404].includes(error.status)) throw new Error('SESSION_ACCESS_REVOKED');
      throw error;
    });
  });
  handle('api:renameSession', (sessionId: string, summary: string) => requireClient().http('PUT', `/v1/sessions/${enc(sessionId)}`, { summary }));
  handle('api:archiveSession', (sessionId: string) => requireClient().http('DELETE', `/v1/sessions/${enc(sessionId)}`));
  handle('api:search', async (q: string) => (await requireClient().http<{ results: SearchResult[] }>('GET', `/v1/search?q=${enc(String(q).slice(0, 200))}`, undefined, 30_000)).results);
  handle('api:context', (engine: ContextEngine, model?: string) =>
    requireClient().http<EffectiveContext>('GET', '/v1/context?engine=' + enc(engine) + '&model=' + enc(model ?? '')));
  handle('api:models', async (provider?: Provider, native?: boolean) => {
    const data = await requireClient().http<{ models?: { OPTIONS?: ModelOption[] } }>('GET', provider && provider !== 'claude' ? `/v1/models?provider=${provider}${native ? '&native=1' : ''}` : '/v1/models');
    return data.models?.OPTIONS ?? [];
  });

  ipcMain.on('chat:watch', (_e, sessionId: string) => client?.watch(sessionId));
  ipcMain.on('chat:unwatch', (_e, sessionId: string) => client?.unwatch(sessionId));
  handle('chat:send', (sessionId: string, content: string, options: SendOptions, followUpKey?: string) =>
    requireClient().send(sessionId, content, options, followUpKey));
  ipcMain.on('chat:abort', (_e, sessionId: string) => client?.abort(sessionId));
  ipcMain.on('chat:stopTask', (_e, sessionId: string, taskId: string) => client?.stopTask(String(sessionId), String(taskId)));
  handle('api:running', async () => runningList(await requireClient().http<RunningReply>('GET', '/v1/running')));
  handle('chat:sendNow', (sessionId: string, content: string, options: SendOptions) => requireClient().sendNow(sessionId, content, options));
  handle('chat:interject', (sessionId: string, content: string, folderRevision?: number) =>
    requireClient().interject(sessionId, String(content).slice(0, 20_000), folderRevision));
  handle('api:scheduled', async (sessionId?: string) =>
    (await requireClient().http<{ scheduled: ScheduledMessage[] }>('GET', sessionId ? `/v1/sessions/${enc(sessionId)}/scheduled` : '/v1/scheduled')).scheduled);
  handle('api:schedule', async (sessionId: string, content: string, scheduledFor: string, options: SendOptions) =>
    (await requireClient().http<{ scheduled: ScheduledMessage }>('POST', `/v1/sessions/${enc(sessionId)}/scheduled`, { content, scheduledFor, options })).scheduled);
  handle('api:cancelScheduled', (sessionId: string, id: string) => requireClient().http('DELETE', `/v1/sessions/${enc(sessionId)}/scheduled/${enc(id)}`));
  handle('api:interjections', async (sessionId: string) => (await requireClient().http<{ interjections: Interjection[] }>('GET', `/v1/sessions/${enc(sessionId)}/interjections`)).interjections);
  ipcMain.on('chat:answer', (_e, a: PermissionAnswer) => client?.answer(a.requestId, a.allow, a.updatedInput, a.message));

  // 睡眠前停止任务；唤醒后只重新连上，不自动继续
  powerMonitor.on('suspend', () => void stopTasks('睡眠'));
  powerMonitor.on('shutdown', () => void stopTasks('关机', 800));
  powerMonitor.on('resume', () => connections.clients().forEach(c => c.nudge(true)));
  powerMonitor.on('unlock-screen', () => connections.clients().forEach(c => c.nudge()));
  ipcMain.on('net:online', () => connections.clients().forEach(c => c.nudge()));
  ipcMain.on('window:chrome', (_e, colors: { color: string; symbol: string; bg: string }) => {
    if (!window || !/^#[0-9a-f]{6}$/i.test(colors.color) || !/^#[0-9a-f]{6}$/i.test(colors.symbol)) return;
    try {
      window.setTitleBarOverlay({ color: colors.color, symbolColor: colors.symbol, height: 36 });
      window.setBackgroundColor(colors.bg);
    } catch {
      /* 非 Windows 平台没有标题栏叠加层 */
    }
  });

  handle('settings:get', () => settings.get());
  handle('settings:set', (patch: unknown) => settings.set(patch));
  handle('app:openDiagnostics', () => openDiagnostics());
  handle('app:relaunch', () => relaunch());
  handle('window:hideToTray', () => {
    if (!window || !tray) return false;
    window.hide();
    return true;
  });
  ipcMain.on('chat:titles', (_e, list: unknown) => {
    if (!Array.isArray(list)) return;
    titles.clear();
    for (const item of list.slice(0, 5000)) {
      const [id, title] = Array.isArray(item) ? item : [];
      if (typeof id === 'string' && typeof title === 'string') titles.set(id, title.slice(0, 120));
    }
  });
  // 复制消息：纯文本给普通输入框，HTML（含 Word 公式）给 Word，一次写入
  handle('clipboard:writeRich', (payload: unknown) => {
    const { text, html } = (payload ?? {}) as { text?: unknown; html?: unknown };
    if (typeof text !== 'string' || typeof html !== 'string') throw new Error('剪贴板数据无效');
    if (Buffer.byteLength(text) + Buffer.byteLength(html) > 32 * 1024 * 1024) throw new Error('复制内容过大，请缩小选区后重试');
    clipboard.write({ text, html });
  });

  setupTray();
  createWindow();
  for (const id of keys.enabledIds()) {
    try { connections.connect(keys.ticket(id)); }
    catch (error) {
      if (id === keys.current()?.id) keyError = (error as Error).message;
      diagLog('读取保存的 Key 失败：' + (error as Error).message);
    }
  }
  if (!keyError) selectCurrent();
  else pushState();
}

app.on('before-quit', (event) => {
  if (finished || !connections) return;
  event.preventDefault();
  if (quitting) return;
  if (window && !systemEnding && !window.webContents.isCrashed()) window.close();
  else {
    const mode = exitChoice(false);
    if (mode !== 'cancel') exitClient(false, mode);
  }
});

app.on('window-all-closed', () => {
  if (!quitting) app.quit();
});

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { connectionFiles, hostHandshake } from './connectionJobs';
import { BrowserWindow, Menu, Notification, Tray, app, clipboard, dialog, ipcMain, nativeImage, powerMonitor, shell } from 'electron';
import type { ConnState, Frame, HostControlState, Me, PermissionAnswer } from '../shared/types';
import { forwardCodex, registerCodexApi, sessions } from './workspaceGateway';
import { WorkspaceController } from './workspaceIpc';
import { diagLog, diagPath, diagStartup, watchWindow } from './diag';
import { GatewayClient, GatewayHttpError } from './gateway';
import { HostBridge } from './hostbridge';
import { KeyStore, MAX_KEYS } from './keys';
import { keepLegacyDataDir, migrateUserData } from './migrate';
import { Settings } from './settings';
import { parseTicket, type Ticket } from './ticket';
import { readChatLink } from '../shared/chatLink';
import { closeBrowserPreview, registerBrowserPreview } from './browserPreview';

let window: BrowserWindow | undefined;
const fromArgs = (args: string[]) => args.map(readChatLink).find((item) => !!item);
let pendingLink = fromArgs(process.argv);
let workspace: WorkspaceController;
let keys: KeyStore;
let client: GatewayClient | undefined;
let bridge: HostBridge;
let host: HostControlState = { state: 'offline' };
let installing = false;
let settings: Settings;
/** 这次启动是否开着显卡加速（改设置后要重启才生效） */
let gpu = true;
let tray: Tray | undefined;
/** 退出前已经通知网关停止任务，第二次 before-quit 直接放行 */
let quitting = false;
let closeGuard = false;
let responsive = true;
let closing = false;

/** Let a healthy renderer check unsaved edits, local drafts and remote tasks. */
function confirmWindowClose(quit: boolean|'toggleGpu'): boolean {
  if (closing || quitting || !closeGuard || !responsive || !window || window.isDestroyed() || window.webContents.isCrashed()) return false;
  if (quit) showWindow();
  window.webContents.send('app:closeRequest', quit);
  return true;
}
/** 对话标题（由界面同步过来），用于完成通知 */
const titles = new Map<string, string>();

/** 保存的 Key 用不了（例如网关升级前的旧格式）时的原因，显示在连接状态里 */
let keyError: string | undefined;
const idle = (): ConnState => ({ status: 'disconnected', keyId: null, attempts: 0, outbox: 0, host, error: keyError });
const send = (channel: string, payload: unknown) => window?.webContents.send(channel, payload);
const pushState = () => send('conn:state', client ? { ...client.state(), gatewayOrigin:client.ticket.origin, host } : idle());

function requireClient(): GatewayClient {
  if (!client) throw new Error('尚未连接服务器');
  return client;
}

const iconPath = () => join(__dirname, '../../resources/icon.png');

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function requestGraphicsRestart() {
  if (quitting || closing || confirmWindowClose('toggleGpu')) return;
  // If the renderer has crashed or hung, do not depend on a renderer modal.
  const response = dialog.showMessageBoxSync({
    type:'warning', title:'SmartRouter', message:gpu ? '关闭硬件加速并重启？' : '开启硬件加速并重启？',
    detail:'当前无法检查工作区。未保存的文件编辑、对话草稿和本机队列将丢失，正在运行的任务可能中断。',
    buttons:['取消','仍然重启'], defaultId:0, cancelId:0, noLink:true,
  });
  if (response === 1) relaunch(!gpu);
}

/** 托盘图标从启动起就在，"隐藏到托盘"随时有地方回来。 */
function setupTray() {
  if (tray) return;
  try {
    tray = new Tray(nativeImage.createFromPath(iconPath()).resize({ width: 16, height: 16 }));
    tray.setToolTip('SmartRouter');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: showWindow },
      { type: 'separator' },
      // 界面卡死时窗口里什么都点不了，托盘菜单仍然可用
      gpu
        ? { label: '关闭显卡加速并重启（界面卡死时用）', click: requestGraphicsRestart }
        : { label: '打开显卡加速并重启', click: requestGraphicsRestart },
      { label: '打开诊断记录', click: () => openDiagnostics() },
      { type: 'separator' },
      { label: '退出 SmartRouter', click: () => { if (!confirmWindowClose(true)) app.quit(); } },
    ]));
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
  } catch {
    tray = undefined;
  }
}

/** 一轮对话结束时，窗口不在前台（最小化、在托盘里或被别的窗口挡住）就弹系统通知。 */
function notifyDone(frame: { kind?: unknown; sessionId?: unknown; aborted?: unknown }) {
  if (frame.kind !== 'complete' || frame.aborted || typeof frame.sessionId !== 'string') return;
  if (!settings.get().notifyOnDone || !Notification.isSupported()) return;
  if (window && window.isVisible() && window.isFocused() && !window.isMinimized()) return;
  const sessionId = frame.sessionId;
  const n = new Notification({ title: 'Codex 已完成', body: titles.get(sessionId) ?? '一个对话已经回复完毕', icon: iconPath() });
  n.on('click', () => {
    showWindow();
    send('app:openSession', sessionId);
  });
  n.show();
}

/** 退出、睡眠、关机前通知网关停止这把 Key 的全部任务。 */
async function stopTasks(reason: string, timeoutMs = 1_500) {
  if (!client) return;
  try {
    await client.stopAll(timeoutMs);
  } catch (error) {
    console.error(`停止任务失败（${reason}）`, error);
  }
}

/** 重启客户端；传入 hardwareAcceleration 时先改设置。界面卡死时也能用：不经过窗口关闭流程，直接退出再启动。 */
function relaunch(hardwareAcceleration?: boolean) {
  if (quitting || closing) return;
  if (hardwareAcceleration !== undefined) settings.set({ hardwareAcceleration });
  diagLog(hardwareAcceleration === undefined ? '重启客户端' : `显卡加速改为${hardwareAcceleration ? '开' : '关'}，重启客户端`);
  quitting = true;
  workspace?.closeTerminals();
  void stopTasks('重启').finally(() => {
    client?.stop();
    app.relaunch();
    app.exit(0);
  });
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
if (!app.commandLine.hasSwitch('user-data-dir')) {
  keepLegacyDataDir('SmartRouter客户端');
  migrateUserData('claudefans 客户端', 'keys.json');
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  // 显卡加速必须在 ready 之前决定，所以设置在这里就读
  settings = new Settings(app.getPath('userData'));
  gpu = settings.get().hardwareAcceleration;
  if (!gpu) app.disableHardwareAcceleration();
  diagStartup(gpu);
  app.on('second-instance', (_event, argv) => {
    showWindow();
    const link = fromArgs(argv);
    if (link) {
      pendingLink = link;
      send('app:linkPending', undefined);
    }
  });
  app.whenReady().then(start).catch((error) => {
    console.error(error);
    app.quit();
  });
}

function createWindow() {
  window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 800,
    minHeight: 540,
    title: 'SmartRouter',
    icon: join(__dirname, '../../resources/icon.png'),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    // 一体式标题栏：系统的最小化/最大化/关闭按钮叠在界面右上角，颜色随主题切换
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#ffffff', symbolColor: '#454545', height: 36 },
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // File tabs, terminals and dialogs must receive Ctrl+W before any window
  // close shortcut. The tray keeps its own explicit context menu.
  window.removeMenu();
  window.once('ready-to-show', () => window?.show());
  // 卡死、界面进程或显卡进程崩溃时记录诊断信息并提示（可一键关闭显卡加速重启）
  watchWindow(window, { gpu, disableGpuAndRelaunch: () => relaunch(false) });
  // Windows 注销或关机：尽量在进程被结束前通知网关停止任务（来不及也有网关的掉线宽限期兜底）
  window.on('close', (e) => { if (confirmWindowClose(false)) e.preventDefault(); });
  window.on('unresponsive', () => { responsive = false; });
  window.on('responsive', () => { responsive = true; });
  window.on('query-session-end', () => { closing = true; void stopTasks('关机'); });
  window.on('session-end', () => void stopTasks('关机', 800));
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void window.loadFile(join(__dirname, '../renderer/index.html'));
  window.webContents.on('render-process-gone', () => { closeBrowserPreview(); workspace.closeTerminals(); });
  window.webContents.on('did-start-navigation', (_e, _url, inPage, isMainFrame) => {
    if (isMainFrame && !inPage) { closeGuard = false; closeBrowserPreview(); workspace.closeTerminals(); }
  });
  window.on('closed', () => { closeBrowserPreview(); workspace.closeTerminals(); window = undefined; });
}

function setHost(next: HostControlState) {
  host = next;
  pushState();
}

function connect() {
  closeBrowserPreview();
  workspace.reset();
  client?.stop();
  let ticket: Ticket;
  try {
    ticket = keys.ticket();
    keyError = undefined;
  } catch (error) {
    client = undefined;
    keyError = (error as Error).message;
    pushState();
    return;
  }
  const c = new GatewayClient(ticket);
  client = c;
  titles.clear();
  host = { state: 'offline' };
  const active = () => client === c && c.state().status === 'connected' && !installing && !quitting;
  const prepareHost = hostHandshake(bridge, c, active, setHost);
  c.on('state', () => {
    if (client !== c) return;
    if (c.state().status !== 'connected' && !installing) host = { state: 'offline' };
    pushState();
  });
  c.on('frame', (frame: Frame) => {
    forwardCodex(c, frame, (next) => {
      if (client !== c) return;
      send('chat:frame', next);
      notifyDone(next);
    });
  });
  c.on('host-hello', (info) => void prepareHost(info));
  c.on('host-failed', (message: string) => {
    if (active()) setHost({ state: 'failed', message, alias: host.alias });
  });
  c.on('host-ready', (frame: { alias?: string }) => {
    if (active()) setHost({ state: 'ready', alias: frame.alias });
  });
  c.start();
}

async function start() {
  keys = new KeyStore(app.getPath('userData'));
  app.setAppUserModelId('io.github.claudefans.client');
  bridge = new HostBridge(opensshPayload(), join(app.getPath('userData'), 'hostbridge'));
  workspace = new WorkspaceController(app.getPath('userData'), () => window, () => client?.ticket.id);
  workspace.register();
  const unregisterPreview = registerBrowserPreview(() => window);
  app.once('will-quit', unregisterPreview);
  const handle = <A extends unknown[], R>(channel: string, fn: (...args: A) => R) => ipcMain.handle(channel, (e, ...args) => {
    if (e.sender !== window?.webContents || e.senderFrame !== e.sender.mainFrame) throw new Error('无效的请求来源');
    return fn(...(args as A));
  });
  registerCodexApi(handle, requireClient, workspace);

  handle('keys:current', () => keys.current());
  handle('keys:list', () => keys.list());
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
    const saved = keys.set(ticket, name);
    connect();
    return saved;
  });
  // 切换 Key：断开当前的，连上另一把（同一时间只连一把）
  handle('keys:use', (id: string) => {
    const before = keys.current()?.id;
    keys.use(String(id));
    if (before !== id || !client) connect();
  });
  handle('keys:remove', (id?: string) => {
    const before = keys.current()?.id;
    const target = typeof id === 'string' ? id : before;
    if (!target) return;
    workspace.projectAccess.forget(target);
    const next = keys.remove(target);
    if (target !== before) return;
    // 删的是当前 Key：断开，改连剩下的另一把（没有了就保持未连接）
    closeBrowserPreview();
    workspace.reset();
    client?.stop();
    client = undefined;
    keyError = undefined;
    setHost({ state: 'offline' });
    if (next) connect();
  });

  handle('conn:connect', () => connect());
  handle('conn:disconnect', () => {
    closeBrowserPreview();
    workspace.reset();
    client?.stop();
    client = undefined;
    setHost({ state: 'offline' });
  });
  handle('conn:state', () => (client ? { ...client.state(), gatewayOrigin:client.ticket.origin, host } : idle()));
  handle('conn:retryHost', (keyId: string) => {
    if (client?.ticket.id === keyId && host.state === 'failed' && !installing) client?.retryHost();
  });
  handle('conn:installHostControl', async () => {
    if (installing) return;
    installing = true;
    setHost({ ...host, state: 'installing', message: '请在弹出的窗口中确认管理员授权…' });
    try {
      await bridge.install();
      installing = false;
      // 安装后重新握手，走一遍正常的登记流程
      if (client) connect();
    } catch (error) {
      installing = false;
      diagLog('本机远程控制安装失败：' + (error as Error).message);
      setHost({ ...host, state: 'needs-install', message: (error as Error).message });
      throw error;
    }
  });

  handle('api:me', () => requireClient().http<Me>('GET', '/v1/me'));
  handle('api:pickAndUpload', async (keyId: string) => {
    const batch = connectionFiles(requireClient, keyId);
    const result = await dialog.showOpenDialog(window!, { title: '选择要发送的文件', properties: ['openFile', 'multiSelections'] });
    return result.canceled ? [] : batch.uploadSelection(result.filePaths);
  });
  handle('api:uploadBytes', (name: string, type: string, data: Uint8Array, keyId: string) =>
    connectionFiles(requireClient, keyId).upload(String(name).slice(0, 200), String(type).slice(0, 100), data));
  // 历史缩略图也不能把旧会话里的附件路径传给新连接。
  handle('api:assetImage', async (path: string, keyId: string) => {
    const batch = connectionFiles(requireClient, keyId);
    try {
      const result = await requireClient().http<{ dataUrl?: unknown }>('GET', '/v1/assets/image?path=' + encodeURIComponent(String(path)), undefined, 60_000);
      batch.check();
      return typeof result?.dataUrl === 'string' && result.dataUrl.startsWith('data:image/') ? result.dataUrl : null;
    } catch (error) {
      if (error instanceof GatewayHttpError && error.status === 404) return null;
      throw error;
    }
  });
  handle('api:pickFolder', async (keyId: string) => {
    const batch = connectionFiles(requireClient, keyId);
    const result = await dialog.showOpenDialog(window!, { title: '选择这个项目在本机的文件夹', properties: ['openDirectory', 'createDirectory'] });
    const path = result.filePaths[0];
    if (result.canceled || !path) return null;
    batch.check();
    await workspace.pick(keyId, path);
    batch.check();
    return path;
  });

  ipcMain.on('chat:watch', (_e, sessionId: string) => { if (client) sessions(client).watch(sessionId); });
  ipcMain.on('chat:unwatch', (_e, sessionId: string) => { if (client) sessions(client).unwatch(sessionId); });
  ipcMain.on('chat:abort', (_e, sessionId: string) => { if (client && sessions(client).known(sessionId)) client.abort(sessionId); });
  ipcMain.on('chat:stopTask', (_e, sessionId: string, taskId: string) => {
    if (client && sessions(client).known(sessionId)) client.stopTask(sessionId, String(taskId));
  });
  ipcMain.on('chat:answer', (_e, a: PermissionAnswer) => client?.answer(a.requestId, a.allow, a.updatedInput, a.message));

  // 睡眠前停止任务；唤醒后只重新连上，不自动继续
  powerMonitor.on('suspend', () => void stopTasks('睡眠'));
  powerMonitor.on('shutdown', () => void stopTasks('关机', 800));
  powerMonitor.on('resume', () => client?.nudge(true));
  powerMonitor.on('unlock-screen', () => client?.nudge());
  ipcMain.on('net:online', () => client?.nudge());
  ipcMain.on('window:chrome', (_e, colors: { color: string; symbol: string; bg: string }) => {
    if (!window || !colors || ![colors.color, colors.symbol, colors.bg].every((v) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v))) return;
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
  handle('app:relaunch', (mode:unknown) => relaunch(mode === 'toggleGpu' ? !gpu : undefined));
  ipcMain.on('window:closeGuard', (e, ready:unknown) => {
    if (e.sender === window?.webContents && e.senderFrame === e.sender.mainFrame) closeGuard = ready === true;
  });
  handle('window:action', (action: unknown) => {
    if (!window || window.isDestroyed()) return;
    if (action === 'fullscreen') window.setFullScreen(!window.isFullScreen());
    else if (action === 'close') { closing = true; window.close(); }
    else if (action === 'quit') app.quit();
  });
  handle('app:takeLink', () => {
    if (!pendingLink || !client) return undefined;
    const request = pendingLink;
    pendingLink = undefined;
    if (request.keyId !== client.ticket.id) throw new Error('该对话属于其他连接，请手动切换到对应 Key 后重新打开链接。');
    return request;
  });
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
  // 已保存 Key 时启动即连接
  if (keys.current()) connect();
}

// 退出前先请网关停止任务（最多等 1.5 秒），再真正退出
app.on('before-quit', (event) => {
  closing = true;
  workspace?.closeTerminals();
  if (quitting || !client) return;
  event.preventDefault();
  quitting = true;
  void stopTasks('退出').finally(() => {
    client?.stop();
    app.quit();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

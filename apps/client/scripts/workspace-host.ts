/**
 * This entry is bundled only by workspace-smoke.mjs. It never imports the
 * production boot sequence, KeyStore, or host bridge. IPC and renderer are real.
 */
import { join } from 'node:path';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import { registerCodexApi } from '../src/main/workspaceGateway';
import { WorkspaceController } from '../src/main/workspaceIpc';
import type { GatewayClient } from '../src/main/gateway';

const profile = join(__dirname, 'profile');
const folder = join(__dirname, 'fixture');
const keyId = 'fixture-key';
const now = new Date().toISOString();
const project = {
  projectId: 'fixture', path: '/fixture', displayName: 'desktop-workspace', localFolder: folder,
  sessions: [{ id: 'fixture-thread', summary: '检查标题格式', lastActivity: now, provider: 'codex' }],
  sessionMeta: { total: 1, hasMore: false },
};
const messages = [
  { id: 'question', kind: 'text', role: 'user', content: '把空白标题处理一下，并检查默认值。', timestamp: now },
  { id: 'answer', kind: 'text', role: 'assistant', content: '已更新 [标题函数](src/hello.ts#L2)，空白标题现在会回退到默认名称。', timestamp: now },
];
const view = { keyId, status: 'connected', attempts: 0, outbox: 0, host: { state: 'ready' } };
// Delay exactly one local-only first-message handoff while the test expands
// the file pane. No actual gateway, model invocation or network is involved.
const harness = globalThis as typeof globalThis & {
  finishDraft?: () => void; draftPosted?: boolean; accessPosts?: string[];
  checkReplacement?: () => Promise<unknown>;
};
harness.accessPosts = [];
const firstPrompt = '验证草稿交接';
const client = {
  ticket: { id: keyId, origin: 'https://localhost.invalid' },
  send(id: string, text: string, options: { permissionMode?: string }) {
    if (harness.draftPosted && ((id === 'fixture-thread' && text === '验证权限一') ||
        (id === 'fixture-created' && text === '验证权限二'))) {
      harness.accessPosts!.push(id + ':' + options?.permissionMode);
      return 'fixture-probe-' + harness.accessPosts!.length;
    }
    if (id !== 'fixture-created' || text !== firstPrompt || options?.permissionMode !== 'acceptEdits' || harness.draftPosted) {
      throw new Error('Unexpected fixture message');
    }
    harness.draftPosted = true;
    return 'fixture-message';
  },
  async http(method: string, route: string, body?: { projectId?: string; provider?: string; initialMessage?: string }) {
    if (method === 'POST' && route === '/v1/sessions' && body?.projectId === 'fixture' && body.provider === 'codex' &&
        body.initialMessage === firstPrompt && !harness.finishDraft && !harness.draftPosted) {
      return new Promise((resolve) => {
        harness.finishDraft = () => {
          delete harness.finishDraft;
          project.sessions.unshift({ id: 'fixture-created', summary: firstPrompt, provider: 'codex', lastActivity: new Date().toISOString() });
          project.sessionMeta.total = project.sessions.length;
          resolve({ sessionId: 'fixture-created', provider: 'codex' });
        };
      });
    }
    if (method !== 'GET') throw new Error('This fixture has no writeable gateway');
    if (route === '/v1/projects') return { projects: [project,
      { projectId: 'other', path: '/other', serverOnly: true, displayName: 'remote-project', sessions: [] },
    ] };
    if (route === '/v1/running') return { running: [] };
    if (route.startsWith('/v1/sessions/fixture-thread/messages?')) return { messages, total: messages.length, hasMore: false };
    if (route.startsWith('/v1/sessions/fixture-created/messages?')) return { messages: [], total: 0, hasMore: false };
    if (route.endsWith('/scheduled')) return { scheduled: [] };
    if (route.endsWith('/interjections')) return { interjections: [] };
    if (route.startsWith('/v1/skills')) return { skills: [
      { id: 'fixture-test', name: 'fixture-test', description: '本机测试技能', enabled: true, canToggle: false, scope: 'user' },
    ] };
    if (route === '/v1/providers') return { providers: [{ id: 'codex', label: 'Codex', ready: true,
      capabilities: { skills: true, serverOnly: true } }] };
    if (route === '/v1/models?provider=codex') return { models: { OPTIONS: [
      { value: 'gpt-5.5', label: 'GPT-5.5', effort: { default: 'high', values: [{ value: 'medium' }, { value: 'high' }] } },
    ] } };
    if (route.startsWith('/v1/quota')) return { codex: { state: 'unavailable', at: Date.now() } };
    return {};
  },
} as unknown as GatewayClient;

app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();
let window: BrowserWindow;
app.whenReady().then(async () => {
  window = new BrowserWindow({
    show: false, enableLargerThanScreen: true, width: 1440, height: 900, titleBarStyle: 'hidden', titleBarOverlay: { height: 36, color: '#f7f7f7' },
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false,
    },
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  let appPath = app.getAppPath();
  if (existsSync(join(__dirname, '.check-packaged-pty'))) {
    // Never fall through to the development installation when testing release
    // assets. The fixture still owns the window and all application data.
    appPath = join(__dirname, '..', 'release', 'win-unpacked', 'resources', 'app.asar');
    const unpacked = appPath + '.unpacked';
    const load = createRequire(join(unpacked, 'package.json'));
    const dependency = load.resolve('node-pty');
    if (!dependency.toLowerCase().startsWith(join(unpacked, 'node_modules', 'node-pty').toLowerCase())) {
      throw new Error('Release is missing the unpacked node-pty package');
    }
  }
  // The isolated hidden window has no desktop operator. Only accept the
  // exact test-local push prompt. No other native action can be approved.
  if (existsSync(join(__dirname, '.check-local-push'))) {
    dialog.showMessageBox = async (...args: unknown[]) => {
      const options = args.at(-1) as Electron.MessageBoxOptions;
      const local = options.defaultId === 1 && options.cancelId === 1 && options.title === 'Git'
        && options.message === '将已提交的更改推送到远端？'
        && /^本机 · origin\.git\n\n[a-f0-9]{10} → origin\/main\n\n/.test(options.detail ?? '');
      if (local) writeFileSync(join(__dirname, '.local-push-confirmed'), 'confirmed');
      return { response: local ? 0 : 1, checkboxChecked: false };
    };
  }
  const workspace = new WorkspaceController(profile, () => window, () => keyId, appPath);
  workspace.register();
  await workspace.pick(keyId, folder);
  workspace.bind(keyId, project, await workspace.selection(keyId, folder));
  // Test an identity change at a fixed path in a disposable, separate binding.
  // Never move the active Git/terminal folder or any real user directory.
  harness.checkReplacement = async () => {
    const localFolder = join(__dirname, 'same-name');
    const sibling = { ...project, projectId: 'fixture-replaced', localFolder };
    const binding = { keyId, projectId: sibling.projectId, folder: localFolder, origin: client.ticket.origin };
    mkdirSync(localFolder);
    await workspace.pick(keyId, localFolder);
    workspace.bind(keyId, sibling, await workspace.selection(keyId, localFolder));
    try {
      await workspace.projectAccess.set(binding, 'bypassPermissions');
      const original = await workspace.projectAccess.get(binding);
      renameSync(localFolder, join(__dirname, 'original-test-folder'));
      mkdirSync(localFolder);
      return [original, await workspace.projectAccess.get(binding)];
    } finally { workspace.forget(keyId, sibling.projectId); }
  };
  window.on('closed', () => workspace.reset());
  const handle = <A extends unknown[], R>(channel: string, fn: (...args: A) => R) =>
    ipcMain.handle(channel, (_event, ...args) => fn(...args as A));
  registerCodexApi(handle, () => client, workspace);
  handle('settings:get', () => DEFAULT_SETTINGS);
  handle('conn:state', () => view);
  handle('keys:current', () => ({ id: keyId, name: '测试连接', origin: 'https://localhost.invalid' }));
  handle('keys:list', () => ({ keys: [], current: null }));
  handle('api:me', () => ({ keyId, note: '测试' }));
  await window.loadFile(join(__dirname, 'renderer', 'index.html'));
}).catch((error) => {
  console.error('Workspace smoke boot failed', error);
  app.exit(1);
});
app.on('window-all-closed', () => app.quit());

import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, session, shell, type IpcMainInvokeEvent } from 'electron';
import { ArtifactTransfers, type FileTransport } from './artifact-transfer';
import type { ArtifactInfo, ArtifactRef, ArtifactTransfer } from '../shared/artifacts';

const imageTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

// Electron 39 的 PDF 扩展在纯内存分区中无法加载 chrome://resources。
// 为并发窗口保留少量独立分区，不启用 HTTP 缓存。复用前后都清除站点数据，绝不共用主窗口会话。
const busyPdf = new Set<number>();
async function acquirePreview(pdf: boolean, id: string) {
  const slot = pdf ? [0, 1, 2, 3].find(n => !busyPdf.has(n)) : -1;
  if (slot === undefined) throw Error('请先关闭其他 PDF 预览窗口');
  if (pdf) busyPdf.add(slot);
  try {
    const ses = session.fromPartition(pdf ? 'persist:artifact-pdf-' + slot : 'artifact-' + id, { cache: false });
    if (pdf) await ses.clearStorageData();
    const release = async () => {
      try { await ses.clearStorageData(); }
      finally { busyPdf.delete(slot); }
    };
    return { ses, release };
  } catch (e) {
    busyPdf.delete(slot);
    throw e;
  }
}

/** 单文件隔离预览，没有 preload 和外部网络入口。文本与 CSV 只按纯文字展示。 */
export async function previewArtifact(parent: BrowserWindow, info: ArtifactInfo, bytes: Uint8Array, signal: AbortSignal) {
  const id = randomUUID();
  const mime = info.kind === 'pdf' ? 'application/pdf' : info.kind === 'image' ? imageTypes[extname(info.name).toLowerCase()] : 'text/plain; charset=utf-8';
  if (!mime || signal.aborted) throw Error('无法预览此文件');
  const url = 'https://preview.invalid/' + id + '/document' + (info.kind === 'pdf' ? '.pdf' : '');
  const { ses, release } = await acquirePreview(info.kind === 'pdf', id);
  const denyDownload = (event: Electron.Event) => event.preventDefault();
  let registered = false;
  const dispose = () => {
    ses.removeListener('will-download', denyDownload);
    if (registered) ses.protocol.unhandle('https');
    ses.webRequest.onBeforeRequest(null);
    void release().catch(() => undefined);
  };
  let win: BrowserWindow;
  try {
    if (signal.aborted || parent.isDestroyed()) throw Error('预览已关闭');
    ses.setPermissionCheckHandler(() => false);
    ses.setPermissionRequestHandler((_web, _permission, done) => done(false));
    ses.on('will-download', denyDownload);
    ses.webRequest.onBeforeRequest((details, done) => {
      const local = details.url === url || info.kind === 'pdf' &&
        (details.url.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/') || details.url.startsWith('chrome://resources/'));
      done({ cancel: !local });
    });
    ses.protocol.handle('https', request => {
      if (request.method !== 'GET' || request.url !== url || signal.aborted) return new Response(null, { status: 404 });
      return new Response(Uint8Array.from(bytes), { headers: {
        'content-type': mime, 'content-length': String(bytes.byteLength), 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'content-disposition': 'inline',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; object-src 'self'; base-uri 'none'; form-action 'none'",
      } });
    });
    registered = true;
    const title = '文件预览 · ' + info.name;
    win = new BrowserWindow({
      width: 950, height: 760, title, parent, show: false, autoHideMenuBar: true,
      webPreferences: { session: ses, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true, devTools: false },
    });
  } catch (e) {
    dispose();
    throw e;
  }
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('will-redirect', e => e.preventDefault());
  win.webContents.on('page-title-updated', e => e.preventDefault());
  const close = () => { if (!win.isDestroyed()) win.destroy(); };
  signal.addEventListener('abort', close, { once: true });
  win.once('closed', () => {
    signal.removeEventListener('abort', close);
    dispose();
  });
  try {
    await win.loadURL(url);
    if (signal.aborted || parent.isDestroyed() || win.isDestroyed()) throw Error('预览已关闭');
    win.show();
    return close;
  } catch (e) {
    close();
    throw e;
  }
}

export function registerArtifactIpc(window: () => BrowserWindow | undefined, current: () => FileTransport | undefined) {
  const owner = () => {
    const win = window();
    if (!win || win.isDestroyed()) throw Error('窗口已关闭');
    return win;
  };
  const store = new ArtifactTransfers(current, {
    downloads: () => app.getPath('downloads'),
    async select(name) {
      const { filePath, canceled } = await dialog.showSaveDialog(owner(), { title: '文件另存为', defaultPath: name, buttonLabel: '保存新文件' });
      return canceled ? undefined : filePath;
    },
    progress: event => owner().webContents.send('artifact:progress', event),
    preview: (info, bytes, signal) => previewArtifact(owner(), info, bytes, signal),
    async confirmOpen(path) {
      const result = await dialog.showMessageBox(owner(), {
        type: 'question', title: '在本机打开', message: '使用系统默认应用打开已下载的文件？',
        detail: path + '\n\n请确认来源可信，文档可能包含外部引用。', buttons: ['打开文件', '取消'], defaultId: 1, cancelId: 1,
      });
      return result.response === 0;
    },
    async open(path) {
      const error = await shell.openPath(path);
      if (error) throw Error('无法使用本机应用打开文件，请检查文件关联');
    },
    reveal: path => shell.showItemInFolder(path),
  });
  const allowed = (event: IpcMainInvokeEvent) => {
    const win = owner();
    if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw Error('无效的请求来源');
  };
  ipcMain.handle('artifact:resolve', (event, ref: ArtifactRef) => { allowed(event); return store.resolve(ref); });
  ipcMain.handle('artifact:transfer', (event, data: ArtifactTransfer) => { allowed(event); return store.transfer(data); });
  for (const action of ['open', 'reveal'] as const) {
    ipcMain.handle('artifact:' + action, (event, id: string) => { allowed(event); return store.local(id, action); });
  }
  ipcMain.on('artifact:cancel', (event, id: string) => {
    const win = window();
    if (win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame) store.cancel(id);
  });
  return store;
}

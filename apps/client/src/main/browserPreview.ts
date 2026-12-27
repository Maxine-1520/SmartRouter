import { randomUUID } from 'node:crypto';
import {
  clipboard, ipcMain, session, shell, View, WebContentsView,
  type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type Session,
} from 'electron';
import {
  commentAddress, fitPreviewBounds, previewAddressHint, previewChannels as channels, PreviewHistory, previewRequest,
  previewShortcut, previewURL, type PreviewAction, type PreviewBounds, type PreviewComment, type PreviewEvent, type PreviewTarget,
} from '../shared/browserPreview';

const blocked = '预览只允许访问地址栏中的本地服务。其他端口请手动输入。';
const failed = '无法连接本地服务。请确认开发服务器已启动，并检查地址和端口。';

function loadError(code: number) {
  if (code <= -200 && code > -300) return '本地服务的 HTTPS 证书无效。请修复证书后重试。';
  if (code === -20 || code === -27) return blocked;
  if (code === -7 || code === -118) return '连接超时，请确认本地服务正在运行。';
  if (code === -107) return 'HTTPS 握手失败，请检查服务的协议和端口。';
  return failed;
}

/** Only the untrusted guest sees these extra constraints. Preserve any stricter
 * policy set by the development server. The main app keeps its own CSP/session. */
function constrainHeaders(input: Record<string, string[]> | undefined, origin: string) {
  const out: Record<string, string[]> = Object.create(null);
  for (const [name, values] of Object.entries(input ?? {})) {
    const key = name.toLowerCase();
    if (['report-to', 'reporting-endpoints', 'nel', 'alt-svc', 'link', 'x-dns-prefetch-control', 'referrer-policy'].includes(key)) continue;
    out[key] = [...(out[key] ?? []), ...values];
  }
  const socket = origin.replace(/^http/, 'ws');
  const rules = [
    "default-src 'self'", "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
    "media-src 'self' blob:", "connect-src 'self' " + socket, "base-uri 'self'", "form-action 'self'",
    "object-src 'none'", "frame-src 'none'", "frame-ancestors 'none'", "worker-src 'none'",
    'sandbox allow-scripts allow-same-origin allow-forms',
  ];
  (out['content-security-policy'] ??= []).push(rules.join('; '));
  out['x-dns-prefetch-control'] = ['off'];
  out['referrer-policy'] = ['no-referrer'];
  return out;
}

function isolate(store: Session, origin: string, notice: (message: string) => void) {
  store.setPermissionCheckHandler(() => false);
  store.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  store.setDevicePermissionHandler(() => false);
  store.setDisplayMediaRequestHandler((_request, answer) => answer({}));
  const download = (event: Electron.Event) => {
    event.preventDefault();
    notice('预览中已停用下载。');
  };
  store.on('will-download', download);
  store.webRequest.onBeforeRequest((request, done) => {
    const permitted = previewRequest(origin, request.url, request.resourceType);
    done({ cancel: !permitted });
    if (!permitted && request.resourceType === 'mainFrame') notice(blocked);
  });
  store.webRequest.onHeadersReceived((details, done) => {
    if (details.resourceType !== 'mainFrame') { done({}); return; }
    done({ responseHeaders: constrainHeaders(details.responseHeaders, origin) });
  });
  return () => {
    store.off('will-download', download);
    // Fail closed if a late request arrives while the renderer exits.
    store.webRequest.onBeforeRequest((_request, done) => done({ cancel: true }));
    store.webRequest.onHeadersReceived(null);
    void Promise.allSettled([store.closeAllConnections(), store.clearData()]);
  };
}

type Guest = { view: WebContentsView; origin: string; release(): void };
let current: BrowserPreviewSession | undefined;

/** Call also on account changes, independently of the renderer unmount. */
export function closeBrowserPreview() {
  const previous = current;
  current = undefined;
  previous?.destroy();
}

class BrowserPreviewSession {
  private readonly history = new PreviewHistory();
  private guest?: Guest;
  private bounds: PreviewBounds | null = null;
  private generation = 0;
  private title = '';
  private error?: string;
  private notice?: string;
  private loading = false;
  private ready = false;
  private comment?: PreviewComment;
  private pin?: View;
  private cursor?: string;
  private selecting = false;
  private destroyed = false;

  constructor(readonly owner: BrowserWindow, readonly id: string) {
    owner.once('closed', this.end);
    owner.on('resize', this.layout);
    owner.webContents.once('destroyed', this.end);
    owner.webContents.once('render-process-gone', this.end);
    owner.webContents.on('did-start-navigation', this.ownerNavigated);
  }

  private end = () => { if (current === this) closeBrowserPreview(); };
  private ownerNavigated = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (event.isMainFrame && !event.isSameDocument) this.end();
  };

  private emit(message: PreviewEvent) {
    if (!this.destroyed && !this.owner.isDestroyed() && !this.owner.webContents.isDestroyed()) {
      this.owner.webContents.send(channels.event, message);
    }
  }

  private publish() {
    this.emit({ kind: 'state', id: this.id, state: {
      url: this.history.url, title: this.title, back: this.history.back, forward: this.history.forward,
      loading: this.loading, error: this.error, notice: this.notice, comment: this.comment,
    } });
    this.layout();
  }

  private warn = (message: string) => {
    if (this.destroyed || this.notice === message) return;
    this.notice = message;
    this.publish();
  };

  place(bounds: PreviewBounds | null) {
    this.bounds = bounds;
    this.layout();
  }

  private layout = () => {
    const guest = this.guest;
    if (!guest || this.destroyed || this.owner.isDestroyed() || guest.view.webContents.isDestroyed()) return;
    const area = this.owner.getContentBounds();
    const box = this.ready && !this.error && fitPreviewBounds(this.bounds, area.width, area.height, this.owner.webContents.getZoomFactor());
    if (box) {
      const previous = guest.view.getBounds();
      guest.view.setBounds(box);
      if (this.comment?.point && (previous.width !== box.width || previous.height !== box.height)) {
        this.clearPin();
        this.publish();
      }
    }
    guest.view.setVisible(!!box);
  };

  private clearPin() {
    if (this.pin) this.guest?.view.removeChildView(this.pin);
    this.pin = undefined;
    this.selecting = false;
    if (this.comment) this.comment.point = undefined;
  }

  private cancelComment() {
    this.clearPin();
    this.comment = undefined;
    const web = this.guest?.view.webContents;
    if (this.cursor && web && !web.isDestroyed()) void web.removeInsertedCSS(this.cursor).catch(() => {});
    this.cursor = undefined;
  }

  private toggleComment() {
    if (this.comment) {
      this.cancelComment();
      this.publish();
      return;
    }
    const web = this.guest?.view.webContents;
    if (!this.ready || this.loading || this.error || !web || web.isDestroyed() || web.getURL() !== this.history.url) return;
    const mode = { id: randomUUID() };
    this.notice = undefined;
    this.comment = mode;
    // Only a constant cursor style enters the guest. No JavaScript, selected
    // text or user comment is ever injected into its execution context.
    void web.insertCSS('html, html * { cursor: crosshair !important; user-select: none !important; }', { cssOrigin: 'user' })
      .then((key) => {
        if (this.comment === mode) this.cursor = key;
        else if (!web.isDestroyed()) return web.removeInsertedCSS(key);
      }).catch(() => {});
    this.publish();
  }

  private pick(guest: Guest, x: number, y: number) {
    if (!this.comment || !this.ready || this.loading || this.error || !guest.view.getVisible()) return;
    const bounds = guest.view.getBounds();
    if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x >= bounds.width || y >= bounds.height) return;
    const zoom = guest.view.webContents.getZoomFactor();
    this.clearPin();
    const pin = new View();
    pin.setBounds({ x: Math.round(x) - 10, y: Math.round(y) - 10, width: 20, height: 20 });
    pin.setBorderRadius(10);
    pin.setBackgroundColor('#ffffff');
    const dot = new View();
    dot.setBounds({ x: 2, y: 2, width: 16, height: 16 });
    dot.setBorderRadius(8);
    dot.setBackgroundColor('#1467e5');
    pin.addChildView(dot);
    guest.view.addChildView(pin);
    this.pin = pin;
    this.comment.point = {
      token: randomUUID(), x: Math.floor(x / zoom), y: Math.floor(y / zoom),
      width: Math.ceil(bounds.width / zoom), height: Math.ceil(bounds.height / zoom),
    };
    this.owner.webContents.focus();
    this.publish();
  }

  /** Redeem a one-use point in the exact document that generated it. A route
   * change, resize or another click invalidates the old token. */
  takePoint(token: string): PreviewTarget | null {
    const guest = this.guest;
    const point = this.comment?.point;
    if (!guest || !point || point.token !== token || !guest.view.getVisible() || !this.ready || this.error || this.loading) return null;
    const web = guest.view.webContents;
    if (web.isDestroyed() || web.getURL() !== this.history.url) return null;
    const address = commentAddress(this.history.url);
    if (!address) return null;
    const { x, y, width, height } = point;
    this.cancelComment();
    this.publish();
    return { address, point: { x, y, width, height } };
  }

  private release() {
    this.cancelComment();
    const old = this.guest;
    this.guest = undefined;
    this.ready = false;
    old?.release();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation++;
    this.release();
    if (!this.owner.isDestroyed()) {
      this.owner.off('closed', this.end);
      this.owner.off('resize', this.layout);
      const host = this.owner.webContents;
      if (!host.isDestroyed()) {
        host.off('destroyed', this.end);
        host.off('render-process-gone', this.end);
        host.off('did-start-navigation', this.ownerNavigated);
      }
    }
  }

  private fail(message: string) {
    this.cancelComment();
    this.loading = false;
    this.ready = false;
    this.error = message;
    this.publish();
  }

  private async createGuest(origin: string, generation: number) {
    // No persist: prefix. On every origin change both the renderer and all
    // session data are discarded, including storage, cookies and HTTP auth.
    const store = session.fromPartition('local-preview-' + randomUUID(), { cache: false });
    const forget = isolate(store, origin, this.warn);
    try {
      // This is an in-memory, guest-only network context. Never alter app,
      // default-session, environment, or operating-system proxy configuration.
      await store.setProxy({ mode: 'direct' });
      if (this.destroyed || generation !== this.generation) { forget(); return; }
      const view = new WebContentsView({ webPreferences: {
        session: store, contextIsolation: true, sandbox: true, nodeIntegration: false,
        nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false, webviewTag: false,
        devTools: false, plugins: false, webSecurity: true, allowRunningInsecureContent: false,
        disableDialogs: true, disableHtmlFullscreenWindowResize: true, navigateOnDragDrop: false,
        spellcheck: false, autoplayPolicy: 'document-user-activation-required',
      } });
      const web = view.webContents;
      const guest: Guest = {
        view, origin,
        release: () => {
          if (!this.owner.isDestroyed()) this.owner.contentView.removeChildView(view);
          if (!web.isDestroyed()) web.close({ waitForBeforeUnload: false });
          forget();
        },
      };
      this.guest = guest;
      view.setVisible(false);
      web.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      web.setIgnoreMenuShortcuts(true);
      const alive = () => !this.destroyed && this.guest === guest && !web.isDestroyed();
      const valid = (url: string) => previewRequest(origin, url, 'mainFrame');
      web.setWindowOpenHandler(() => {
        if (alive()) this.warn('已阻止页面打开新窗口。请在地址栏输入本地网址。');
        return { action: 'deny' };
      });
      web.on('will-attach-webview', (event) => event.preventDefault());
      web.on('will-prevent-unload', (event) => event.preventDefault());
      web.on('login', (event, _information, _auth, answer) => { event.preventDefault(); answer(); });
      web.on('certificate-error', (event, _url, _why, _cert, answer) => { event.preventDefault(); answer(false); });
      web.on('select-client-certificate', (event, _url, _certs, answer) => {
        event.preventDefault();
        // Electron accepts an empty response to decline sending a client certificate.
        Reflect.apply(answer, undefined, []);
      });
      const protect = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
        if (event.isMainFrame && valid(event.url)) return;
        event.preventDefault();
        if (alive() && event.isMainFrame) {
          this.cancelComment();
          this.warn(blocked);
        }
      };
      web.on('will-frame-navigate', protect);
      web.on('will-redirect', protect);
      web.on('before-mouse-event', (event, mouse) => {
        if (!alive() || !this.comment) return;
        if (mouse.type === 'mouseMove' || mouse.type === 'mouseEnter' || mouse.type === 'mouseLeave') return;
        if (mouse.type === 'mouseWheel' && !this.comment.point) return;
        event.preventDefault();
        if (mouse.type === 'mouseDown') this.selecting = mouse.button === 'left';
        if (mouse.type === 'mouseUp' && this.selecting) {
          this.selecting = false;
          if (mouse.button === 'left') this.pick(guest, mouse.x, mouse.y);
        }
      });
      web.on('before-input-event', (event, input) => {
        if (!alive()) return;
        if (this.comment) event.preventDefault();
        if (input.type !== 'keyDown' || input.isComposing || input.meta) return;
        if (this.comment && input.key === 'Escape') {
          this.cancelComment();
          this.publish();
          return;
        }
        const command = previewShortcut(input.code === 'Period' ? input.code : input.key, input.control, input.alt, input.shift);
        if (!command) {
          if (input.control && ['p', 's', 'o'].includes(input.key.toLowerCase())) event.preventDefault();
          return;
        }
        event.preventDefault();
        if (input.isAutoRepeat) return;
        if (command === 'focus' || command === 'close') {
          this.owner.webContents.focus();
          this.emit({ kind: command, id: this.id });
        } else void this.action(command).catch(() => this.warn('无法执行预览操作，请重试。'));
      });
      web.on('did-start-navigation', (event) => {
        if (!alive() || !event.isMainFrame) return;
        this.cancelComment();
        if (event.isSameDocument || !valid(event.url)) { this.publish(); return; }
        this.loading = true;
        this.error = undefined;
        this.publish();
      });
      const committed = (url: string) => {
        if (!alive()) return;
        if (!valid(url)) {
          this.release();
          this.fail(blocked);
          return;
        }
        this.cancelComment();
        this.history.push(url);
        this.title = web.getTitle().slice(0, 160);
        this.ready = true;
        this.error = undefined;
        this.publish();
      };
      web.on('did-navigate', (_event, url) => committed(url));
      web.on('did-navigate-in-page', (_event, url, mainFrame) => {
        if (!mainFrame || !alive()) return;
        this.loading = false;
        committed(url);
      });
      web.on('page-title-updated', (_event, title) => {
        if (alive()) { this.title = title.slice(0, 160); this.publish(); }
      });
      web.on('did-stop-loading', () => {
        if (!alive()) return;
        this.loading = false;
        if (!this.ready && !this.error) this.error = this.notice || failed;
        this.publish();
      });
      web.on('did-fail-load', (_event, code, _why, _url, mainFrame) => {
        if (alive() && mainFrame && code !== -3) this.fail(loadError(code));
      });
      web.on('render-process-gone', () => {
        if (!alive()) return;
        this.release();
        this.fail('预览进程已退出。可以重新加载此页面。');
      });
      this.owner.contentView.addChildView(view);
      return guest;
    } catch (error) {
      if (this.guest?.view.webContents.session === store) this.release();
      else forget();
      throw error;
    }
  }

  async open(url: URL, how: 'navigate' | 'back' | 'forward' | 'reload' | 'reloadHard' = 'navigate') {
    this.cancelComment();
    const generation = ++this.generation;
    this.history.push(url.href);
    this.title = '';
    this.loading = true;
    this.error = this.notice = undefined;
    if (this.guest?.origin !== url.origin) this.release();
    this.publish();
    try {
      const guest = this.guest ?? await this.createGuest(url.origin, generation);
      if (!guest || generation !== this.generation || this.destroyed) return;
      const web = guest.view.webContents;
      if (this.ready && (how === 'reload' || how === 'reloadHard') && web.getURL() === url.href) {
        if (how === 'reloadHard') web.reloadIgnoringCache();
        else web.reload();
        return;
      }
      if (how === 'back' || how === 'forward') {
        const nav = web.navigationHistory;
        const index = nav.getActiveIndex() + (how === 'back' ? -1 : 1);
        if (index >= 0 && index < nav.length() && nav.getEntryAtIndex(index).url === url.href) {
          nav.goToIndex(index);
          return;
        }
      }
      // Start asynchronously so that a slow dev server never blocks stop/close.
      void web.loadURL(url.href).catch((error: { errno?: number }) => {
        if (generation !== this.generation || this.destroyed || this.guest !== guest || this.error) return;
        if (error.errno !== -3) this.fail(loadError(error.errno ?? -1));
        else if (!this.ready || web.getURL() !== url.href) this.fail(this.notice || '加载已取消。');
      });
    } catch {
      if (generation === this.generation && !this.destroyed) this.fail('无法创建隔离预览，请关闭后重新打开。');
    }
  }

  async action(action: PreviewAction) {
    if (this.destroyed) return;
    if (action === 'comment') { this.toggleComment(); return; }
    if (action === 'cancelComment') { this.cancelComment(); this.publish(); return; }
    if (action === 'clearNotice') { this.notice = undefined; this.publish(); return; }
    if (action === 'stop') {
      this.generation++;
      this.guest?.view.webContents.stop();
      this.loading = false;
      if (!this.ready || this.guest?.view.webContents.getURL() !== this.history.url) this.error = '加载已停止。';
      this.publish();
      return;
    }
    const target = action === 'back' ? this.history.move(-1) : action === 'forward' ? this.history.move(1) : this.history.url;
    const url = previewURL(target);
    if (!url) return;
    if (action === 'copy') {
      clipboard.writeText(url.href);
      this.emit({ id: this.id, kind: 'copied' });
    } else if (action === 'external') {
      // The guest cannot reach this action. Never accept a URL from page content
      // or from a window-open handler, only the already validated address bar.
      const web = this.guest?.view.webContents;
      if (!web || web.isDestroyed() || !this.ready || this.error || this.loading || web.getURL() !== url.href) {
        this.warn('请先成功加载要打开的页面。');
        return;
      }
      await shell.openExternal(url.href);
    } else if (action === 'back' || action === 'forward' || action === 'reload' || action === 'reloadHard') {
      await this.open(url, action);
    }
  }
}

export function registerBrowserPreview(getWindow: () => BrowserWindow | undefined) {
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent, id: string) => {
    const win = getWindow();
    if (!win || win.isDestroyed() || win.webContents !== event.sender || event.senderFrame !== win.webContents.mainFrame) return;
    if (typeof id !== 'string' || !/^[a-z0-9-]{8,80}$/i.test(id)) return;
    return win;
  };
  const active = (event: IpcMainEvent | IpcMainInvokeEvent, id: string) => {
    const win = trusted(event, id);
    return win && win === current?.owner && current?.id === id ? current : undefined;
  };
  ipcMain.handle(channels.open, async (event, id: string, raw: string) => {
    const win = trusted(event, id);
    if (!win) throw new Error('无效的预览来源');
    const url = previewURL(raw);
    if (!url) throw new Error(previewAddressHint);
    if (current?.id !== id || current.owner !== win) {
      closeBrowserPreview();
      current = new BrowserPreviewSession(win, id);
    }
    await current.open(url);
  });
  ipcMain.handle(channels.action, async (event, id: string, action: PreviewAction) => {
    const target = active(event, id);
    if (!target) throw new Error('预览已关闭');
    await target.action(action);
  });
  ipcMain.handle(channels.takePoint, (event, id: string, token: string) => active(event, id)?.takePoint(token) ?? null);
  const place = (event: IpcMainEvent, id: string, bounds: PreviewBounds | null) => active(event, id)?.place(bounds);
  const close = (event: IpcMainEvent, id: string) => { if (active(event, id)) closeBrowserPreview(); };
  ipcMain.on(channels.place, place);
  ipcMain.on(channels.close, close);
  return () => {
    closeBrowserPreview();
    ipcMain.removeHandler(channels.open);
    ipcMain.removeHandler(channels.action);
    ipcMain.removeHandler(channels.takePoint);
    ipcMain.off(channels.place, place);
    ipcMain.off(channels.close, close);
  };
}

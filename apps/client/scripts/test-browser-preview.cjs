#!/usr/bin/env node
/**
 * Offline integration test for the actual preload, IPC, sandboxed WebContentsView
 * and React panel. Two disposable loopback servers serve only the HTML below.
 * Run with node apps/client/scripts/test-browser-preview.cjs [--screenshots].
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const executablePath = require('electron');
const { _electron } = require('playwright-core');
const esbuild = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }));
const client = path.resolve(__dirname, '..');
const report = path.resolve(client, '../../.cf-local/browser-preview');
const capture = process.argv.includes('--screenshots');
const servers = [];

// Only clipboard and external-launch operations are replaced. The real preview
// IPC and Electron guest run in a fresh process, unrelated to the user's app.
const auditPlugin = {
  name: 'audit-preview-actions',
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, (args) =>
      args.importer.endsWith('browserPreview.ts') ? { path: 'test-actions', namespace: 'actions' } : { path: 'electron', external: true });
    build.onLoad({ filter: /.*/, namespace: 'actions' }, () => ({
      contents: `
        const { ipcMain, session, View, WebContentsView } = require('electron');
        const audit = globalThis.previewAudit = { external: [], clipboard: [] };
        module.exports = {
          ipcMain, session, View, WebContentsView,
          shell: { openExternal: async address => audit.external.push(address) },
          clipboard: { writeText: text => audit.clipboard.push(text) },
        };
      `,
    }));
  },
};

async function prepare(tmp) {
  const pre = path.join(tmp, 'preload.cjs');
  await esbuild.build({
    entryPoints: [path.join(client, 'src/preload/browserPreview.ts')], outfile: pre,
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22',
  });
  await esbuild.build({
    outfile: path.join(tmp, 'main.cjs'), bundle: true, platform: 'node', target: 'node22', format: 'cjs', plugins: [auditPlugin],
    stdin: {
      resolveDir: client, contents: `
        const { BrowserWindow, Menu, app } = require('electron');
        const path = require('node:path');
        const { registerBrowserPreview, closeBrowserPreview } = require('./src/main/browserPreview.ts');
        app.setPath('userData', path.join(__dirname, 'user'));
        app.setPath('downloads', path.join(__dirname, 'downloads'));
        app.on('session-created', store => store.setDownloadPath(app.getPath('downloads')));
        app.whenReady().then(() => {
          Menu.setApplicationMenu(null);
          let win = globalThis.previewWindow = new BrowserWindow({
            width: 1120, height: 720, show: false, autoHideMenuBar: true,
            webPreferences: {
              preload: path.join(__dirname,'preload.cjs'), sandbox:true, contextIsolation:true, nodeIntegration:false
            },
          });
          globalThis.switchKey = closeBrowserPreview;
          const dispose = registerBrowserPreview(() => win);
          win.on('closed', () => { dispose(); win = undefined; });
          win.loadFile(path.join(__dirname, 'host.html'));
          win.once('ready-to-show', () => win.showInactive());
        });
        app.on('window-all-closed', () => app.quit());
      `,
    },
  });
  await esbuild.build({
    outfile: path.join(tmp, 'host.js'), bundle: true, platform: 'browser', jsx: 'automatic', target: 'chrome132',
    alias: { '@shared': path.join(client, 'src/shared') }, define: { 'process.env.NODE_ENV': '"development"' },
    stdin: {
      resolveDir: client, loader: 'jsx', contents: `
        import { StrictMode, useEffect, useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import './src/renderer/src/workspace/desktop.css';
        import { BrowserPreview } from './src/renderer/src/browserPreview';
        function Demo() {
          const [panel, toggle] = useState(true);
          const [dialog, popup] = useState(false);
          const [thread, setThread] = useState(1);
          const [draft, setDraft] = useState('已有草稿');
          useEffect(() => {
            window.noteEvents = [];
            window.sends = 0;
            const capture = event => {
              window.noteEvents.push(event.detail);
              if (!event.detail.side) setDraft(old => old + '\\n\\n' + event.detail.text);
            };
            const off = window.localPreview.onEvent(event => {
              if (event.kind === 'state') window.lastPoint = { token: event.state.comment?.point?.token, id: event.id };
            });
            window.addEventListener('codex:compose', capture);
            return () => { window.removeEventListener('codex:compose', capture); off(); };
          }, []);
          return <div className="st-app st-conversations">
            <main className="cx-chat"><button id="reopen" onClick={() => toggle(true)}>本地浏览器</button>
              <button id="show" onClick={() => popup(true)}>打开对话框</button>
              <button id="switch" onClick={() => setThread(n => n + 1)}>切换会话</button>
              <form onSubmit={event => { event.preventDefault(); window.sends++; }}>
                <textarea aria-label="模拟主对话草稿" value={draft} onChange={e => setDraft(e.currentTarget.value)} />
              </form>
            </main>
            {panel && <BrowserPreview contextId={String(thread)} onClose={() => toggle(false)} />}
            {dialog && <div role="dialog"><button id="cancel" onClick={() => popup(false)}>关闭</button></div>}
          </div>;
        }
        createRoot(document.getElementById('root')).render(<StrictMode><Demo /></StrictMode>);
      `,
    },
  });
  fs.writeFileSync(path.join(tmp, 'host.html'), `<!doctype html><html lang="zh"><head>
    <meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'self';style-src 'self';">
    <link rel="stylesheet" href="./host.css"><link rel="stylesheet" href="./demo.css"></head>
    <body><div id="root"></div><script src="./host.js"></script></body></html>`);
  fs.writeFileSync(path.join(tmp, 'demo.css'), `html,body,#root,.st-app {height:100%;margin:0}.st-app{container:st-conversations / inline-size;display:flex;position:relative;overflow:hidden}.cx-chat{flex:1;min-width:0;padding:16px}.cx-chat textarea{margin-top:30px;width:90%;height:155px}.cx-chat button{margin-right:24px!important}
    [role=dialog]{position:absolute;inset:0;background:#0003;display:grid;place-items:center;z-index:50}
    #cancel{padding:20px;background:white;border-radius:12px}`);
}

async function loopback(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  servers.push(server);
  return 'http://127.0.0.1:' + server.address().port;
}

async function wait(check, reason) {
  const until = Date.now() + 18000;
  while (!(await check())) {
    assert.ok(Date.now() < until, reason);
    await pause(80);
  }
}

async function test(app, page) {
  let otherHits = 0;
  let visits = 0;
  const second = await loopback((_request, response) => {
    otherHits++;
    response.writeHead(200, { 'Content-Type':'text/html; charset=utf-8' });
    response.end('<title>第二个本地站点</title>另一个端口');
  });
  const origin = await loopback((request, response) => {
    if (request.url === '/wait') { response.setTimeout(15000, () => response.destroy()); return; }
    if (request.url === '/broken') { response.destroy(); return; }
    if (request.url === '/redirect') { response.writeHead(302, { location: second + '/redirected' }); response.end(); return; }
    if (request.url === '/ping') { response.end('ok'); return; }
    if (request.url === '/download') {
      response.writeHead(200, { 'Content-Type':'text/plain', 'Content-Disposition':'attachment; filename="ignored.txt"' });
      response.end('The preview must cancel this download.'); return;
    }
    if (request.url === '/favicon.ico') { response.writeHead(204); response.end(); return; }
    const first = request.url === '/';
    if (first) visits++;
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(`<!doctype html><html lang="zh"><meta charset="utf-8">
      <title>${first ? '本地示例' : '第二页'}</title>
      <style>html{font:15px system-ui;color:#1b2720;background:#f2f8f3}body{margin:32px}
        h1{font-size:28px;margin-top:88px}a{color:#145632}a:not(#next){display:none}</style>
      <small>LOCAL DEV</small><h1>${first ? '本地页面已连接' : '已打开第二页'}</h1>
      <a id="next" href="/next">下一页 →</a><a id="other" href="${second}/other">其他端口</a>
      <a id="download" href="/download" download>下载</a><a id="redirect" href="/redirect">跳转</a>
      <script>window.clicks = 0;
        for (const type of ['click', 'pointerdown', 'mousedown']) addEventListener(type, () => window.clicks++);
        window.same = false; fetch('/ping').then(r => r.text()).then(v => window.same = v === 'ok');
        fetch('${second}/resource').catch(() => {});
      </script></html>`);
  });
  const errors = [];
  page.on('pageerror', (error) => { errors.push(error.message); console.error(error.message); });
  page.on('console', (entry) => {
    if (entry.type() === 'error') console.error('Host renderer:', entry.text().slice(0, 300));
  });
  page.setDefaultTimeout(18000);
  const input = page.getByLabel('本地网址');
  const button = name => page.getByRole('button', { name, exact: true });
  const open = async address => { await input.fill(address); await input.press('Enter'); };
  const info = () => app.evaluate(() => {
    const [view] = globalThis.previewWindow.contentView.children;
    const web = view?.webContents;
    if (!web || web.isDestroyed()) return null;
    return {
      id: web.id, url: web.getURL(), title: web.getTitle(), loaded: !web.isLoading(), visible: view.getVisible(),
      persistent: web.session.isPersistent(), dedicated: globalThis.previewWindow.webContents.session !== web.session,
      pin: view.children[0]?.getBounds(), bounds: view.getBounds(), preload: web.session.getPreloadScripts().length,
    };
  });
  const guest = (script) => app.evaluate((_module, source) => globalThis.previewWindow.contentView.children[0].webContents.executeJavaScript(source, true), script);
  const audit = () => app.evaluate(() => globalThis.previewAudit);
  const visible = target => wait(async () => {
    const current = await info();
    return current?.visible && current.loaded && current.url === target;
  }, '本地页面未显示 ' + target);
  const hostScreenshot = async name => { if (capture) await page.screenshot({ path: path.join(report, name + '.png') }); };

  await input.waitFor();
  assert.deepEqual(await audit(), { external: [], clipboard: [] }, '外部打开和剪贴板必须使用测试替身');
  await hostScreenshot('empty');
  assert.equal(await info(), null);
  await open('https://example.invalid/test');
  await page.getByRole('status').waitFor();
  assert.equal(await info(), null, '输入外部网址不得创建浏览器实例');
  await open(origin);
  await visible(origin + '/');
  const initial = await info();
  assert.equal(initial.persistent, false);
  assert.equal(initial.dedicated, true);
  assert.equal(initial.preload, 0);
  await wait(async () => guest('window.same === true'), '同源 fetch 失败');
  const isolation = await guest(`[
    typeof window.require, typeof window.process, typeof window.claudefans, typeof window.smartWorkspace,
    typeof window.localPreview, window.opener === null, Notification.permission,
  ]`);
  assert.deepEqual(isolation, ['undefined','undefined','undefined','undefined','undefined',true,'denied']);
  assert.equal(otherHits, 0);
  await guest("localStorage.setItem('isolated', 'first'); window.open('/next'); document.querySelector('#other').click(); true");
  await page.locator('.bp-notice').waitFor();
  assert.equal((await info()).url, origin + '/');
  assert.equal(otherHits, 0);
  assert.deepEqual((await audit()).external, []);
  await button('关闭预览提示').click();
  console.log('通过  地址校验、沙箱、无主进程桥、权限拒绝、同源请求、跨端口与新窗口拦截');
  await hostScreenshot('host');
  if (capture) {
    const image = await app.evaluate(async () => (await globalThis.previewWindow.contentView.children[0].webContents.capturePage()).toPNG().toString('base64'));
    fs.writeFileSync(path.join(report, 'local-page.png'), Buffer.from(image, 'base64'));
  }
  await guest("document.querySelector('#next').click()");
  await visible(origin + '/next');
  await input.press('Alt+ArrowLeft');
  await visible(origin + '/');
  await button('前进').click();
  await visible(origin + '/next');
  await button('后退').click();
  await visible(origin + '/');
  const count = visits;
  await button('刷新预览').click();
  await wait(() => visits > count, '刷新没有触发新请求');
  await visible(origin + '/');
  await button('复制网址').click();
  await button('在默认浏览器中打开').click();
  await wait(async () => (await audit()).external.length === 1, '未收到显式外部打开请求');
  assert.deepEqual(await audit(), { external: [origin + '/'], clipboard: [origin + '/'] });
  await app.evaluate(() => {
    const guest = globalThis.previewWindow.contentView.children[0].webContents;
    guest.focus();
    guest.sendInputEvent({ type: 'keyDown', keyCode: 'L', modifiers: ['control'] });
    guest.sendInputEvent({ type: 'keyUp', keyCode: 'L', modifiers: ['control'] });
  });
  await page.waitForFunction(() => document.activeElement === document.querySelector('.bp-location input'));
  console.log('通过  页面内跳转、历史前进后退、刷新、Ctrl+L、复制与显式打开请求（已隔离系统操作）');

  await page.locator('#show').click();
  await wait(async () => (await info())?.visible === false, '对话框被原生窗口遮挡');
  await page.locator('#cancel').click();
  await visible(origin + '/');
  await button('展开预览').click();
  await wait(async () => (await info()).bounds.x <= 1, '未切换为全宽预览');
  await button('还原分栏').click();
  await wait(async () => (await info()).bounds.x > 200, '未还原预览分栏');
  await app.evaluate(() => globalThis.previewWindow.setContentSize(660, 560));
  await wait(async () => (await info()).bounds.width >= 655, '窄窗口未自动覆盖');
  await app.evaluate(() => globalThis.previewWindow.setContentSize(1080, 680));
  await wait(async () => (await info()).bounds.x > 200, '宽窗口未恢复分栏');
  console.log('通过  原生面板与弹窗共存、全宽切换、窄屏自动覆盖');

  await guest("document.querySelector('#redirect').click()");
  await wait(async () => (await page.locator('.bp-notice,.bp-empty').count()) > 0, '跨端口重定向未提示');
  assert.equal(otherHits, 0);
  await open(origin);
  await visible(origin + '/');
  await guest("document.querySelector('#download').click()");
  // Chromium may reject download attributes in CSP before will-download. The
  // request must not be handed to the OS or lead to a new tab.
  await visible(origin + '/');
  assert.equal((await audit()).external.length, 1);
  await open(second);
  await visible(second + '/');
  assert.ok(otherHits > 0);
  assert.notEqual((await info()).id, initial.id);
  assert.equal(await guest("localStorage.getItem('isolated')"), null);
  await button('后退').click();
  await visible(origin + '/');
  assert.equal(await guest("localStorage.getItem('isolated')"), null);
  console.log('通过  重定向与下载限制、显式跨端口导航、临时存储隔离');

  const noteBox = page.getByLabel('评论内容');
  const draft = page.getByLabel('模拟主对话草稿');
  const sendNote = button('添加到主对话草稿');
  const startComment = async (native = false) => {
    // Esc removes the editor before the next animation frame resizes the native view.
    // Wait for both layers to agree before measuring how much space a new comment takes.
    const height = await page.locator('.bp-viewport').evaluate(el => el.getBoundingClientRect().height);
    await wait(async () => {
      const view = await info();
      return view?.visible && Math.abs(view.bounds.height - height) < 2;
    }, '评论开始前原生预览高度未与页面同步');
    if (native) await app.evaluate(() => {
      const web = globalThis.previewWindow.contentView.children[0].webContents;
      web.focus();
      for (const type of ['keyDown','keyUp']) web.sendInputEvent({ type, keyCode: '.', modifiers: ['control','shift'] });
    });
    else await button('评论模式').click();
    await noteBox.waitFor();
    await wait(async () => (await info()).bounds.height < height - 60, '标注区域未就绪');
  };
  const pick = async (x, y) => {
    await app.evaluate((_m, { x, y }) => {
      const web = globalThis.previewWindow.contentView.children[0].webContents;
      web.focus();
      for (const type of ['mouseDown', 'mouseUp']) web.sendInputEvent({ type, button: 'left', clickCount: 1, x, y });
    }, { x, y });
    await wait(async () => (await info()).pin?.x === x - 10, '标记未随鼠标点击定位');
  };
  const route = origin + '/notes?key=never-copy-this#secret-area';
  await open(route);
  await visible(route);
  await startComment(true);
  await noteBox.fill('请把这里的标题放大');
  assert.equal(await sendNote.isDisabled(), true);
  await pick(115, 92);
  const beforeResize = await page.evaluate(() => window.lastPoint);
  await app.evaluate(() => globalThis.previewWindow.setContentSize(1072, 672));
  await wait(async () => !(await info()).pin, '调整尺寸后旧标记未移除');
  await wait(async () => sendNote.isDisabled(), '需重新选点');
  assert.equal(await noteBox.inputValue(), '请把这里的标题放大');
  assert.equal(await page.evaluate(p => window.localPreview.takePoint(p.id, p.token), beforeResize), null);
  await pick(119, 94);
  await page.waitForFunction(() => !!window.lastPoint.token);
  const stale = await page.evaluate(() => window.lastPoint);
  await pick(131, 102);
  await page.waitForFunction(() => document.activeElement === document.querySelector('.bp-comment textarea'));
  const oldToken = await page.evaluate(p => window.localPreview.takePoint(p.id, p.token), stale);
  assert.equal(oldToken, null);
  assert.equal(await guest('window.clicks'), 0, '评论点击不应触发网页动作');
  await noteBox.press('Enter');
  assert.equal(await draft.inputValue(), '已有草稿');
  assert.deepEqual(await page.evaluate(() => window.noteEvents), []);
  await hostScreenshot('comment');
  await sendNote.click();
  await noteBox.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.noteEvents.length === 1);
  const [message] = await page.evaluate(() => window.noteEvents);
  assert.equal(message.side, false);
  assert.ok(message.text.startsWith('本地预览 ' + origin + '/notes\n'));
  assert.match(message.text, /距左侧 131 px、距顶部 102 px/);
  assert.doesNotMatch(message.text, /never-copy-this|secret-area|第二页/);
  assert.equal(await draft.inputValue(), '已有草稿\n\n' + message.text);
  await draft.fill('可继续编辑');
  assert.equal(await page.evaluate(() => window.sends), 0);
  assert.equal((await info()).pin, undefined);
  await wait(async () => (await info()).bounds.height > 520, '评论结束后网页区域未恢复');
  console.log('通过  网页快捷键、原生选点、定位更新、拦截网页点击、隐私过滤、仅显式加入可编辑草稿');

  await input.press('Control+Shift+Period');
  await noteBox.waitFor();
  await noteBox.fill('将撤销的评论');
  await noteBox.press('Escape');
  await noteBox.waitFor({ state: 'hidden' });
  await startComment();
  await pick(45, 65);
  const oldRoute = await page.evaluate(() => window.lastPoint);
  await guest("location.hash = 'after'; true");
  await noteBox.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(p => window.localPreview.takePoint(p.id, p.token), oldRoute), null);
  await startComment();
  await pick(77, 82);
  await guest("location.href = '/redirect'; true");
  await noteBox.waitFor({ state: 'hidden' });
  await open(origin);
  await visible(origin + '/');
  await startComment();
  await pick(139, 123);
  await noteBox.fill('切换端口后清除');
  await open(second);
  await visible(second + '/');
  await noteBox.waitFor({ state: 'hidden' });
  await startComment();
  assert.equal(await noteBox.inputValue(), '');
  await pick(139, 123);
  await noteBox.fill('不能带到下一条会话');
  await page.locator('#switch').click();
  await wait(async () => !(await info()), '切换会话没有释放预览');
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.evaluate(() => window.noteEvents.length), 1);
  assert.equal(await page.evaluate(() => window.sends), 0);
  await open(origin);
  await visible(origin + '/');
  console.log('通过  面板快捷键、Esc、同页路由、重定向和跨会话撤销');

  await open(origin + '/wait');
  await button('停止加载').click();
  await page.getByText('加载已停止。', { exact: true }).waitFor();
  assert.equal(await button('在默认浏览器中打开').isDisabled(), true);
  await open(origin + '/broken');
  await page.getByText('无法显示预览', { exact: true }).waitFor();
  assert.equal(await button('在默认浏览器中打开').isDisabled(), true);
  await hostScreenshot('error');
  await open(origin);
  await visible(origin + '/');
  const toClose = (await info()).id;
  await button('关闭浏览器').click();
  await wait(async () => !(await info()), '关闭后视图仍在');
  await wait(async () => app.evaluate(({ webContents }, id) => !webContents.fromId(id), toClose), 'WebContents 未销毁');
  await page.locator('#reopen').click();
  await open(origin);
  await visible(origin + '/');
  await app.evaluate(() => globalThis.switchKey());
  await wait(async () => !(await info()), '切换连接后仍保留旧视图');
  assert.deepEqual(errors, []);
  console.log('通过  加载失败恢复、关闭与切换连接时销毁');
}

async function run() {
  fs.mkdirSync(report, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(report, 'run-'));
  const user = path.join(tmp, 'user');
  fs.mkdirSync(user);
  fs.mkdirSync(path.join(tmp, 'downloads'));
  let app, page;
  try {
    const env = { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_RENDERER_URL;
    delete env.CF_TICKET_FILE;
    await prepare(tmp);
    app = await _electron.launch({
      executablePath, env, cwd: client, timeout: 120000,
      args: ['--user-data-dir=' + user, '--disable-gpu', '--disable-background-networking', path.join(tmp, 'main.cjs')],
    });
    page = await app.firstWindow({ timeout: 90000 });
    await test(app, page);
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'downloads')), [], '预览页面不应保存任何下载文件');
  } catch (error) {
    if (page && capture) await page.screenshot({ path: path.join(report, 'failure.png') }).catch(() => {});
    if (app) console.error('预览状态', await app.evaluate(() => globalThis.previewWindow?.contentView.children.map((view) => ({
      url: view.webContents?.getURL(), shown: view.getVisible(), bounds: view.getBounds(),
    }))).catch(() => null));
    throw error;
  } finally {
    await app?.close().catch(() => {});
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    if (!fs.readdirSync(report).length) fs.rmdirSync(report);
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });

// 构建管理端后执行 node apps/manager/scripts/context-smoke.cjs。
// 仅加载本仓库构建的 preload 和 renderer。隐藏窗口、临时用户目录、模拟 IPC，无 SSH 或实际网关。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const manager = path.resolve(__dirname, '..');
const { _electron } = createRequire(path.resolve(manager, '../client/package.json'))('playwright-core');

function fixture() {
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  const path = require('node:path');
  app.setPath('userData', path.join(__dirname, 'home'));
  app.whenReady().then(async () => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_request, done) => done({ cancel: true }));
    const win = new BrowserWindow({ show: false, width: 1180, height: 780,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, sandbox: true, nodeIntegration: false,
        preload: path.resolve(__dirname, '../preload/index.js') } });
    const keys = ['Alice', 'Bob'].map((note, i) => ({ id: (i ? 'b' : 'a').repeat(16), note, projects: [], policy: { codexWorkspaceOnly: true, native: true, files: false, host: false } }));
    const fleet = ['managed', 'legacy'].map((id, i) => ({ id, index: i + 1, host: id + '.invalid', port: 22, username: 'fixture',
      ssh: { state: 'ready' }, network: { lossPercent: null, latencyMs: null, samples: 0 },
      facts: {}, resources: {}, quota: {}, codexQuota: {}, agyQuota: {}, egress: {}, gateway: {} }));
    const state = globalThis.contextSmoke = { reads: [], writes: [], policy: { revision: 7, enabled: true, server: [
      { engine: 'native', model: '*', maxWindow: 256000, defaultWindow: 128000 },
      { engine: 'native', model: 'model-1', modelLimit: 400000 },
    ], keys: {} } };
    ipcMain.handle('fleet:list', () => fleet);
    ipcMain.handle('app:info', () => ({ version: 'test' }));
    ipcMain.handle('gateway:status', (_, id) => ({ serverId: id, version: id === 'legacy' ? '0.51.0' : '0.57.0',
      active: true, installed: true, cloudcli: true, bundledVersion: '0.57.0', keys }));
    keys[1].userId='c'.repeat(16);
    ipcMain.handle('gateway:users', () => ({ revision:1,users:[{
      id:keys[1].userId,account:'sr_fixture',name:'Bob',enabled:true,limits:{},createdAt:1,
      execution:{state:'online',engines:['native','codex','claude'],codexContext:true,claudeCompact:true,uid:701}
    }] }));
    ipcMain.handle('gateway:usage', () => ({ days: 7, keys: [], unpricedModels: [], rate: 7, totals: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, costUsd: 0, costCny: 0,
    } }));
    ipcMain.handle('gateway:updateKey', (_, id, key, patch) => {
      if (id !== 'managed') throw Error('旧网关不应写入');
      const record = keys.find(k => k.id === key);
      if (!record) throw Error('未找到 Key');
      record.policy = patch.policy;
      state.keyPolicy = patch.policy;
      return record;
    });
    ipcMain.handle('gateway:getContext', (_, id) => {
      state.reads.push(id);
      return state.policy;
    });
    ipcMain.handle('gateway:updateContext', (_, id, policy) => {
      state.writes.push({ id, policy });
      if (state.writes.length === 1) state.policy.revision++;
      if (policy.revision !== state.policy.revision) throw Error('上下文策略版本冲突');
      return state.policy = { ...policy, revision: policy.revision + 1 };
    });
    await win.loadFile(path.resolve(__dirname, '../renderer/index.html'));
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(manager, 'out', '.ctx-smoke-'));
  let app, page;
  try {
    const home = path.join(tmp, 'home');
    const host = path.join(tmp, 'host.cjs');
    fs.mkdirSync(home);
    fs.writeFileSync(host, '(' + fixture.toString() + ')();');
    app = await _electron.launch({ executablePath: require('electron'), cwd: manager,
      args: ['--disable-gpu', '--disable-background-networking', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--user-data-dir=' + home, host] });
    page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    await page.waitForLoadState();
    const errors = [];
    page.on('pageerror', err => { errors.push(err.message); console.error(err); });
    const button = (name, root = page) => root.getByRole('button', { name });
    const text = value => page.getByText(value, { exact: true });
    const field = label => page.locator('input[aria-label="' + label + '"]');
    const select = async (locator, match) => {
      await locator.click();
      const id = await locator.locator('input').getAttribute('aria-controls');
      await page.locator('.ant-select-dropdown').filter({ has: page.locator('[id="' + id + '"]') })
        .locator('.ant-select-item-option-content').filter({ hasText: match }).click();
    };
    const state = () => app.evaluate(() => globalThis.contextSmoke);
    const preview = page.locator('.ctx-values');
    const dialog = page.locator('.ant-modal').filter({ has: page.locator('.ctx-dialog') });
    const save = button('保存上下文策略');
    const open = async name => {
      await button(name).click();
      await page.waitForFunction(() => {
        const modal = document.querySelector('.ctx-dialog')?.closest('.ant-modal');
        return modal?.offsetWidth && Math.abs(modal.getBoundingClientRect().width - modal.offsetWidth) < 1;
      });
    };
    await button('全体网关管理').click();
    await open('服务器规则');
    await field('窗口上限').fill('1.5');
    await page.getByText(/窗口上限必须是/).waitFor();
    assert(await save.isDisabled());
    await field('窗口上限').fill('264000');
    await save.click();
    await page.getByText(/版本冲突.*草稿已保留/).waitFor();
    assert.equal(await field('窗口上限').inputValue(), '264000');
    assert.equal((await state()).writes.length, 1);
    await button('重新读取', dialog).click();
    await button('放弃修改').click();
    await text('版本 8').waitFor();
    assert.equal(await field('窗口上限').inputValue(), '256000');
    console.log('PASS conflict keeps draft and explicit reload confirms discard');
    await page.locator('.ctx-list button').nth(1).click();
    assert.equal(await field('已知模型上限').inputValue(), '400000');
    await field('已知模型上限').fill('380000');
    await text('指定 Key').click();
    await button('新增规则').click();
    await field('规则模型 ID').fill('*');
    await field('窗口上限').fill('160000');
    await select(page.locator('.ctx-grid label').filter({ hasText: '调整窗口' }).locator('.ant-select'), /^允许调整$/);
    await select(page.locator('.ctx-grid label').filter({ hasText: '调整自动压缩阈值' }).locator('.ant-select'), /^只读$/);
    await field('预览模型 ID').fill('model-1');
    await field('预览模型 ID').press('Escape');
    assert.match(await preview.innerText(), /160,000/);
    assert.match(await preview.innerText(), /可调整 · Key · 通用/);
    assert.match(await preview.innerText(), /只读 · Key · 通用/);
    await select(page.locator('.ctx-key'), /Bob/);
    assert.match(await preview.innerText(), /256,000/);
    assert.match(await preview.innerText(), /只读 · 未单独授权/);
    await select(page.locator('.ctx-key'), /Alice/);
    await save.click();
    await dialog.waitFor({ state: 'hidden' });
    const saved = await state();
    assert.equal(saved.policy.revision, 9);
    console.log('PASS server changes and per-Key permissions');
    assert.equal(saved.policy.server[1].modelLimit, 380000);
    assert.deepEqual(saved.policy.keys, { aaaaaaaaaaaaaaaa: [
      { engine: 'native', model: '*', maxWindow: 160000, allowWindow: true, allowCompact: false },
    ] });
    assert.deepEqual(saved.writes.map(({ id, policy }) => [id, policy.revision]), [['managed', 7], ['managed', 8]]);

    await page.setViewportSize({ width: 900, height: 600 });
    await open('Key 权限');
    const layout = await dialog.evaluate(el => {
      const scroll = el.querySelector('.ctx-scroll');
      const footer = el.querySelector('.ant-modal-footer');
      return { width: scroll.scrollWidth - scroll.clientWidth, height: scroll.clientHeight,
        bottom: footer.getBoundingClientRect().bottom - window.innerHeight };
    });
    assert(layout.width <= 1 && layout.height > 130 && layout.bottom <= 0, JSON.stringify(layout));
    await button('恢复继承', dialog).click();
    await button('恢复继承', page.locator('.ant-popover')).click();
    await save.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual((await state()).policy.keys, {});
    await open('服务器规则');
    await select(page.locator('.ctx-grid label').filter({ hasText: '引擎' }).locator('.ant-select'), /^CloudCLI Codex$/);
    await page.getByText(/CloudCLI Codex 不支持该限制/).waitFor();
    await select(page.locator('.ctx-key'), /Bob/);
    await page.getByText(/独立执行服务已核验 CloudCLI Codex/).waitFor();
    await field('预览模型 ID').fill('model-1');
    await field('预览模型 ID').press('Escape');
    assert.match(await preview.innerText(), /只读 · 未单独授权/);
    assert.doesNotMatch(await preview.innerText(), /不支持/);
    await select(page.locator('.ctx-key'), /Alice/);
    await page.getByText(/CloudCLI Codex 不支持该限制/).waitFor();
    console.log('PASS per-Key CloudCLI Codex capability changes with the verified execution service');
    const chooseEngine = engine => select(page.locator('.ctx-grid label').filter({ hasText: '引擎' }).locator('.ant-select'), engine);
    await chooseEngine(/^Claude Code$/);
    await page.getByText(/未核验的 Claude Code 不支持该限制/).waitFor();
    await select(page.locator('.ctx-key'), /Bob/);
    await page.getByText(/独立执行服务已核验 Claude Code 自动压缩窗口/).waitFor();
    await field('窗口上限').fill('');
    await field('默认窗口').fill('');
    await field('预览模型 ID').fill('claude-sonnet-4-6');
    await field('预览模型 ID').press('Escape');
    await field('自动压缩窗口').fill('99999');
    await page.getByText(/Claude 自动压缩窗口至少为 100,000/).first().waitFor();
    await field('自动压缩窗口').fill('150000');
    await preview.getByText('150,000').waitFor();
    assert.match(await preview.innerText(), /只读 · 未单独授权/);
    assert.match(await preview.innerText(), /不支持/);
    await select(page.locator('.ctx-key'), /Alice/);
    await page.getByText(/未核验的 Claude Code 不支持该限制/).waitFor();
    console.log('PASS verified Claude compaction, unsupported hard cap, lower bound and per-Key preview');
    await save.click();
    await page.locator('.ant-modal-confirm-title').filter({ hasText: '确认更改上下文限制？' }).waitFor();
    await button('返回检查').click();
    await page.locator('.ant-modal-confirm-title').waitFor({ state: 'hidden' });
    await button('删除规则').click();
    await page.getByRole('switch', { name: '启用上下文策略' }).click();
    await save.click();
    await button('确认保存').click();
    await dialog.waitFor({ state: 'hidden' });
    const disabled = await state();
    assert.equal(disabled.policy.enabled, false);
    assert.equal(disabled.policy.server.length, 1);
    assert.equal(disabled.policy.revision, 11);
    await page.locator('button').filter({ hasText: /^策\s*略$/ }).first().click();
    const files = page.getByRole('checkbox', { name: /允许只读浏览 VPS/ });
    const download = page.getByRole('checkbox', { name: '允许下载' });
    const previewFile = page.getByRole('checkbox', { name: '允许预览' });
    const cross = page.getByRole('checkbox', { name: /同一 Key 跨项目/ });
    assert.ok(await download.isDisabled());
    await files.check();
    await previewFile.check();
    await cross.check();
    await files.uncheck();
    assert.equal(await previewFile.isChecked(), false);
    assert.equal(await cross.isChecked(), false);
    await files.check();
    await download.check();
    await previewFile.check();
    await cross.check();
    await field('成果单文件上限').fill('40');
    await field('成果单文件上限').blur();
    await button('保存策略').click();
    await files.waitFor({ state: 'hidden' });
    assert.deepEqual((await state()).keyPolicy, { native:true, host:false, files:true, codexWorkspaceOnly:true,
      artifactDownload:true, artifactPreview:true, artifactCrossProject:true, artifactMaxBytes:40 * 1024 ** 2 });
    console.log('PASS manager artifact permissions, revoked file access, cross project and max size');
    await text('#2 legacy.invalid').click();
    await page.getByText(/需要网关 0\.52\.0/).waitFor();
    assert.deepEqual((await state()).reads, ['managed', 'managed']);
    assert.deepEqual(errors, []);
    console.log('PASS manager context IPC, server + Key previews, range check, conflict, restore, unsupported warnings, disable, legacy, 900x600');
  } catch (error) {
    if (page) console.error((await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(-950));
    throw error;
  } finally {
    await app?.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await app?.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

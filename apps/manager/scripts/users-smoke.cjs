// 构建管理端后执行 node apps/manager/scripts/users-smoke.cjs。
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
    const keys = ['a', 'b'].map(code => ({ id: code.repeat(16), note: '旧 Key ' + code,
      projects: code === 'a' ? [] : ['/sample/中文项目'], skillReview: code === 'a' ? [] : ['/sample/中文项目'],
      policy: { codexWorkspaceOnly: true, native: true, host: false, files: false } }));
    const fleet = ['new', 'legacy', 'execution'].map((id, i) => ({ id, index: i + 1, host: id + '.invalid', port: 22, username: 'fixture',
      ssh: { state: 'ready' }, network: { lossPercent: null, latencyMs: null, samples: 0 },
      facts: {}, resources: {}, quota: {}, codexQuota: {}, agyQuota: {}, egress: {}, gateway: {} }));
    const state = globalThis.usersSmoke = {
      directory: { revision: 0, users: [] }, catalog: { revision: 0, skills: [] }, keys, calls: [], issued: [], rotated: [],
    };
    const { directory, catalog } = state;
    const check = (rev, data = directory) => {
      if (data.revision !== rev) throw Error('模拟版本冲突');
      data.revision++;
    };
    ipcMain.handle('fleet:list', () => fleet);
    ipcMain.handle('app:info', () => ({ version: 'test' }));
    ipcMain.handle('gateway:status', (_, id) => ({ serverId: id, version: id === 'legacy' ? '0.53.0' : id === 'execution' ? '0.55.0' : '0.54.0',
      active: true, installed: true, cloudcli: true, bundledVersion: '0.54.0', keys: id === 'legacy' ? [] : keys }));
    const totals = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, requests: 5, costUsd: 0, costCny: 0 };
    const usage = { totals, today: totals };
    ipcMain.handle('gateway:usage', (_, id) => ({ days: 7, keys: [], unpricedModels: [], rate: 7, totals,
      users: id === 'execution' ? [{ id: '2'.repeat(16), incomplete: true, ...usage, codex: usage, agy: usage }] : undefined }));
    ipcMain.handle('gateway:getContext', () => ({ revision: 0, enabled: true, keys: {}, server: [] }));
    const handle = (name, fn) => ipcMain.handle('gateway:' + name, (_e, id, ...args) => {
      state.calls.push([id, name]);
      if (id === 'legacy') throw Error('旧网关不应访问用户操作');
      return fn(...args);
    });
    const initial = { nativeOnly: true, native: true, host: false, files: false, codexWorkspaceOnly: true };
    handle('users', () => ({ ...directory, users: directory.users.map(u => ({ ...u, execution: u.account
      ? { state: state.offline ? 'offline' : 'online', uid: 701, engines: ['native', 'claude'] }
      : { state: 'shared' } })) }));
    handle('saveUser', mutation => {
      check(mutation.revision);
      const { userId, revision, ...value } = mutation;
      if (userId) Object.assign(directory.users.find(u => u.id === userId), value);
      else directory.users.push({ id: String(directory.users.length + 1).repeat(16), createdAt: Date.now(), ...value });
      return directory;
    });
    handle('bindUser', target => {
      check(target.revision);
      return Object.assign(keys.find(k => k.id === target.id), { userId: target.userId, policy: { ...initial } });
    });
    handle('issue', (note, _name, userId) => {
      state.issued.push(userId);
      directory.revision++;
      const id = 'd'.repeat(16);
      keys.push({ id, userId, note, policy: { ...initial }, projects: [] });
      return { id, ticket: 'fixture-issued' };
    });
    handle('rotateKey', target => {
      check(target.revision);
      state.rotated.push(target);
      return { id: target.id, ticket: 'fixture-rotated' };
    });
    handle('approveSkills', (target, path) => {
      check(target.revision);
      const record = keys.find(k => k.id === target.id);
      record.skillReview = record.skillReview.filter(p => p !== path);
      return record;
    });
    handle('updateKey', (id, patch) => Object.assign(keys.find(k => k.id === id), patch));
    handle('publicSkills', () => catalog);
    handle('publishSkill', change => {
      check(change.revision, catalog);
      catalog.skills = catalog.skills.filter(s => s.name !== (change.remove ?? change.skill.name));
      if (change.skill) catalog.skills.push(change.skill);
      return catalog;
    });
    await win.loadFile(path.resolve(__dirname, '../renderer/index.html'));
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(manager, 'out', '.users-smoke-'));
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
    const state = () => app.evaluate(() => globalThis.usersSmoke);
    const dialog = page.locator('.ant-modal:visible:not(.ant-modal-confirm)').last();
    const ready = async () => {
      await dialog.waitFor();
      await page.waitForFunction(() => {
        const el = Array.from(document.querySelectorAll('.ant-modal:not(.ant-modal-confirm)')).findLast(el => el.offsetWidth);
        return el && Math.abs(el.getBoundingClientRect().width - el.offsetWidth) < 1;
      });
    };
    const close = async () => {
      await button(/^关\s*闭$/, dialog.locator('.ant-modal-footer')).click();
      await dialog.waitFor({ state: 'hidden' });
    };
    const assertLayout = async () => {
      const rect = await dialog.evaluate(el => {
        const area = el.querySelector('.usr-body');
        return { overflow: area.scrollWidth - area.clientWidth,
          bottom: el.querySelector('.ant-modal-footer').getBoundingClientRect().bottom - innerHeight };
      });
      assert(rect.overflow <= 1 && rect.bottom <= 0, JSON.stringify(rect));
    };
    const choose = (label, option) => select(dialog.locator('.ant-select').filter({ has: page.locator('[aria-label="' + label + '"]') }), option);
    const key = id => button('Key 归属 ' + id.repeat(16));
    const open = async name => { await button(name).click(); await ready(); };

    await button('全体网关管理').click();
    await page.setViewportSize({ width: 900, height: 600 });
    await open('用户管理');
    assert.equal(await field('用户并发数').count(), 0);
    await field('用户名').fill('测试甲');
    await field('Linux 账号').fill('root');
    assert(await button('创建用户').isDisabled());
    await field('Linux 账号').fill('worker-a');
    await page.getByText(/执行服务未就绪/).waitFor();
    await field('Linux 账号').fill('');
    await assertLayout();
    await button('创建用户').click();
    await button('确认保存').click();
    await dialog.getByText(/用户版本 1/).waitFor();
    await field('用户名').fill('用户甲');
    await page.getByRole('switch', { name: '启用用户' }).click();
    await button('保存用户').click();
    await button('确认保存').click();
    await dialog.getByText(/用户版本 2/).waitFor();
    assert.equal((await state()).directory.users[0].enabled, false);
    await page.getByRole('switch', { name: '启用用户' }).click();
    await button('保存用户').click();
    await dialog.getByText(/用户版本 3/).waitFor();
    await button('新增用户').click();
    await field('用户名').fill('用户乙');
    await button('创建用户').click();
    await dialog.getByText(/用户版本 4/).waitFor();
    await close();
    console.log('PASS users: create, edit, disable/re-enable, account validation, 900x600');

    await open('签发 Key');
    const issue = button(/^签\s*发$/, dialog);
    assert(await issue.isDisabled());
    await choose('签发给用户', /用户甲/);
    await issue.click();
    await button('我已保存，关闭').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual((await state()).issued, ['1'.repeat(16)]);
    await key('a').click();
    await ready();
    await choose('绑定到用户', /用户乙/);
    await button('绑定此 Key').click();
    await button('确认绑定').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await state()).keys[0].userId, '2'.repeat(16));
    await key('a').click();
    await ready();
    await button('轮换 Key').click();
    await page.getByText(/旧票据将立即失效/).waitFor();
    assert.equal((await state()).rotated.length, 0);
    await button('确认轮换并作废旧票据').click();
    await button('我已保存，关闭').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await state()).rotated[0].id, 'a'.repeat(16));
    await key('b').click();
    await ready();
    await page.getByText(/已有项目，请先执行迁移预检/).waitFor();
    await choose('待审核项目', /中文项目/);
    assert(await button('通过项目审核').isDisabled());
    await page.getByRole('checkbox', { name: /我已核查/ }).check();
    await button('通过项目审核').click();
    await button('确认通过审核').click();
    await page.getByText(/我已核查/).waitFor({ state: 'hidden' });
    assert.deepEqual((await state()).keys[1].skillReview, []);
    await close();
    console.log('PASS scoped issue/binding, confirmed rotation, existing project and explicit skill review');

    const row = page.locator('tr[data-row-key="' + 'a'.repeat(16) + '"]');
    await button(/策\s*略/, row).click();
    await ready();
    const permit = name => dialog.getByRole('checkbox', { name });
    assert(await permit(/仅限原生 Codex/).isDisabled());
    const skills = [/允许使用公共技能/, /允许管理个人技能/, /允许管理 Codex 项目技能/];
    for (const name of skills) await permit(name).check();
    await permit(/限制命令读取项目外文件/).check();
    for (const name of skills) {
      assert(await permit(name).isDisabled());
      assert(!(await permit(name).isChecked()));
    }
    await permit(/限制命令读取项目外文件/).uncheck();
    for (const name of skills) await permit(name).check();
    await button('保存策略').click();
    await dialog.waitFor({ state: 'hidden' });
    const p = (await state()).keys[0].policy;
    assert(p.publicSkills && p.personalSkills && p.projectSkills && p.nativeOnly && !p.host);
    console.log('PASS per-Key public/personal/project skill permissions and restricted reads');

    await open('公共技能');
    const input = page.locator('input[type="file"][aria-label="导入公共技能文件"]');
    const content = Buffer.from('---\nname: review-tests\ndescription: "中文描述"\n---\n\n第一行\n<script>window.__unsafe=true</script>');
    const importFile = () => input.setInputFiles({ name: 'SKILL.md', mimeType: 'text/markdown', buffer: content });
    await importFile();
    await field('技能名称').waitFor();
    assert.equal(await field('技能名称').inputValue(), 'review-tests');
    assert.equal(await field('技能描述').inputValue(), '中文描述');
    assert.equal((await state()).catalog.skills.length, 0);
    await assertLayout();
    const publish = async () => {
      await button('发布技能').click();
      await button('确认发布').click();
      await button('编辑技能').waitFor();
    };
    await publish();
    assert.match(await page.getByLabel('查看技能正文').inputValue(), /<script>/);
    assert(!(await page.evaluate(() => globalThis.__unsafe)));
    await button('编辑技能').click();
    await page.getByLabel('技能正文', { exact: true }).fill('更新后的中文说明');
    await publish();
    assert.equal((await state()).catalog.skills[0].instructions, '更新后的中文说明');
    await importFile();
    await page.getByText(/已有同名公共技能/).waitFor();
    assert(await button('发布技能').isDisabled());
    await button('取消编辑').click();
    await button('放弃修改').click();
    await button('移除技能').click();
    assert.equal((await state()).catalog.skills.length, 1);
    await button('确认移除').click();
    await page.getByText(/尚无公共技能/).waitFor();
    await button('新增公共技能').click();
    await field('技能名称').fill('second-skill');
    await field('技能描述').fill('第二个技能');
    await page.getByLabel('技能正文', { exact: true }).fill('只返回中文。');
    await publish();
    assert.equal((await state()).catalog.revision, 4);
    await close();
    await text('#3 execution.invalid').click();
    await text('按用户汇总').waitFor();
    await text('数据不全').waitFor();
    const usage = page.locator('tr[data-row-key="' + '2'.repeat(16) + '"]');
    await usage.getByText('用户乙').waitFor();
    assert.deepEqual(await usage.locator('td').allTextContents().then(values => values.slice(1, 5)), ['15', '30', '15', '30']);
    await open('用户管理');
    await button(/用户乙/, dialog).click();
    assert(await field('CPU 上限（%）').isDisabled());
    await field('用户并发数').fill('1.5');
    assert(await button('保存用户').isDisabled());
    await field('用户并发数').fill('3');
    await field('Linux 账号').fill('worker-b');
    await field('CPU 上限（%）').fill('125');
    await field('内存上限（MiB）').fill('1024');
    await field('磁盘上限（MiB）').fill('2048');
    await assertLayout();
    await button('保存用户').click();
    await page.getByText(/请同步更新 Linux 执行服务/).waitFor();
    await button('确认保存').click();
    await dialog.getByText('执行服务在线', { exact: true }).waitFor();
    await dialog.getByText('UID 701').waitFor();
    assert.deepEqual((await state()).directory.users[1].limits, { concurrency: 3, cpuPercent: 125, memoryMiB: 1024, diskMiB: 2048 });
    await close();
    await button(/策\s*略/, row).click();
    await ready();
    await permit(/仅限原生 Codex/).uncheck();
    assert(await permit(/^CloudCLI Codex$/).isDisabled());
    assert(await permit(/^Antigravity$/).isDisabled());
    assert(await permit(/允许使用公共技能/).isDisabled());
    assert(!(await permit(/允许使用公共技能/).isChecked()));
    await permit(/^Claude$/).check();
    await permit(/允许客户端登记本机 SSH 回连/).check();
    await button('保存策略').click();
    await dialog.waitFor({ state: 'hidden' });
    const changed = (await state()).keys[0];
    assert.deepEqual(changed.providers, ['claude']);
    assert(changed.policy.host && !changed.policy.native && !changed.policy.nativeOnly);
    await app.evaluate(() => { globalThis.usersSmoke.offline = true; });
    await button('刷新用户').click();
    await open('用户管理');
    await button(/用户乙/, dialog).click();
    await dialog.getByText('执行服务离线', { exact: true }).waitFor();
    await close();
    await button(/策\s*略/, row).click();
    await ready();
    await permit(/^Claude$/).uncheck();
    await permit(/允许客户端登记本机 SSH 回连/).uncheck();
    assert(await permit(/^Claude$/).isDisabled());
    assert(await permit(/允许客户端登记本机 SSH 回连/).isDisabled());
    await button('保存策略').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual((await state()).keys[0].providers, []);
    console.log('PASS user limits and usage, partial offline results, verified engines, offline revocation');
    await text('#2 legacy.invalid').click();
    await page.getByText(/升级至网关 0\.54\.0/).waitFor();
    assert(!(await state()).calls.some(([id]) => id === 'legacy'));
    assert.deepEqual(errors, []);
    console.log('PASS public SKILL.md import, review, publish, edit, duplicate protection, remove, add, legacy');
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

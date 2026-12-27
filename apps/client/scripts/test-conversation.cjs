#!/usr/bin/env node
/**
 * Run from a fresh checkout with pnpm install and a local Chromium browser.
 *   node apps/client/scripts/test-conversation.cjs [--screenshots]
 * Set CODEX_TEST_BROWSER to override browser discovery. The isolated browser
 * cannot make HTTP requests and does not load Electron or any saved keys.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const esbuild = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }));

const screenshots = process.argv.includes('--screenshots');
const output = path.resolve(__dirname, '../../../.cf-conversation');
const browserPath = [
  process.env.CODEX_TEST_BROWSER,
  ...['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].flatMap((name) =>
    process.env[name] ? ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map((file) => path.join(process.env[name], file)) : [],
  ),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  chromium.executablePath(),
].find((file) => file && fs.existsSync(file));

async function buildPage(tmp) {
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'conversation-fixture.jsx')],
    outfile: path.join(tmp, 'demo.js'), bundle: true, platform: 'browser', jsx: 'automatic', target: 'chrome132',
    alias: { '@shared': path.resolve(__dirname, '../src/shared') },
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  const html = path.join(tmp, 'demo.html');
  fs.writeFileSync(html, '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="./demo.css"><div id="root"></div><script src="./demo.js"></script></html>');
  return pathToFileURL(html).href;
}

async function check(page, url) {
  const errors = [];
  page.on('pageerror', (error) => { errors.push(error.message); console.error(error); });
  page.on('console', (msg) => { if (msg.type() === 'error') { errors.push(msg.text().slice(0, 320)); console.error('Browser error', errors.at(-1)); } });
  await page.route(/^https?:/, (route) => route.abort());
  page.setDefaultTimeout(10000);
  await page.goto(url);
  const shot = async (name) => {
    if (screenshots) await page.screenshot({ path: path.join(output, name + '.png'), animations: 'disabled' });
  };
  const input = page.getByLabel('给 Codex 发送消息');
  const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
  const option = (text) => page.getByRole('option').filter({ hasText: text }).first();
  const calls = (type) => page.evaluate((event) => window.fixture.calls.filter((item) => item.type === event).map((item) => item.args), type);
  const called = async (type, count = 1) => {
    await page.waitForFunction(([event, total]) => window.fixture.calls.filter((item) => item.type === event).length >= total, [type, count]);
    return (await calls(type)).at(-1);
  };
  const emit = (frame) => page.evaluate((value) => window.fixture.emit(value), frame);
  const move = (sessionId) => page.evaluate((id) => window.fixture.navigate(id), sessionId);
  const fill = async (value) => { await input.fill(value); assert.equal(await input.inputValue(), value); };
  const submit = async (value) => { await fill(value); await input.press('Enter'); };
  const checkBox = async () => {
    const entry = await page.locator('.cx-entry').boundingBox();
    const bounds = page.viewportSize();
    assert.ok(entry && entry.x >= 0 && entry.x + entry.width <= bounds.width + 1 && entry.y >= 0 && entry.y + entry.height <= bounds.height + 1, JSON.stringify(entry));
    const overflow = await page.evaluate(() => Array.from(document.querySelectorAll('.cx-chat,.cx-entry,.cx-scroll,.cx-toolbar'))
      .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className));
    assert.deepEqual(overflow, []);
  };
  await page.locator('.cx-chat-home').waitFor();
  await button(/选择模型，GPT-5.4/).waitFor();
  await checkBox();
  await shot('home');
  await button('权限模式，工作区写入').waitFor();
  await page.keyboard.press('Alt+m');
  await option('GPT-5.4 mini').waitFor();
  await page.keyboard.press('Escape');
  await button('权限模式，工作区写入').click();
  await option('完全访问').click();
  await page.locator('[role=dialog]').waitFor();
  await page.locator('[role=dialog] button').filter({ hasText: /取\s*消/ }).click();
  await button('权限模式，工作区写入').waitFor();
  assert.deepEqual(await calls('create'), []);
  await fill('/plan');
  await option('开启计划提示').waitFor();
  await input.press('Enter');
  await button('关闭计划模式').click();
  await fill('$pd');
  await option('$pdf').click();
  assert.equal(await input.inputValue(), '$pdf ');
  await fill('@getting');
  await option('getting started.md').click();
  assert.equal(await input.inputValue(), '@"docs/getting started.md" ');
  assert.deepEqual(await called('find'), [{ keyId: 'fixture-key', projectId: 'project', folder: 'D:\\example' }]);
  await fill('/terminal');
  await option('打开终端').click();
  await called('terminal');
  await fill('/model');
  await option('选择模型').click();
  await option('GPT-5.4 mini').click();
  await page.keyboard.press('Control+Shift+m');
  const rail = page.getByRole('slider', { name: '推理强度' });
  await rail.press('End');
  assert.equal(await rail.getAttribute('aria-valuetext'), '极高');
  await rail.press('Enter');
  await button(/权限模式/).click();
  await shot('permissions');
  await option('工作区写入').click();
  await button('添加').click();
  await option('添加图片和文件').click();
  await button('移除 example.txt').click();
  await input.evaluate((el) => {
    const data = new DataTransfer();
    data.items.add(new File(['ok'], 'sample.txt', { type: 'text/plain' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await button('移除 sample.txt').waitFor();
  assert.deepEqual(await calls('send'), []);
  console.log('通过  首屏、计划提示、技能、文件引用、命令、模型、权限、附件及粘贴');

  await fill('请运行测试');
  await input.press('Shift+Enter');
  await page.keyboard.insertText('然后校对结果');
  const initial = '请运行测试\n然后校对结果';
  assert.equal(await input.inputValue(), initial);
  await input.press('Enter');
  await button('停止').waitFor();
  const [id, prompt, params] = await called('send');
  assert.deepEqual(await calls('create'), [['project', 'codex', initial]]);
  assert.equal((await calls('send')).length, 1);
  assert.equal(prompt, initial);
  assert.equal(params.model, 'model-b');
  assert.equal(params.effort, 'xhigh');
  assert.equal(params.permissionMode, 'acceptEdits');
  assert.equal(params.files[0].name, 'sample.txt');
  await emit({ kind: 'text', content: initial, role: 'user' });
  await emit({ kind: 'stream_delta', content: '正在运行测试' });
  await page.locator('.cx-stream').getByText('正在运行测试').waitFor();
  await submit('补充一个边界用例');
  assert.deepEqual(await called('steer'), [id, '补充一个边界用例']);
  await fill('最后再检查一遍');
  await button('选择发送方式').click();
  await option('加入队列').click();
  await button('暂停队列').click();
  await button('继续发送').click();
  await shot('stream');
  assert.equal((await calls('send')).length, 1);
  const steerId = await page.evaluate(() => 'local-' + (window.fixture.calls.findIndex((item) => item.type === 'steer') + 1));
  await emit({ kind: 'cf_interject_delivered', clientMessageIds: [steerId] });
  await emit({ kind: 'complete' });
  assert.deepEqual((await called('send', 2)).slice(0, 2), [id, '最后再检查一遍']);
  await button('停止').click();
  assert.deepEqual(await called('abort'), [id]);
  await button('停止').waitFor({ state: 'hidden' });
  await fill('保留草稿');
  console.log('通过  换行、首条消息仅发一次、流式渲染、中途追加、队列、自动续发与停止');

  await move('history');
  await page.locator('.cx-answer').waitFor();
  assert.equal(await input.inputValue(), '');
  await checkBox();
  await shot('thread');
  const activity = page.locator('.cx-activity-summary');
  assert.ok(await activity.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), '工具摘要应完整显示');
  await page.locator('.cx-group > summary').click();
  await page.locator('.cx-group-body summary').filter({ hasText: 'git status' }).click();
  await page.getByText(' M src/theme.ts').waitFor();
  await shot('activity');
  await page.locator('.cx-group > summary').click();
  await page.getByRole('link', { name: '主题配置' }).click();
  assert.deepEqual(await called('file'), [{ path: 'src/theme.ts', line: 12 }]);
  await page.keyboard.press('Control+f');
  await page.getByLabel('在对话中查找').fill('深色');
  await page.locator('.cx-find span').filter({ hasText: /^1\/[23]/ }).waitFor();
  await page.keyboard.press('Control+g');
  await page.locator('.cx-find span').filter({ hasText: /^2\// }).waitFor();
  await page.keyboard.press('Shift+F3');
  await page.locator('.cx-find span').filter({ hasText: /^1\// }).waitFor();
  await button('下一处').click();
  await shot('find');
  await page.getByLabel('在对话中查找').fill(' M src/theme.ts');
  await page.locator('.cx-group[open] .cx-activity[open]').getByText(' M src/theme.ts').waitFor();
  await button('关闭查找').click();
  await page.locator('.cx-group[open] > summary').click();
  await input.press('ArrowUp');
  assert.match(await input.inputValue(), /深色模式/);
  await input.fill('');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.locator('html[data-theme=dark]').waitFor();
  await shot('dark');
  await page.setViewportSize({ width: 364, height: 650 });
  await checkBox();
  await shot('narrow');
  await page.setViewportSize({ width: 1000, height: 740 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.locator('.cx-user').hover();
  await button('从这里创建分支').click();
  assert.deepEqual(await called('action'), ['fork', 'turn-1']);
  await button('编辑消息').click();
  assert.match(await input.inputValue(), /深色模式/);
  await submit('修正原始问题');
  await page.locator('[role=dialog]').waitFor();
  assert.deepEqual(await calls('edit'), []);
  await button('编辑并重发').click();
  assert.deepEqual((await called('edit')).slice(0, 3), ['history', 'turn-1', '修正原始问题']);
  await emit({ kind: 'complete' });
  await button('停止').waitFor({ state: 'hidden' });
  console.log('通过  历史恢复、工具展开、源码链接、搜索、深色与窄屏、分支与编辑确认');

  await move(id);
  await page.waitForFunction(() => document.querySelector('.cx-edit textarea')?.value === '保留草稿');
  await button('添加').click();
  await option('定时发送').click();
  await button(/30 分钟后/).click();
  assert.deepEqual((await called('schedule')).slice(0, 2), [id, '保留草稿']);
  await page.locator('[role=dialog]').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.fixture.change({ providerReady: false }));
  await button('Codex 当前不可用，检查连接').waitFor();
  await submit('不应发送');
  await called('settings-connection');
  assert.equal((await calls('send')).length, 2);
  await page.evaluate(() => {
    window.fixture.change({ capabilities: {}, providerReady: true });
    window.fixture.navigate('history');
  });
  await page.locator('.cx-answer').waitFor();
  assert.equal(await button('编辑消息').count(), 0);
  assert.equal(await button('从这里创建分支').count(), 0);
  console.log('通过  草稿隔离、定时发送、服务不可用拦截、旧网关兼容');

  await emit({ kind: 'permission_request', requestId: 'permit-1', toolName: 'Bash', input: { command: 'git status' } });
  const card = page.getByRole('group', { name: '等待确认' });
  await card.waitFor();
  await input.press('Escape');
  await input.press('Enter');
  assert.deepEqual(await calls('answer'), []);
  await card.press('Enter');
  assert.equal((await called('answer'))[0].allow, true);
  await emit({ kind: 'permission_resolved', requestId: 'permit-1' });
  await emit({ kind: 'permission_request', requestId: 'permit-2', toolName: 'Bash', input: { command: 'pnpm test' } });
  await card.press('Escape');
  assert.equal((await called('answer', 2))[0].allow, false);
  await emit({ kind: 'permission_resolved', requestId: 'permit-2' });

  await move(null);
  await page.locator('.cx-chat-home').waitFor();
  await fill('主对话草稿');
  await page.evaluate(() => window.fixture.setSide(true));
  const mainInput = page.locator('main .cx-edit textarea');
  const sideInput = page.locator('aside .cx-edit textarea');
  await sideInput.waitFor();
  assert.equal(await sideInput.inputValue(), '');
  await sideInput.fill('保留这份未发送的草稿');
  await page.evaluate(() => window.fixture.changeDraft('s2'));
  await page.waitForFunction(() => document.querySelector('aside .cx-edit textarea')?.value === '');
  await page.evaluate(() => window.fixture.changeDraft('s1'));
  await page.waitForFunction(() => document.querySelector('aside .cx-edit textarea')?.value === '保留这份未发送的草稿');
  await sideInput.fill('仅发给侧边');
  await sideInput.press('Alt+m');
  await option('GPT-5.4 mini').waitFor();
  assert.equal(await page.getByRole('listbox').count(), 1);
  await page.keyboard.press('Escape');
  await sideInput.press('Enter');
  await page.locator('aside .cx-stop').waitFor();
  assert.equal((await called('send', 3))[1], '仅发给侧边');
  await sideInput.fill('稍后补充');
  await sideInput.press('Enter');
  await page.locator('aside .cx-tray').waitFor();
  assert.equal(await page.locator('main .cx-tray').count(), 0);
  assert.equal(await mainInput.inputValue(), '主对话草稿');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('codex:compose', { detail: { text: '审查意见' } })));
  await page.waitForFunction(() => document.querySelector('main .cx-edit textarea')?.value.includes('审查意见'));
  assert.equal(await sideInput.inputValue(), '');
  const mainRect = await mainInput.boundingBox();
  const sideRect = await sideInput.boundingBox();
  assert.ok(mainRect && sideRect && mainRect.x + mainRect.width < sideRect.x);
  assert.ok(await page.locator('aside .cx-entry').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await shot('side');
  await page.locator('aside [aria-label="移除"]').click();
  await page.locator('aside .cx-stop').click();
  await page.evaluate(() => window.fixture.setSide(false));

  await page.evaluate(() => window.fixture.change({
    project: { projectId: '@standalone', path: '', displayName: '无项目', serverOnly: true },
    createStandalone: async () => {
      window.fixture.record('standalone');
      return { projectId: 'real-project', path: '/tmp/isolated', displayName: '无项目', serverOnly: true };
    },
  }));
  await page.getByText('无项目', { exact: true }).waitFor();
  assert.deepEqual(await calls('standalone'), []);
  await button('权限模式，工作区写入').click();
  await option('完全访问').click();
  await button('允许完全访问').click();
  await button('权限模式，完全访问').waitFor();
  await submit('无项目对话');
  assert.deepEqual(await called('create', 3), ['real-project', 'codex', '无项目对话']);
  const opened = await called('opened', 2);
  assert.equal(opened[1], 'real-project');
  const sent = await called('send', 4);
  assert.equal(sent[0], opened[0]);
  assert.equal(sent[2].permissionMode, 'bypassPermissions');
  await button('权限模式，完全访问').waitFor();
  assert.equal((await calls('standalone')).length, 1);
  const clientId = await page.evaluate(() => 'local-' + (window.fixture.calls.findLastIndex((item) => item.type === 'send') + 1));
  await move('history');
  await button('权限模式，工作区写入').waitFor();
  await page.locator('.cx-answer').waitFor();
  await emit({ kind: 'protocol_error', code: 'OFFLINE', sessionId: opened[0], clientMessageId: clientId });
  assert.equal(await input.inputValue(), '');
  await move(opened[0]);
  await page.waitForFunction(() => document.querySelector('.cx-edit textarea')?.value === '无项目对话');
  console.log('通过  安全权限默认值、焦点审批、主副对话隔离、独立项目提交、权限重置与迟到的失败回执');
  assert.deepEqual(errors, []);
}

/** Keep gesture, selector and scroll assertions separate from the send/restore suite. */
async function checkDesktop(page, url) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text().slice(0, 320)); });
  await page.route(/^https?:/, (route) => route.abort());
  await page.addInitScript(() => {
    window.popoverAnimations = [];
    document.addEventListener('animationstart', (event) => {
      if (event.target.closest('.cx-popover')) window.popoverAnimations.push(event.animationName);
    });
  });
  await page.goto(url);
  const input = page.getByLabel('给 Codex 发送消息');
  const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
  const submit = async (text, key = 'Enter') => { await input.fill(text); await input.press(key); };
  const calls = (type) => page.evaluate((name) => window.fixture.calls.filter((entry) => entry.type === name).map((v) => v.args), type);
  const called = async (type, count = 1) => {
    await page.waitForFunction(([name, n]) => window.fixture.calls.filter((entry) => entry.type === name).length >= n, [type, count]);
    return (await calls(type)).at(-1);
  };
  const emit = (event) => page.evaluate((frame) => window.fixture.emit(frame), event);
  const shot = async (name) => {
    if (screenshots) await page.screenshot({ path: path.join(output, name + '.png'), animations: 'disabled' });
  };
  const layout = async () => {
    const overflow = await page.evaluate(() => Array.from(document.querySelectorAll('.cx-chat,.cx-entry,.cx-tools,.cx-tray,.cx-tray-item,.cx-footer'))
      .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => [el.className, el.clientWidth, el.scrollWidth]));
    assert.deepEqual(overflow, []);
  };
  const trigger = page.locator('.cx-model');
  const models = page.getByRole('listbox', { name: '模型' });
  const picker = page.getByRole('dialog', { name: '推理强度' });
  const slider = page.getByRole('slider', { name: '推理强度' });
  const persistent = button('持续模式');
  await button(/选择模型，GPT-5.4/).waitFor();
  await submit('/side 只分析这个文件');
  assert.deepEqual(await called('side-chat'), ['只分析这个文件']);
  await input.fill('/chat');
  await button('发送').click();
  await called('standalone-chat');
  await submit('/context');
  await called('context');
  await submit('/persistent 测试旧模型');
  assert.equal(await input.inputValue(), '/persistent 测试旧模型');
  assert.deepEqual(await calls('send'), []);
  assert.deepEqual(await calls('create'), []);

  await input.fill('编辑中的消息');
  await input.evaluate((el) => el.setSelectionRange(1, 4));
  await input.press('Alt+m');
  await models.waitFor();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await button(/选择模型，GPT-6.3 Astra/).waitFor();
  assert.deepEqual(await input.evaluate((el) => [el.selectionStart, el.selectionEnd]), [1, 4]);
  await input.press('Control+Shift+m');
  await slider.waitFor();
  assert.equal(await persistent.count(), 0, '隐藏未开启的持续模式');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.cx-effort-picker'));
  assert.equal(await input.evaluate((el) => document.activeElement === el), true);

  await page.evaluate(() => window.fixture.change({ persistentMode: true }));
  await trigger.click();
  await persistent.waitFor();
  await page.waitForFunction(() => window.popoverAnimations.includes('cx-pop-in'));
  await slider.press('Home');
  assert.equal(await slider.getAttribute('aria-valuetext'), '低');
  await slider.press('ArrowRight');
  assert.equal(await slider.getAttribute('aria-valuetext'), '中');
  await slider.press('End');
  assert.equal(await slider.getAttribute('aria-valuetext'), '超高');
  await page.waitForFunction(() => document.querySelector('.cx-effort-thumb').getAnimations().length === 0);
  await page.evaluate(() => {
    window.railTransitions = [];
    document.querySelector('.cx-effort-thumb').addEventListener('transitionrun', (event) => window.railTransitions.push(event.propertyName));
  });
  await slider.click({ position: { x: 13, y: 13 } });
  await page.waitForFunction(() => window.railTransitions.includes('left'));
  assert.equal(await slider.getAttribute('aria-valuetext'), '低');
  const box = await slider.boundingBox();
  await page.mouse.move(box.x + 13, box.y + 14);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 13, box.y + 14, { steps: 8 });
  assert.equal(await page.locator('.cx-effort-control').getAttribute('data-dragging'), 'true');
  await page.mouse.up();
  assert.equal(await page.locator('.cx-effort-control').getAttribute('data-dragging'), 'false');
  assert.equal(await slider.getAttribute('aria-valuetext'), '超高');
  await button('恢复默认推理强度').click();
  assert.equal(await slider.getAttribute('aria-valuetext'), '极高');
  if (screenshots) await page.locator('.ant-message').getByText(/持续模式/).waitFor({ state: 'hidden' });
  await shot('effort');
  const bounds = await picker.boundingBox();
  const source = await trigger.boundingBox();
  assert.ok(bounds.y + bounds.height <= source.y && Math.abs(bounds.x + bounds.width - source.x - source.width) < 2);
  await slider.press('ArrowLeft');
  await persistent.click();
  assert.equal(await persistent.getAttribute('aria-pressed'), 'true');
  assert.ok(await slider.isDisabled());
  assert.equal(await picker.getByRole('status').innerText(), '将更快消耗使用额度');
  assert.doesNotMatch(await picker.innerText(), /persistent/i);
  if (screenshots) await picker.getByRole('status').waitFor({ state: 'hidden' });
  await shot('persistent');
  await persistent.click();
  assert.equal(await slider.getAttribute('aria-valuetext'), '高', '退出持续模式恢复之前的档位');
  await persistent.click();
  await page.evaluate(() => window.fixture.change({ persistentMode: false }));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.cx-effort-picker'));
  assert.ok((await page.evaluate(() => window.popoverAnimations)).includes('cx-pop-out'));
  await trigger.click();
  await persistent.waitFor();
  await persistent.click();
  await persistent.waitFor({ state: 'hidden' });
  await picker.getByRole('button', { name: /选择模型/ }).click();
  await models.waitFor();
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.fixture.change({ persistentMode: true }));
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 365, height: 548 });
  await trigger.click();
  await persistent.click();
  await layout();
  const narrow = await picker.boundingBox();
  assert.ok(narrow.x >= 0 && narrow.y >= 0 && narrow.x + narrow.width <= 365 && narrow.y + narrow.height <= 548);
  assert.deepEqual(await picker.evaluate((el) => el.getAnimations({ subtree: true }).map((a) => a.animationName)), []);
  await shot('effort-compact-dark');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1000, height: 740 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await input.fill('/reasoning');
  await input.press('Enter');
  await persistent.click();
  await page.keyboard.press('Escape');
  await submit('/goal 完成这一轮');
  await button('停止').waitFor();
  const [id, prompt, prefs] = await called('send');
  assert.equal(prompt, '完成这一轮');
  assert.equal(prefs.model, 'astra');
  assert.equal(prefs.effort, 'persistent');
  console.log('通过  原版式滑杆拖动、档位重置、∞ 恢复、开合动画、减少动态效果、分屏定位、命令与 /goal 首发');

  await emit({ kind: 'text', role: 'user', content: prompt });
  await emit({ kind: 'stream_delta', content: '正在继续核对测试。' });
  const longSteer = '预设段落。'.repeat(1_800);
  await input.fill(longSteer);
  await page.getByText('消息超过兼容模式的补充长度，将完整排到下一轮', { exact: true }).waitFor();
  assert.ok(await button('补充指令').isDisabled());
  await input.press('Enter');
  await page.locator('.cx-tray-label').waitFor();
  assert.equal(await page.locator('.cx-tray-label').textContent(), longSteer);
  assert.equal(await button('作为本轮补充指令发送').count(), 0);
  await page.evaluate(() => window.fixture.change({ persistentMode:true, followUp:'steer', capabilities:{ nativeSteer:true } }));
  await button('作为本轮补充指令发送').waitFor();
  await button('移除').click();
  await input.fill(longSteer);
  assert.ok(await button('补充指令').isEnabled());
  await input.fill('字'.repeat(20_001));
  await page.getByText('补充超过 20,000 个字符，将完整排到下一轮', { exact: true }).waitFor();
  assert.ok(await button('补充指令').isDisabled());
  await page.evaluate(() => window.fixture.change({ persistentMode:true, followUp:'steer' }));
  await submit('下一轮 1', 'Control+Enter');
  await page.locator('.cx-tray-label').waitFor();
  await submit('本轮 1');
  assert.deepEqual(await called('steer'), [id, '本轮 1']);
  await input.fill('下一轮 2');
  await button('加入队列').click();
  await input.fill('本轮 2');
  await button('补充指令').click();
  assert.deepEqual(await called('steer', 2), [id, '本轮 2']);
  assert.equal((await calls('send')).length, 1);
  const labels = page.locator('.cx-tray-label');
  assert.deepEqual(await labels.allTextContents(), ['下一轮 1', '下一轮 2']);
  await input.fill('当前草稿');
  await shot('follow-ups');
  await page.setViewportSize({ width: 365, height: 650 });
  await layout();
  await shot('follow-ups-narrow');
  await page.setViewportSize({ width: 1000, height: 740 });
  await button('调整顺序').first().dragTo(labels.last());
  assert.deepEqual(await labels.allTextContents(), ['下一轮 2', '下一轮 1']);
  await button('调整顺序').first().press('Alt+ArrowDown');
  assert.deepEqual(await labels.allTextContents(), ['下一轮 1', '下一轮 2']);
  await button('调整顺序').last().press('Alt+ArrowUp');
  assert.deepEqual(await labels.allTextContents(), ['下一轮 2', '下一轮 1']);
  await button('编辑待发消息').first().click();
  const editor = page.getByRole('textbox', { name: '编辑待发消息' });
  await editor.fill('修订后 2');
  await editor.press('Enter');
  assert.deepEqual(await labels.allTextContents(), ['修订后 2', '下一轮 1']);
  assert.equal(await input.inputValue(), '当前草稿');
  await button('作为本轮补充指令发送').first().click();
  assert.deepEqual(await called('steer', 3), [id, '修订后 2']);
  assert.deepEqual(await labels.allTextContents(), ['下一轮 1']);
  await button('选择发送方式').click();
  await page.getByRole('option').filter({ hasText: '停止当前任务并发送' }).click();
  await button('停止并发送').waitFor();
  assert.deepEqual(await calls('interrupt'), []);
  await page.locator('[role=dialog] button').filter({ hasText: /取\s*消/ }).click();
  await page.locator('[role=dialog]').waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '当前草稿');
  await page.evaluate(() => window.fixture.change({ persistentMode: true, followUp: 'queue' }));
  await submit('新默认排队');
  await submit('单次切换补充', 'Control+Enter');
  assert.deepEqual(await called('steer', 4), [id, '单次切换补充']);
  assert.deepEqual(await labels.allTextContents(), ['下一轮 1', '新默认排队']);
  await button('移除').last().click();
  await page.evaluate(() => window.fixture.change({ persistentMode: true, followUp: 'steer', shortcuts: { send: 'Ctrl+Enter', newline: 'Enter' } }));
  await submit('自定义反向快捷键', 'Control+Shift+Enter');
  assert.deepEqual(await labels.allTextContents(), ['下一轮 1', '自定义反向快捷键']);
  await button('移除').last().click();
  await page.evaluate(() => window.fixture.change({ persistentMode: true, followUp: 'steer' }));
  await submit('/goal 排队中的目标');
  assert.deepEqual(await labels.allTextContents(), ['下一轮 1', '排队中的目标']);
  await button('移除').first().click();
  const steerIds = await page.evaluate(() => window.fixture.calls.flatMap((item, i) => item.type === 'steer' ? ['local-' + (i + 1)] : []));
  await emit({ kind: 'cf_interject_delivered', clientMessageIds: steerIds });
  await emit({ kind: 'complete' });
  const resumed = await called('send', 2);
  assert.equal(resumed[1], '排队中的目标');
  assert.equal(resumed[2].effort, 'persistent');
  assert.equal((await calls('steer')).length, 4);
  assert.deepEqual(await calls('interrupt'), []);
  await submit('暂未送达的本轮补充');
  await called('steer', 5);
  const rejectedId = await page.evaluate(() => 'local-' + (window.fixture.calls.findLastIndex((item) => item.type === 'steer') + 1));
  await input.fill('请保留这份输入');
  await emit({ kind: 'protocol_error', clientMessageId: rejectedId, code: 'OFFLINE' });
  await button('继续发送').waitFor();
  assert.deepEqual(await labels.allTextContents(), ['暂未送达的本轮补充']);
  assert.equal(await input.inputValue(), '请保留这份输入');
  await button('移除').click();
  assert.ok(await button('停止').isVisible(), '一条补充失败不应结束正在运行的主任务');
  console.log('通过  双动作补充/排队、自定义反向快捷键、编辑、拖动排序、队列转补充、失败回队和停止二次确认');

  await button('停止').click();
  await page.evaluate(() => {
    const api = window.claudefans.api;
    api.getGoal = async () => window.fixture.testGoal ?? null;
    api.setGoal = async (_id, patch) => (window.fixture.testGoal = { ...window.fixture.testGoal, ...patch });
    api.clearGoal = async () => (window.fixture.testGoal = null);
    window.fixture.change({ capabilities: { goals: true }, persistentMode: false });
    window.fixture.navigate('history');
  });
  await page.locator('.cx-answer').waitFor();
  await input.press('Alt+m');
  await models.getByRole('option', { name: 'GPT-5.4', exact: true }).click();
  await submit('运行中');
  await called('send', 3);
  await submit('/goal 第一个目标');
  await page.locator('.cx-goal-tag').filter({ hasText: '目标' }).waitFor();
  assert.equal(await button('作为本轮补充指令发送').count(), 0);
  await button('编辑待发消息').click();
  await editor.fill('字'.repeat(4001));
  assert.ok(await button('保存待发消息').isDisabled());
  await editor.fill('修订后的目标');
  await editor.press('Enter');
  await button('移回输入框').click();
  assert.equal(await input.inputValue(), '/goal 修订后的目标');
  await input.press('Enter');
  await labels.waitFor();
  await input.fill('无关的新草稿');
  assert.ok(await button('移回输入框').isDisabled());
  await emit({ kind: 'complete' });
  const queuedGoal = await called('send', 4);
  assert.equal(queuedGoal[1], '修订后的目标');
  assert.deepEqual(queuedGoal[2].goal, { objective: '修订后的目标' });
  const pending = page.locator('.cg-goal');
  await pending.getByText('正在确认目标').waitFor();
  const failedGoalId = await page.evaluate(() => 'local-' + (window.fixture.calls.findLastIndex((entry) => entry.type === 'send') + 1));
  await emit({ kind: 'protocol_error', clientMessageId: failedGoalId, code: 'OFFLINE' });
  await button('继续发送').waitFor();
  await pending.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '无关的新草稿');
  assert.deepEqual(await labels.allTextContents(), ['修订后的目标']);
  await button('继续发送').click();
  assert.deepEqual(await called('send', 5), queuedGoal);
  await page.evaluate(() => {
    window.fixture.testGoal = { objective: '修订后的目标', status: 'active', tokensUsed: 350, tokenBudget: 1200, timeUsedSeconds: 18 };
  });
  await emit({ kind: 'complete' });
  await pending.getByText('当前目标').waitFor();
  await pending.locator('.cg-expand').click();
  await shot('queued-goal');
  await submit('独立的后续消息');
  const next = await called('send', 6);
  assert.equal(next[1], '独立的后续消息');
  assert.equal(next[2].goal, undefined);
  await button('停止').click();
  console.log('通过  原生目标校验、改写、回填、失败回队保留草稿、重试与普通消息隔离');

  await page.evaluate(() => {
    window.fixture.change({});
    window.fixture.navigate('handoff');
  });
  await button('发送').waitFor();
  await submit('运行中的主任务');
  await called('send', 7);
  await emit({ kind:'text', role:'user', content:'运行中的主任务' });
  await submit('结束前补充 A');
  await submit('结束前补充 B');
  await called('steer', 7);
  const lastTwo = await page.evaluate(() => window.fixture.calls.flatMap((item, i) =>
    item.type === 'steer' ? ['local-' + (i + 1)] : []).slice(-2));
  await submit('后面排队的请求', 'Control+Enter');
  await labels.waitFor();
  await input.fill('独立草稿');
  await emit({ kind:'complete' });
  await button('立即发送待发消息').waitFor();
  await button('立即发送待发消息').click();
  await page.getByText('上一条补充尚未确认送达，请稍后再发送', { exact:true }).waitFor();
  assert.equal((await calls('send')).length, 7);
  await emit({ kind:'cf_interject_fallback', clientMessageIds:lastTwo, content:'结束前补充 A\n\n结束前补充 B', fallbackClientMessageId:'retry-8' });
  await emit({ kind:'cf_dispatched', clientMessageId:'retry-8' });
  await emit({ kind:'protocol_error', clientMessageId:'retry-8', code:'RUN_IN_PROGRESS' });
  await button('继续发送').waitFor();
  assert.deepEqual(await labels.allTextContents(), ['结束前补充 A', '结束前补充 B', '后面排队的请求']);
  assert.equal(await input.inputValue(), '独立草稿');
  assert.equal(await page.locator('.cx-user-text').filter({ hasText:'结束前补充' }).count(), 0);
  await emit({ kind:'protocol_error', clientMessageId:'retry-8', code:'RUN_IN_PROGRESS' });
  assert.equal(await labels.count(), 3);
  while (await button('移除').count()) await button('移除').first().click();
  console.log('通过  末尾补充先于下一轮、批量回退、迟到拒绝保留顺序与重复回执去重');

  await page.evaluate(() => {
    const api = window.claudefans.api;
    const old = api.history;
    const items = Array.from({ length: 140 }, (_, i) => ({
      id: 'line-' + i, kind: 'text', role: i % 2 ? 'assistant' : 'user', content: '记录 ' + i + '，确保位置不变',
    }));
    api.history = async (sessionId, { limit, offset }) => {
      if (sessionId !== 'long') return old(sessionId, { limit, offset });
      window.fixture.record('page', limit, offset);
      const end = items.length - offset;
      return { messages: items.slice(Math.max(0, end - limit), end), total: items.length, hasMore: end > limit };
    };
    window.fixture.change({ needTitle: true });
    window.fixture.navigate('long');
  });
  await page.locator('.cx-earlier button').waitFor();
  const firstTitle = await called('title');
  assert.deepEqual(firstTitle, ['long', '记录 0，确保位置不变']);
  assert.equal((await calls('page')).filter(([n, offset]) => n === 8 && offset === 132).length, 1);
  const scroll = page.locator('.cx-scroll');
  const waitPinned = () => page.waitForFunction(() => {
    const el = document.querySelector('.cx-scroll');
    return el.scrollHeight - el.scrollTop - el.clientHeight < 2;
  });
  await waitPinned();
  await scroll.evaluate((el) => { el.scrollTop = 200; });
  await button('滚动到底部').waitFor();
  const anchor = page.getByText('记录 84，确保位置不变', { exact: true });
  const before = (await anchor.boundingBox()).y;
  await emit({ kind: 'text', role: 'assistant', content: '新的回复行' });
  await emit({ kind: 'stream_delta', content: '正在生成内容\n\n'.repeat(32) + '输出完毕' });
  await page.locator('.cx-stream').getByText('输出完毕', { exact: true }).waitFor();
  assert.ok(Math.abs((await anchor.boundingBox()).y - before) <= 1, '追加和流式更新不应把阅读位置推走');
  await button('滚动到底部').click();
  await waitPinned();
  await emit({ kind: 'stream_delta', content: '\n\n第二批输出\n\n继续跟随' });
  await page.locator('.cx-stream').getByText('继续跟随', { exact: true }).waitFor();
  await waitPinned();
  await scroll.evaluate((el) => { el.scrollTop = 0; });
  const beforeLoad = (await anchor.boundingBox()).y;
  await page.locator('.cx-earlier button').click();
  await page.getByText('记录 60，确保位置不变', { exact: true }).waitFor();
  assert.ok(Math.abs((await anchor.boundingBox()).y - beforeLoad) <= 2, '向前翻页保留原文位置');
  await scroll.evaluate((el) => { el.scrollTop = 0; });
  await page.locator('.cx-earlier button').click();
  await page.getByText('记录 0，确保位置不变', { exact: true }).waitFor();
  await input.press('Control+f');
  const lookup = page.getByLabel('在对话中查找');
  await lookup.fill('记录 41，');
  await page.waitForFunction(() => CSS.highlights.get('cx-selected')?.size === 1);
  const target = page.getByText('记录 41，确保位置不变', { exact:true });
  const matchBox = await target.boundingBox();
  const viewport = await scroll.boundingBox();
  assert.ok(matchBox.y > viewport.y && matchBox.y < viewport.y + viewport.height);
  await lookup.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.cx-find'));
  assert.ok(await input.evaluate((el) => document.activeElement === el));
  await target.hover();
  await target.evaluate((el) => {
    const range = document.createRange();
    range.setStart(el.firstChild, 0);
    range.setEnd(el.firstChild, 5);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.locator('.cx-answer').filter({ hasText:'记录 41，' }).getByRole('button', { name:'引用回复' }).click();
  assert.equal(await input.inputValue(), '> 记录 41\n\n');
  assert.deepEqual(errors, []);
  console.log('通过  长对话标题、流式阅读锚点、跟随到底、两段历史翻页、查找定位、焦点恢复和局部引用');

  // The same DOM node must survive a large replay and concurrent typing.
  // Verifying node identity avoids machine-dependent latency assertions.
  const bulk = Array.from({length:170},(_,i) =>
    '## 复核 '+i+'\n\n'+('核对当前代码和编辑状态。**项目源码**\n\n'.repeat(4))+'```ts\nconst ready = true;\n```\n\n').join('');
  await emit({ kind:'stream_delta',content:'\n\n'+bulk+'首段重放完成' });
  const live = page.locator('.cx-stream');
  await live.getByText('首段重放完成',{exact:true}).waitFor();
  await live.evaluate(el => {
    window.fixture.frozenNode = el.querySelector('h2');
    const mark = document.createRange();
    mark.selectNodeContents(window.fixture.frozenNode);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(mark);
  });
  await emit({ kind:'stream_delta',content:'\n\n'+bulk.split('## 复核 40\n')[0]+'\n\n继续分块更新' });
  await live.getByText('继续分块更新',{exact:true}).waitFor();
  assert.ok(await live.evaluate(el => el.querySelector('h2') === window.fixture.frozenNode));
  assert.equal(await page.evaluate(() => window.getSelection().toString()), '复核 0');
  assert.equal(await input.inputValue(), '> 记录 41\n\n');
  assert.deepEqual(errors, []);
  console.log('通过  长回复重放、已完成段落缓存、流式选区与编辑内容保持');
}

async function checkSpeed(page, url) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(/^https?:/, (route) => route.abort());
  await page.goto(url);
  const input = page.getByLabel('给 Codex 发送消息');
  const trigger = page.locator('.cx-model');
  const bolt = page.locator('.cx-fast-toggle');
  const badge = trigger.locator('.cx-fast-badge');
  const picker = page.locator('.cx-effort-picker');
  const confirm = page.getByRole('dialog', { name:'开启快速模式？' });
  const button = name => page.getByRole('button', { name, exact:true });
  const submit = async text => { await input.fill(text); await input.press('Enter'); };
  const calls = async (type, count) => {
    await page.waitForFunction(([type,n]) => window.fixture.calls.filter((c) => c.type === type).length >= n,[type,count]);
    return page.evaluate(name => window.fixture.calls.filter(c => c.type === name).map(c => c.args),type);
  };
  const emit = event => page.evaluate(value => window.fixture.emit(value), event);
  const supports = value => page.evaluate(yes => {
    window.claudefans.api.getGoal = async () => window.fixture.testGoal ?? null;
    window.claudefans.api.setGoal = async (_id, patch) => (window.fixture.testGoal = { ...window.fixture.testGoal, ...patch });
    window.claudefans.api.clearGoal = async () => (window.fixture.testGoal = null);
    window.fixture.change({capabilities:{goals:true,nativeSteer:yes}});
  },value);
  const approve = async () => {
    await confirm.waitFor();
    assert.match(await confirm.innerText(),/更多额度/);
    await confirm.getByRole('button',{ name:'开启快速模式' }).click();
    await confirm.waitFor({state:'hidden'});
    await badge.waitFor();
  };
  await trigger.filter({ hasText:'GPT-5.4' }).waitFor();
  await trigger.click();
  await picker.waitFor();
  assert.equal(await bolt.count(), 0);
  await page.keyboard.press('Escape');
  await picker.waitFor({ state:'hidden' });
  await submit('/fast');
  assert.equal(await input.inputValue(), '/fast');
  assert.equal(await page.evaluate(() => window.fixture.calls.some(c => c.type === 'send')), false);
  await input.fill('原始草稿');
  await supports(true);
  await trigger.click();
  await bolt.click();
  await confirm.waitFor();
  await page.keyboard.press('Escape');
  await confirm.waitFor({ state:'hidden' });
  assert.equal(await input.inputValue(), '原始草稿');
  assert.equal(await badge.count(),0);
  await submit('/fast');
  await approve();
  await trigger.click();
  assert.equal(await bolt.getAttribute('aria-pressed'), 'true');
  if (screenshots) {
    await page.waitForFunction(() => !document.querySelector('.ant-message-notice'));
    await page.screenshot({ path:path.join(output,'fast-picker.png'), animations:'disabled' });
  }
  await page.keyboard.press('Escape');
  await picker.waitFor({ state:'hidden' });
  await submit('快速模式首发');
  const [first] = await calls('send',1);
  assert.equal(first[2].serviceTier, 'priority');
  await badge.waitFor();
  await input.fill('/goal 本轮结束后以快速模式执行');
  await button('加入队列').click();
  await page.locator('.cx-speed-tag').waitFor();
  await submit('/fast');
  await badge.waitFor({ state:'hidden' });
  assert.equal(await confirm.count(),0);
  await emit({kind:'complete'});
  const [,goal] = await calls('send',2);
  assert.equal(goal[2].serviceTier,'priority');
  assert.deepEqual(goal[2].goal,{ objective:'本轮结束后以快速模式执行' });
  await emit({kind:'complete'});
  await button('停止').waitFor({ state:'hidden' });
  await submit('下一轮恢复标准速度');
  const [,,standard] = await calls('send',3);
  assert.equal(standard[2].serviceTier,'default');
  await emit({kind:'complete'});
  await button('停止').waitFor({ state:'hidden' });
  await trigger.click();
  await bolt.click();
  await approve();
  await input.fill('定时发送不会继承快速模式');
  await button('添加').click();
  await page.getByRole('option').filter({hasText:'定时发送'}).click();
  await page.getByRole('button',{name:/30 分钟后/}).click();
  const [scheduled] = await calls('schedule',1);
  assert.ok(!scheduled[3].serviceTier);
  await page.locator('.cx-schedule').waitFor({state:'hidden'});
  const select = async name => {
    await input.press('Alt+m');
    await page.getByRole('option',{ name,exact:true }).click();
    await trigger.filter({ hasText:name }).waitFor();
  };
  await select('GPT-6.3 Astra');
  assert.equal(await badge.count(),0);
  await submit('/fast');
  await approve();
  await supports(false);
  await badge.waitFor({state:'hidden'});
  await supports(true);
  await trigger.click();
  assert.equal(await bolt.getAttribute('aria-pressed'),'false');
  await bolt.click();
  await approve();
  await page.evaluate(() => window.fixture.navigate('other-thread'));
  await badge.waitFor({state:'hidden'});
  await trigger.filter({hasText:'Astra'}).waitFor();
  await select('GPT-5.4 mini');
  await trigger.click();
  await picker.waitFor();
  assert.equal(await bolt.count(),0);
  await page.keyboard.press('Escape');
  await picker.waitFor({state:'hidden'});
  await submit('/fast');
  assert.equal(await input.inputValue(),'/fast');
  assert.equal((await calls('send',3)).length,3);
  assert.deepEqual(errors,[]);
  console.log('通过  Fast 能力检查、二次确认、首发、目标快照、关闭恢复、定时隔离和模型/连接/对话切换');
}

async function checkPlan(page,url) {
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(url);
  const main = page.locator('.st-main');
  const input = main.getByLabel('给 Codex 发送消息');
  const button = name => main.getByRole('button',{name,exact:true});
  const submit = async text => { await input.fill(text); await input.press('Enter'); };
  const emit = event => page.evaluate(value => window.fixture.emit(value),event);
  const calls = (type) => page.evaluate(name => window.fixture.calls.filter(c=>c.type===name).map(c=>c.args),type);
  const wait = async (type,count) => {
    await page.waitForFunction(([name,n])=>window.fixture.calls.filter(c=>c.type===name).length>=n,[type,count]);
    return (await calls(type)).at(-1);
  };
  const supports = nativeSteer => page.evaluate(value=>{
    window.fixture.native = value;
    window.fixture.change({ capabilities:{ nativeSteer:value, edit:true, goals:true } });
  },nativeSteer);
  await main.locator('.cx-model').filter({hasText:'GPT-5.4'}).waitFor();
  await page.evaluate(()=>{
    const api = window.claudefans.api;
    api.providers = async () => [{id:'codex',label:'Codex',ready:true,capabilities:{ nativeSteer:window.fixture.native }}];
    api.getGoal = async () => null;
    api.setGoal = async () => null;
    api.clearGoal = async () => null;
    const previous = api.history;
    api.history = async (id, options) => id !== 'plan-history' ? previous(id,options) : {
      messages:[
        {kind:'text',role:'user',id:'ph-user',transcriptAnchorId:'ph-anchor',content:'有明确标记的原生计划',planMode:true},
        {kind:'tool_use',toolName:'proposed_plan',toolId:'p1',toolInput:{plan:'先审查已有实现，再补测试。'}},
      ],total:2,hasMore:false,
    };
  });
  await supports(true);
  await submit('/plan 计划模式首发');
  const [id,body,mode] = await wait('send',1);
  assert.equal(body,'计划模式首发');
  assert.equal(mode.planMode,true);
  await main.locator('.cx-user-text .cx-tag').filter({hasText:'计划模式'}).waitFor();
  await emit({kind:'text',role:'user',content:body});
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(),body);
  await button('关闭计划模式').waitFor();
  await input.fill('排队的计划');
  assert.ok(await button('补充指令').isDisabled());
  await input.press('Enter');
  await main.locator('.cx-plan-tag').waitFor();
  await button('编辑待发消息').click();
  await main.getByLabel('编辑待发消息',{exact:true}).fill('修改后的计划');
  await button('保存待发消息').click();
  await supports(false);
  await emit({kind:'complete'});
  await main.locator('.cx-tray-heading').filter({hasText:'无法确认原生计划模式'}).waitFor();
  assert.equal((await calls('send')).length,1);
  await supports(true);
  await button('继续发送').click();
  const queued = await wait('send',2);
  assert.equal(queued[0],id);
  assert.equal(queued[1],'修改后的计划');
  assert.equal(queued[2].planMode,true);
  await emit({kind:'complete'});
  await button('停止').waitFor({state:'hidden'});
  await submit('新一轮普通请求');
  assert.equal((await wait('send',3))[2].planMode,undefined);
  await emit({kind:'complete'});
  await button('停止').waitFor({state:'hidden'});
  await submit('/plan');
  await button('关闭计划模式').waitFor();
  await submit('/goal 不与计划合并');
  await page.getByText('请先关闭计划模式，再单独发送目标或持续模式命令',{exact:true}).waitFor();
  assert.equal((await calls('send')).length,3);
  await input.fill('定时计划');
  await button('添加').click();
  await page.getByRole('option').filter({hasText:'定时发送'}).click();
  await page.getByText(/定时任务仅添加计划提示词/).waitFor();
  await page.getByRole('button',{name:/30 分钟后/}).click();
  const scheduled=await wait('schedule',1);
  assert.match(scheduled[1],/^【计划模式】[\s\S]*\n\n定时计划$/);
  assert.equal(scheduled[3].planMode,undefined);
  await page.locator('.cx-schedule').waitFor({state:'hidden'});
  await supports(false);
  await submit('/plan 旧版计划');
  const old=await wait('send',4);
  assert.match(old[1],/^【计划模式】[\s\S]*\n\n旧版计划$/);
  assert.equal(old[2].planMode,undefined);
  await emit({kind:'complete'});
  await button('停止').waitFor({state:'hidden'});
  await supports(true);
  await input.fill('待保留的草稿');
  await input.press('Shift+Tab');
  await button('关闭计划模式').waitFor();
  await page.evaluate(()=>window.fixture.navigate('plan-history'));
  await main.getByText('有明确标记的原生计划').waitFor();
  assert.equal(await input.inputValue(),'');
  await button('编辑消息').click();
  await button('关闭计划模式').waitFor();
  assert.equal(await input.inputValue(),'有明确标记的原生计划');
  await submit('重新编辑的计划');
  await page.getByRole('button',{name:'编辑并重发'}).click();
  const edit=await wait('edit',1);
  assert.deepEqual(edit.slice(0,3),['plan-history','ph-anchor','重新编辑的计划']);
  assert.equal(edit[3].planMode,true);
  await emit({kind:'complete'});
  await page.evaluate(id=>{
    window.fixture.navigate(id);
    window.fixture.changeSide('plan-history');
    window.fixture.setSide(true);
  },id);
  await button('关闭计划模式').waitFor();
  assert.equal(await input.inputValue(),'待保留的草稿');
  await input.press('Shift+Tab');
  await button('关闭计划模式').waitFor({state:'hidden'});
  const side=page.locator('aside');
  const sideInput=side.getByLabel('给 Codex 发送消息');
  const implement=side.getByRole('button',{name:'将执行请求填入输入框'});
  await implement.waitFor();
  await sideInput.fill('原有副对话草稿');
  await implement.click();
  await page.getByRole('dialog').filter({hasText:'将执行请求填入输入框'}).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state:'hidden'});
  assert.equal(await sideInput.inputValue(),'原有副对话草稿');
  await implement.click();
  await page.getByRole('button',{name:'替换草稿'}).click();
  await page.waitForFunction(()=>document.querySelector('aside textarea')?.value === '请按照上面的计划实施并验证。');
  assert.equal(await input.inputValue(),'待保留的草稿');
  assert.equal((await calls('send')).length,4);
  assert.equal((await calls('steer')).length,0);
  assert.deepEqual(errors,[]);
  console.log('通过  原生计划、Shift+Tab、普通续发、排队降级拦截、目标互斥、定时兼容与副对话执行草稿');
}

async function checkPlanReview(page,url) {
  const errors = [];
  page.on('pageerror', error=>errors.push(error.message));
  await page.route(/^https?:/, route=>route.abort());
  await page.setViewportSize({width:940,height:710});
  await page.goto(url);
  const input = page.getByLabel('给 Codex 发送消息');
  const button = name => page.getByRole('button',{name,exact:true});
  const emit = event => page.evaluate(value => window.fixture.emit(value),event);
  const list = type => page.evaluate(name=>window.fixture.calls.filter(c=>c.type===name).map(c=>c.args),type);
  const shot = async name => {
    if (!screenshots) return;
    await page.evaluate(()=>document.activeElement?.blur());
    await page.mouse.move(12,14);
    await page.screenshot({ path:path.join(output,name+'.png'), animations:'disabled' });
  };
  await page.locator('.cx-model').filter({hasText:'GPT-5.4'}).waitFor();
  await page.evaluate(()=>window.fixture.change({capabilities:{nativeSteer:true}}));
  await input.press('Alt+m');
  await page.getByRole('option',{name:'GPT-6.3 Astra'}).click();
  const task = '打开文件后保留文件树，让我可以直接切换文件。';
  await input.fill('/plan '+task);
  await input.press('Enter');
  await button('停止').waitFor();
  await emit({kind:'text',role:'user',content:task});
  const prompts = [
    { id:'narrow',header:'布局',question:'窗口较窄时，文件树应该如何显示？', options:[
      {label:'自动收起',description:'给代码留出更多空间，点击文件图标可重新展开。'},
      {label:'始终显示',description:'保持双栏，允许拖动分隔线调整宽度。'},
    ]},
    { id:'state',header:'浏览位置',question:'重新打开项目时，还需要恢复哪些内容？',options:[] },
  ];
  await emit({kind:'permission_request',requestId:'question-1',toolName:'request_user_input',input:{questions:prompts}});
  const card = page.getByRole('group',{name:'Codex 问题',exact:true});
  await card.waitFor();
  assert.ok(await button('提交回答').isDisabled());
  const custom = card.getByRole('textbox');
  await custom.first().fill('临时自填');
  await card.getByRole('radio',{name:/始终显示/}).check();
  assert.equal(await custom.first().inputValue(),'');
  assert.ok(await button('提交回答').isDisabled());
  const reply = '分别记住每个项目的展开目录和滚动位置。';
  await custom.last().fill(reply);
  await shot('plan-question');
  await button('提交回答').click();
  assert.ok(await button('已提交').isDisabled());
  const answers={narrow:{answers:['始终显示']},state:{answers:[reply]}};
  const [[sent]] = await list('answer');
  assert.equal(sent.requestId,'question-1');
  assert.equal(sent.allow,true);
  assert.deepEqual(sent.updatedInput,{answers});
  await emit({kind:'permission_resolved',requestId:'question-1'});
  await card.waitFor({state:'hidden'});
  const plan = {
    kind:'tool_use',toolName:'ExitPlanMode',toolId:'plan-1',
    toolInput:{plan:'### 文件树与编辑区并排显示\n\n1. 打开文件时保留文件树，高亮当前文件。\n2. 拖动分隔线调整两栏宽度，并为代码区保留最小宽度。\n3. 按项目记住展开目录、选中文件和滚动位置。\n\n**验证**　切换项目后再返回，确认浏览位置恢复，未保存的编辑仍然保留。'},
  };
  await emit(plan);
  await button('将执行请求填入输入框').waitFor();
  await page.evaluate(({task,prompts,answers,plan})=>{
    const messages=[
      { id:'task',kind:'text',role:'user',content:task,planMode:true },
      { id:'asked',kind:'tool_use',toolName:'request_user_input',toolId:'tool-1',toolInput:{questions:prompts,answers} },
      { ...plan,id:'suggested',toolResult:{content:'',isError:false} },
    ];
    window.claudefans.api.history=async()=>({messages,total:messages.length,hasMore:false});
  }, {task,prompts,answers,plan});
  await emit({kind:'complete'});
  await button('停止').waitFor({state:'hidden'});
  await page.getByText('已回答',{exact:true}).waitFor();
  await page.getByText('文件树与编辑区并排显示',{exact:true}).waitFor();
  await shot('plan-ready');
  await button('将执行请求填入输入框').click();
  assert.equal(await input.inputValue(),'请按照上面的计划实施并验证。');
  assert.equal((await list('send')).length,1);
  await input.press('Enter');
  await button('停止').waitFor();
  assert.equal((await list('send'))[1][2].planMode,undefined);
  await emit({kind:'permission_request',requestId:'question-2',toolName:'request_user_input',input:{questions:prompts}});
  await card.waitFor();
  assert.equal(await custom.last().inputValue(),'');
  await button('跳过').click();
  const [, [skip]] = await list('answer');
  assert.equal(skip.requestId,'question-2');
  assert.equal(skip.allow,false);
  assert.deepEqual(errors,[]);
  console.log('通过  request_user_input 选项与自填、完整答复契约、建议计划回填、显式执行及跳过');
}

async function run() {
  assert.ok(browserPath, '请安装 Edge 或 Chrome，也可以用 CODEX_TEST_BROWSER 指定 Chromium 位置');
  fs.mkdirSync(output, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(output, 'run-'));
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmp;
  let browser, page;
  try {
    const url = await buildPage(tmp);
    browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--disable-background-networking', '--disable-gpu'] });
    page = await browser.newPage({ viewport: { width: 1000, height: 740 }, locale: 'zh-CN', colorScheme: 'light' });
    const speedOnly = process.argv.includes('--speed-only');
    const planOnly = process.argv.includes('--plan-only');
    const reviewOnly = process.argv.includes('--plan-review');
    if (!reviewOnly && !planOnly && !speedOnly && !process.argv.includes('--desktop')) await check(page, url);
    await page.close();
    page = await browser.newPage({ viewport: { width: 1000, height: 740 }, locale: 'zh-CN', colorScheme: 'light', reducedMotion: 'no-preference' });
    page.setDefaultTimeout(10_000);
    if (!reviewOnly && !speedOnly && !planOnly) await checkDesktop(page, url);
    if (!reviewOnly && !planOnly) await checkSpeed(page, url);
    if (!reviewOnly && !speedOnly) await checkPlan(page, url);
    if (!speedOnly) {
      await page.close();
      page = await browser.newPage({ viewport:{ width:940,height:710 }, deviceScaleFactor:screenshots ? 2 : 1, locale:'zh-CN',colorScheme:'light' });
      page.setDefaultTimeout(12_000);
      await checkPlanReview(page,url);
    }
    if (screenshots) console.log('截图保存在', output);
  } catch (error) {
    if (page && screenshots) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    throw error;
  } finally {
    await browser?.close();
    fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 4 });
    if (!screenshots && !fs.readdirSync(output).length) fs.rmdirSync(output);
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });

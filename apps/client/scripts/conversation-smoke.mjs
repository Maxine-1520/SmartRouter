// node apps/client/scripts/conversation-smoke.mjs [--packaged]
// Exercise the production renderer and preload. The only transport here is an
// in-memory IPC fixture. A disposable, empty userData profile is mandatory.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import executable from 'electron';

const client = dirname(dirname(fileURLToPath(import.meta.url)));
const packaged = process.argv.includes('--packaged');
const binary = packaged ? join(client, 'release', 'win-unpacked', 'SmartRouter Client.exe') : executable;
const report = join(client, '.cf-desktop-report', packaged ? 'client-packaged-handoff' : 'client-built-handoff');
mkdirSync(report, { recursive:true });
const profile = mkdtempSync(join(report, 'isolated-'));
const env = { ...process.env, TEMP:profile, TMP:profile, TMPDIR:profile };
for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'CF_TICKET_FILE']) delete env[key];
const args = ['--user-data-dir=' + profile, '--disable-gpu', '--disable-background-networking'];
if (!packaged) args.push(client);
const checks = [], errors = [];
const pass = (name) => { checks.push(name); console.log('PASS', name); };
let app, page;

function fixture({ ipcMain, BrowserWindow }, folders) {
  const win = BrowserWindow.getAllWindows()[0];
  const emit = (channel, data) => win.webContents.send(channel, data);
  const handle = (channel, fn) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_, ...params) => fn(...params));
  };
  const api = (name, fn) => handle('api:' + name, fn);
  const key = { id:'0123456789abcdef', name:'隔离测试', addedAt:Date.now(), origin:'https://example.invalid' };
  const connection = { keyId:key.id, status:'connected', attempts:0, outbox:0, host:{state:'ready'} };
  const projects = ['one', 'two'].map((id, i) => ({
    projectId:'project-' + id, path:'/fixture/' + id, displayName:i ? '其他项目' : '桌面项目', serverOnly:true,
    sessions:[{ id, provider:'codex', summary:i ? '独立的对话' : '原始对话', lastActivity:new Date(Date.now() - i * 60000).toISOString() }],
    sessionMeta:{ total:1, hasMore:false },
  }));
  folders.forEach((folder, index) => projects.push({
    projectId:'local-' + index, path:'/fixture/local-' + index, displayName:'本机项目 ' + (index+1), localFolder:folder,
    sessions:[{ id:'local-thread-' + index, provider:'codex', summary:'本机对话 ' + (index+1),
      lastActivity:new Date(Date.now() - index * 60000).toISOString() }], sessionMeta:{ total:1, hasMore:false },
  }));
  const decisions = new Map();
  const binding = (owner, projectId, folder) => {
    if (owner !== key.id || projects.find(p => p.projectId === projectId)?.localFolder !== folder) throw new Error('Invalid scope');
    return JSON.stringify([owner, projectId, folder]);
  };
  handle('workspace:inspect', () => ({ trusted:false, editors:[] }));
  api('projectAccess', (...args) => decisions.get(binding(...args)) ?? null);
  api('setProjectAccess', (owner, id, folder, value) => {
    const scope = binding(owner, id, folder);
    if (value === null) decisions.delete(scope);
    else decisions.set(scope, value);
  });
  const state = globalThis.__handoff = { requests:[], answers:[], running:[], frame(frame) {
    if (frame.kind === 'complete' || frame.kind === 'protocol_error') this.running = [];
    emit('chat:frame', { sessionId:'one', ...frame });
  }};
  handle('keys:current', () => key);
  handle('keys:list', () => ({keys:[key], current:key.id}));
  handle('conn:state', () => connection);
  api('projects', () => projects);
  api('providers', () => [{ id:'codex', label:'Codex', ready:true, capabilities:{ goals:true, contextWindow:true, serverOnly:true, nativeSteer:true } }]);
  api('models', () => [{ value:'model-a', label:'Codex Test', fast:true, effort:{ default:'medium',
    values:['low','medium','high','xhigh'].map(value => ({ value })) } }]);
  api('running', () => state.running);
  api('getGoal', () => null);
  api('setGoal', () => { throw new Error('Unexpected goal edit'); });
  api('clearGoal', () => { throw new Error('Unexpected goal removal'); });
  api('history', id => ({
    messages:[{ kind:'text', role:'user', id:'history-' + id, content:'此前的问题' }], hasMore:false, total:1,
    tokenUsage:{ used:234278, total:258400 },
  }));
  for (const name of ['interjections','scheduled','skills','search','archivedSessions','archivedProjects']) api(name, () => []);
  for (const name of ['watch','unwatch','answer']) ipcMain.removeAllListeners('chat:' + name);
  ipcMain.on('chat:answer', (_, answer) => state.answers.push(answer));
  for (const op of ['send','interject','sendNow']) handle('chat:' + op, (sessionId, content, options) => {
    const id = 'request-' + (state.requests.length + 1);
    state.requests.push({ op, sessionId, content, options, id });
    if (op === 'send') state.running = [{ sessionId, projectId:'project-' + sessionId, background:false, tasks:[] }];
    return id;
  });
  emit('conn:state', connection);
}

async function exercise() {
  const button = name => page.getByRole('button', { name, exact:true }).first();
  const row = text => page.locator('.st-thread .st-row-target').filter({ hasText:text }).first();
  const input = page.getByLabel('给 Codex 发送消息').first();
  const labels = page.locator('.cx-tray-label');
  const requests = () => app.evaluate(() => globalThis.__handoff.requests);
  const emit = frame => app.evaluate((_, data) => globalThis.__handoff.frame(data), frame);
  const shot = name => page.screenshot({ path:join(report, name + '.png'), animations:'disabled' });
  const submit = async (text, key = 'Enter') => { await input.fill(text); await input.press(key); };
  await page.locator('.cx-chat-home').waitFor();
  assert.equal(await page.evaluate(async () => (await window.claudefans.conn.state()).keyId), null);
  const folders = ['local-a', 'local-b'].map(name => join(profile, name));
  folders.forEach(folder => mkdirSync(folder));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1300, 825));
  await app.evaluate(fixture, folders);
  await row('原始对话').click();
  const ring = page.locator('.usage-ring-button').first();
  await ring.waitFor();
  assert.match(await ring.getAttribute('aria-label'), /91%.*24122/);
  await ring.click();
  const settings = page.locator('.st-settings');
  await settings.getByLabel('上下文窗口', { exact:true }).fill('272000');
  await settings.getByLabel('自动压缩阈值', { exact:true }).fill('220000');
  await settings.getByRole('button', { name:'保存设置' }).click();
  await button('关闭设置').click();
  await settings.waitFor({ state:'hidden' });
  await page.locator('.ant-message-notice').waitFor({ state:'hidden' });
  await input.press('Control+Shift+m');
  const slider = page.getByRole('slider', { name:'推理强度' });
  await slider.press('End');
  assert.equal(await slider.getAttribute('aria-valuetext'), '极高');
  await shot('effort');
  await slider.press('Escape');
  await submit('启动第一轮');
  await button('停止').waitFor();
  const [first] = await requests();
  const assertSnapshot = request => {
    assert.equal(request.sessionId, 'one');
    assert.equal(request.options.model, 'model-a');
    assert.equal(request.options.effort, 'xhigh');
    assert.equal(request.options.modelContextWindow, 272000);
    assert.equal(request.options.modelAutoCompactTokenLimit, 220000);
    assert.equal(request.options.permissionMode, 'acceptEdits');
  };
  assertSnapshot(first);
  assert.equal(first.options.serviceTier, 'default');
  pass('Context override, reasoning slider and default permission reach the same transport');
  await emit({ kind:'cf_dispatched', clientMessageId:first.id });
  await emit({ kind:'stream_delta', content:'正在检查…' });
  await submit('下一轮再检查', 'Control+Enter');
  await labels.waitFor();
  await submit('补充 A');
  await input.fill('补充 B');
  await button('补充指令').click();
  await input.fill('原始项目的独立草稿');
  const list = await requests();
  assert.deepEqual(list.map(r => r.op), ['send','interject','interject']);
  assert.deepEqual(list.slice(1).map(r => r.content), ['补充 A','补充 B']);
  assert.deepEqual(await labels.allTextContents(), ['下一轮再检查']);
  await shot('two-actions');
  pass('Enter, Ctrl+Enter and pointer choose the right action with a live queue');
  await row('独立的对话').click();
  await page.locator('.st-main-title').filter({ hasText:'独立的对话' }).waitFor();
  await input.fill('其他项目的草稿');
  await emit({ kind:'complete' });
  // Cross the real FIFO completion delay while simulating an in-flight reply.
  await page.waitForTimeout(750);
  assert.equal((await requests()).length, 3);
  await emit({ kind:'cf_interject_fallback', clientMessageIds:list.slice(1).map(r => r.id),
    content:'补充 A\n\n补充 B', fallbackClientMessageId:'fallback' });
  await emit({ kind:'cf_dispatched', clientMessageId:'fallback' });
  for (let i = 0; i < 2; i++) await emit({ kind:'protocol_error', clientMessageId:'fallback', code:'RUN_IN_PROGRESS' });
  assert.equal(await labels.count(), 0);
  assert.equal(await input.inputValue(), '其他项目的草稿');
  await input.fill('');
  await row('原始对话').click();
  await button('继续发送').waitFor();
  assert.equal(await input.inputValue(), '原始项目的独立草稿');
  assert.deepEqual(await labels.allTextContents(), ['补充 A','补充 B','下一轮再检查']);
  await shot('recovery');
  pass('Detached recovery, duplicate late rejection, queue order and project-specific draft isolation');
  await button('移除').click();
  await button('移除').click();
  await button('继续发送').click();
  await button('停止').waitFor();
  const next = (await requests()).at(-1);
  assertSnapshot(next);
  assert.equal(next.content, '下一轮再检查');
  assert.equal(next.options.goal, undefined);
  await submit('/fast');
  const fastDialog = page.getByRole('dialog', { name:'开启快速模式？' });
  await fastDialog.waitFor();
  assert.match(await fastDialog.innerText(), /更多额度/);
  await fastDialog.getByRole('button',{name:'开启快速模式'}).click();
  await fastDialog.waitFor({ state:'hidden' });
  await page.locator('.cx-fast-badge').waitFor();
  await submit('/goal 检验排队目标', 'Control+Enter');
  await page.locator('.cx-goal-tag').waitFor();
  await page.locator('.cx-speed-tag').waitFor();
  await input.press('Control+Shift+m');
  const bolt = page.locator('.cx-fast-toggle');
  await bolt.waitFor();
  assert.equal(await bolt.getAttribute('aria-pressed'),'true');
  await shot('queued-fast');
  await bolt.click();
  await page.locator('.cx-fast-badge').waitFor({ state:'hidden' });
  await emit({ kind:'complete' });
  await page.getByText('正在确认目标', { exact:true }).waitFor();
  const goal = (await requests()).at(-1);
  assertSnapshot(goal);
  assert.equal(goal.options.serviceTier, 'priority');
  assert.deepEqual(goal.options.goal, { objective:'检验排队目标' });
  assert.equal(goal.content, '检验排队目标');
  assert.equal((await requests()).length, 5);
  await emit({ kind:'complete' });
  await button('停止').waitFor({ state:'hidden' });
  pass('Fast can be turned off while a queued goal retains its confirmed speed, context and effort');

  // These projects exist only inside the disposable profile. All project
  // permission calls and workspace inspections stay in the fake gateway.
  const access = page.locator('.st-access:visible');
  const local = async (n) => {
    await row('本机对话 ' + n).click();
    await page.locator('.st-main-title').filter({ hasText:'本机对话 ' + n }).waitFor();
  };
  const finish = async n => {
    await button('停止').waitFor();
    await emit({ kind:'complete', sessionId:'local-thread-' + (n-1) });
    await button('停止').waitFor({ state:'hidden' });
  };
  await local(1);
  await submit('第一次选择仅限本机项目一');
  await access.locator('.st-access-choice').last().click();
  await finish(1);
  assert.equal((await requests()).at(-1).options.permissionMode, 'bypassPermissions');
  assert.equal((await requests()).at(-1).options.serviceTier, 'default');
  await local(2);
  await submit('项目二不能继承项目一的完全访问');
  await access.waitFor();
  assert.equal((await requests()).length, 6);
  await access.locator('.st-access-choice').first().click();
  await finish(2);
  assert.equal((await requests()).at(-1).options.permissionMode, 'acceptEdits');
  await local(1);
  const full = button('权限模式，完全访问');
  await full.waitFor();
  await full.click();
  await page.getByRole('option').filter({ hasText:'重置项目权限' }).click();
  await button('权限模式，工作区写入').waitFor();
  await submit('重置后仍需确认');
  await access.waitFor();
  await page.keyboard.press('Escape');
  await access.waitFor({ state:'hidden' });
  assert.equal(await input.inputValue(), '重置后仍需确认');
  assert.equal((await requests()).length, 7);
  await input.fill('');
  await local(2);
  await submit('项目二仍然只在工作区运行');
  await finish(2);
  assert.equal((await requests()).at(-1).options.permissionMode, 'acceptEdits');
  pass('Two local project permissions remain separate and resetting one preserves the other');

  // A user can revoke a local grant while an earlier run is still in progress.
  // Verify both automatic and explicit dispatch, then rescue the goal into
  // the composer and deliberately send with the narrower permission.
  await local(1);
  await submit('开始本机任务');
  await access.locator('.st-access-choice').last().click();
  await button('停止').waitFor();
  const count = (await requests()).length;
  const preserved = '/goal 撤销权限后应保留待发目标';
  await input.fill(preserved);
  await button('加入队列').click();
  await page.locator('.cx-goal-tag').waitFor();
  await full.click();
  await page.getByRole('option').filter({ hasText:'重置项目权限' }).click();
  await button('权限模式，工作区写入').waitFor();
  await finish(1);
  await page.locator('.cx-tray-heading').filter({ hasText:'完全访问权限已变更' }).waitFor();
  assert.equal((await requests()).length, count);
  await button('立即发送待发消息').click();
  await page.locator('.ant-message-notice').filter({ hasText:'完全访问权限已变更' }).waitFor();
  assert.equal((await requests()).length, count);
  await shot('revoked-goal');
  await button('移回输入框').click();
  await labels.waitFor({ state:'hidden' });
  assert.equal(await input.inputValue(), preserved);
  await input.press('Enter');
  await access.locator('.st-access-choice').first().click();
  await finish(1);
  const retried = (await requests()).at(-1);
  assert.equal((await requests()).length, count + 1);
  assert.equal(retried.sessionId, 'local-thread-0');
  assert.equal(retried.options.permissionMode, 'acceptEdits');
  assert.deepEqual(retried.options.goal, { objective:'撤销权限后应保留待发目标' });
  pass('Revoked full access suspends queued goals until the user chooses how to resend');

  await local(2);
  await submit('确认送达测试');
  await button('停止').waitFor();
  await submit('仍待确认的补充');
  const uncertain = (await requests()).at(-1);
  assert.equal(uncertain.op, 'interject');
  await input.fill('正在编写的下一条');
  for (let i = 0; i < 2; i++) await emit({kind:'cf_interject_unconfirmed',sessionId:'local-thread-1',clientMessageId:uncertain.id});
  await page.locator('.cx-tray-heading').filter({hasText:'未确认'}).waitFor();
  assert.deepEqual(await labels.allTextContents(),['仍待确认的补充']);
  assert.equal(await input.inputValue(),'正在编写的下一条');
  await finish(2);
  await button('移除').click();
  await input.fill('');
  assert.equal((await requests()).at(-1).id, uncertain.id);
  pass('One unconfirmed native turn is retained for review without overwriting the current draft');

  await submit('流式阅读与编辑压力检查');
  await button('停止').waitFor();
  const sample = Array.from({length:140}, (_,n) =>
    '## 片段 ' + n + '\n\n' + '正在检查补充消息、队列和权限。**保持输入响应**\n\n'.repeat(3) +
    '```ts\nconst checked = true;\n```\n\n').join('');
  const stream = page.locator('.cx-stream');
  await emit({ sessionId:'local-thread-1', kind:'stream_delta', content:sample+'第一批完成' });
  await stream.getByText('第一批完成',{ exact:true }).waitFor();
  const original = await stream.locator('h2').first().elementHandle();
  await input.fill('正在输入的内容');
  await emit({ sessionId:'local-thread-1', kind:'stream_delta', content:'\n\n'+sample+'第二批完成' });
  await stream.getByText('第二批完成',{ exact:true }).waitFor();
  assert.equal(await original.evaluate(el => el.isConnected && el.textContent === '片段 0'),true);
  assert.equal(await input.inputValue(),'正在输入的内容');
  await input.fill('');
  await original.dispose();
  await finish(2);
  pass('Long Markdown replay retains completed DOM and the active composer draft');

  await submit('/plan 梳理文件切换与滚动位置');
  await button('停止').waitFor();
  const received = (await requests()).at(-1);
  assert.equal(received.options.planMode,true);
  assert.equal(received.content,'梳理文件切换与滚动位置');
  const planFrame = frame => emit({ sessionId:'local-thread-1', ...frame });
  await planFrame({kind:'text',role:'user',content:received.content});
  await planFrame({kind:'permission_request',toolName:'request_user_input',requestId:'q1',input:{
    questions:[{ id:'files',question:'文件树何时显示？',options:[{ label:'始终显示' },{ label:'自动隐藏' }] }],
  }});
  const question = page.getByRole('group',{name:'Codex 问题',exact:true});
  await question.waitFor();
  await question.getByRole('radio',{name:'始终显示'}).check();
  await button('提交回答').click();
  await button('已提交').waitFor();
  const [answer] = await app.evaluate(() => globalThis.__handoff.answers);
  assert.equal(answer.requestId,'q1');
  assert.equal(answer.allow,true);
  assert.deepEqual(answer.updatedInput,{answers:{ files:{answers:['始终显示']} }});
  await planFrame({kind:'permission_resolved',requestId:'q1'});
  await question.waitFor({state:'hidden'});
  await planFrame({kind:'tool_use',toolName:'ExitPlanMode',toolId:'p1',toolInput:{plan:'保持双栏，按项目恢复滚动位置。'}});
  await button('将执行请求填入输入框').click();
  assert.equal(await input.inputValue(),'请按照上面的计划实施并验证。');
  assert.equal((await requests()).at(-1).id,received.id);
  assert.ok(await button('补充指令').isDisabled());
  await finish(2);
  await input.press('Enter');
  await button('停止').waitFor();
  const execution = (await requests()).at(-1);
  assert.equal(execution.content,'请按照上面的计划实施并验证。');
  assert.equal(execution.options.planMode,undefined);
  await finish(2);
  pass('Native Plan, structured answer IPC, proposed plan and explicit one-turn execution');


}

try {
  app = await electron.launch({ executablePath:binary, cwd:client, args, env, timeout:120000 });
  assert.equal(resolve(await app.evaluate(({ app }) => app.getPath('userData'))).toLowerCase(), resolve(profile).toLowerCase());
  page = await app.firstWindow({ timeout:90000 });
  page.setDefaultTimeout(20000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text().slice(0,350)); });
  await page.route(/^https?:/, route => route.abort());
  await exercise();
  assert.deepEqual(errors, []);
  pass('No uncaught renderer errors');
  rmSync(join(report, 'failure.png'), { force:true });
} catch (e) {
  errors.push(String(e));
  if (page) await page.screenshot({ path:join(report, 'failure.png') }).catch(() => {});
  console.error(e, errors);
  process.exitCode = 1;
} finally {
  writeFileSync(join(report, 'results.json'), JSON.stringify({ checks, errors, success:!process.exitCode }, null, 2));
  if (app) await app.close().catch(() => {});
  rmSync(profile, { recursive:true, force:true, maxRetries:10, retryDelay:350 });
}

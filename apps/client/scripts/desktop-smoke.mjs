/**
 * Run the built (or unpacked) application with its real main process and preload.
 * A temporary profile and in-memory gateway keep this test away from real keys,
 * conversations, Windows projects and remote hosts.
 */
import { _electron as electron } from 'playwright-core';
import executable from 'electron';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';

const client = dirname(dirname(fileURLToPath(import.meta.url)));
const packaged = process.argv.includes('--packaged');
const manager = process.argv.includes('--manager');
const refinements = process.argv.includes('--refinements');
const application = manager ? resolve(client, '../manager') : client;
const binary = join(application, 'release', 'win-unpacked', manager ? 'SmartRouter Manager.exe' : 'SmartRouter Client.exe');
const report = join(client, '.cf-desktop-report', basename(application) + (packaged ? '-packaged' : '-built') + (refinements?'-refinements':''));
mkdirSync(report, { recursive: true });
const tmp = mkdtempSync(join(report, 'profile-'));
const checks = [];
const failures = [];
const check = label => { checks.push(label); console.log('PASS', label); };
let app, page;
const sleep = n => new Promise(r => setTimeout(r, n));
async function screenshot(name) {
  await page.mouse.move(2, 2);
  await sleep(290);
  await page.screenshot({ path: join(report, name + '.png'), animations: 'disabled' });
}
const button = label => page.getByRole('button', { name: label, exact: true }).first();
const shortcut = async keys => { await page.keyboard.press(keys); await sleep(120); };
async function resize(width, height) {
  await app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0].setContentSize(...b), [width, height]);
  await sleep(230);
}
async function widthCheck() {
  const overflow = await page.evaluate(() => [...document.querySelectorAll('html, body, #root, .st-app, .st-main, .st-root')]
    .filter(e => e.scrollWidth - e.clientWidth > 2)
    .map(e => [e.className || e.tagName, e.clientWidth, e.scrollWidth]));
  assert.deepEqual(overflow, [], 'Unexpected horizontal overflow: ' + JSON.stringify(overflow));
}
async function connect() {
  await app.evaluate(({ ipcMain, BrowserWindow },refinements) => {
    const win = BrowserWindow.getAllWindows()[0];
    const emit = (channel, obj) => win.webContents.send(channel, obj);
    const handle = (name, fn) => {
      ipcMain.removeHandler(name);
      ipcMain.handle(name, (_event, ...args) => fn(...args));
    };
    const api = (name, fn) => handle('api:' + name, fn);
    const key = { id:'abcdef0123456789', name:'开发环境', addedAt:Date.now(), origin:'https://example.invalid' };
    const conn = { status:'connected', keyId:key.id, attempts:0, outbox:0, host:{ state:'ready', alias:'test' } };
    const elapsed = minutes => new Date(Date.now() - minutes*60000).toISOString();
    const session = (id, summary, minutes) => ({ id, summary, provider:'codex', lastActivity:elapsed(minutes) });
    const project = (projectId, displayName, sessions) => ({
      projectId, displayName, sessions, path:'/isolated/' + projectId, serverOnly:true,
      sessionMeta:{ total:sessions.length, hasMore:false },
    });
    const projects = [
      project('studio', 'SmartRouter', [session('a1','调整侧栏的折叠手势', 7), session('a2','排查 WebSocket 重连', 63), session('a3','添加浅色和深色主题', 1440)]),
      project('canvas', 'Canvas', [session('b1','导出画布为 SVG', 180),session('b2','整理组件目录', 3760)]),
      { ...project('local', 'Local Demo', []),serverOnly:false,localFolder:'D:\\isolated\\Local Demo' },
    ];
    const skills = [
      {id:'t1', name:'review-tests', description:'检查测试覆盖率，列出还需要验证的边界条件。', enabled:true, canToggle:true, scope:'repo'},
      {id:'t2', name:'skill-creator', description:'编写可重复使用的项目技能及说明文档。', enabled:true, canToggle:false, scope:'system'},
    ];
    const archived = [{ sessionId:'old', sessionTitle:'回顾初版原型', projectId:'studio', projectDisplayName:'SmartRouter', provider:'codex', isProjectArchived:false }];
    const totals = {input:1800, output:345, cacheRead:1359, cacheWrite:0, requests:6, costUsd:0.12, costCny:0.84};
    const quota = { state:'available', at:Date.now(), primaryUsed:35, primaryWindowMins:300, secondaryUsed:27, secondaryWindowMins:10080 };
    const record = globalThis.__desktopTest = { calls:[], requests:[], restarts:[] };
    handle('app:relaunch',(action)=>{ record.restarts.push(action ?? 'restart'); });
    if (refinements) projects[0].sessions.push(session('untitled','Untitled Session',60));
    handle('workspace:inspect',()=>({trusted:false,editors:['explorer']}));
    handle('app:takeLink',()=>{ const value=record.link; record.link=undefined; return value; });
    handle('keys:current',()=>key);
    const others = ['测试备用','演示环境'].map((name,i)=>({...key,name,id:'000000000000000'+(i+1)}));
    handle('keys:list',()=>({keys:[key,...others],current:key.id}));
    for (const name of ['keys:remove','keys:set','keys:use','conn:disconnect']) {
      handle(name,()=>{ record.calls.push([name]); return key; });
    }
    handle('conn:retryHost',id=>{
      record.retryOwner=id;
      emit('conn:state',conn);
    });
    record.loseHost=()=>emit('conn:state',{...conn,host:{state:'failed',message:'模拟本机连接超时'}});
    api('uploadBytes',(name,type,data,owner)=>{
      record.upload={ name,type,size:data.byteLength,owner };
      return { kind:'file', name, path:'fixture.txt', size:data.byteLength };
    });
    handle('conn:state',()=>conn);
    api('me',()=>({ keyId:key.id, note:'测试', limits:{total:4, perKey:2, queue:20}, server:{active:0, queued:0},mine:{active:0,queued:0} }));
    api('providers',()=>[{ id:'codex', label:'Codex', ready:true, capabilities:{ skills:true, fork:true, edit:true, archiveRestore:true, serverOnly:true, standalone:true, codexQuota:true, goals:refinements && !record.legacy, mcpStatus:refinements && !record.legacy, compact:refinements && !record.legacy, contextWindow:refinements && !record.legacy } }]);
    const accessMode = new Map();
    api('projectAccess', (keyId,projectId,folder)=>accessMode.get(JSON.stringify([keyId,projectId,folder])) ?? null);
    api('setProjectAccess', (keyId,projectId,folder,mode)=>{
      record.calls.push(['access',keyId,projectId,folder,mode]);
      accessMode.set(JSON.stringify([keyId,projectId,folder]),mode);
    });
    api('projects',()=>projects);
    api('createStandalone',()=>{
      const created = {...project('separate','独立对话',[]),standalone:true};
      projects.push(created);
      record.calls.push(['standalone',created.projectId]);
      return created;
    });
    api('createServerProject',name=>{
      const created = project('test-new',name,[]);
      projects.unshift(created);
      return created;
    });
    api('models',()=>[{value:'gpt-5.4',label:'GPT-5.4', effort:{default:'medium',values:['low','medium','high'].map(value=>({value}))}},
      ...(refinements?[{value:'gpt-5.4-mini',label:'GPT-5.4-Mini'}]:[])]);
    api('usage',()=>({ days:30, totals,today:totals, byModel:[{...totals,model:'gpt-5.4',priced:true}],byDay:[],unpricedModels:[],rate:7 }));
    api('quota',()=>quota);
    api('refreshQuota',()=>quota);
    api('skills',(id)=>{ if(id==='@standalone') throw new Error('draft id escaped renderer'); return skills; });
    api('skill',id=>({ skill:skills.find(s=>s.id===id), content:'# Review tests\n\n检查测试覆盖率并汇总。' }));
    api('toggleSkill',(id,enabled)=>{ const s = skills.find(v=>v.id===id); s.enabled=enabled; return s; });
    api('createSkill',(projectId,input)=>{
      record.calls.push(['create-skill',projectId,input.name]);
      const s={id:'added',name:input.name,description:input.description, enabled:true,canToggle:true,scope:'repo'};
      skills.push(s); return s;
    });
    api('running',()=>record.running ?? []);
    for (const op of ['interjections','archivedProjects','scheduled','search']) api(op,()=>[]);
    api('archivedSessions',()=>archived);
    api('restoreSession',id=>{
      const [s]=archived.splice(archived.findIndex(x=>x.sessionId===id),1);
      projects[0].sessions.push(session(id,s.sessionTitle,40));
      record.calls.push(['restore',id]);
    });
    api('sessionProvider',()=> 'codex');
    const messages = [
      {id:'h1',transcriptAnchorId:'turn-1',kind:'text',role:'user',content:'侧栏折叠后，希望还能快速新建对话。调整一下快捷键和标题栏。'},
      {id:'h2',kind:'tool_use',toolName:'Bash',toolId:'cmd',toolInput:{command:'git status --short'},status:'completed'},
      {id:'h3',kind:'tool_result',toolId:'cmd',content:' M src/Sidebar.tsx'},
      {id:'h4',kind:'tool_use',toolName:'Edit',toolId:'edit',status:'completed',toolInput:{file_path:'src/Sidebar.tsx',old_string:'const visible = false',new_string:'const visible = !expanded'}},
      {id:'h5',kind:'tool_use',toolName:'Bash',toolId:'check',toolInput:{command:'pnpm test'},status:'completed'},
      {id:'h6',kind:'tool_result',toolId:'check',content:'7 tests passed'},
      {id:'h7',kind:'text',role:'assistant',content:'折叠侧栏后，标题栏会显示 **新对话** 按钮。你也可以直接按 `Ctrl+N` 新建对话，用 `Ctrl+B` 恢复侧栏。\n\n更新了 [侧栏组件](src/Sidebar.tsx#L14)，7 项快捷键测试均已通过。'},
    ].map((m,i)=>({...m,timestamp:elapsed(7-i/16)}));
    api('history',(id,opts)=>{
      if(id==='untitled') return opts?.offset>=92
        ? {messages:[{id:'head',kind:'text',role:'user',content:'为桌面端补齐文件树'}],total:100,hasMore:false}
        : {messages,total:100,hasMore:true};
      return id==='a1'?{messages,total:messages.length,hasMore:false, ...(refinements ? { tokenUsage:{used:record.compacted ? 12000 : 234278,total:258400} } : {})}:{messages:[],total:0,hasMore:false};
    });
    let serial = 0;
    api('createSession',(projectId,initial)=>{
      const p=projects.find(p=>p.projectId===projectId);
      const sessionId='new-'+(++serial);
      record.calls.push(['session',projectId,sessionId]);
      p.sessions.unshift(session(sessionId,initial,0));
      return {sessionId};
    });
    if (refinements) {
      record.goals = {};
      record.compactions = [];
      record.discovery = 0;
      api('mcp',()=>{
        record.discovery++;
        return {servers:[
          {name:'project-docs',authStatus:'oAuth',toolCount:3,tools:['search_docs','read_section','list_versions']},
          {name:'notes',authStatus:'notLoggedIn',toolCount:1,tools:['search_notes']},
        ]};
      });
      api('compact',(id,opts)=>new Promise((resolve,reject)=>{
        record.compactions.push({id,opts});
        record.finishCompact=()=>{
          record.compacted=true;
          record.finishCompact=record.cancelCompact=undefined;
          resolve();
        };
        record.cancelCompact=()=>{
          record.finishCompact=record.cancelCompact=undefined;
          reject(new Error('压缩已取消'));
        };
      }));
      api('cancelCompact', id=>{
        if (id!=='a1' || !record.cancelCompact) return false;
        record.cancelCompact();
        return true;
      });
      record.actions = [];
      api('getGoal',id=>record.goals[id] ?? null);
      api('setGoal',(id,patch)=>{
        if (record.running?.some(run=>run.sessionId===id)) throw new Error('tried to mutate a busy goal');
        if (!record.goals[id]) throw new Error('goal not set');
        record.actions.push(['update',id,patch]);
        return Object.assign(record.goals[id],patch);
      });
      api('clearGoal',id=>{
        record.actions.push(['clear',id]);
        delete record.goals[id];
        return null;
      });
      ipcMain.removeAllListeners('chat:abort');
      ipcMain.on('chat:abort',(_,sessionId)=>{
        record.actions.push(['abort',sessionId]);
        record.running = [];
        emit('chat:frame',{kind:'complete',sessionId,aborted:true});
      });
    }
    handle('chat:send',(sessionId,content,opts)=>{
      record.calls.push(['send',sessionId,content,opts?.model,opts?.permissionMode]);
      record.requests.push({sessionId,content,opts});
      if (refinements && opts.goal) {
        record.goals[sessionId]={...opts.goal,status:'active',tokensUsed:2580,timeUsedSeconds:75};
      }
      if (refinements && record.goals[sessionId]?.status==='active') {
        record.running=[{sessionId,projectId:'studio',tasks:[],background:false}];
        setTimeout(()=>emit('chat:frame',{kind:'cf_dispatched',sessionId,clientMessageId:'test-id'}),32);
      }
      return 'test-id';
    });
    emit('conn:state',conn);
  },refinements);
}


async function exerciseManager() {
  await page.waitForFunction(() => document.body.innerText.length>12);
  await screenshot('01-manager');
  assert.ok((await page.locator('body').innerText()).includes('服务器'));
  check('Manager boot in an isolated profile');
  await app.evaluate(({ipcMain,BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows()[0];
    const now=Date.now();
    const mock = (id,fn) => { ipcMain.removeHandler(id); ipcMain.handle(id,(_,...args)=>fn(...args)); };
    const limits = { total:5, perKey:2, codexTotal:5, codexPerKey:2, queue:10 };
    const facts={osName:'Ubuntu',hostname:'remote',isRoot:true,sudo:true,arch:'x86_64'};
    const server={
      id:'gateway-one', index:1, host:'192.0.2.22', port:22, username:'operator',
      ssh:{state:'ready',since:now,attempts:0},network:{latencyMs:73,lossPercent:0,samples:1,method:'tcp'},
      facts:{value:facts,at:now},resources:{},egress:{},codexQuota:{value:{primaryUsed:28,secondaryUsed:38},at:now},
      gateway:{value:{installed:true,active:0,queued:0,limits,byProvider:{codex:{active:0,queued:0}}},at:now},
    };
    const info={...facts, architecture:'x86_64',memoryBytes:2**32,cpuCount:4,diskFreeBytes:2**34,username:'workspace',
      timezone:'UTC',systemLocale:'en_US.UTF-8',ipPolicyHealthy:true,ipPolicy:null,rebootRequired:false,
      cloudReady:true,desktopReady:true,codexVersion:'test',codexModels:['demo-model'],activeJobs:[],
      statuses:{account:true,localization:true,desktop:true,chrome:true,input:true,cloud:true,codex:true}};
    const key={id:'one',note:'开发',createdAt:now,providers:['codex'],projects:[],revoked:false};
    const totals={input:100,output:15,cacheRead:20,cacheWrite:0,requests:1,costUsd:0.5,costCny:3.5};
    const codex={totals,today:totals,byModel:[{...totals,model:'demo-model',priced:true}],byDay:[],unpricedModels:[]};
    const status={serverId:server.id,version:'0.41.0',bundledVersion:'0.41.0',installed:true,active:true,legacy:false,cloudcli:true,
      needsUpdate:false,origin:'https://192.0.2.22',keys:[key],runtime:{active:0,queued:0,perKey:{},limits}};
    const state = globalThis.__managerMock = { info, calls:[] };
    mock('ops:inspect',()=>state.info);
    for (const op of ['ops:deploy','ops:deployAll','ops:changeAccount']) mock(op,(...args)=>{ state.calls.push([op,...args]); });
    mock('ops:job',()=>undefined);
    mock('ops:cloudLogin',()=>({}));
    mock('gateway:status',()=>status);
    mock('gateway:projects',()=>[]);
    mock('gateway:usage',()=>({...codex,codex,rate:7,days:30,keys:[{...key,...codex,codex}]}));
    mock('fleet:list',()=>[server]);
    // The fake server exists only in renderer data, never in the real Fleet.
    win.webContents.send('fleet:servers',[server]);
  });
  await resize(1352,850);
  await button('部署模块').click();
  await page.getByText('安装 Codex',{exact:true}).first().waitFor();
  await page.getByText('安装 CloudCLI',{exact:true}).first().waitFor();
  await screenshot('02-deployment');
  check('Deployment contains both CloudCLI and Codex steps');
  await app.evaluate(() => {
    const state=globalThis.__managerMock;
    state.info={...state.info,architecture:'aarch64',cloudReady:false,username:'existing-user',
      statuses:{account:true,localization:true,desktop:true,chrome:false,input:true,cloud:false,codex:false}};
  });
  await page.getByText('刷新状态',{exact:true}).first().click();
  await page.getByText('当前架构不支持',{exact:true}).first().waitFor();
  const row = text => page.locator('.ant-list-item').filter({has:page.getByText(text,{exact:true})}).first();
  const chrome = row('安装 Chrome').locator('input[type="checkbox"]');
  const codex = row('安装 Codex').locator('input[type="checkbox"]');
  assert.equal(await chrome.isDisabled(),true);
  assert.equal(await codex.isDisabled(),true);
  await page.getByText('选中未完成的',{exact:true}).first().click();
  await page.locator('.ant-list-item input[type=checkbox]:checked').first().waitFor({state:'attached'});
  assert.equal(await codex.isChecked(),true);
  assert.equal(await chrome.isChecked(),false);
  await page.getByText(/一键部署所选（2）/).first().click();
  const plan=await app.evaluate(()=>globalThis.__managerMock.calls[0]);
  assert.equal(plan[0],'ops:deployAll');
  assert.deepEqual(plan[2].map(v=>v.step),['cloud','codex']);
  await page.getByText('自定义',{exact:true}).first().click();
  const user = page.getByPlaceholder('existing-user',{exact:true});
  await user.fill('not-saved');
  await shortcut('Escape');
  await user.waitFor({state:'hidden'});
  await page.getByText('自定义',{exact:true}).first().click();
  await user.waitFor();
  assert.equal(await user.inputValue(),'');
  await shortcut('Escape');
  await user.waitFor({state:'hidden'});
  assert.equal(await app.evaluate(()=>globalThis.__managerMock.calls.length),1);
  await app.evaluate(()=>{
    const state=globalThis.__managerMock;
    state.info={...state.info,architecture:'x86_64',cloudReady:true,cloudVersion:'1.35.0',cloudTargetVersion:'1.37.7',
      cloudNeedsUpdate:true,statuses:{...state.info.statuses,codex:true,cloud:true}};
  });
  await page.getByText('刷新状态',{exact:true}).first().click();
  await page.getByText('1.35.0 → 1.37.7',{exact:true}).first().waitFor();
  check('ARM64 plan, canceled working user changes and CloudCLI update detection');
  await app.evaluate(()=>{
    const state=globalThis.__managerMock;
    state.info={...state.info,cloudVersion:'1.37.7',cloudNeedsUpdate:false,codexAdapterCurrent:false,
      codexVersion:'0.180.0',codexSdkVersion:'0.179.0',codexTargetVersion:'0.180.0',
      statuses:{...state.info.statuses,chrome:true}};
  });
  await page.getByText('刷新状态',{exact:true}).first().click();
  await row('安装 CloudCLI').getByText('目标与上下文组件可更新',{exact:true}).waitFor();
  await row('安装 Codex').getByText('更新至 0.180.0',{exact:true}).waitFor();
  await page.getByText('选中未完成的',{exact:true}).first().click();
  const selected = page.locator('.ant-list-item input[type=checkbox]:checked');
  assert.equal(await selected.count(),2);
  assert(await codex.isChecked());
  assert(await row('安装 CloudCLI').locator('input[type=checkbox]').isChecked());
  await screenshot('02a-components');
  const modal = page.locator('.ant-modal-confirm:visible').last();
  const confirmDialog = async (label,ok=false) => {
    await modal.locator('.ant-modal-confirm-title').filter({hasText:label}).waitFor();
    await modal.locator('button.ant-btn-' + (ok?'primary':'default')).last().click();
    await modal.waitFor({state:'hidden'});
  };
  const repair = row('安装 CloudCLI').getByText('更新组件',{exact:true});
  const install = row('安装 CloudCLI').getByText('完整重装',{exact:true});
  const calls = () => app.evaluate(()=>globalThis.__managerMock.calls.slice(1));
  await repair.click();
  await confirmDialog('继续更新服务器组件？');
  await install.click();
  await confirmDialog('完整重装 CloudCLI？');
  assert.deepEqual(await calls(),[]);
  await repair.click();
  await confirmDialog('继续更新服务器组件？',true);
  await row('安装 Codex').getByText('更新 Codex',{exact:true}).click();
  await confirmDialog('继续更新服务器组件？',true);
  await install.click();
  await confirmDialog('完整重装 CloudCLI？',true);
  assert.deepEqual((await calls()).map(([op,,step,args])=>[op,step,args]),[
    ['ops:deploy','cloud',{}],['ops:deploy','codex',{}],['ops:deploy','cloud',{fullInstall:true}],
  ]);
  check('Same-version repair, SDK-only update, cancel, and confirmed full reinstall use separate paths');
  await app.evaluate(()=>{
    const state=globalThis.__managerMock;
    state.info={...state.info,codexAdapterCurrent:true,codexSdkVersion:'0.180.0'};
  });
  await shortcut('Escape');
  await page.locator('.ant-drawer-content:visible').waitFor({state:'hidden'});
  await button('维护模块').click();
  await page.getByText('Codex 与 GPT 模型',{exact:true}).first().waitFor();
  await page.getByText(/目标和上下文组件已安装/).first().waitFor();
  await page.getByText(/当前 Codex 0\.180\.0 · SDK 0\.180\.0/).first().waitFor();
  await screenshot('03-maintenance');
  await shortcut('Escape');
  await page.locator('.ant-drawer-content:visible').waitFor({state:'hidden'});
  await page.getByText('全体网关管理',{exact:true}).first().click();
  await page.getByText('Codex 并发与排队',{exact:true}).first().waitFor();
  await page.getByText('Codex 预估费用',{exact:true}).first().waitFor();
  assert.equal(await page.locator('.key-provider').count(),1);
  assert.equal(await button('Codex').getAttribute('aria-pressed'),'true');
  await screenshot('04-gateway');
  check('Gateway limits, key permissions and usage select Codex only');
  await shortcut('Escape');
  await page.locator('.ant-drawer-content:visible').waitFor({state:'hidden'});
  await page.getByText('用量统计',{exact:true}).first().click();
  await page.getByText('demo-model',{exact:true}).first().waitFor();
  await screenshot('05-usage');
  check('Model accounting is visible in the manager');
}


/** User-facing desktop interactions run against the real renderer and preload, with an isolated connection. */
async function exerciseRefinements() {
  await page.locator('.cx-chat-home').waitFor();
  await resize(1352,838);
  await connect();
  const openSettings = page.locator('.st-settings');
  const input = page.locator('.cx-chat textarea:visible').first();
  const closeSettings = async () => {
    await button('关闭设置').click();
    await openSettings.waitFor({state:'hidden'});
  };
  const profile = 'smartrouter.desktop.abcdef0123456789.context.v1';
  const active = async () => page.evaluate((key)=>JSON.parse(localStorage.getItem(key)||'[]'),profile);
  const oldGateway = async (legacy, owner='abcdef0123456789') => {
    await app.evaluate(({ BrowserWindow }, {legacy,owner})=>{
      const state = globalThis.__desktopTest;
      state.legacy = legacy;
      const web = BrowserWindow.getAllWindows()[0].webContents;
      web.send('conn:state',{status:'reconnecting',keyId:owner,attempts:1,outbox:0});
    },{legacy,owner});
    await page.locator('.st-window-connection').waitFor();
    await app.evaluate(({ BrowserWindow }, owner)=>BrowserWindow.getAllWindows()[0].webContents.send('conn:state',
      {status:'connected',keyId:owner,attempts:0,outbox:0,host:{state:'ready'}}),owner);
    await page.locator('.st-window-connection').waitFor({state:'hidden'});
    await sleep(200);
  };
  const first = page.locator('.st-row-target').filter({hasText:'调整侧栏的折叠手势'}).first();
  await first.waitFor();
  await first.click();
  const ring=page.locator('.usage-ring-button').first();
  await ring.waitFor();
  await input.fill('/mcp');
  await input.press('Enter');
  await openSettings.locator('.st-mcp').waitFor();
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.discovery),0);
  await button('查询服务器').click();
  await openSettings.locator('.st-mcp-row').filter({hasText:'project-docs'}).getByRole('button').click();
  await openSettings.getByText('read_section',{exact:true}).waitFor();
  await screenshot('21-mcp');
  await openSettings.getByLabel('查找 MCP 服务器或工具').fill('search_notes');
  await openSettings.getByText('search_notes',{exact:true}).waitFor();
  assert.equal(await openSettings.getByText('project-docs',{exact:true}).count(),0);
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.discovery),1);
  await closeSettings();
  await input.fill('/status');
  await input.press('Enter');
  const statusDialog = page.locator('.ant-modal-confirm:visible').filter({hasText:'对话信息'});
  await statusDialog.getByText('剩余 65%',{exact:true}).waitFor();
  await statusDialog.getByText('剩余 73%',{exact:true}).waitFor();
  await statusDialog.getByText('234,278 / 258,400 tokens',{exact:true}).waitFor();
  await screenshot('22-status');
  await statusDialog.locator('.ant-btn-primary').click();
  await statusDialog.waitFor({state:'hidden'});
  await input.fill('/fast');
  await input.press('Enter');
  assert.equal(await input.inputValue(),'/fast');
  await input.fill('');
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.requests.length),0);
  await page.locator('.ant-message-notice:visible').first().waitFor({state:'hidden'});
  check('Explicit MCP discovery, tool/permission display and filter, /status context and quota, unsupported /fast does not send');
  await ring.waitFor();
  assert.match(await ring.getAttribute('aria-label'),/91%.*24122/);
  await ring.hover();
  await page.locator('.ctx-popover:visible').getByText('234,278 / 258,400 tokens',{exact:true}).waitFor();
  await sleep(270);
  await page.screenshot({path:join(report,'17-context-meter.png'),animations:'disabled'});
  await ring.click();
  await openSettings.locator('.ctx-last').waitFor();
  await openSettings.locator('.ctx-model .ant-select').click();
  await page.locator('.ant-select-item-option').filter({hasText:'GPT-5.4-Mini'}).click();
  await openSettings.locator('.ctx-last').waitFor({state:'hidden'});
  await openSettings.locator('.ctx-model .ant-select').click();
  await page.locator('.ant-select-item-option').filter({hasText:/^GPT-5\.4$/}).click();
  await openSettings.locator('.ctx-last').waitFor();
  const win = openSettings.getByLabel('上下文窗口',{exact:true});
  const compact = openSettings.getByLabel('自动压缩阈值',{exact:true});
  const save = openSettings.getByRole('button',{name:'保存设置'});
  await win.fill('400,000');
  await openSettings.getByText('380,000',{exact:true}).waitFor();
  await openSettings.getByText('360,000',{exact:true}).waitFor();
  await win.fill('272,000');
  await compact.fill('244801');
  await openSettings.getByText(/不能超过上下文窗口/).waitFor();
  assert.ok(await save.isDisabled());
  await compact.fill('220000');
  await openSettings.getByText(/最近用量已达到这个阈值/).waitFor();
  await save.click();
  await page.waitForFunction(key=>JSON.parse(localStorage.getItem(key)||'[]').length===1,profile);
  assert.deepEqual(await active(),[{model:'gpt-5.4',modelContextWindow:272000,modelAutoCompactTokenLimit:220000}]);
  await page.locator('.ant-message-notice:visible').first().waitFor({state:'hidden'});
  await screenshot('18-context-settings');
  await closeSettings();
  assert.match(await ring.getAttribute('aria-label'),/91%.*24122/);
  check('Reported 258,400 budget, exact remaining tokens, validation and persisted model overrides');
  const compactDialog = page.locator('.ant-modal-confirm:visible').filter({hasText:'可能消耗模型用量'});
  await input.fill('/compact');
  await page.getByRole('option').filter({hasText:'/compact'}).first().click();
  await compactDialog.waitFor();
  await screenshot('20-compact-confirm');
  await compactDialog.locator('.ant-modal-confirm-btns .ant-btn-default').click();
  await compactDialog.waitFor({state:'hidden'});
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.compactions.length),0);
  await input.fill('/compact');
  await input.press('Enter');
  await compactDialog.locator('.ant-modal-confirm-btns .ant-btn-primary').click();
  await button('停止压缩').waitFor();
  await input.fill('保留压缩期间的草稿');
  await input.press('Enter');
  assert.equal(await input.inputValue(),'保留压缩期间的草稿');
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.requests.length),0);
  await button('停止压缩').click();
  await button('停止压缩').waitFor({state:'hidden'});
  assert.match(await ring.getAttribute('aria-label'),/91%.*24122/);
  await ring.hover();
  await page.locator('.ctx-popover:visible').getByRole('button',{name:'压缩上下文'}).click();
  await compactDialog.locator('.ant-modal-confirm-btns .ant-btn-primary').click();
  await button('停止压缩').waitFor();
  assert.deepEqual(await app.evaluate(()=>globalThis.__desktopTest.compactions.at(-1)),
    {id:'a1',opts:{model:'gpt-5.4',modelContextWindow:272000,modelAutoCompactTokenLimit:220000,confirmed:true}});
  await app.evaluate(()=>globalThis.__desktopTest.finishCompact());
  await page.getByRole('button',{name:/已用 5% 上下文/}).waitFor();
  assert.equal(await input.inputValue(),'保留压缩期间的草稿');
  check('Manual compression confirmation, cancellation, draft protection, window overrides and true completion refresh');
  await input.fill('检查上下文参数');
  await input.press('Enter');
  await page.waitForFunction(()=>document.querySelector('.cx-round.cx-stop') || !document.querySelector('.cx-chat textarea')?.value);
  const sent = await app.evaluate(()=>globalThis.__desktopTest.requests.at(-1));
  assert.equal(sent.content,'检查上下文参数');
  assert.equal(sent.opts.modelContextWindow,272000);
  assert.equal(sent.opts.modelAutoCompactTokenLimit,220000);
  assert.equal(sent.opts.permissionMode,'acceptEdits');
  check('Saved settings reach a real desktop chat IPC request with its original permission mode');
  await shortcut('Control+n');
  await page.locator('.cx-chat-home').waitFor();
  await oldGateway(true);
  await ring.waitFor();
  await page.getByRole('button',{name:/自定义设置已暂停/}).first().waitFor();
  await ring.click();
  await openSettings.getByText(/此 VPS 尚未启用自定义上下文/).waitFor();
  assert.ok(await win.isDisabled() && await compact.isDisabled());
  await closeSettings();
  await input.fill('/compact');
  await input.press('Enter');
  assert.equal(await input.inputValue(),'/compact');
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.requests.length),1);
  await input.fill('旧网关仍能发送');
  await input.press('Enter');
  await page.locator('.st-main-title').filter({hasText:'旧网关仍能发送'}).waitFor();
  const fallback = await app.evaluate(()=>globalThis.__desktopTest.requests.at(-1));
  assert.equal(fallback.content,'旧网关仍能发送');
  assert.equal(fallback.opts.modelContextWindow,undefined);
  assert.equal(fallback.opts.modelAutoCompactTokenLimit,undefined);
  await oldGateway(false,'abcdef0123456780');
  await first.waitFor();
  await shortcut('Control+,');
  await openSettings.getByText('模型与上下文',{exact:true}).first().click();
  await win.waitFor();
  assert.equal(await win.inputValue(),'');
  assert.equal(await compact.inputValue(),'');
  await closeSettings();
  await oldGateway(false);
  await first.click();
  await ring.click();
  await page.waitForFunction(()=>document.querySelector('.ctx-settings input[inputmode="numeric"]')?.value==='272000');
  await openSettings.getByText('恢复默认',{exact:true}).click();
  assert.deepEqual(await active(),[]);
  await closeSettings();
  check('Old gateway suspends overrides explicitly, key isolation, reconnect and reset to default');
  const unnamed = page.locator('.st-thread .st-row-target .st-cut').filter({hasText:'新对话'}).first();
  await unnamed.click();
  await page.locator('.st-main-title').filter({hasText:'为桌面端补齐文件树'}).waitFor();
  assert.equal(await page.getByText('Untitled Session',{exact:true}).count(),0);
  await page.locator('.st-main-title').click();
  await page.getByText('对话标题',{exact:true}).first().waitFor();
  await shortcut('Escape');
  check('Long untitled history derives a label from the first prompt and allows title editing');
  await shortcut('Control+n');
  await page.locator('.cx-chat-home').waitFor();
  await input.fill('/goal');
  await page.getByRole('option').filter({hasText:'/goal'}).first().click();
  await page.waitForFunction(()=>document.querySelector('.cx-chat textarea').value==='/goal ');
  await input.fill('/goal 检查文件树并让工作区测试全部通过');
  await input.press('Enter');
  const goal=page.locator('.cg-goal').first();
  await goal.getByText('当前目标',{exact:true}).waitFor();
  const req = await app.evaluate(()=>globalThis.__desktopTest.requests.at(-1));
  assert.deepEqual(req.opts.goal,{objective:'检查文件树并让工作区测试全部通过'});
  assert.equal(req.content,req.opts.goal.objective);
  assert.notEqual(req.opts.effort,'persistent');
  await goal.locator('.cg-expand').click();
  await goal.getByText(/目标用量 2,580/).waitFor();
  await page.locator('.ant-message-notice:visible').first().waitFor({state:'hidden'});
  await screenshot('19-goal');
  await button('暂停目标').click();
  await goal.getByText('已暂停',{exact:true}).waitFor();
  const actions = await app.evaluate(()=>globalThis.__desktopTest.actions);
  assert.deepEqual(actions.slice(-2),[['abort',req.sessionId],['update',req.sessionId,{status:'paused'}]]);
  await button('编辑目标').click();
  const editor=page.locator('.cg-editor');
  await editor.locator('textarea').fill('验证多文件切换并通过工作区测试');
  await editor.locator('input').fill('-1');
  await editor.locator('[role=alert]').waitFor();
  await editor.locator('input').fill('42000');
  await page.locator('.ant-modal-content:visible, .ant-modal-container:visible').last().locator('button.ant-btn-primary').last().click();
  await editor.waitFor({state:'detached'});
  await goal.getByText(/42,000/).waitFor();
  await input.fill('先保留这份草稿');
  await button('继续目标').click();
  await goal.getByText('当前目标',{exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('.cx-round.cx-stop'));
  assert.equal(await input.inputValue(),'先保留这份草稿');
  const resumed=await app.evaluate(()=>globalThis.__desktopTest.requests.at(-1));
  assert.equal(resumed.content,'请继续完成当前目标。');
  assert.equal(resumed.opts.goal,undefined);
  assert.equal(resumed.sessionId,req.sessionId);
  await button('编辑目标').click();
  await editor.locator('textarea').fill('运行时更新验收条件');
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.running.length),1);
  await page.getByRole('button',{name:'暂停并保存'}).click();
  await editor.waitFor({state:'detached'});
  await goal.getByText('已暂停',{exact:true}).waitFor();
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.running.length),0);
  assert.equal(await app.evaluate(()=>Object.values(globalThis.__desktopTest.goals)[0].objective),'运行时更新验收条件');
  await button('继续目标').click();
  await goal.getByText('当前目标',{exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('.cx-round.cx-stop'));
  await button('清除目标').click();
  await page.getByText('停止并清除',{exact:true}).waitFor();
  await page.locator('.ant-modal-confirm-btns .ant-btn-primary').last().click();
  await goal.waitFor({state:'detached'});
  assert.equal(await app.evaluate(()=>Object.keys(globalThis.__desktopTest.goals).length),0);
  await input.fill('');
  check('Native goal command, first send, pause, budget, explicit resume, draft safety and clear');
  check('Editing an active goal waits for explicit Pause and save, then supports stop and clear');
  await shortcut('Control+/');
  const recordChord = button('按键查找');
  await recordChord.click();
  await recordChord.press('Control+Shift+P');
  await openSettings.getByText('打开命令菜单',{exact:true}).waitFor();
  assert.equal(await openSettings.getByLabel('查找快捷键').inputValue(), 'Ctrl+Shift+P');
  assert.equal(await openSettings.locator('.st-binding-row').count(),1);
  await recordChord.click();
  await recordChord.press('Control+P');
  assert.equal(await openSettings.locator('.st-binding-row').count(),1);
  await openSettings.getByText('搜索文件',{exact:true}).waitFor();
  await openSettings.getByLabel('查找快捷键').fill('搜索对话');
  const bind=button('设置搜索对话快捷键');
  await bind.click();
  await bind.press('Control+Shift+F');
  await openSettings.getByText(/已被应用或编辑器使用/).waitFor();
  await bind.press('Control+Shift+H');
  await openSettings.getByText('Ctrl+Shift+H',{exact:true}).waitFor();
  await closeSettings();
  await shortcut('Control+Shift+H');
  await page.getByRole('combobox',{name:'搜索对话和消息'}).waitFor();
  await shortcut('Escape');
  await page.locator('.st-palette').waitFor({state:'hidden'});
  await shortcut('Control+/');
  await button('恢复默认快捷键').click();
  await button('恢复默认快捷键').waitFor({state:'hidden'});
  assert.equal(await bind.textContent(), '添加快捷键');
  await closeSettings();
  const divider = page.getByRole('separator',{name:'调整侧栏宽度'});
  await divider.focus();
  await divider.press('ArrowRight');
  assert.equal(await divider.getAttribute('aria-valuenow'),'258');
  await divider.press('Enter');
  assert.equal(await divider.getAttribute('aria-valuenow'),'250');
  await shortcut('Control+b');
  await page.locator('.st-sidebar').waitFor({state:'hidden'});
  await shortcut('Control+b');
  await page.locator('.st-sidebar').waitFor({state:'visible'});
  check('Shortcut conflict protection, assigned search, sidebar keyboard resize and collapse');
  await widthCheck();
}

async function exerciseClient() {
  const home = page.locator('.cx-chat-home');
  const input = page.locator('.cx-chat textarea:visible').first();
  await home.waitFor();
  assert.equal(await page.evaluate(() => !!window.claudefans && !!window.smartWorkspace),true,'preload is missing');
  assert.equal(await page.evaluate(() => window.claudefans.conn.state().then(v=>v.keyId)),null);
  await screenshot('01-offline');
  check('Offline boot with empty key store and sandboxed preload');
  await button('账户和设置').click();
  await page.locator('.ant-dropdown:visible').first().waitFor();
  await shortcut('Escape');
  await page.mouse.click(400, 115);
  await connect();
  const thread = page.locator('.st-row-target').filter({hasText:'调整侧栏的折叠手势'}).first();
  await thread.waitFor();
  await input.waitFor();
  await widthCheck();
  await resize(1352,838);
  await screenshot('02-home');
  check('VPS project hierarchy, recents and composer');
  const projectRows=page.locator('.st-project-row .st-row-target');
  const names=()=>projectRows.allTextContents();
  const projectsBefore=await names();
  await projectRows.first().focus();
  await shortcut('Alt+Shift+ArrowDown');
  assert.deepEqual(await names(),[projectsBefore[1],projectsBefore[0],projectsBefore[2]]);
  assert.equal(await page.evaluate(()=>localStorage.getItem('smartrouter.desktop.abcdef0123456789.sort')),'"manual"');
  await shortcut('Control+z');
  assert.deepEqual(await names(),projectsBefore);
  await shortcut('Control+y');
  assert.equal((await names())[0],projectsBefore[1]);
  await page.locator('.st-project-row').filter({hasText:'SmartRouter'}).dragTo(
    page.locator('.st-project-row').filter({hasText:'Canvas'}), {targetPosition:{x:42,y:3}});
  assert.deepEqual(await names(),projectsBefore);
  check('Sidebar keyboard and drag reordering with undo/redo');
  await shortcut('Control+b');
  await page.locator('.st-sidebar').waitFor({state:'hidden'});
  await shortcut('Control+b');
  await thread.click();
  await page.locator('.st-main-title').filter({hasText:'调整侧栏的折叠手势'}).waitFor();
  await page.getByText(/7 项快捷键测试均已通过/).first().waitFor();
  await screenshot('12-conversation');
  await shortcut('Control+Alt+p');
  await page.locator('.st-thread.top').first().waitFor();
  await shortcut('Control+Alt+s');
  const second = page.locator('.st-side-chat .cx-chat textarea:visible').first();
  await second.waitFor();
  await second.fill('只在侧边保留');
  await input.fill('只在主窗口保留');
  assert.equal(await second.inputValue(),'只在侧边保留');
  await screenshot('10-side-chat');
  await shortcut('Control+Alt+s');
  await second.waitFor({state:'detached'});
  assert.equal(await input.inputValue(),'只在主窗口保留');
  await shortcut('Control+Alt+s');
  await second.waitFor();
  assert.equal(await second.inputValue(),'只在侧边保留');
  await second.fill('');
  await shortcut('Control+Alt+s');
  await input.fill('');
  check('Side chat focus, separate drafts and restore');
  await shortcut('Control+n');
  await home.waitFor();
  await shortcut('Control+[');
  await page.locator('.st-main-title').waitFor();
  await shortcut('Control+]');
  await home.waitFor();
  check('Collapse sidebar, open, pin, new chat and history navigation');
  await shortcut('Control+k');
  const cmd = page.locator('.st-palette-rows');
  await cmd.waitFor();
  await screenshot('03-commands');
  await page.getByRole('combobox',{name:'输入命令或搜索…'}).fill('skills');
  await cmd.getByRole('option').filter({hasText:'技能'}).first().click();
  const skill = page.locator('.st-skill-text').filter({hasText:'review-tests'});
  await skill.waitFor();
  await screenshot('04-skills');
  const file = page.locator('input[aria-label="选择技能文件"]');
  await file.setInputFiles({name:'SKILL.md', mimeType:'text/markdown',buffer:Buffer.from('---\nname: imported-test\ndescription: "检查差异"\n---\n\n# 读取测试报告\n')});
  await page.locator('#skill-name').waitFor();
  assert.equal(await page.locator('#skill-name').inputValue(),'imported-test');
  assert.equal(await page.locator('#skill-content').inputValue(),'# 读取测试报告');
  await screenshot('15-import');
  await shortcut('Escape');
  await page.locator('#skill-name').waitFor({state:'hidden'});
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.calls.length),0);
  check('Local SKILL.md stays in a draft until creation is confirmed');
  await skill.click();
  await page.locator('.st-skill-source').filter({hasText:'Review tests'}).waitFor();
  await button('另存为项目技能').click();
  await page.locator('#skill-name').waitFor();
  assert.equal(await page.locator('#skill-name').inputValue(),'review-tests-copy');
  await shortcut('Escape');
  await page.locator('#skill-name').waitFor({state:'hidden'});
  const toggle = page.getByRole('switch',{name:'启用 review-tests'});
  await toggle.click();
  await page.locator('[aria-label="启用 review-tests"][aria-checked="false"]').waitFor();
  await toggle.click();
  await page.locator('[aria-label="启用 review-tests"][aria-checked="true"]').waitFor();
  await button('新建技能').click();
  await page.locator('#skill-name').fill('release-notes');
  await page.locator('#skill-description').fill('按模块整理发布说明。');
  await page.locator('#skill-content').fill('读取提交历史，整理变更和修复。');
  await page.locator('.ant-modal:visible .ant-btn-primary').last().click();
  await page.locator('.st-skill-text').filter({hasText:'release-notes'}).waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.__desktopTest.calls[0]),['create-skill','studio','release-notes']);
  await page.locator('.st-skill').filter({hasText:'review-tests'}).locator('.st-inline').click();
  await input.waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.cx-chat textarea')].some(e => e.value.includes('$review-tests')));
  check('Command palette, skill details, project-scoped creation, toggle and invocation');
  await shortcut('Control+,');
  const settings = page.locator('.st-settings');
  await settings.waitFor();
  await settings.getByText('外观',{exact:true}).first().click();
  await page.locator('.st-theme-button').filter({hasText:'深色'}).click();
  await page.locator('.st-theme-button[aria-pressed="true"]').filter({hasText:'深色'}).waitFor();
  await page.locator('.ant-message-notice').first().waitFor({state:'hidden'});
  await screenshot('05-appearance');
  await settings.getByText('键盘快捷键',{exact:true}).first().click();
  await settings.locator('.st-settings-title').filter({hasText:'键盘快捷键'}).waitFor();
  await settings.getByText('用量与限额',{exact:true}).first().click();
  await screenshot('06-usage');
  await button('关闭设置').click();
  await settings.waitFor({state:'hidden'});
  await resize(800,540);
  await widthCheck();
  await screenshot('07-dark-compact');
  await resize(1320,840);
  await screenshot('08-dark');
  check('Settings, theme change, shortcuts, usage, minimum and full width');
  await button('活动').click();
  await page.getByRole('heading',{name:'活动'}).waitFor();
  await button('定时任务').click();
  await button('新建任务').waitFor();
  await button('项目库').click();
  await button('已归档').click();
  await button('恢复对话').click();
  await page.waitForFunction(() => !!document.body.innerText.includes('回顾初版原型'));
  assert.ok(await app.evaluate(() => globalThis.__desktopTest.calls.some(([name])=>name==='restore')));
  check('Activity, task list and restoring a conversation from the project library');
  await page.locator('.st-new').click();
  await input.fill('检查项目中的测试用例');
  await input.press('Enter');
  await page.locator('.st-main-title').filter({hasText:'检查项目中的测试用例'}).waitFor();
  const sent = await app.evaluate(() => globalThis.__desktopTest.calls.filter(([op])=>op==='send'));
  assert.equal(sent.length,1);
  assert.equal(sent[0][2],'检查项目中的测试用例');
  await screenshot('09-first-message');
  check('First project message sent exactly once');
  await shortcut('Control+Alt+o');
  await home.waitFor();
  await page.locator('.st-project-picker').filter({hasText:'无项目'}).waitFor();
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.calls.filter(([op])=>op==='standalone').length),0);
  await input.fill('独立对话测试');
  await input.press('Enter');
  await page.locator('.st-main-title').filter({hasText:'独立对话测试'}).waitFor();
  const events = await app.evaluate(()=>globalThis.__desktopTest.calls);
  assert.deepEqual(events.filter(([op])=>op==='standalone'),[['standalone','separate']]);
  assert.ok(events.some(([op,project])=>op==='session' && project==='separate'));
  assert.equal(events.filter(([op])=>op==='send').length,2);
  await screenshot('11-standalone');
  check('Isolated standalone chat created only after first submit');
  await page.locator('.st-project-row .st-row-target').filter({hasText:'Local Demo'}).first().click();
  await home.waitFor();
  await input.fill('检查本机目录的访问范围');
  await input.press('Enter');
  const access=page.locator('.st-access');
  await access.waitFor();
  assert.equal(await access.locator('.st-access-path').innerText(),'D:\\isolated\\Local Demo');
  await screenshot('13-local-access');
  await shortcut('Escape');
  await access.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),'检查本机目录的访问范围');
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.calls.filter(([op])=>op==='send').length),2);
  await input.press('Enter');
  await access.locator('.st-access-choice').first().click();
  await page.locator('.st-main-title').filter({hasText:'检查本机目录的访问范围'}).waitFor();
  const last = await app.evaluate(()=>globalThis.__desktopTest.calls.filter(([op])=>op==='send').at(-1));
  assert.equal(last[4],'acceptEdits');
  check('Bound Windows folder access, cancel preserves draft and workspace-only send');
  const sendAnother = async (text,mode) => {
    await shortcut('Control+n');
    await home.waitFor();
    await page.waitForFunction(()=>document.activeElement?.matches('.cx-chat[data-cx-side="false"] .cx-edit textarea'));
    await input.fill(text);
    await input.press('Enter');
    await page.locator('.st-main-title').filter({hasText:text}).waitFor();
    assert.equal(await page.locator('.st-access:visible').count(),0);
    assert.equal(await app.evaluate(()=>globalThis.__desktopTest.calls.filter(([op])=>op==='send').at(-1)[4]),mode);
  };
  await sendAnother('同项目直接发送工作区消息','acceptEdits');
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.calls.filter(([op])=>op==='access').length),1);
  await page.locator('.cx-access:visible').first().click();
  await page.getByRole('option').filter({hasText:'完全访问'}).first().click();
  await page.locator('.ant-modal-confirm:visible').filter({hasText:'允许 Codex 完全访问'}).locator('.ant-btn-primary').click();
  await page.getByRole('button',{name:'权限模式，完全访问'}).first().waitFor();
  await sendAnother('沿用当前目录完全访问','bypassPermissions');
  await shortcut('Control+Alt+s');
  await page.locator('.st-side-chat').getByRole('button',{name:'权限模式，完全访问'}).waitFor();
  await page.locator('.st-side-chat .cx-access').click();
  await page.getByRole('option').filter({hasText:'工作区写入'}).first().click();
  await page.waitForFunction(()=>document.querySelectorAll('.cx-access[aria-label="权限模式，工作区写入"]').length===2);
  await shortcut('Control+Alt+s');
  await page.locator('.st-side-chat').waitFor({state:'hidden'});
  await sendAnother('从侧边对话降级后发送','acceptEdits');
  await page.locator('.cx-access:visible').first().click();
  await page.getByRole('option').filter({hasText:'重置项目权限'}).click();
  await shortcut('Control+n');
  await home.waitFor();
  await input.fill('权限重置后取消');
  await input.press('Enter');
  await access.waitFor();
  await shortcut('Escape');
  await access.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),'权限重置后取消');
  await input.fill('');
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.calls.filter(([op])=>op==='access').length),4);
  check('Project access remembered across chats, shared with side chat, downgraded and reset without sending');
  const sendsBeforeLink=await app.evaluate(()=>globalThis.__desktopTest.requests.length);
  await shortcut('Control+t');
  const address = page.locator('.bp-location input');
  await address.waitFor();
  await address.fill('https://example.invalid');
  await address.press('Enter');
  await page.locator('.bp-notice').waitFor();
  await address.focus();
  await shortcut('Control+w');
  await address.waitFor({state:'detached'});
  check('Local preview shortcut, blocked remote URL and panel close');
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.__desktopTest.link={keyId:'abcdef0123456789',projectId:'studio',sessionId:'a1'};
    BrowserWindow.getAllWindows()[0].webContents.send('app:linkPending');
  });
  await page.locator('.st-main-title').filter({hasText:'调整侧栏的折叠手势'}).waitFor();
  await page.getByText(/7 项快捷键测试均已通过/).first().waitFor();
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.requests.length),sendsBeforeLink);
  await page.getByText('已清除选择，下次发送时重新询问', { exact:true }).waitFor({state:'hidden'});
  await screenshot('14-conversation-dark');
  check('Deep link opens an existing chat without sending');
  await input.evaluate(el=>{
    const dt = new DataTransfer();
    dt.items.add(new File(['abcd'],'fixture.txt',{type:'text/plain'}));
    el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));
  });
  await page.locator('.cx-drop').filter({hasText:'fixture.txt'}).first().waitFor();
  assert.deepEqual(await app.evaluate(()=>globalThis.__desktopTest.upload),
    {name:'fixture.txt',type:'text/plain',size:4,owner:'abcdef0123456789'});
  await button('移除 fixture.txt').click();
  check('Pasted attachment carries the originating Key ID through the preload');
  await app.evaluate(()=>globalThis.__desktopTest.loseHost());
  await shortcut('Control+,');
  await settings.locator('.st-settings-link').filter({hasText:'远程连接'}).click();
  await settings.getByText('模拟本机连接超时').waitFor();
  await button('重试本机连接').click();
  await settings.locator('.st-setting-row').filter({hasText:'本机远程控制'}).getByText('已就绪').waitFor();
  assert.equal(await app.evaluate(()=>globalThis.__desktopTest.retryOwner),'abcdef0123456789');
  check('Host registration failure message and retry button');
  await button('管理连接').click();
  const activeKey = page.locator('.key-item.current');
  await activeKey.waitFor();
  assert.equal(await page.locator('.key-item').count(),3);
  const ticketBox = page.getByPlaceholder('粘贴以 cf2. 开头的完整 Key');
  await ticketBox.fill('dummy');
  assert.equal(await button('验证并保存').isEnabled(),true);
  await ticketBox.fill('');
  await app.evaluate(()=>{ globalThis.__desktopTest.running=[{sessionId:'a1',projectId:'studio'}]; });
  for(const label of [/断\s*开/,/删\s*除/]) {
    await activeKey.getByRole('button',{name:label}).click();
    const confirm = page.locator('.ant-modal-confirm:visible').filter({hasText:'45 秒'});
    await confirm.waitFor();
    await confirm.locator('.ant-btn-default').last().click();
    await confirm.waitFor({state:'hidden'});
  }
  const keyOps = await app.evaluate(()=>globalThis.__desktopTest.calls.filter(([op])=>op.startsWith('keys:') || op==='conn:disconnect'));
  assert.equal(keyOps.length,0);
  await app.evaluate(()=>{globalThis.__desktopTest.running=[];});
  await page.locator('.ant-modal:visible').filter({has:activeKey}).locator('.ant-modal-close').click();
  await activeKey.waitFor({state:'hidden'});
  await button('关闭设置').click();
  await settings.waitFor({state:'hidden'});
  check('Full Key store still accepts updates, disconnect and delete both protect active tasks');
  await input.fill('关闭窗口前必须保留的内容');
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close(); });
  const quit = page.locator('.ant-modal-confirm-title').filter({hasText:'要退出 SmartRouter 吗？'});
  await quit.waitFor();
  await page.getByText('尚未发送的对话草稿将丢失。',{exact:true}).waitFor();
  await screenshot('16-exit');
  await button('继续使用').click();
  await quit.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),'关闭窗口前必须保留的内容');
  await shortcut('Control+,');
  await settings.waitFor();
  await settings.locator('aside').getByText('常规',{exact:true}).click();
  const gpu = settings.getByRole('switch',{name:'硬件加速'});
  const checked = await gpu.getAttribute('aria-checked');
  await gpu.click();
  await settings.getByRole('button',{name:/^重\s*启$/}).click();
  const restart = page.locator('.ant-modal-confirm:visible');
  await restart.locator('.ant-modal-confirm-title').filter({hasText:'重启客户端？'}).waitFor();
  await restart.getByText('尚未发送的对话草稿将丢失。',{exact:true}).waitFor();
  await restart.locator('.ant-btn-default').last().click();
  await restart.waitFor({state:'hidden'});
  await gpu.click();
  await page.waitForFunction(v=>document.querySelector('[aria-label="硬件加速"]')?.getAttribute('aria-checked')===v,checked);
  await button('关闭设置').click();
  await settings.waitFor({state:'hidden'});
  const trayRestart = () => app.evaluate(({BrowserWindow}) => {
    BrowserWindow.getAllWindows()[0].webContents.send('app:closeRequest','toggleGpu');
  });
  await trayRestart();
  await restart.locator('.ant-modal-confirm-title').filter({hasText:'切换硬件加速并重启？'}).waitFor();
  await restart.getByText('尚未发送的对话草稿将丢失。',{exact:true}).waitFor();
  await restart.locator('.ant-btn-default').last().click();
  await restart.waitFor({state:'hidden'});
  assert.deepEqual(await app.evaluate(()=>globalThis.__desktopTest.restarts),[]);
  assert.equal(await input.inputValue(),'关闭窗口前必须保留的内容');
  await trayRestart();
  await restart.locator('.ant-btn-primary').last().click();
  await restart.waitFor({state:'hidden'});
  assert.deepEqual(await app.evaluate(()=>globalThis.__desktopTest.restarts),['toggleGpu']);
  check('GPU restart guards in Settings and tray keep unsent text on cancel, explicit confirmation reaches only the isolated test handler');
  await input.fill('');
  check('Native close button protects unsent drafts and cancel keeps the window');
  await app.evaluate(({ BrowserWindow }) => {
    const web = BrowserWindow.getAllWindows()[0].webContents;
    web.send('conn:state',{status:'reconnecting',keyId:'abcdef0123456789',attempts:1,outbox:0});
  });
  await page.locator('.st-window-connection').waitFor();
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('conn:state',{status:'disconnected',keyId:null,attempts:0,outbox:0});
  });
  await page.locator('.st-thread').first().waitFor({state:'detached'});
  assert.equal(await page.getByText('回顾初版原型',{exact:true}).count(),0);
  check('Reconnect status and isolation after disconnect');
}

try {
  if (packaged) assert.ok(existsSync(binary), 'Build the Windows installer first');
  const env = {...process.env};
  for (const name of ['ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','CF_TICKET_FILE']) delete env[name];
  const args = ['--user-data-dir='+tmp, '--disable-gpu', '--disable-background-networking'];
  if (!packaged) args.push(application);
  app = await electron.launch({ executablePath:packaged?binary:executable, cwd:application, args, env, timeout:120000 });
  assert.equal(resolve(await app.evaluate(({app})=>app.getPath('userData'))).toLowerCase(),resolve(tmp).toLowerCase());
  page = await app.firstWindow({timeout:90000});
  page.setDefaultTimeout(25000);
  page.on('pageerror',e=>failures.push(e.message));
  page.on('console',m=>{ if(m.type()==='error') failures.push(m.text().slice(0,350)); });
  await page.waitForLoadState('domcontentloaded');
  if (manager) {
    await exerciseManager();
  } else if (refinements) {
    await exerciseRefinements();
  } else {
    await exerciseClient();
  }
  assert.deepEqual(failures, [], 'Renderer errors: ' + JSON.stringify(failures));
  check('No uncaught renderer errors');
} catch (e) {
  if (page) {
    await screenshot('failure').catch(()=>{});
    console.error((await page.locator('body').innerText({timeout:3000}).catch(()=>'' )).slice(0,900));
  }
  console.error(e,failures);
  process.exitCode=1;
} finally {
  writeFileSync(join(report,'results.json'),JSON.stringify({checks,failures,success:!process.exitCode},null,2));
  if (app) await app.close().catch(()=>{});
  rmSync(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:350});
}

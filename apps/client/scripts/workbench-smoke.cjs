// Offline Electron smoke test against the built preload and renderer.
// The main process uses an isolated local project and simulated network responses.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { _electron } = require('playwright-core');
const esbuild = require('esbuild');
const client = path.resolve(__dirname, '..');

async function main() {
  const tmp = fs.mkdtempSync(path.join(client, '.cf-smoke-'));
  let app, page;
  try {
    for (const dir of ['home','project','中文 目录 B']) fs.mkdirSync(path.join(tmp,dir));
    require('node:child_process').execFileSync('git', ['init', '-q', '-b', 'main', path.join(tmp,'project')]);
    fs.writeFileSync(path.join(tmp,'project','notes.txt'), 'Hello smart workspace');
    fs.writeFileSync(path.join(tmp,'中文 目录 B','second.txt'), '第二个目录');
    const reply = 'Answer\r\n第二行\r\n\r\n新段落\n最后一行';
    await esbuild.build({
      bundle:true, platform:'node', external:['electron'], outfile:path.join(tmp,'host.cjs'),
      stdin: { resolveDir: client, contents: `
        const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
        const { registerFolderIpc } = require('./src/main/workspaceBinding');
        const path = require('node:path');
        const { WorkspaceController } = require('./src/main/workspaceIpc');
        const { DEFAULT_SETTINGS } = require('./src/shared/settings');
        const home = path.join(__dirname,'home');
        app.setPath('userData',home);
        app.whenReady().then(async () => {
          const win = new BrowserWindow({show:false,backgroundColor:'#ffffff',width:1440,height:900,
            webPreferences:{backgroundThrottling:false,contextIsolation:true,sandbox:true,preload:path.resolve(__dirname,'../out/preload/index.js')}});
          const ctl = new WorkspaceController(home, () => win, () => 'fixture');
          const project = {projectId:'p',projectOrder:1,pinRevision:0,pinned:false,folderRevision:1,path:'/sample',displayName:'Test',localFolder:path.join(__dirname,'project'),
            sessions:[
              {id:'cx-12345678',summary:'Offline chat',provider:'codex',engine:'native'},
              {id:'claude-test',summary:'Claude sample',provider:'claude'},
              {id:'agy-test',summary:'Antigravity sample',provider:'agy'},
              {id:'codex-test',summary:'Codex sample',provider:'codex'},
            ]};
          ctl.replace('fixture',[project]);
          await ctl.approve({keyId:'fixture',projectId:'p',folder:project.localFolder,folderRevision:1});
          ctl.register();
          const policy={native:true,host:true,files:true,codexWorkspaceOnly:true,projectSkills:true};
          const projects=[project];
          globalThis.project=project;
          globalThis.projects=projects;
          globalThis.bindings=[];
          globalThis.confirmations=[];
          dialog.showMessageBox=async(_,options)=>{
            globalThis.confirmations.push(options.detail);
            return {response:globalThis.refuse?1:0};
          };
          shell.openPath=async folder=>{globalThis.opened=folder;return '';};
          const client={
            ticket:{id:'fixture'}, state:()=>({status:'connected',policy,outbox:0}),
            async http(method,route,data) {
              if (route==='/v1/projects' && method==='GET') return {projects:projects.map(p=>({...p}))};
              const project=projects.find(p=>route==='/v1/projects/'+p.projectId+'/folder');
              if(!project || !['PUT','DELETE'].includes(method) ||
                project.folderRevision!==data.expectedRevision)throw Error('unexpected folder call');
              globalThis.bindings.push({method,...data});
              project.localFolder=data.folder ?? null;
              project.folderRevision++;
              return {project:{...project}};
            },
          };
          registerFolderIpc(ctl,()=>win,()=>client,()=>{});
          ipcMain.handle('api:createProject',(_,name,folder)=>{
            if(folder) throw Error('expected initially unbound project');
            const created={projectId:'another',projectOrder:0,pinRevision:0,pinned:false,path:'/sample2',displayName:name,sessions:[],localFolder:null,folderRevision:0};
            projects.push(created);
            ctl.replace('fixture',projects);
            return created;
          });
          ipcMain.handle('api:pinProject',(_,id,pinned,keyId)=>{
            if (keyId!=='fixture' || id!=='another' || pinned!==true) throw Error('unexpected pin');
            return {pinRevision:1,pinnedProjectIds:[id]};
          });
          ipcMain.handle('api:createSession',(_,id,provider)=>{
            const target=projects.find(p=>p.projectId===id);
            const sessionId='another-chat';
            target.sessions.push({id:sessionId,summary:'Unbound chat',provider:provider || 'claude'});
            return {sessionId};
          });
          ipcMain.handle('api:pickFolder',async()=>{
            const folder=path.join(__dirname,'project');
            await ctl.pick('fixture',folder);
            return folder;
          });
          ipcMain.handle('api:setPrompt',(_,id,before,after)=>{
            if(id!==project.projectId)throw Error('wrong project');
            project.projectPrompt={before,after};
          });
          const replies={
            'keys:list':{current:'fixture',keys:[{id:'fixture',name:'Offline'}]},'keys:current':{id:'fixture',name:'Offline'},
            'settings:get':DEFAULT_SETTINGS,'conn:state':{keyId:'fixture',nativeControls:true,status:'connected',attempts:0,outbox:0,policy},
            'api:me':{keyId:'fixture',policy},'api:projects':projects, 'api:providers':[
              {id:'codex',label:'Codex',ready:true}, {id:'claude',label:'Claude Code',ready:true},
              {id:'agy',label:'Antigravity',ready:false},
            ],
            'api:running':[], 'api:quota':{}, 'api:usage':{}, 'api:scheduled':[], 'api:interjections':[],
            'api:sessionProvider':'codex','api:models':[{value:'gpt-fixture',label:'Fixture',effort:{default:'high',values:[{value:'low'},{value:'high'},{value:'persistent'}]}}],
            'api:history':{messages:[{id:'reply',kind:'text',role:'assistant',content:${JSON.stringify(reply)},timestamp:'2026-01-01T00:00:00Z'}],total:1,hasMore:false,tokenUsage:{used:2300,total:128000}},'api:skills':[{name:'verify',id:'one',enabled:true,canToggle:true,description:'fixture'}],
          };
          if (${process.argv.includes('--skills-only')}) require('./scripts/skill-smoke.cjs').fixture(win,replies);
          if (${process.argv.includes('--artifacts-only')}) require('./scripts/artifact-smoke.cjs').fixture(win,replies,project,__dirname,require('./src/main/artifact-ipc').registerArtifactIpc);
          globalThis.traces = {watch:[],unwatch:[],history:[]};
          for(const action of ['watch','unwatch']) ipcMain.on('chat:'+action,(_,id)=>globalThis.traces[action].push(id));
          for (const [channel,value] of Object.entries(replies)) ipcMain.handle(channel,(_,id) => {
            if(!globalThis.switching) return value;
            if(channel==='api:projects' && globalThis.moved) return [];
            if(channel==='api:running') return project.sessions.slice(0,3).map(s=>({sessionId:s.id,projectId:'p',tasks:[],background:false}));
            if(channel!=='api:history') return value;
            globalThis.traces.history.push(id);
            if(id!=='cx-12345678') return value;
            const records=Array.from({length:80},(_,i)=>({kind:'text',role:'assistant',id:String(i),content:'History row '+i}));
            const result={messages:records,total:80,hasMore:false};
            if(globalThis.released) return result;
            return new Promise(resolve=>{globalThis.release=()=>{globalThis.released=true;resolve(result);};});
          });
          ipcMain.handle('api:context',(_,engine,model)=>({engine,model,...globalThis.effective}));
          globalThis.sent = [];
          ipcMain.handle('chat:send', (_,sessionId,content,options,key) => {
            const id = 'send-' + globalThis.sent.push({sessionId,content,options,key});
            return id;
          });
          await win.loadFile(path.resolve(__dirname,'../out/renderer/index.html'));
        });
      ` },
    });
    app = await _electron.launch({executablePath:require('electron'),cwd:client, args:['--disable-gpu','--disable-background-networking','--user-data-dir='+path.join(tmp,'home'),path.join(tmp,'host.cjs')]});
    page = await app.firstWindow();
    page.on('dialog', d => d.accept());
    page.on('crash', () => console.error('renderer crashed'));
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror',e=>{errors.push(e.message);console.error(e);});
    page.on('console', e=>{if(e.type()==='error') console.error(e.text().slice(0,600));});
    const button = name => page.getByRole('button',{name,exact:true});
    const resize = async (width,height=810) => {
      await page.setViewportSize({width,height});
      await page.waitForFunction(w=>innerWidth === w && !!document.querySelector('.sidebar').hidden ===
        (w<1120 && !!document.querySelector('.ws-side')),width);
    };
    // Geometry, rather than class names alone, catches wrapped, clipped and obscured actions.
    const checkSplit = async (action='发送') => {
      await button(action).waitFor();
      await page.locator('.usage-ring').first().waitFor();
      const metrics = await page.evaluate(label=>{
        const box = selector=>document.querySelector(selector).getBoundingClientRect();
        const tools=box('.composer-tools'), side=box('.ws-side'), chat=box('.ws-chat');
        const action=box('.composer-tools [aria-label="'+label+'"]');
        const toolbar=document.querySelector('.desktop-tools');
        const controls=[...document.querySelectorAll('.composer-tools > *, .compose-models > *')];
        return {
          width:innerWidth, chat:chat.width, overlap:chat.right-side.left,
          overflow:toolbar.scrollWidth-toolbar.clientWidth, gap:tools.right-action.right,
          clipped:box('.composer-meta').bottom > innerHeight+1,
          aligned:controls.every(c=>{
            const b=c.getBoundingClientRect();
            return !b.width || (b.left>=tools.left-1 && b.right<=tools.right+1 &&
              Math.abs((b.top+b.bottom-tools.top-tools.bottom)/2)<2);
          }),
        };
      },action);
      assert.ok(metrics.chat>=330 && metrics.overlap<=1 && metrics.overflow<=1 &&
        Math.abs(metrics.gap)<2 && !metrics.clipped && metrics.aligned,JSON.stringify(metrics));
    };
    const switchTest = async () => {
      await app.evaluate(({BrowserWindow})=>{
        globalThis.switching=true;
        globalThis.traces={watch:[],unwatch:[],history:[]};
        BrowserWindow.getAllWindows()[0].webContents.send('conn:state',{
          status:'connected',keyId:'switch',attempts:0,outbox:0,nativeControls:true,
          policy:{native:true,host:true,files:true,codexWorkspaceOnly:true,projectSkills:true}});
      });
      await page.waitForFunction(()=>!document.querySelector('.composer'));
      await page.locator('.project-row[aria-expanded=false]').first().click();
      const show = name => page.locator('.session-row').filter({hasText:name}).first().evaluate(el=>el.click());
      const chunks = (id,count) => app.evaluate(({BrowserWindow},[sessionId,n])=>{
        const win=BrowserWindow.getAllWindows()[0];
        for(let i=0;i<n;i++)win.webContents.send('chat:frame',{sessionId,kind:'stream_delta',content:'x'});
      },[id,count]);
      const A='cx-12345678', B='claude-test', C='agy-test';
      await show('Offline chat');
      await button('推理与上下文').waitFor();
      const prompt = page.locator('.composer textarea').first();
      await prompt.fill('A 的草稿');
      await page.clock.install();
      await chunks(A,100);
      await page.clock.runFor(1600);
      await page.waitForFunction(()=>document.querySelector('.streaming-caret')?.innerText.trim().length===100);
      await app.evaluate(()=>globalThis.release());
      await page.getByText('History row 79',{exact:true}).waitFor();
      await page.clock.runFor(120);
      const afterLatePage=await page.locator('.streaming-caret').allTextContents();
      console.log('100 chunks after delayed history',afterLatePage.join('').trim().length);
      await page.locator('.load-older button').evaluate(el=>el.click());
      await page.getByText('History row 0',{exact:true}).waitFor();
      const scroll=page.locator('.chat-scroll');
      await scroll.evaluate(el=>{el.scrollTop=431;el.dispatchEvent(new Event('scroll'));});
      const before=await scroll.evaluate(el=>el.scrollTop);
      await show('Claude sample');
      await prompt.fill('B 的草稿');
      await chunks(B,3);
      await show('Antigravity sample');
      await chunks(C,4);
      await chunks(A,20);
      const start=Date.now();
      await show('Offline chat');
      await button('推理与上下文').waitFor();
      const elapsed=Date.now()-start;
      const log=await app.evaluate(()=>globalThis.traces);
      const result={afterLatePage:afterLatePage.join('').trim().length,
        returned:(await page.locator('.streaming-caret').allTextContents()).join('').trim().length,
        draft:await prompt.inputValue(),rows:await page.getByText('History row 0',{exact:true}).count(),
        top:await scroll.evaluate(el=>el.scrollTop),before,reads:log.history.filter(x=>x===A).length,elapsed};
      console.log('A → B → C → A',JSON.stringify(result));
      assert.equal(result.afterLatePage,100);
      assert.equal(result.returned,120);
      assert.equal(result.draft,'A 的草稿');
      assert.equal(result.rows,1);
      assert.ok(before>0 && Math.abs(result.top-before)<3);
      assert.equal(result.reads,1);
      for(const id of [A,B,C]) assert.equal(log.watch.filter(x=>x===id).length,1);
      await show('Claude sample');
      assert.equal(await prompt.inputValue(),'B 的草稿');
      await app.evaluate(({BrowserWindow})=>{
        const win=BrowserWindow.getAllWindows()[0];
        const state={keyId:'switch',nativeControls:true,attempts:0,outbox:0,
          policy:{native:true,host:true,files:true,codexWorkspaceOnly:true,projectSkills:true}};
        win.webContents.send('conn:state',{...state,status:'reconnecting'});
        globalThis.moved=true;
        setTimeout(()=>win.webContents.send('conn:state',{...state,status:'connected'}),50);
      });
      await page.locator('.session-row').first().waitFor({state:'detached'});
      assert.equal(await prompt.count(),0);
      assert.equal(await page.locator('.streaming-caret').count(),0);
      console.log('PASS same-key project transfer while offline');
      console.log('PASS three running sessions, late history, draft, scroll and subscription reuse');
    };
    const settings = page.locator('.project-settings');
    const click = locator => locator.evaluate(el=>el.click());
    const editProject = async () => {
      await click(page.locator('button[aria-label="项目菜单 · Test"]'));
      await click(page.getByText('项目设置',{exact:true}).last());
      await settings.getByText('/sample',{exact:true}).waitFor();
    };
    const folderTest = async () => {
      await page.locator('.session-row').first().waitFor();
      await click(page.locator('.session-row').filter({hasText:'Claude sample'}));
      const first=path.join(tmp,'project'), second=path.join(tmp,'中文 目录 B');
      await button('更换本机文件夹').waitFor();
      await click(button('更换本机文件夹'));
      const pathInput=page.getByLabel('本机文件夹',{exact:true});
      await pathInput.waitFor();
      assert.equal(await pathInput.inputValue(),first);
      await click(settings.getByRole('button',{name:/打开目录/}));
      await page.waitForFunction(()=>!document.querySelector('.project-settings .ant-btn-loading'));
      assert.equal(await app.evaluate(()=>globalThis.opened),first);
      await pathInput.fill(second);
      await app.evaluate(()=>{globalThis.refuse=true;});
      await click(button('保存绑定'));
      await page.waitForFunction(()=>!document.querySelector('.project-settings .ant-btn-loading'));
      assert.equal(await app.evaluate(()=>globalThis.project.localFolder),first);
      await app.evaluate(()=>{globalThis.refuse=false;});
      await click(button('保存绑定'));
      await settings.waitFor({state:'detached'});
      assert.equal(await app.evaluate(()=>globalThis.project.localFolder),second);
      assert.ok(await app.evaluate((_,p)=>globalThis.confirmations.some(d=>d.includes(p)),second));
      const stale=await page.evaluate(async folder=>{
        try {await window.smartWorkspace.preview({keyId:'fixture',projectId:'p',folder,folderRevision:1},'notes.txt');return false;}
        catch {return true;}
      },first);
      assert.equal(stale,true);
      await click(button('项目文件'));
      await page.locator('.ws-node[title="second.txt"]').waitFor();
      assert.equal(await page.locator('.ws-node[title="notes.txt"]').count(),0);
      await click(page.locator('.ws-panel-switch').first());
      await editProject();
      await click(button('解除绑定'));
      await settings.waitFor({state:'detached'});
      await page.getByRole('button',{name:/选择文件夹/}).waitFor();
      assert.equal(await app.evaluate(()=>globalThis.project.localFolder),null);
      assert.equal(fs.readFileSync(path.join(second,'second.txt'),'utf8'),'第二个目录');
      await click(page.getByRole('button',{name:/选择文件夹/}));
      await click(settings.getByRole('button',{name:/浏\s*览/}));
      await page.waitForFunction(folder=>document.querySelector('#project-folder')?.value===folder,first);
      await click(button('保存绑定'));
      await settings.waitFor({state:'detached'});
      assert.deepEqual(await app.evaluate(()=>globalThis.bindings.map(b=>[b.method,b.expectedRevision])),[['PUT',1],['DELETE',2],['PUT',3]]);
      assert.equal(await app.evaluate(()=>globalThis.project.localFolder),first);
      assert.equal(await app.evaluate(()=>globalThis.project.path),'/sample');
      await editProject();
      await click(settings.getByRole('tab',{name:'项目提示词'}));
      await page.getByLabel('前置提示词').fill('项目说明');
      await click(button('保存提示词'));
      await settings.waitFor({state:'detached'});
      assert.equal(await app.evaluate(()=>globalThis.project.projectPrompt.before),'项目说明');
      await click(button('新建项目'));
      const modal=page.locator('.ant-modal').filter({hasText:'新建项目'});
      await modal.getByPlaceholder(/项目名称/).fill('新项目');
      await click(modal.locator('.ant-modal-footer .ant-btn-primary'));
      await page.locator('.project-row').filter({hasText:'新项目'}).waitFor();
      await click(page.locator('button[aria-label="项目菜单 · 新项目"]'));
      await click(page.getByText('置顶项目',{exact:true}).last());
      await page.locator('.project.pinned .project-pin').waitFor();
      assert.equal(await page.locator('.project-row .row-text').first().innerText(),'新项目');
      await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.send('chat:frame',
        {kind:'cf_projects_changed',pinRevision:2,pinnedProjectIds:[]}));
      await page.locator('.project-pin').waitFor({state:'detached'});
      assert.equal(await page.locator('.project-row .row-text').first().innerText(),'Test');
      console.log('PASS desktop pin from project menu and remote unpin');
      await click(page.locator('button[aria-label="项目菜单 · 新项目"]'));
      await click(page.getByText('项目设置',{exact:true}).last());
      await settings.getByText('/sample2',{exact:true}).waitFor();
      const created=await app.evaluate(()=>globalThis.projects[1]);
      assert.equal(created.localFolder,null);
      await pathInput.fill(second);
      await click(button('保存绑定'));
      await settings.waitFor({state:'detached'});
      assert.equal(await app.evaluate(()=>globalThis.projects[1].folderRevision),1);
      assert.equal(await app.evaluate(()=>globalThis.projects[1].localFolder),second);
      assert.equal(await app.evaluate(()=>globalThis.project.localFolder),first);
      console.log('PASS new project without local folder, then bind later');
      console.log('PASS project settings, cancel, real directory IPC, stale access, Chinese path, unbind, browse, rebind and project prompt');
    };
    const contextTest = async () => {
      const policy = async (revision, keyId='fixture', extra={}) => app.evaluate(({BrowserWindow},{revision,keyId,extra})=>{
        globalThis.effective={revision,managed:true,canWindow:true,canCompact:true,windowSupported:true,compactSupported:true,
          modelLimit:400000,maxWindow:160000,defaultWindow:128000,defaultCompact:95000,
          windowSource:'服务器 · 通用',compactSource:'Key · 模型',...extra};
        BrowserWindow.getAllWindows()[0].webContents.send('conn:state',{
          status:'connected',keyId,attempts:0,outbox:0,contextRevision:revision,nativeControls:true,
          policy:{native:true,host:true,files:true,codexWorkspaceOnly:true,projectSkills:true}});
      },{revision,keyId,extra});
      const open = async rev => {
        await button('推理与上下文').click();
        await page.getByText('下轮 · 受管理 · 版本 '+rev).waitFor();
      };
      const apply = async () => {
        await page.locator('.ant-modal-footer .ant-btn-primary').click();
        await page.locator('.ant-modal:visible').waitFor({state:'hidden'});
      };
      const prompt = page.locator('.composer textarea').first();
      const select = () => page.locator('.session-row').filter({hasText:'Offline chat'}).first().click();
      const size = page.getByLabel('上下文窗口',{exact:true}), limit = page.getByLabel('自动压缩阈值',{exact:true});
      const emit = data => app.evaluate(({BrowserWindow},extra)=>BrowserWindow.getAllWindows()[0].webContents.send('chat:frame',
        {sessionId:'cx-12345678',...extra}),data);
      await policy(20);
      await select();
      await prompt.fill('受管设置第一轮');
      await button('发送').waitFor();
      await page.waitForFunction(()=>!document.querySelector('[aria-label="发送"]')?.disabled &&
        document.querySelector('.compose-model')?.textContent.includes('Fixture'));
      await open(20);
      await page.getByText(/模型最近上报可用窗口 128,000/).waitFor();
      await size.fill('160001');
      await page.getByText(/允许范围为 1 至 160000/).waitFor();
      await size.fill('160000');
      await limit.fill('144001');
      await page.getByText(/不能超过上下文窗口/).waitFor();
      await limit.fill('144000');
      await apply();
      await button('发送').click();
      await page.waitForFunction(()=>!document.querySelector('.composer textarea').value);
      const sent = () => app.evaluate(()=>globalThis.sent);
      assert.equal((await sent()).length,1);
      const options = (await sent())[0].options;
      assert.equal(options.contextRevision,20);
      assert.equal(options.modelContextWindow,160000);
      assert.equal(options.modelAutoCompactTokenLimit,144000);
      await emit({kind:'cf_dispatched',clientMessageId:'send-1'});
      await emit({kind:'cf_run_context',engine:'native',model:'gpt-fixture',...options});
      await prompt.fill('收紧策略仍然保留的草稿');
      await policy(21,'fixture',{canCompact:false});
      await page.getByText(/已清除不符合当前上下文策略的本机偏好/).waitFor();
      await open(21);
      await page.getByText('本轮 · gpt-fixture · 版本 20').waitFor();
      await page.getByText('窗口 160,000 · 压缩 144,000').waitFor();
      assert.equal(await size.inputValue(),'160000');
      assert.equal(await limit.inputValue(),'');
      assert.ok(await limit.isDisabled());
      await apply();
      await emit({kind:'complete'});
      assert.equal(await prompt.inputValue(),'收紧策略仍然保留的草稿');
      await policy(22,'fixture',{canWindow:false,canCompact:false,maxWindow:130000});
      await open(22);
      assert.ok(await size.isDisabled());
      assert.equal(await size.inputValue(),'');
      await apply();
      await button('发送').click();
      await page.waitForFunction(()=>!document.querySelector('.composer textarea').value);
      const after=(await sent())[1].options;
      assert.equal(after.contextRevision,22);
      assert.equal(after.modelContextWindow,undefined);
      assert.equal(after.modelAutoCompactTokenLimit,undefined);
      await emit({kind:'protocol_error',code:'INVALID_OPTIONS',clientMessageId:'send-2',error:'上下文策略已变化'});
      await page.waitForFunction(()=>document.querySelector('.composer textarea').value.includes('收紧策略'));
      await policy(23,'fixture',{reason:'当前引擎不支持该限制，无法强制执行'});
      await page.getByText(/当前引擎不支持该限制/).first().waitFor();
      assert.ok(await button('发送').isDisabled());
      await policy(24,'other');
      await page.waitForFunction(()=>!document.querySelector('.composer'));
      await expand();
      await select();
      await open(24);
      assert.equal(await size.inputValue(),'');
      assert.equal(await prompt.inputValue(),'');
      await size.fill('150000');
      await apply();
      await open(24);
      assert.equal(await size.inputValue(),'150000');
      await button('恢复默认').click();
      await apply();
      await open(24);
      assert.equal(await size.inputValue(),'');
      await apply();
      assert.equal((await sent()).length,2);
      await policy(25,'other',{canCompact:false,defaultCompact:80000});
      await page.locator('.session-row').filter({hasText:'Codex sample'}).first().click();
      await page.waitForFunction(()=>document.querySelector('.compose-model')?.textContent.includes('Fixture'));
      await open(25);
      assert.ok(await limit.isDisabled());
      await size.fill('100000');
      await page.getByText(/上限 90,000（窗口的 90%）/).waitFor();
      await apply();
      await prompt.fill('CloudCLI 独立上下文');
      await button('发送').click();
      await page.waitForFunction(()=>!document.querySelector('.composer textarea').value);
      const compat=(await sent())[2];
      assert.equal(compat.sessionId,'codex-test');
      assert.equal(compat.options.contextRevision,25);
      assert.equal(compat.options.modelContextWindow,100000);
      assert.equal(compat.options.modelAutoCompactTokenLimit,undefined);
      assert.equal(compat.options.srContext,undefined);
      console.log('PASS private CloudCLI Codex partial grant, 90 percent boundary and explicit overrides only');
      await policy(26,'other',{canWindow:false,windowSupported:false,defaultWindow:undefined,
        modelLimit:undefined,maxWindow:undefined,defaultCompact:180000});
      await page.locator('.session-row').filter({hasText:'Claude sample'}).first().click();
      await button('上下文设置').click();
      await page.getByText('下轮 · 受管理 · 版本 26').waitFor();
      assert.equal(await size.count(),0);
      const compact = page.getByLabel('自动压缩窗口',{exact:true});
      await compact.fill('99999');
      await page.getByText(/Claude 自动压缩窗口至少为 100,000/).waitFor();
      assert.ok(await page.locator('.ant-modal-footer .ant-btn-primary').isDisabled());
      await compact.fill('100000');
      await apply();
      await prompt.fill('Claude 独立压缩');
      await button('发送').click();
      await page.waitForFunction(()=>!document.querySelector('.composer textarea').value);
      const claude=(await sent())[3];
      assert.equal(claude.sessionId,'claude-test');
      assert.equal(claude.options.contextRevision,26);
      assert.equal(claude.options.modelContextWindow,undefined);
      assert.equal(claude.options.modelAutoCompactTokenLimit,100000);
      assert.equal(claude.options.srContext,undefined);
      console.log('PASS verified Claude compaction, 100000 lower bound and no hard window');
      console.log('PASS managed context bounds, active snapshot, partial and read-only grants, invalidation, rejected draft, Key and reset');
    };
    const expand = async () => {
      await page.locator('.project-row').first().waitFor();
      await page.locator('.project-row[aria-expanded=false]').first().click();
    };
    await expand();
    if(process.argv.includes('--skills-only')) {
      await require('./skill-smoke.cjs').run(page, app);
      assert.deepEqual(errors,[]);
      return;
    }
    if(process.argv.includes('--artifacts-only')) {
      await require('./artifact-smoke.cjs').run(page, app);
      assert.deepEqual(errors,[]);
      return;
    }
    if(process.argv.includes('--context-only')) {
      await page.locator('.session-row').first().waitFor();
      await contextTest();
      assert.deepEqual(errors,[]);
      return;
    }
    if(process.argv.includes('--folder-only')) {
      await folderTest();
      assert.deepEqual(errors,[]);
      return;
    }
    if(process.argv.includes('--switch-only')) {
      await page.locator('.session-row').first().waitFor();
      await switchTest();
      assert.deepEqual(errors,[]);
      return;
    }
    await page.locator('.session-row').first().click();
    await button('新对话').click();
    await page.getByText('Codex 原生 · VPS',{exact:true}).first().waitFor();
    await page.getByText('Claude Code',{exact:true}).first().waitFor();
    await page.keyboard.press('Escape');
    await button('技能').click();
    await page.getByText('插入草稿').click();
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('textarea')).some(x=>x.value.includes('$verify')));
    const draftBeforeQuote = await page.locator('.composer textarea').first().inputValue();
    assert.ok(draftBeforeQuote.startsWith('$verify'));
    await button('引用到草稿').click();
    await page.waitForFunction(()=>document.activeElement?.value?.includes('> Answer'));
    assert.equal(await page.locator('.composer textarea').first().inputValue(),
      draftBeforeQuote + '\n> Answer\n> 第二行\n> \n> 新段落\n> 最后一行\n\n');
    assert.equal(await app.evaluate(()=>globalThis.sent.length),0);
    await button('项目文件').click();
    await page.locator('.ws-node[title="notes.txt"]').click();
    await page.getByText('Hello smart workspace',{exact:false}).first().waitFor();
    await page.getByRole('button',{name:'编辑文件',exact:true}).click();
    const editor = page.locator('.cm-content').first();
    await editor.click();
    await editor.press('Control+End');
    await page.keyboard.insertText(' 中文验证');
    await editProject();
    await settings.locator('.binding-blockers').getByText(/notes.txt/).waitFor();
    await page.getByLabel('本机文件夹',{exact:true}).fill(path.join(tmp,'中文 目录 B'));
    assert.ok(await button('保存绑定').isDisabled());
    assert.ok(await button('解除绑定').isDisabled());
    await click(settings.locator('.ant-modal-close'));
    await settings.waitFor({state:'detached'});
    await editor.press('Control+s');
    await page.waitForFunction(()=>!document.querySelector('[aria-label="项目文件"]').textContent.includes('·'));
    assert.equal(fs.readFileSync(path.join(tmp,'project','notes.txt'),'utf8'),'Hello smart workspace 中文验证');
    for(const width of [1360,1280,1120,1024,900]) {
      await resize(width,width===900?560:810);
      await checkSplit();
    }
    await button('搜索项目或对话').click();
    await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='搜索对话名称');
    await page.keyboard.insertText('Offline');
    assert.equal(await page.locator('.session-row').count(),1);
    await page.getByLabel('搜索对话名称').fill('');
    await button('收起侧栏').click();
    const theme=await page.locator('html').getAttribute('data-theme');
    await page.locator('.activity-rail [aria-label*="主题"]').click();
    await page.waitForFunction(before=>document.documentElement.dataset.theme!==before,theme);
    await checkSplit();
    await page.locator('.ws-panel-switch').first().click();
    await page.locator('.sidebar').waitFor();
    await button('审查本机更改').click();
    await page.locator('.ws-review').waitFor();
    await page.locator('.ws-panel-switch').first().click();
    await resize(1280);
    const prompt = page.locator('.composer textarea').first();
    const frame = data => app.evaluate(({BrowserWindow},extra)=>BrowserWindow.getAllWindows()[0].webContents.send('chat:frame',
      {sessionId:'cx-12345678',...extra}),data);
    const sent = () => app.evaluate(()=>globalThis.sent);
    await button('推理与上下文').click();
    await page.getByLabel('上下文窗口',{exact:true}).fill('128000');
    const limit = page.getByLabel('自动压缩阈值',{exact:true});
    await limit.fill('128000');
    await page.getByText(/不能超过上下文窗口/).waitFor();
    await limit.fill('90000');
    await page.getByRole('switch',{name:'持续模式'}).click();
    await page.locator('.ant-modal-footer .ant-btn-primary').click();
    await prompt.fill('第一轮');
    await prompt.press('Enter');
    const add = async text => { await prompt.fill(text); await button('加入下轮').click(); };
    await frame({kind:'cf_dispatched',clientMessageId:'send-1'});
    await button('项目文件').click();
    await resize(900,560);
    await prompt.fill('多行草稿\n'.repeat(20));
    await checkSplit('停止');
    await page.locator('.ws-panel-switch').first().click();
    await resize(1280);
    await add('第三条');
    await add('最后一条');
    await add('第二条');
    await button('上移').last().click();
    await button('上移').nth(1).click();
    const bar = page.locator('.follow-ups');
    await bar.locator('li').first().getByRole('button',{name:/编\s*辑/}).click();
    await page.getByLabel('编辑后续消息').fill('第二条已编辑');
    await bar.locator('.ant-btn').filter({hasText:/保\s*存/}).first().click();
    await prompt.fill('保留这份草稿');
    await frame({kind:'complete'});
    await button('继续队列').waitFor();
    assert.equal((await sent()).length,1);
    await button('继续队列').click();
    await bar.getByText('第二条已编辑',{exact:true}).waitFor({state:'detached'});
    const history = await sent();
    assert.deepEqual(history.map(x=>x.content),['第一轮','第二条已编辑']);
    assert.equal(history[1].key,'fixture');
    for(const {options} of history) {
      assert.equal(options.effort,'persistent');
      assert.equal(options.modelContextWindow,128000);
      assert.equal(options.modelAutoCompactTokenLimit,90000);
      assert.ok(!options.nativeFullAccess);
      assert.equal(options.folderRevision,undefined);
    }
    await frame({kind:'cf_dispatched',clientMessageId:'send-2'});
    await frame({kind:'complete'});
    await bar.getByText('第三条',{exact:true}).waitFor({state:'detached'});
    assert.deepEqual((await sent()).map(x=>x.content),['第一轮','第二条已编辑','第三条']);
    await frame({kind:'cf_dispatched',clientMessageId:'send-3'});
    await frame({kind:'complete',aborted:true});
    await button('继续队列').waitFor();
    assert.equal(await prompt.inputValue(),'保留这份草稿');
    assert.equal((await sent()).length,3);
    await bar.getByRole('button',{name:/移\s*除/}).click();
    await bar.waitFor({state:'detached'});
    const connection = (status,keyId='fixture') => app.evaluate(({BrowserWindow},state) =>
      BrowserWindow.getAllWindows()[0].webContents.send('conn:state',state),
      {status,keyId,nativeControls:true,attempts:0,outbox:0,policy:{native:true,host:true,files:true,codexWorkspaceOnly:true,projectSkills:true}});
    await frame({kind:'cf_dispatched'});
    await add('仅当前 Key');
    await connection('reconnecting');
    await button('继续队列').waitFor();
    await connection('connected');
    await frame({kind:'complete'});
    await bar.getByText('仅当前 Key').waitFor();
    await connection('connected','another');
    await bar.waitFor({state:'detached'});
    await connection('connected');
    await expand();
    await page.locator('.session-row').first().click();
    await button('推理与上下文').waitFor();
    assert.equal(await bar.count(),0);
    assert.equal((await sent()).length,3);
    console.log('PASS native settings, persistent effort, queue edit, reorder, pause, dispatch, abort and draft isolation');
    for(const [name,id] of [['Claude','claude-test'],['Antigravity','agy-test'],['Codex','codex-test']]) {
      await page.locator('.session-row').filter({hasText:name+' sample'}).click();
      await button('项目文件').click();
      await resize(900,560);
      await checkSplit();
      assert.equal(await button('定时发送').count(),id==='agy-test'?0:1);
      assert.equal(await page.locator('[aria-label="权限模式"]').count(),id==='claude-test'?1:0);
      await frame({kind:'cf_dispatched',sessionId:id});
      await checkSplit('停止');
      await frame({kind:'complete',sessionId:id});
      await page.locator('.ws-panel-switch').first().click();
      await page.locator('.sidebar').waitFor();
    }
    console.log('PASS 900–1360px split view, themes, search drawer, local Git, native and compatible Codex, Claude, Antigravity');
    await resize(1280);
    await folderTest();
    await switchTest();
    assert.deepEqual(errors,[]);
    console.log('PASS built desktop, quote, project skill to draft, real file IPC, CodeMirror edit and save');
  } catch(e) {
    console.error(e);
    if(page) console.error(await page.locator('body').innerText({timeout:1500}).catch(()=>null));
    throw e;
  } finally {
    await app?.evaluate(({app})=>app.exit(0)).catch(()=>{});
    await app?.close().catch(()=>{});
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:12,retryDelay:200});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});

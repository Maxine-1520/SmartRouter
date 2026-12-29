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
    for (const dir of ['home','project']) fs.mkdirSync(path.join(tmp,dir));
    require('node:child_process').execFileSync('git', ['init', '-q', '-b', 'main', path.join(tmp,'project')]);
    fs.writeFileSync(path.join(tmp,'project','notes.txt'), 'Hello smart workspace');
    const reply = 'Answer\r\n第二行\r\n\r\n新段落\n最后一行';
    await esbuild.build({
      bundle:true, platform:'node', external:['electron'], outfile:path.join(tmp,'host.cjs'),
      stdin: { resolveDir: client, contents: `
        const { app, BrowserWindow, ipcMain } = require('electron');
        const path = require('node:path');
        const { WorkspaceController } = require('./src/main/workspaceIpc');
        const { DEFAULT_SETTINGS } = require('./src/shared/settings');
        const home = path.join(__dirname,'home');
        app.setPath('userData',home);
        app.whenReady().then(async () => {
          const win = new BrowserWindow({show:false,backgroundColor:'#ffffff',width:1440,height:900,
            webPreferences:{backgroundThrottling:false,contextIsolation:true,sandbox:true,preload:path.resolve(__dirname,'../out/preload/index.js')}});
          const ctl = new WorkspaceController(home, () => win, () => 'fixture');
          const project = {projectId:'p',path:'/sample',displayName:'Test',localFolder:path.join(__dirname,'project'),
            sessions:[
              {id:'cx-12345678',summary:'Offline chat',provider:'codex',engine:'native'},
              {id:'claude-test',summary:'Claude sample',provider:'claude'},
              {id:'agy-test',summary:'Antigravity sample',provider:'agy'},
              {id:'codex-test',summary:'Codex sample',provider:'codex'},
            ]};
          ctl.replace('fixture',[project]);
          await ctl.approve({keyId:'fixture',projectId:'p',folder:project.localFolder});
          ctl.register();
          const policy={native:true,host:true,files:true,codexWorkspaceOnly:true,projectSkills:true};
          const replies={
            'keys:list':{current:'fixture',keys:[{id:'fixture',name:'Offline'}]},'keys:current':{id:'fixture',name:'Offline'},
            'settings:get':DEFAULT_SETTINGS,'conn:state':{keyId:'fixture',nativeControls:true,status:'connected',attempts:0,outbox:0,policy},
            'api:me':{keyId:'fixture',policy},'api:projects':[project], 'api:providers':[
              {id:'codex',label:'Codex',ready:true}, {id:'claude',label:'Claude Code',ready:true},
              {id:'agy',label:'Antigravity',ready:false},
            ],
            'api:running':[], 'api:quota':{}, 'api:usage':{}, 'api:scheduled':[], 'api:interjections':[],
            'api:sessionProvider':'codex','api:models':[{value:'gpt-fixture',label:'Fixture',effort:{default:'high',values:[{value:'low'},{value:'high'},{value:'persistent'}]}}],
            'api:history':{messages:[{id:'reply',kind:'text',role:'assistant',content:${JSON.stringify(reply)},timestamp:'2026-01-01T00:00:00Z'}],total:1,hasMore:false,tokenUsage:{used:2300,total:128000}},'api:skills':[{name:'verify',id:'one',enabled:true,canToggle:true,description:'fixture'}],
          };
          for (const [channel,value] of Object.entries(replies)) ipcMain.handle(channel,()=>value);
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

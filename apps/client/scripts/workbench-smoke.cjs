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
    fs.writeFileSync(path.join(tmp,'project','notes.txt'), 'Hello smart workspace');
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
            sessions:[{id:'cx-12345678',summary:'Offline chat',provider:'codex',engine:'native'}]};
          ctl.replace('fixture',[project]);
          await ctl.approve({keyId:'fixture',projectId:'p',folder:project.localFolder});
          ctl.register();
          const policy={native:true,host:true,files:true,codexWorkspaceOnly:true,projectSkills:true};
          const replies={
            'keys:list':{current:'fixture',keys:[{id:'fixture',name:'Offline'}]},'keys:current':{id:'fixture',name:'Offline'},
            'settings:get':DEFAULT_SETTINGS,'conn:state':{keyId:'fixture',nativeControls:true,status:'connected',attempts:0,outbox:0,policy},
            'api:me':{keyId:'fixture',policy},'api:projects':[project], 'api:providers':[{id:'codex',label:'Codex',ready:true}],
            'api:running':[], 'api:quota':{}, 'api:usage':{}, 'api:scheduled':[], 'api:interjections':[],
            'api:sessionProvider':'codex','api:models':[{value:'gpt-fixture',label:'Fixture',effort:{default:'high',values:[{value:'low'},{value:'high'},{value:'persistent'}]}}],
            'api:history':{messages:[],total:0,hasMore:false},'api:skills':[{name:'verify',id:'one',enabled:true,canToggle:true,description:'fixture'}],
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
    await page.locator('.session-row').first().click();
    await page.getByRole('button',{name:'技能',exact:true}).click();
    await page.getByText('插入草稿').click();
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('textarea')).some(x=>x.value.includes('$verify')));
    await page.locator('.desktop-tools button').first().click();
    await page.getByText('notes.txt',{exact:true}).first().click();
    await page.getByText('Hello smart workspace',{exact:false}).first().waitFor();
    await page.getByRole('button',{name:'编辑文件',exact:true}).click();
    const editor = page.locator('.cm-content').first();
    await editor.click();
    await editor.press('Control+End');
    await page.keyboard.insertText(' 中文验证');
    await editor.press('Control+s');
    await page.waitForFunction(()=>!document.querySelector('.desktop-tools button')?.textContent.includes('·'));
    assert.equal(fs.readFileSync(path.join(tmp,'project','notes.txt'),'utf8'),'Hello smart workspace 中文验证');
    await page.locator('.ws-panel-switch').first().click();
    const button = name => page.getByRole('button',{name,exact:true});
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
    assert.deepEqual(errors,[]);
    console.log('PASS built desktop, project skill to draft, real file IPC, CodeMirror edit and save');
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

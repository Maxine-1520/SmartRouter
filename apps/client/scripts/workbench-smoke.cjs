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
            'settings:get':DEFAULT_SETTINGS,'conn:state':{keyId:'fixture',status:'connected',attempts:0,outbox:0,policy},
            'api:me':{keyId:'fixture',policy},'api:projects':[project], 'api:providers':[{id:'codex',label:'Codex',ready:true}],
            'api:running':[], 'api:quota':{}, 'api:usage':{}, 'api:scheduled':[], 'api:interjections':[],
            'api:sessionProvider':'codex','api:models':[{value:'gpt-fixture',label:'Fixture',effort:{default:'high',values:[{value:'low'},{value:'high'}]}}],
            'api:history':{messages:[],total:0,hasMore:false},'api:skills':[{name:'verify',id:'one',enabled:true,canToggle:true,description:'fixture'}],
          };
          for (const [channel,value] of Object.entries(replies)) ipcMain.handle(channel,()=>value);
          await win.loadFile(path.resolve(__dirname,'../out/renderer/index.html'));
        });
      ` },
    });
    app = await _electron.launch({executablePath:require('electron'),cwd:client, args:['--disable-gpu','--disable-background-networking','--user-data-dir='+path.join(tmp,'home'),path.join(tmp,'host.cjs')]});
    page = await app.firstWindow();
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
    assert.deepEqual(errors,[]);
    console.log('PASS built desktop, project skill to draft, real file IPC, CodeMirror edit and save');
  } catch(e) {
    if(page) console.error(await page.locator('body').innerText({timeout:1500}).catch(()=>null));
    throw e;
  } finally {
    await app?.close().catch(()=>{});
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:12,retryDelay:200});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});

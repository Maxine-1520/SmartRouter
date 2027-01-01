// Real desktop main/IPC and built UI. No live gateway, sshd, user profile or production ticket.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright-core');
const client = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(client, '.cf-smoke-'));
const home = path.join(tmp, 'home');
const trace = path.join(tmp, 'trace');
const grants = path.join(tmp, 'claudefans', 'hostbridge', 'authorized_keys');
const ticket = n => 'cf2.' + Buffer.from(JSON.stringify({u:'https://192.0.2.1', k:n.repeat(43), n})).toString('base64url');
const events = () => fs.readFileSync(trace,'utf8').trim().split('\n');
let app;
async function launch() {
  app = await _electron.launch({executablePath:require('electron'),cwd:client,
    args:['--disable-gpu','--disable-background-networking','--user-data-dir='+home,path.join(tmp,'out','main','index.cjs')]});
  const page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  await page.getByRole('button',{name:'管理 Key',exact:true}).waitFor();
  return page;
}
async function close(choice) {
  const closed = app.waitForEvent('close', {timeout:15000});
  await app.evaluate(({ BrowserWindow }, choice) => {
    globalThis.choice = choice;
    setImmediate(() => BrowserWindow.getAllWindows()[0].close());
  }, choice);
  await closed;
  app = undefined;
}
async function run() {
  fs.mkdirSync(home);
  fs.mkdirSync(path.dirname(grants), {recursive:true});
  for (const dir of ['preload','renderer']) fs.cpSync(path.join(client,'out',dir),path.join(tmp,'out',dir),{recursive:true});
  await require('esbuild').build({
    bundle:true, platform:'node', external:['electron','node-pty'], outfile:path.join(tmp,'out','main','index.cjs'),
    plugins:[{name:'no-install',setup(b) {
      b.onResolve({filter:/\.ps1\?raw$/}, () => ({path:'empty',namespace:'stub'}));
      b.onLoad({filter:/.*/,namespace:'stub'}, () => ({contents:'',loader:'text'}));
    }}],
    stdin:{resolveDir:client,contents:`
      const { app, dialog } = require('electron');
      const { appendFileSync } = require('node:fs');
      const log = s => appendFileSync(${JSON.stringify(trace)},s+'\\n');
      app.setPath('appData',${JSON.stringify(tmp)});
      app.setPath('userData',${JSON.stringify(home)});
      process.env.ProgramData = ${JSON.stringify(tmp)};
      delete process.env.ELECTRON_RENDERER_URL;
      dialog.showMessageBoxSync = opts => { log('ask'); return globalThis.choice ?? 2; };
      const { HostBridge, HOSTBRIDGE_ROOT } = require('./src/main/hostbridge');
      if (HOSTBRIDGE_ROOT !== ${JSON.stringify(path.dirname(grants))}) throw Error('test path mismatch');
      HostBridge.prototype.status = async () => ({state:'ready',port:0,username:'test',hostname:'test',hostKey:'fixture'});
      HostBridge.prototype.install = async () => { throw Error('disabled'); };
      const { GatewayClient } = require('./src/main/gateway');
      const policy = {host:true,files:false,native:true,codexWorkspaceOnly:true};
      Object.assign(GatewayClient.prototype,{
        start() {
          log('start '+this.ticket.name);
          this.onFrame({kind:'cf_hello', keyId:this.ticket.id, policy,host:{publicKey:'ssh-ed25519 '+this.ticket.id}});
        },
        registerHost() {this.emit('host-ready',{alias:this.ticket.id});},
        canKeepTasks(){return true;},
        async detach(){log('keep '+this.ticket.name);return true;},
        async stopAll(){log('stop '+this.ticket.name);return true;},
        async http(method,url) {
          if(url==='/v1/me') return {keyId:this.ticket.id, policy};
          if(url==='/v1/projects') return {projects:[{projectId:'p',displayName:'Project '+this.ticket.name,sessions:[]}]};
          return {providers:[],scheduled:[],sessions:[],models:{OPTIONS:[]}};
        }
      });
      require('./src/main/index');
    `},
  });
  let page = await launch();
  const manage = () => page.getByRole('button',{name:'管理 Key',exact:true}).click();
  const modal = () => page.getByRole('dialog');
  for (const n of ['A','B']) {
    if (!await modal().isVisible()) await manage();
    await modal().locator('textarea').fill(ticket(n));
    await modal().getByRole('button',{name:'验证并保存'}).click();
    await modal().waitFor({state:'hidden'});
    await page.getByText('Project '+n,{exact:true}).first().waitFor();
  }
  await manage();
  await modal().getByText('SSH 就绪').nth(1).waitFor();
  await modal().getByRole('button',{name:/切\s*换/}).click();
  await page.getByText('Project A',{exact:true}).first().waitFor();
  assert.equal(await page.getByText('Project B',{exact:true}).count(),0);
  assert.equal(fs.readFileSync(grants,'utf8').trim().split('\n').length,2);
  assert.deepEqual(events(),['start A','start B']);
  await page.getByRole('button',{name:'设置',exact:true}).first().click();
  await modal().getByRole('tab',{name:'高级'}).click();
  await modal().locator('.ant-select').last().click();
  await page.getByText('每次退出时询问',{exact:true}).last().click();
  await modal().getByRole('button',{name:/保\s*存/}).click();
  await modal().waitFor({state:'hidden'});
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
  assert.equal(events().at(-1),'ask');
  assert.equal(await page.isClosed(),false);
  await close(1);
  assert.deepEqual(events().slice(-2),['keep A','keep B']);
  assert.equal(fs.readFileSync(grants,'utf8'),'');
  page = await launch();
  await page.getByText('Project A',{exact:true}).first().waitFor();
  await manage();
  await modal().getByText('SSH 就绪').nth(1).waitFor();
  const background = modal().locator('.key-item:not(.current)');
  await background.getByRole('button',{name:/断\s*开/}).click();
  await page.locator('.ant-popconfirm .ant-btn-primary').click();
  await background.getByText('未连接',{exact:true}).waitFor();
  assert.equal(fs.readFileSync(grants,'utf8').trim().split('\n').length,1);
  await background.getByRole('button',{name:/连\s*接/}).click();
  await modal().getByText('SSH 就绪').nth(1).waitFor();
  await close(0);
  assert.deepEqual(events().slice(-6),['start A','start B','start B','ask','stop A','stop B']);
  console.log('PASS two keys, foreground isolation, SSH grants, cancel, keep, restore, stop');
}
run().catch(e => { console.error(e); process.exitCode=1; }).finally(async () => {
  if(app && app.process().exitCode === null) {
    const closed = app.waitForEvent('close',{timeout:5000}).catch(()=>{});
    await app.evaluate(({app})=>{setImmediate(()=>app.exit(0));}).catch(()=>{});
    await closed;
  }
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:300});
});

// Two isolated Chromium windows exercise the built browser client through HTTPS + WSS.
// Only the loopback fixture can be contacted. The "key" is ephemeral test data.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const https = require('node:https');
const at = file => path.resolve(__dirname, file);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
if (!process.versions.electron) {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sr-browser-'));
  try {
    const exe = require(require.resolve('electron', {paths:[at('../../client')]}));
    require('node:child_process').execFileSync(exe, ['--disable-gpu','--disable-background-networking',
      '--user-data-dir='+home, __filename], {stdio:'inherit', timeout:60000});
  } finally {
    fs.rmSync(home, {force:true, recursive:true, maxRetries:6, retryDelay:200});
  }
} else {
  const { app, BrowserWindow } = require('electron');
  app.whenReady().then(test).then(() => app.exit(0)).catch(e => { console.error(e); app.exit(1); });
  async function test() {
    const { WebSocketServer } = require(require.resolve('ws', {paths:[at('../../gateway')]}));
    const fixture = file => fs.readFileSync(at('../../gateway/test/fixtures/'+file));
    const secret = crypto.randomBytes(32).toString('base64url');
    const keyId = crypto.createHash('sha256').update(secret).digest('hex').slice(0,16);
    const sessionId = 'session-0001';
    const title = {id:sessionId,summary:'新对话',provider:'claude'};
    const projects = [{projectId:'a',projectOrder:1,displayName:'实验室',sessions:[title]},
      {projectId:'b',projectOrder:0,displayName:'第二项',sessions:[]}];
    const messages = [{id:'first',kind:'text',role:'assistant',content:'历史正文'}];
    let pins = {pinRevision:0,pinnedProjectIds:[]};
    let lists = 0, pinnedAt;
    const server = https.createServer({cert:fixture('cert.pem'),key:fixture('key.pem')}, async (req,res) => {
      const url = new URL(req.url, 'https://127.0.0.1').pathname;
      if (!url.startsWith('/v1/')) {
        const file = url === '/' ? 'index.html' : url.slice(1);
        const mime = {html:'text/html',js:'text/javascript',css:'text/css',png:'image/png',
          webmanifest:'application/manifest+json',woff2:'font/woff2',svg:'image/svg+xml'}[file.split('.').pop()];
        if (!mime || !/^(assets\/)?[\w.-]+$/.test(file) || !fs.existsSync(at('../dist-webapp/'+file)))
          return res.writeHead(404).end();
        return res.writeHead(200,{'Content-Type':mime}).end(fs.readFileSync(at('../dist-webapp/'+file)));
      }
      if (req.headers.authorization !== 'Bearer '+secret) return res.writeHead(401).end();
      const ok = value => res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value));
      if (url === '/v1/projects') {
        lists++;
        return ok({projects:projects.map(p=>({...p,path:'/'+p.projectId,pinRevision:pins.pinRevision,
          pinned:pins.pinnedProjectIds.includes(p.projectId)})).sort((a,b)=>Number(b.pinned)-Number(a.pinned))});
      }
      if (url === '/v1/projects/b/pin' && req.method === 'PUT') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const {pinned} = JSON.parse(body);
        pins = {pinRevision:pins.pinRevision+1,pinnedProjectIds:pinned?['b']:[]};
        pinnedAt = Date.now();
        broadcast({kind:'cf_projects_changed',...pins});
        return ok(pins);
      }
      if (url.endsWith('/messages')) return ok({messages,total:messages.length,hasMore:false});
      if (url.endsWith('/'+sessionId)) return ok({...title,sessionId});
      if (url.endsWith('/me')) return ok({keyId});
      if (url.endsWith('/providers')) return ok({providers:[{id:'claude',label:'Claude',ready:true}]});
      return ok({sessions:[],interjections:[],scheduled:[],skills:[],models:{OPTIONS:[]}});
    });
    const sockets = new WebSocketServer({server});
    const broadcast = frame => { for (const ws of sockets.clients) ws.send(JSON.stringify(frame)); };
    sockets.on('connection', (ws,req) => {
      assert(req.headers['sec-websocket-protocol'].includes('key.'+secret));
      ws.send(JSON.stringify({kind:'cf_hello',keyId,streamResume:true}));
      ws.on('message', raw => {
        const req = JSON.parse(raw);
        if (req.type==='chat.subscribe') ws.send(JSON.stringify({kind:'chat_subscribed',sessionId,isProcessing:false}));
      });
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin = 'https://127.0.0.1:'+server.address().port;
    const ticket = 'cf2.'+Buffer.from(JSON.stringify({u:origin,k:secret})).toString('base64url');
    const open = async i => {
      const win = new BrowserWindow({show:false,width:i?390:1130,height:800,webPreferences:{
        partition:'test'+i,sandbox:true,contextIsolation:true,backgroundThrottling:false}});
      const wc = win.webContents;
      wc.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},
        (d,done)=>done({cancel:![origin,origin.replace('https:','wss:')].includes(new URL(d.url).origin)}));
      wc.session.setCertificateVerifyProc((req,cb)=>cb(req.hostname==='127.0.0.1'?0:-2));
      await win.loadURL('about:blank');
      wc.debugger.attach();
      await wc.debugger.sendCommand('Page.enable');
      await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument',{source:
        "localStorage.setItem('smartrouter.setupDone','1');localStorage.setItem('smartrouter.secure.key',"+
        JSON.stringify(JSON.stringify({ticket})) + ");"});
      const run = code => wc.executeJavaScript(code);
      const click = selector => run('document.querySelector('+JSON.stringify(selector)+').click()');
      const until = async code => {
        for (let i=0;i<160;i++) {
          if (await run(code)) return;
          await sleep(40);
        }
        throw Error('timeout '+code+' '+await run('document.body.innerText.slice(-250)'));
      };
      await win.loadURL(origin);
      await until("!!document.querySelector('.mobile-bar button')");
      await click('.mobile-bar button');
      await until("!!document.querySelector('.session-row')");
      return {win,run,click,until};
    };
    const a = await open(0), b = await open(1);
    assert.equal(await a.run('document.title'),'SmartRouter');
    assert.ok(await a.run(`(async()=>{const icon=new Image();icon.src=document.querySelector('link[rel=icon]').href;
      await icon.decode();return icon.naturalWidth>=32})()`));
    await a.click('.session-row');
    await a.until("document.title==='实验室 · 新对话' && document.body.innerText.includes('历史正文')");
    await a.run(`(()=>{const t=document.querySelector('.composer textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'草稿保留');
      t.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    const runId = 'stream-1';
    const delta = (seq,content) => broadcast({kind:'stream_delta',sessionId,runId,seq,content});
    delta(1,'首段正文');
    await a.until("document.body.innerText.includes('首段正文')");
    console.log('PASS browser favicon, initial tab title and first streamed chunk before completion');
    await a.click('.mobile-bar button');
    await a.until("!!document.querySelector('.session-row')");
    const before = lists;
    const pin = async label => {
      await b.click('[aria-label="项目菜单 · 第二项"]');
      const item = `[...document.querySelectorAll('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item')].find(el=>el.innerText.trim()===${JSON.stringify(label)})`;
      await b.until('!!'+item);
      await b.run(item+'.click()');
    };
    await pin('置顶项目');
    const first = "document.querySelector('.project-row .row-text')?.innerText";
    for (const tab of [a,b]) await tab.until(first+"==='第二项' && !!document.querySelector('.project-pin')");
    const elapsed = Date.now() - pinnedAt;
    assert(elapsed < 1000, 'pin took '+elapsed+'ms on loopback');
    console.log('PASS two windows synchronized pin in',elapsed,'ms');
    delta(1,'首段正文'); // replay of an already received frame
    delta(2,'接着输出');
    await a.until("document.body.innerText.includes('首段正文接着输出')");
    await sleep(550);
    assert.equal(await a.run("document.body.innerText.split('首段正文').length"),2,'replayed text should appear once');
    assert.equal(lists,before,'pin should not reload projects');
    assert.equal(await a.run("document.querySelector('.composer textarea').value"),'草稿保留');
    await pin('取消置顶');
    for (const tab of [a,b]) await tab.until(first+"==='实验室' && !document.querySelector('.project-pin')");
    broadcast({kind:'cf_projects_changed',pinRevision:1,pinnedProjectIds:['b']});
    await sleep(100);
    assert.equal(await a.run(first),'实验室');
    const answer = {id:'last',kind:'text',role:'assistant',content:'首段正文接着输出'};
    messages.push(answer);
    broadcast({...answer,sessionId,runId,seq:3});
    broadcast({kind:'complete',sessionId,runId,seq:4});
    title.summary = '自动生成标题';
    broadcast({kind:'cf_projects_changed'});
    await a.until("document.title==='实验室 · 自动生成标题'");
    await a.until("document.body.innerText.split('首段正文接着输出').length===2");
    assert.equal(await a.run(first),'实验室');
    projects[0].displayName = '新项目名';
    title.summary = '手动改名';
    broadcast({kind:'cf_projects_changed'});
    await a.until("document.title==='新项目名 · 手动改名'");
    assert.equal(await a.run("document.body.innerText.split('首段正文接着输出').length"),2);
    projects[0].sessions = [];
    title.summary = '较早的对话';
    broadcast({kind:'cf_projects_changed'});
    await a.until("document.title==='新项目名 · 较早的对话'");
    broadcast({kind:'cf_projects_changed',removedSession:sessionId});
    await a.until("document.title==='SmartRouter'");
    console.log('PASS continued output, draft, unpin, single final answer, renames, paged session and removal');
    a.win.destroy(); b.win.destroy();
    sockets.close(); server.close();
  }
}

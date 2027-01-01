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
    let lists = 0, pinnedAt, details = 0;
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
      if (url === '/v1/projects/b/order') {
        let body = '';
        for await (const chunk of req) body += chunk;
        assert.deepEqual(JSON.parse(body),{anchorId:'a',after:false,revision:pins.pinRevision});
        pins = {pinRevision:pins.pinRevision+1,pinnedProjectIds:[],orderedProjectIds:['b','a']};
        broadcast({kind:'cf_projects_changed',...pins});
        return ok(pins);
      }
      if (url === '/v1/projects') {
        lists++;
        return ok({projects:projects.map(p=>({...p,sortable:true,path:'/'+p.projectId,pinRevision:pins.pinRevision,
          pinned:pins.pinnedProjectIds.includes(p.projectId)})).sort((a,b)=>Number(b.pinned)-Number(a.pinned) || (pins.orderedProjectIds ? pins.orderedProjectIds.indexOf(a.projectId) - pins.orderedProjectIds.indexOf(b.projectId) : 0))});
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
      if (url.endsWith('/messages') && req.url.includes('view=turns')) {
        return ok({turnOffset:1002,total:1002,hasMore:false,messages:[
          {role:'user',kind:'text',id:'firstQ',content:'千条测试提问'},
          {id:'process-1',kind:'process',count:1000,processId:'t1'},
          {role:'assistant',kind:'text',id:'finalA',content:'千条测试结果'}]});
      }
      if (url.endsWith('/messages') && req.url.includes('process=t1')) {
        details++;
        return ok({processId:'t1',total:1,hasMore:false,messages:[
          {role:'assistant',kind:'text',id:'p1',content:'按需过程正文'}]});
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
      await until("!!document.querySelector('.project-row')");
      assert.equal(await run("document.querySelectorAll('.session-row').length"),0);
      if (projects.length===100) {
        assert.equal(await run("document.querySelectorAll('.project-row[aria-expanded=false]').length"),100);
        await click('[data-project-id="p99"] .project-row');
      } else await click('.project-row');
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
    await b.click('[aria-label="全部折叠"]');
    await b.until("!document.querySelector('.session-row')");
    await b.until("Array.from(document.querySelectorAll('.project-grip')).every(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+6,r.y+5))})");
    const point = await b.run("Array.from(document.querySelectorAll('.project-grip'),el=>{let r=el.getBoundingClientRect();return {x:Math.round(r.x+6),y:Math.round(r.y+5)}})");
    const send = (type,at,buttons) => b.win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,...point[at],buttons,button:'left',clickCount:1});
    await send('mousePressed',1,1);
    await send('mouseMoved',0,1);
    await send('mouseReleased',0,0);
    for (const tab of [a,b]) await tab.until(first+"==='第二项'");
    assert.equal(await a.run("document.querySelector('.session-row.active .row-text').innerText"),'新对话');
    broadcast({kind:'permission_request',sessionId,requestId:'p1',toolName:'Bash',input:{command:'echo test'}});
    await a.until("document.querySelector('.session-inbox')?.innerText.includes('待确认')");
    await a.click('.session-inbox div button');
    await a.until("document.querySelector('.sidebar').hidden");
    await a.click('.mobile-bar button');
    await a.until("!!document.querySelector('.session-row.active')");
    broadcast({kind:'permission_resolved',sessionId,requestId:'p1'});
    await a.until("!document.querySelector('.session-inbox')");
    console.log('PASS default collapse, drag sync, pending jump, locate and resolve');
    const answer = {id:'last',kind:'text',role:'assistant',content:'首段正文接着输出'};
    messages.push(answer);
    broadcast({...answer,sessionId,runId,seq:3});
    broadcast({kind:'complete',sessionId,runId,seq:4});
    title.summary = '自动生成标题';
    broadcast({kind:'cf_projects_changed'});
    await a.until("document.title==='实验室 · 自动生成标题'");
    await a.until("document.body.innerText.split('首段正文接着输出').length===2");
    assert.equal(await a.run(first),'第二项');
    await a.until("document.querySelector('.session-inbox')?.innerText.includes('待阅读')");
    await a.click('.sidebar-head [aria-label="收起侧栏"]');
    broadcast({kind:'cf_tasks',sessionId,tasks:[{id:'task-test',source:'cloud',description:'测试后台任务',started:Date.now(),status:'completed',follow:'answered'}]});
    await a.until("document.querySelector('.task-results')?.innerText.includes('已回复')");
    await a.click('[aria-label="专注模式"]');
    await a.until("document.body.innerText.includes('千条测试提问') && document.body.innerText.includes('千条测试结果')");
    assert.equal(details,0);
    await a.click('.tool-group summary');
    await a.until("document.body.innerText.includes('按需过程正文')");
    await a.click('.tool-group summary');
    await a.until("!document.body.innerText.includes('按需过程正文')");
    await a.click('.tool-group summary');
    await a.until("document.body.innerText.includes('按需过程正文')");
    assert.equal(details,1);
    await a.click('[aria-label="专注模式"]');
    await a.until("document.body.innerText.includes('首段正文接着输出')");
    console.log('PASS focused history, lazy expansion, cache and restore');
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
    // A fresh mobile profile with the target at the bottom of a long project list.
    pins = {pinRevision:0,pinnedProjectIds:[]};
    projects.splice(0,projects.length,...Array.from({length:100},(_,i)=>({
      projectId:'p'+i,projectOrder:100-i,displayName:'项目'+i,sessions:[i===99?title:{...title,id:'demo'+i}]
    })));
    const many = await open(2);
    await many.click('.session-row');
    await many.until("document.title==='项目99 · 较早的对话'");
    projects[99].sessions = [];
    title.summary = '已移到下一页';
    broadcast({kind:'cf_projects_changed'});
    await many.until("document.title==='项目99 · 已移到下一页'");
    await many.run("document.querySelector('.sidebar-body').scrollTop=0");
    await many.click('.mobile-bar button');
    await many.until(`(()=>{
      const body=document.querySelector('.sidebar-body'), active=body.querySelector('.session-row.active');
      if(!active || !active.innerText.includes('已移到下一页')) return false;
      const row=active.getBoundingClientRect(), box=body.getBoundingClientRect();
      return body.scrollTop>0 && row.top>=box.top && row.bottom<=box.bottom+1;
    })()`);
    assert.equal(await many.run("document.querySelectorAll('.session-row.active').length"),1);
    a.win.destroy(); b.win.destroy(); many.win.destroy();
    console.log('PASS 100 collapsed projects, reopening mobile drawer scrolls to the current deep session');
    sockets.close(); server.close();
  }
}

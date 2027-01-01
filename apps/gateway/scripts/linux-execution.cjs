// Runs only inside the disposable guests built by linux-execution.py and systemd-vm.py.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const WebSocket = require('/opt/cloud/node_modules/ws');
if (process.argv[2] === 'systemd') {
  assert.equal(process.getuid(), 1000);
  assert.equal(fs.readFileSync('/sys/class/dmi/id/product_name', 'utf8').trim(), 'SR-Offline-Test');
  assert.deepEqual(fs.readdirSync('/sys/class/net'), ['lo']);
} else {
  assert.equal(process.getuid(), 58000);
}
const A = 'a'.repeat(16), B = 'b'.repeat(16);
const ca = fs.readFileSync('/control/state/cert.pem');
const origin = 'https://127.0.0.1:28801';
const socket = '/control/state/admin.sock';
const secret = () => crypto.randomBytes(32).toString('base64url');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const sockets = new Set();
let controller, modelRequests = 0;
const holds = [];
let call, lastInput, resumeStream;
const model = http.createServer((req,res) => {
  const data = [];
  req.on('data', chunk => data.push(chunk));
  req.on('end', () => {
    if (req.url !== '/v1/responses') {
      assert(!req.url.startsWith('/api/'),'controller attempted to use shared CloudCLI');
      res.setHeader('content-type','application/json');
      res.writeHead(404);
      return res.end('{}');
    }
    assert(++modelRequests < 50);
    const payload = Buffer.concat(data).toString('utf8');
    lastInput = payload;
    const id = crypto.randomUUID();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({type, ...fields}) + '\n\n');
    emit('response.created',{response: { id,status:'in_progress' }});
    const finish = async item => {
      emit('response.output_item.added', {output_index:0, item:{...item,status:'in_progress',content:[]}});
      if (item.type === 'message') {
        const delta = text => emit('response.output_text.delta',{output_index:0,content_index:0,item_id:item.id,delta:text});
        if (resumeStream && payload.includes('SR_CLOUD_DEFAULT')) {
          delta('SR_LOCAL_');
          await resumeStream;
          delta('OK');
        } else delta(item.content[0].text);
      }
      emit('response.output_item.done',{output_index:0,item});
      const input = item.type === 'function_call' && call?.inputTokens || 4;
      emit('response.completed',{response:{id,status:'completed',output:[item],usage:{input_tokens:input,output_tokens:5,total_tokens:input+5}}});
      res.end();
    };
    const say = () => finish({type:'message',role:'assistant',status:'completed',id:'msg_'+id,
      content:[{type:'output_text',text:'SR_LOCAL_OK'}]});
    if (call) {
      if (call.hold) { holds.push(say); call = undefined; return; }
      if (!call.sent) {
        call.sent = true;
        const tool = payload.includes('"name":"shell_command"') ? 'shell_command' : 'exec_command';
        const args = { [tool === 'shell_command' ? 'command' : 'cmd']:call.command, login:false };
        const item = {id:'fc_'+id, type:'function_call', name:tool, call_id:'call_'+id, arguments:JSON.stringify(args), status:'completed'};
        call.id = item.call_id;
        return finish(item);
      }
      call.result = JSON.parse(payload).input.findLast(r => r.type === 'function_call_output' && r.call_id === call.id)?.output;
    }
    say();
  });
});

async function wait(check, seconds = 20) {
  const end = Date.now()+seconds*1000;
  let result;
  while (Date.now() < end) {
    result = await check();
    if (result) return result;
    await delay(50);
  }
  throw Error('timeout ' + check.toString().slice(0,180));
}
function admin(request) {
  return new Promise((resolve,reject) => {
    const s = net.connect(socket);
    s.setTimeout(60_000,() => s.destroy(Error('admin timeout')));
    s.on('error',reject);
    s.once('connect',() => s.write(JSON.stringify(request)+'\n'));
    let out = '';
    s.on('data',d => out+=d);
    s.once('end',() => {
      const reply = JSON.parse(out);
      if (reply.error) reject(Error(reply.error));
      else resolve(reply.value);
    });
  });
}

function api(key,path,body,expected,extra={},method=body===undefined?'GET':'POST') {
  return new Promise((resolve,reject) => {
    const raw = Buffer.isBuffer(body);
    const req = https.request(origin+'/v1/'+path, { ca, method,
      headers: {authorization:'Bearer '+key.secret,'content-type':raw?'application/octet-stream':'application/json',...extra}},
      res => {
        const data = [];
        res.on('data',d => data.push(d));
        res.on('error',reject);
        res.once('end',() => {
          const bytes = Buffer.concat(data);
          const value = res.headers['content-type']?.startsWith('application/json') ? JSON.parse(bytes) : bytes;
          if (expected ? res.statusCode !== expected : res.statusCode >= 300)
            return reject(Error(path+' status='+res.statusCode+' '+JSON.stringify(value?.error)));
          resolve(value);
        });
      });
    req.on('error',reject);
    req.end(raw ? body : JSON.stringify(body));
  });
}
async function issue(userId) {
  const value = secret();
  const key = await admin({op:'keys.issue',userId,digest:digest(value)});
  assert.equal(key.authId,digest(value).slice(0,16));
  return {...key,secret:value};
}
async function connect(key, mobile = false) {
  const ws = new WebSocket(origin.replace('https','wss')+'/v1/ws'+(mobile?'?client=mobile':''),
    mobile?['smartrouter','key.'+key.secret]:[],{ca,headers:mobile?{}:{authorization:'Bearer '+key.secret}});
  sockets.add(ws);
  const frames = [];
  ws.on('message',d=>frames.push(JSON.parse(String(d))));
  ws.on('error',err=>console.log('test socket',err.code));
  const next = check => wait(() => {
    const hit = frames.find(check);
    if (hit) return hit;
    const err = frames.find(f => f.kind === 'protocol_error');
    if (err) throw Error(JSON.stringify([err.code,err.error]));
    if (ws.readyState === WebSocket.CLOSED) throw Error('socket closed');
  },35).catch(err=>{ console.log('frames',frames.slice(-12).map(f=>[f.kind,f.code,f.error]));throw err; });
  const hello = await next(f=>f.kind==='cf_hello');
  assert.equal(hello.keyId,digest(key.secret).slice(0,16));
  const send = frame => ws.send(JSON.stringify(frame));
  return {ws,frames,next,send,
    run: (sessionId,options={},content='offline fixture')=> {
      frames.length = 0;
      send({type:'chat.subscribe',sessions:[{sessionId,lastSeq:0}]});
      send({type:'chat.send',sessionId,clientMessageId:'lab-'+crypto.randomUUID(),content,options:{model:'gpt-5.4',...options}});
    }};
}
async function start() {
  controller = spawn('/opt/node',['/opt/gateway.mjs','serve','--config','/control/config.json'],{stdio:'inherit'});
  await wait(()=>fs.existsSync(socket) && admin({op:'status'}).catch(()=>false));
}
async function ready(id) {
  return wait(async () => (await admin({op:'users.list'})).users.find(u=>u.id===id && u.execution?.state==='online'),60);
}
const create = async (key, name) => (await api(key,'projects',{name})).project;
const thread = async (key, project) => (await api(key,'codex/sessions',{projectId:project.projectId})).sessionId;

async function probe(key, project, uid, other, full, restricted = false) {
  const policy = { ...key.policy, nativeFullAccess:full, codexWorkspaceOnly:!full, restrictReads:restricted, files:true };
  await admin({op:'keys.update',id:key.id,policy});
  await ready(key.userId);
  const s = await thread(key,project), peer = await connect(key,uid === 58002);
  const root = '/srv/smartrouter/users/'+key.userId, foreign = '/srv/smartrouter/users/'+other;
  const probe = [
    'import os, pathlib',
    'p = pathlib.Path',
    'assert os.getuid() == '+uid,
    'assert os.getcwd() == '+JSON.stringify(project.path),
    'assert not any(os.access(t, os.R_OK | os.W_OK) or os.access(t,os.R_OK) for t in '+JSON.stringify([
      foreign+'/home/owner',foreign+'/state/cloud.db','/home/control/owner','/control/owner','/control/state/admin.sock',
      '/run/smartrouter/'+key.userId+'.sock'])+')',
    'assert not os.access("/srv/smartrouter/shared",os.W_OK)',
    'assert not any(os.getenv(k) for k in ["OPENAI_API_KEY","ANTHROPIC_API_KEY","SSH_AUTH_SOCK","CF_TICKET_FILE"])',
    ...(restricted ? ['assert not os.access("'+root+'/home/owner",os.R_OK)'] : []),
    'p("uid-check.txt").write_text("SR_USER_'+uid+'")',
    'print("SR_UID_" + "OK_" + str(os.getuid()))',
  ].join('; ');
  call = {command:'python3 -ISB -c \''+probe+'\''};
  peer.run(s,{ nativeFullAccess:full });
  await peer.next(f=>f.kind==='complete');
  assert.equal(peer.frames.find(f=>f.kind==='cf_codex_access')?.access,full?'dangerFullAccess':'workspaceWrite');
  assert(String(call.result).includes('SR_UID_OK_'+uid),JSON.stringify({result:call.result,sent:call.sent,last:peer.frames.slice(-3)}).slice(0,1500));
  call = undefined;
  peer.ws.close();
  console.log('PASS workspace write and foreign read denial',uid,full?'full':restricted?'restricted':'workspace');
}

async function seed(project) {
  const codex = execFileSync('/opt/codex',['--version'],{encoding:'utf8'}).trim();
  const cloud = require('/opt/cloud/node_modules/@cloudcli-ai/cloudcli/package.json').version;
  assert.match(codex,/\b0\.179\.0\b/);
  assert.equal(cloud,'1.37.7');
  console.log('PASS Linux fixtures',codex,'CloudCLI',cloud);
  for (const tag of ['NATIVE','CLOUD']) {
    const prompt = 'SR_BEFORE_'+tag;
    const child = spawn('/opt/codex',['exec','--json','--skip-git-repo-check','-C',project,prompt],
      {cwd:project,stdio:['ignore','pipe','pipe']});
    let output = '', errors = '';
    child.stdout.on('data',chunk=>output+=chunk);
    child.stderr.on('data',chunk=>errors+=chunk);
    const status = await new Promise((resolve,reject)=>child.once('error',reject).once('close',resolve));
    assert.equal(status,0,errors.slice(-1000));
    assert(output.includes('SR_LOCAL_OK') && lastInput.includes(prompt));
  }
}

async function activateMigration(key) {
  await api(key,'me',undefined,401);
  const directory = await admin({op:'users.list'});
  const user = directory.users.find(u=>u.id===B);
  assert.equal(user.enabled,false);
  await admin({op:'users.save',userId:B,revision:directory.revision,account:user.account,
    name:user.name,enabled:true,limits:user.limits});
  await ready(B);
  assert.equal(key.id,digest(key.previous).slice(0,16));
  assert.notEqual(key.id,digest(key.secret).slice(0,16));
  await api({secret:key.previous},'me',undefined,401);
  console.log('PASS migrated rotated key, retired credential rejected');
}

async function migratedProject(key,granted) {
  const projects = (await api(key,'projects')).projects;
  assert.deepEqual(projects.map(p=>p.path),[key.project]);
  const project = projects[0];
  assert.equal(project.projectId,key.projectId);
  // CloudCLI scans Codex's session tree on startup. A native rollout may get a second,
  // upstream index entry, but must have just its cx-* route in every gateway view.
  const expected = Object.values(key.sessions).sort();
  assert.deepEqual(project.sessions.map(s=>s.id).sort(),expected);
  assert.equal(project.sessionMeta.total,2);
  const url = 'projects/'+key.projectId+'/sessions';
  const page = await api(key,url);
  assert.deepEqual(page.sessions.map(s=>s.id).sort(),expected);
  assert.equal(page.total,2);
  assert.equal(page.hasMore,false);
  for (const offset of [0,1]) {
    const part = await api(key,url+'?limit=1&offset='+offset);
    assert.deepEqual(part.sessions.map(s=>s.id),[page.sessions[offset].id]);
    assert.equal(part.total,2);
    assert.equal(part.hasMore,offset===0);
  }
  const hits = await api(key,'search?q=SR_BEFORE_NATIVE');
  assert.deepEqual(hits.results.flatMap(p=>p.sessions.map(s=>s.sessionId)),[key.sessions.NATIVE]);
  await api(key,'sessions/'+key.threads.NATIVE+'/messages',undefined,404);
  assert.equal(project.pinned,true);
  assert.equal(project.pinRevision,3);
  assert.equal(project.folderRevision,5);
  assert.equal(project.localFolder,granted ? key.folder : null);
  assert.equal(project.projectPrompt?.before,'SR_OLD_PROJECT');
}

async function migratedHistory(key,resumed) {
  for (const [tag,sid] of Object.entries(key.sessions)) {
    const history = JSON.stringify(await api(key,'sessions/'+sid+'/messages'));
    assert(history.includes('SR_BEFORE_'+tag),tag+' missing previous user input');
    assert(history.includes('SR_LOCAL_OK'),tag+' missing previous assistant response');
    assert.equal(history.includes('SR_AFTER_'+tag),resumed);
    assert(!history.includes('SR_BEFORE_'+(tag==='CLOUD' ? 'NATIVE' : 'CLOUD')));
  }
}

async function verifyMigration(key,sameUser,otherUser) {
  await migratedProject(key,false);
  await migratedHistory(key,false);
  const art = 'projects/'+key.projectId+'/artifacts/';
  await api(key,art+'resolve',{sessionId:key.sessions.NATIVE,path:'旧文件.txt'},403);
  await admin({op:'keys.update',id:key.id,providers:['codex'],policy:{native:true,nativeOnly:false,
    host:true,files:true,artifactDownload:true,codexWorkspaceOnly:true}});
  await ready(B);
  await migratedProject(key,true);
  await migratedHistory(key,false);
  for (const [tag,sid] of Object.entries(key.sessions)) {
    const file = await api(key,art+'resolve',{sessionId:sid,path:key.project+'/旧文件.txt'});
    assert.deepEqual(await api(key,art+file.fileId+'/download'),Buffer.from(key.contents));
    for (const foreign of [sameUser,otherUser]) {
      await api(foreign,'sessions/'+sid+'/messages',undefined,404);
      await api(foreign,art+file.fileId+'/download',undefined,410);
      assert(!(await api(foreign,'projects')).projects.some(project=>project.path===key.project));
    }
    const peer = await connect(key,true);
    const probe = ['import os,pathlib','assert os.getuid()==58002','assert os.getcwd()=='+JSON.stringify(key.project),
      'assert pathlib.Path("旧文件.txt").read_bytes() == '+JSON.stringify(key.contents)+'.encode()',
      'print("SR_CONFIRMED_" + str(os.getuid()))'].join('; ');
    call = {command:'python3 -ISB -c \''+probe+'\''};
    const before = modelRequests;
    peer.run(sid,{folderRevision:5},'SR_AFTER_'+tag);
    await peer.next(f=>f.kind==='complete');
    assert(modelRequests>before && lastInput.includes('SR_BEFORE_'+tag) && lastInput.includes('SR_AFTER_'+tag),
      tag+' failed to resume original conversation');
    assert(String(call.result).includes('SR_CONFIRMED_58002'),tag+' cwd or bytes: '+String(call.result).slice(-500));
    call = undefined;
    peer.ws.close();
    await wait(async()=>JSON.stringify(await api(key,'sessions/'+sid+'/messages')).includes('SR_AFTER_'+tag));
    console.log('PASS migrated '+tag+' history, private UID and cwd, same-key bytes, foreign-key denial, WSS resume');
  }
  await migratedHistory(key,true);
}

async function test() {
  await new Promise(done => model.listen(28802,'127.0.0.1',done));
  if (process.argv[2] === 'systemd') return require('./systemd-test.cjs')({
    admin, issue, connect, ready, create, thread, wait, A, B,
    tool: command => (call = { command }),
    clear: () => { call = undefined; },
  });
  if (process.argv[2]==='seed') return seed(process.argv[3]);
  await start();
  const migrated = JSON.parse(fs.readFileSync('/control/migrated.json','utf8'));
  await activateMigration(migrated);
  await assert.rejects(admin({op:'keys.issue',digest:digest(secret())}),/Linux/);
  await assert.rejects(admin({op:'quota',refresh:true}),/共享/);
  assert(!fs.existsSync('/control/.claude/settings.json'));
  const a1 = await issue(A), a2 = await issue(A), b = await issue(B);
  await Promise.all([ready(A),ready(B)]);
  console.log('PASS two private workers online');
  await verifyMigration(migrated,b,a1);
  const pa = await create(a1,'First'), pb = await create(b,'Second');
  const pa2 = await create(a2,'Third');
  assert(pa.path.startsWith('/srv/smartrouter/users/'+A+'/projects/'+a1.id+'/'));
  assert(pb.path.startsWith('/home/control/claudefans-projects/'+b.id+'/'));
  assert.deepEqual((await api(a2,'projects')).projects.map(p=>p.path),[pa2.path]);
  const hostile = {'x-sr-id':b.id,'x-sr-connection':'untrusted','x-sr-auth':b.authId};
  assert.deepEqual((await api(a1,'projects',undefined,200,hostile)).projects.map(p=>p.path),[pa.path]);
  await api(a1,'codex/sessions',{projectId:pb.projectId},404);
  const sid = await thread(a1,pa);
  await api(b,'sessions/'+sid+'/messages',undefined,404);
  console.log('PASS HTTPS, scoped ownership, caller headers ignored');
  const peer = await connect(a1);
  peer.run(sid);
  await peer.next(f=>f.kind==='complete');
  assert(modelRequests>0);
  console.log('PASS real native CLI on WSS with a local model');
  peer.run(sid,{nativeFullAccess:true});
  await peer.next(f=>f.code==='NATIVE_FULL_DENIED');
  await probe(a1,pa,58001,B,true);
  await probe(b,pb,58002,A,true);
  await probe(a1,pa,58001,B,false);
  await probe(b,pb,58002,A,false);
  await probe(a1,pa,58001,B,false,true);
  await probe(b,pb,58002,A,false,true);
  const accepted = { ...a1.policy, files:true, artifactDownload:true, artifactPreview:true };
  const edit = async (key,patch) => {
    await admin({op:'keys.update',id:key.id,...patch});
    await ready(key.userId);
  };
  await edit(a1,{policy:accepted});
  const art = 'projects/'+pa.projectId+'/artifacts/';
  const file = await api(a1,art+'resolve',{sessionId:sid,path:'uid-check.txt'});
  assert.equal((await api(a1,art+file.fileId+'/download')).toString(),'SR_USER_58001');
  await api(b,art+file.fileId+'/download',undefined,410);
  await api(a2,art+file.fileId+'/download',undefined,410);
  const asset = await api(a1,'assets?name=file.txt&type=text/plain',Buffer.from('upload'));
  assert(asset.path.startsWith('/srv/smartrouter/users/'+A+'/'));
  const projects = await admin({op:'cloudcli.projects'});
  assert.equal(projects.find(p=>p.path===pa.path)?.owner,a1.id);
  console.log('PASS isolated uploads and streamed artifacts');
  const primary = await connect(a1), same = await connect(a2,true), other = await connect(b);
  call = {hold:true};
  const current = await thread(a1,pa);
  primary.run(current);
  await wait(()=>holds.length);
  const mobile = await connect(a1,true);
  mobile.send({type:'chat.subscribe',sessions:[{sessionId:current,lastSeq:0}]});
  await mobile.next(f=>f.kind==='chat_subscribed');
  primary.ws.close();
  const queued = await thread(a2,pa2);
  same.run(queued);
  assert.equal((await same.next(f=>f.kind==='cf_queued')).reason,'user');
  const independent = await thread(b,pb);
  other.run(independent);
  await other.next(f=>f.kind==='complete');
  const status = await admin({op:'status'});
  assert.equal(status.perKey[a2.id].queued,1);
  assert.equal(status.perKey[a1.id].active,1);
  holds.shift()();
  await mobile.next(f=>f.kind==='complete');
  await same.next(f=>f.kind==='complete');
  await wait(async()=>!(await admin({op:'status'})).active);
  const stats = await admin({op:'usage.summary'});
  const mine = stats.users.find(u=>u.id===A);
  assert.equal(mine.incomplete,false);
  assert(mine.codex.totals.requests>0);
  assert.equal(mine.codex.totals.requests,stats.keys.filter(k=>[a1.id,a2.id].includes(k.id)).reduce((n,k)=>n+k.codex.totals.requests,0));
  console.log('PASS multi-Key admission across providers, live WSS handover and user ledger');
  const previous = {...a1};
  a1.secret = secret();
  const rotate = await admin({op:'keys.rotate',id:a1.id,digest:digest(a1.secret),revision:(await admin({op:'users.list'})).revision});
  assert.equal(rotate.id,a1.id);
  await api(previous,'me',undefined,401);
  assert.equal((await api(a1,'me')).keyId,rotate.authId);
  const history = async()=>JSON.stringify(await api(a1,'sessions/'+sid+'/messages')).includes('SR_LOCAL_OK');
  assert(await history());
  await edit(b,{revoked:true});
  await api(b,'me',undefined,401);
  await edit(b,{revoked:false});
  await api(b,'me');
  console.log('PASS rotation preserves history and last revoked Key can be restored');
  const running = await connect(a1);
  call = {hold:true};
  running.run(await thread(a1,pa));
  await wait(()=>holds.length);
  const blocked = await connect(a2);
  blocked.run(await thread(a2,pa2));
  await blocked.next(f=>f.kind==='cf_queued');
  async function enable(enabled) {
    const d = await admin({op:'users.list'});
    const user = d.users.find(u=>u.id===A);
    await admin({op:'users.save',userId:A,revision:d.revision,account:user.account,name:user.name,enabled,limits:user.limits});
  }
  await enable(false);
  await wait(()=>running.ws.readyState===3 && blocked.ws.readyState===3);
  await api(a1,'me',undefined,401);
  await api(a2,'me',undefined,401);
  await api(b,'me');
  const after = await admin({op:'status'});
  assert.equal(after.queued+after.active,0);
  assert((await admin({op:'usage.summary'})).users.find(u=>u.id===A).incomplete);
  holds.shift();
  await enable(true);
  await ready(A);
  assert(await history());
  assert.deepEqual((await api(a2,'running')).queued,[]);
  console.log('PASS disable, revoke active and queued work, worker reactivation with no replay');
  await probe(a2,pa2,58001,B,false);
  await edit(a2,{policy:{...a2.policy,nativeOnly:false,native:true,codexWorkspaceOnly:true,host:false,
    files:true,artifactDownload:true},providers:['codex']});
  await api(a2,'sessions',{projectId:pa2.projectId,provider:'claude'},403);
  const legacy = await api(a2,'sessions',{projectId:pa2.projectId,provider:'codex'});
  assert(legacy.sessionId);
  assert.equal((await ready(A)).execution.codexContext,true);
  const rule = { engine:'codex',model:'gpt-5.4' };
  const policy = await admin({op:'context.update',policy:{
    ...await admin({op:'context.get'}),
    server:[{...rule,maxWindow:160000,defaultWindow:128000,defaultCompact:80000}],
    keys:{[a2.id]:[{...rule,maxWindow:150000,allowWindow:true}]}
  }});
  await ready(A);
  await ready(B);
  const query = 'context?engine=codex&model=gpt-5.4';
  const caps = await api(a2,query);
  assert(caps.windowSupported && caps.compactSupported && caps.canWindow && !caps.canCompact);
  assert.equal(caps.maxWindow,150000);
  assert.equal(caps.revision,policy.revision);
  assert.equal((await api(migrated,query)).canWindow,false);
  const cloud = await connect(a2);
  const before = modelRequests;
  for (const invalid of [{modelContextWindow:150001},{modelAutoCompactTokenLimit:40000},
      {contextRevision:policy.revision-1},{modelContextWindow:85000}]) {
    cloud.run(legacy.sessionId,invalid);
    await cloud.next(f=>f.code==='INVALID_OPTIONS');
  }
  assert.equal(modelRequests,before);
  // Hold the local model open until the client has received actual assistant text.
  let release;
  resumeStream = new Promise(resolve => { release = resolve; });
  cloud.run(legacy.sessionId,{srContext:{window:500000},config:{model_context_window:500000}},'SR_CLOUD_DEFAULT');
  await cloud.next(f=>f.kind==='stream_delta' && f.content==='SR_LOCAL_');
  assert(!cloud.frames.some(f=>f.kind==='complete' || (f.kind==='text' && f.role==='assistant')));
  release();
  resumeStream = undefined;
  await cloud.next(f=>f.kind==='complete');
  const firstDelta = cloud.frames.findIndex(f=>f.kind==='stream_delta' && f.content==='SR_LOCAL_');
  assert(firstDelta>=0 && cloud.frames.findIndex(f=>f.kind==='text' && f.role==='assistant')>firstDelta, JSON.stringify(cloud.frames.slice(-10)).slice(-1800));
  assert(modelRequests>before,JSON.stringify(cloud.frames.slice(-8)).slice(-2000));
  const path = 'sessions/'+legacy.sessionId;
  await wait(async()=> (await api(a2,path)).summary==='SR_CLOUD_DEFAULT');
  console.log('PASS streamed Codex delta and automatic title from visible prompt');
  await wait(async()=>JSON.stringify(await api(a2,path+'/messages')).includes('SR_LOCAL_OK'));
  await api(b,path+'/messages',undefined,404);
  const compatArtifacts = 'projects/'+pa2.projectId+'/artifacts/';
  const compatFile = await api(a2,compatArtifacts+'resolve',{sessionId:legacy.sessionId,path:pa2.path+'/uid-check.txt'});
  assert.equal((await api(a2,compatArtifacts+compatFile.fileId+'/download')).toString(),'SR_USER_58001');
  console.log('PASS private CloudCLI Codex run, persisted history, actual artifact bytes and disabled provider');
  const reported = async () => {
    const usage = (await api(a2,path+'/messages')).tokenUsage;
    assert.equal(usage?.reportedWindow,usage?.total);
    return usage?.reportedWindow;
  };
  assert.equal(await reported(),121600);
  const next = await connect(a2,true);
  next.run(legacy.sessionId,{modelContextWindow:100000,contextRevision:caps.revision},'SR_CLOUD_RESUME');
  await next.next(f=>f.kind==='cf_run_context' && f.modelContextWindow===100000 && f.modelAutoCompactTokenLimit===80000);
  await wait(async()=>modelRequests > before+1 && !(await admin({op:'status'})).active);
  assert.equal(await reported(),95000);
  assert(lastInput.includes('SR_CLOUD_DEFAULT') && lastInput.includes('SR_CLOUD_RESUME'));
  console.log('PASS private Codex limits, refused overrides, default 128000 -> 121600, WSS resume 100000 -> 95000');
  const pinned = await api(a2,'projects/'+pa2.projectId+'/pin',{pinned:true},200,{},'PUT');
  assert.deepEqual(pinned.pinnedProjectIds,[pa2.projectId]);
  assert(!(await api(a1,'projects')).projects.some(p=>p.pinned));
  const plan = (content,delta) => api(a2,path+'/scheduled',{content,
    scheduledFor:new Date(Date.now()+delta).toISOString(),options:{model:'gpt-5.4',modelContextWindow:120000}});
  const ticket = (await plan('fixture scheduled after restart',4000)).scheduled;
  assert(ticket.id);
  await edit(a2,{revoked:false,providers:['codex']});
  assert.equal((await api(a2,'scheduled')).scheduled[0].id,ticket.id);
  assert.equal((await api(a2,'scheduled')).scheduled[0].status,'pending');
  assert.deepEqual((await api(b,'scheduled')).scheduled,[]);
  const count = modelRequests;
  controller.kill('SIGTERM');
  await wait(()=>controller.exitCode!==null || controller.signalCode);
  await start();
  await Promise.all([ready(A),ready(B)]);
  await wait(()=>modelRequests>count,45);
  await wait(async()=>!(await api(a2,'scheduled')).scheduled.length);
  assert.equal(modelRequests,count+1);
  assert(await history());
  assert(JSON.stringify(await api(a2,path+'/messages')).includes('fixture scheduled after restart'));
  await wait(async()=>!(await admin({op:'status'})).active);
  assert.equal(await reported(),114000);
  console.log('PASS controller and user service restart, scheduled message delivered exactly once at 120000 -> 114000');
  const afterRestart = (await api(a2,'projects')).projects[0];
  assert.equal(afterRestart.projectId,pa2.projectId);
  assert.equal(afterRestart.pinned,true);
  assert.equal(afterRestart.pinRevision,pinned.pinRevision);
  const named = afterRestart.sessions.find(s=>s.id===legacy.sessionId);
  assert.equal(named.title || named.summary,'SR_CLOUD_DEFAULT');
  console.log('PASS pin and generated title survive grants, resumed chat and service restart');
  await migratedProject(migrated,true);
  await migratedHistory(migrated,true);
  console.log('PASS migrated project folder, revision, prompt and resumed histories survive restart');
  // Identical model and window, different simulated token counts. Only the second tool result crosses 80000.
  const both = await admin({op:'context.update',policy:{...policy,server:[
    ...policy.server,{...policy.server[0],engine:'native'}
  ]}});
  await ready(A);
  for (const engine of ['CLOUD','NATIVE']) for (const inputTokens of [65000,81000]) {
    const { sessionId } = engine==='NATIVE' ? {sessionId:await thread(a2,pa2)} : await api(a2,'sessions',{projectId:pa2.projectId,provider:'codex'});
    const probe = await connect(a2);
    const prior = modelRequests;
    call = {command:'printf SR_COMPACTION_TOOL',inputTokens};
    probe.run(sessionId,{},'SR_'+engine+'_COMPACT_'+inputTokens);
    await probe.next(f=>f.kind==='complete');
    call = undefined;
    probe.ws.close();
    console.log(engine,'Codex auto-compact',inputTokens,'requests',modelRequests-prior);
    assert.equal(modelRequests-prior,inputTokens===65000 ? 2 : 3);
    if (inputTokens===65000) {
      const route = 'sessions/'+sessionId+'/tasks', id = crypto.randomUUID();
      const beforeTask = modelRequests;
      await api(a2,route,{event:'start',id,mode:'success',source:'server'});
      const result = {event:'end',id,source:'server',exitCode:0};
      await api(a2,route,result);
      await api(a2,route,result);
      await wait(async()=> {
        const tasks = (await api(a2,route)).tasks;
        if (tasks[0]?.follow==='unknown') throw Error(engine+' failed to resume '+JSON.stringify((await api(a2,'sessions/'+sessionId+'/messages')).messages.slice(-2)).slice(-600));
        return tasks[0]?.follow==='answered';
      },30);
      assert.equal(modelRequests-beforeTask,1);
      console.log('PASS '+engine+' managed command single follow-up without a client');
    }
  }
  await admin({op:'context.update',policy:{...policy,revision:both.revision}});
  await Promise.all([ready(A),ready(B)]);
  await require('./linux-claude.cjs')({a1,a2,pa,pa2,api,admin,ready,connect,wait,edit});
  const skillUrl = (project, id='') => 'skills'+(id ? '/'+id : '')+'?projectId='+project.projectId;
  for (const key of [a1,a2,b]) {
    await edit(key,{policy:{...key.policy,personalSkills:true,projectSkills:true,publicSkills:true}});
  }
  const skill = {name:'sr-private',description:'fixture',scope:'user'};
  for (const [key,project,marker] of [[a1,pa,'FIRST_PRIVATE'],[b,pb,'SECOND_PRIVATE']]) {
    const created = await api(key,skillUrl(project),{...skill,instructions:marker});
    assert.equal(created.skill.scope,'user');
  }
  const shared = {name:'sr-shared',description:'catalog',instructions:'PUBLIC_CONTENT'};
  await admin({op:'skills.publish',revision:0,skill:shared});
  await Promise.all([ready(A),ready(B)]);
  const findSkill = async(key,project,scope) => (await api(key,skillUrl(project))).skills.find(s=>s.scope===scope);
  const personal = await findSkill(a2,pa2,'user');
  assert((await api(a2,skillUrl(pa2,personal.id))).content.includes('FIRST_PRIVATE'));
  await api(b,skillUrl(pb,personal.id),undefined,404);
  assert.equal((await findSkill(b,pb,'admin')).canToggle,false);
  await api(b,skillUrl(pb),{...shared,scope:'admin'},403);
  for (const [key,project,yes,no] of [[a2,pa2,'FIRST_PRIVATE','SECOND_PRIVATE'],[b,pb,'SECOND_PRIVATE','FIRST_PRIVATE']]) {
    const p = await connect(key);
    p.run(await thread(key,project),{},'use $sr-private@user and $sr-shared@admin');
    await p.next(f=>f.kind==='complete');
    assert(lastInput.includes(yes) && !lastInput.includes(no) && lastInput.includes('PUBLIC_CONTENT'));
    p.ws.close();
  }
  console.log('PASS UID-specific skill execution, shared Key access and read-only public catalog');
  // Bound the allocation to the disposable user mount. Clean up even on assertion failure.
  const fill = [
    'import os,errno,tempfile',
    'with tempfile.TemporaryFile(dir=".") as f:',
    '    s = os.fstatvfs(f.fileno())',
    '    assert s.f_blocks*s.f_frsize == 128*1024*1024',
    '    try: os.posix_fallocate(f.fileno(), 0, (s.f_bavail+1)*s.f_frsize)',
    '    except OSError as e:',
    '        assert e.errno == errno.ENOSPC',
    '        print("SR_CAP_" + "REACHED")',
    '    else: raise AssertionError("user mount not bounded")',
  ].join('\n');
  call = {command:'python3 -ISB -c \''+fill+'\''};
  const limited = await connect(a1);
  limited.run(await thread(a1,pa));
  await limited.next(f=>f.kind==='complete');
  assert(String(call.result).includes('SR_CAP_REACHED'),String(call.result));
  call = undefined;
  const second = await connect(b);
  second.run(await thread(b,pb));
  await second.next(f=>f.kind==='complete');
  assert(await history());
  console.log('PASS real ENOSPC on bounded user tmpfs, recovery and unrelated user execution');

}

test().then(()=>console.log('PASS local model requests',modelRequests)).catch(err=>{console.error(err);process.exitCode=1;})
.finally(async()=>{
  for(const ws of sockets) ws.terminate();
  model.closeAllConnections();
  model.close();
  if (controller) controller.kill();
});

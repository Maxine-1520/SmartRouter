// Full transport test. Only the CloudCLI HTTP / WebSocket endpoints are simulated.
// This is a real HTTPS gateway, real desktop main-process handlers and a real
// GatewayClient using a test CA for 127.0.0.1. No system trust settings are changed.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { Gateway } from '../../gateway/src/server';
import { serverGuidance } from '../../gateway/src/hostssh';
import { digestOf } from '../../gateway/src/state';
import { GatewayClient } from '../src/main/gateway';
import { parseTicket } from '../src/main/ticket';
import { registerCodexApi, forwardCodex } from '../src/main/workspaceGateway';

const fixture = name => fileURLToPath(new URL('../../gateway/test/fixtures/le/'+name, import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));

function service() {
  const projects = [];
  const sessions = [];
  const received = [];
  const http = createServer(async (req,res) => {
    const send = obj => { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify(obj)); };
    const success = data => send({ success: true, data });
    const path = new URL(req.url, 'http://localhost').pathname;
    const buffers = [];
    for await (const b of req) buffers.push(b);
    const input = JSON.parse(Buffer.concat(buffers).toString('utf8') || '{}');
    switch (path) {
      case '/api/auth/login': return send({ success:true, token:'test-session' });
      case '/api/projects/create-project': {
        const project = { projectId:'project-'+(projects.length+1), path:input.path, displayName:input.customName };
        projects.push(project);
        return send({ success:true, project });
      }
      case '/api/projects':
        return send(projects.map(p => ({...p, sessions:sessions.filter(s=>s.project.path===p.path)})));
      case '/api/providers/codex/auth/status': return success({ provider:'codex', installed:true, authenticated:true, smartRouterContext:1, smartRouterGoals:1 });
      case '/api/providers/codex/models': return success({ provider:'codex', models:{OPTIONS:[{value:'test-model',label:'Codex'}]} });
      case '/api/providers/sessions/running': return success({sessions:[]});
      case '/api/providers/sessions': {
        const id = 'session-'+(sessions.length+1);
        const session = { id, sessionId:id, summary:input.initialMessage, provider:input.provider, project:{path:input.projectPath} };
        sessions.push(session);
        return success({ sessionId:id, provider:input.provider, projectPath:input.projectPath });
      }
    }
    const id = path.match(/^\/api\/providers\/sessions\/([\w-]+)/)?.[1];
    const session = sessions.find(s=>s.id===id);
    if (session && path.endsWith('/provider-id')) return success({sessionId:'thread-'+id});
    if (session && path.endsWith('/messages')) return success({messages:[{kind:'text',role:'assistant',content:'同步完成'}],total:1,hasMore:false});
    if (session && path.endsWith('/'+id)) return success(session);
    res.writeHead(404); res.end(JSON.stringify({error:'unknown route '+path}));
  });
  const sockets = new WebSocketServer({ server:http, path:'/ws' });
  sockets.on('connection',socket=>socket.on('message',raw=>{
    const f=JSON.parse(String(raw));
    if (f.type==='chat.send' || f.type==='chat.edit-send') {
      received.push(f);
      socket.send(JSON.stringify({kind:'stream_delta',sessionId:f.sessionId,seq:1,content:'同步完成'}));
      socket.send(JSON.stringify({kind:'complete',sessionId:f.sessionId,seq:2}));
    }
    if (f.type==='chat.subscribe') socket.send(JSON.stringify({kind:'chat_subscribed',sessionId:f.sessionId,isProcessing:false}));
  }));
  return {http,sockets,received,sessions};
}

it('round-trips an isolated Codex chat, edit and history through the real Windows client and TLS gateway', async () => {
  const temp=mkdtempSync(join(root,'.cf-wire-'));
  const dir = name => { const path=join(temp,name);mkdirSync(path);return path; };
  const stateDir=dir('state');
  copyFileSync(fixture('leaf-127.0.0.1.pem'),join(stateDir,'cert.pem'));
  copyFileSync(fixture('leaf-127.0.0.1.key'),join(stateDir,'key.pem'));
  const {http,sockets,received,sessions}=service();
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
  const gw=new Gateway({
    listen:{host:'127.0.0.1',port:0},tls:'static',stateDir,
    workRoot:dir('work'), sshDir:dir('ssh'), assetsDir:dir('assets'),
    codexHome:dir('codex'), codexBin:join(temp,'offline-test-only'),
    cloudcli:{baseUrl:'http://127.0.0.1:'+http.address().port,username:'user',password:'fixture'},
  });
  let client;
  try {
    const secret=randomBytes(32).toString('base64url');
    gw.state.issue(digestOf(secret),'test');
    await gw.start();
    const ticket=parseTicket('cf2.'+Buffer.from(JSON.stringify({u:'https://127.0.0.1:'+gw.port,k:secret,n:'test'})).toString('base64url'));
    client=new GatewayClient(ticket,[readFileSync(fixture('root.pem'),'utf8')]);
    const ipc=new Map();
    const events=[];
    client.on('frame',frame=>forwardCodex(client,frame,f=>events.push(f)));
    registerCodexApi((name,fn)=>ipc.set(name,fn),()=>client,{replace:()=>{}});
    const call = (name,...args)=>ipc.get(name)(...args);
    client.start();
    await vi.waitFor(()=>expect(client.state().status).toBe('connected'),{timeout:12000});
    const [entry]=await call('api:providers');
    expect(entry).toMatchObject({id:'codex',ready:true,capabilities:{standalone:true,edit:true,contextWindow:true}});
    expect(await call('api:models')).toEqual([{value:'test-model',label:'Codex'}]);
    const project=await call('api:createStandalone');
    expect(project).toMatchObject({serverOnly:true,standalone:true});
    const {sessionId}=await call('api:createSession',project.projectId,'检查设置');
    expect(sessions[0]).toMatchObject({summary:'检查设置',provider:'codex'});
    await expect(call('api:createSession',project.projectId,'duplicate')).rejects.toThrow();
    const [listed]=await call('api:projects');
    expect(listed.sessions[0].id).toBe(sessionId);
    const options={model:'test-model',permissionMode:'acceptEdits',modelContextWindow:272000,modelAutoCompactTokenLimit:220000};
    const messageId=await call('chat:send',sessionId,'检查设置',{...options,goal:{objective:'检查设置'}});
    await vi.waitFor(()=>expect(events.some(f=>f.kind==='complete')).toBe(true),{timeout:12000});
    expect(events.some(f=>f.kind==='cf_dispatched'&&f.clientMessageId===messageId)).toBe(true);
    expect(events.some(f=>f.kind==='stream_delta'&&f.content==='同步完成')).toBe(true);
    expect(client.state().outbox).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({type:'chat.send',sessionId,options:{model:'test-model',modelContextWindow:272000,modelAutoCompactTokenLimit:220000,goal:{objective:'检查设置'}},content:'检查设置\n\n'+serverGuidance(false)});
    await expect(call('chat:editSend',sessionId,'','invalid',options)).rejects.toThrow();
    await call('chat:editSend',sessionId,'anchor-1','检查主题',options);
    await vi.waitFor(()=>expect(received).toHaveLength(2),{timeout:12000});
    expect(received[1]).toMatchObject({type:'chat.edit-send',sessionId,anchorId:'anchor-1',content:'检查主题\n\n'+serverGuidance(false)});
    expect(received[1].options).not.toHaveProperty('goal');
    expect(received[1].options).toMatchObject({modelContextWindow:272000,modelAutoCompactTokenLimit:220000});
    expect(()=>call('api:setGoal',sessionId,{status:'complete'})).toThrow();
    await expect(call('api:getGoal','../outside')).rejects.toThrow();
    await expect(call('api:compact',sessionId,{model:'test-model'})).rejects.toThrow(/确认/);
    await expect(call('api:compact',sessionId,{...options,confirmed:true,modelAutoCompactTokenLimit:290000})).rejects.toThrow(/90%/);
    await expect(call('api:cancelCompact',sessionId)).resolves.toBe(false);
    await expect(call('api:compact','../outside',{...options,confirmed:true})).rejects.toThrow();
    await vi.waitFor(()=>expect(events.filter(f=>f.kind==='complete')).toHaveLength(2),{timeout:12000});
    expect((await call('api:history',sessionId)).messages[0].content).toBe('同步完成');
    expect(client.state().outbox).toBe(0);
  } finally {
    client?.stop();
    gw.stop();
    for (const s of sockets.clients) s.terminate();
    sockets.close();
    http.closeAllConnections();
    http.close();
    rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:160});
  }
},45000);

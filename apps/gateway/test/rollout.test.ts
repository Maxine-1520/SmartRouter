import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import { Gateway, type GatewayConfig } from '../src/server.js';
import { digestOf, newSecret } from '../src/state.js';
import { JsonlHistory } from '../src/jsonl-history.js';

const one = newSecret(), two = newSecret();
const id = digestOf(one).slice(0,16);
const liveTest = { authId:id, instanceId:'f0'.repeat(16), projectId:'single-use-project' };
const policy = {native:true,nativeOnly:true,codexWorkspaceOnly:true,files:true,artifactDownload:true,host:false};
let dir: string, config: GatewayConfig;
beforeEach(()=>{
  dir = mkdtempSync(join(tmpdir(),'sr-live-gate-'));
  config = {stateDir:dir, workRoot:join(dir,'projects'),listen:{host:'127.0.0.1',port:0},tls:'static',
    cloudcli:{baseUrl:'http://127.0.0.1:1',username:'fixture',password:'fixture'},codexBin:false,agy:{bin:false}};
});
afterEach(()=>{vi.restoreAllMocks();rmSync(dir,{force:true,recursive:true,maxRetries:4});});

async function open(options: Partial<GatewayConfig>) {
  const gateway = new Gateway({...config,...options});
  for (const secret of [one,two]) {
    const record = gateway.state.issue(digestOf(secret));
    gateway.state.update(record.id,{policy});
  }
  const server = createServer((req,res)=>gateway.respond(req,res));
  const wss = new WebSocketServer({server});
  wss.on('connection',ws=>gateway.hub.attach(ws,gateway.state.byId(id),true));
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  const origin = '127.0.0.1:'+(server.address() as {port:number}).port;
  const request = (token:string,path='me')=>fetch('http://'+origin+'/v1/'+path,{headers:{Authorization:'Bearer '+token}});
  return {gateway,request,async hello(){
    const ws = new WebSocket('ws://'+origin+'/v1/ws');
    return await new Promise((resolve,reject)=>{
      ws.on('error',reject);
      ws.on('message',data=>{const f=JSON.parse(data.toString()); if(f.kind==='cf_hello'){resolve(f);ws.close();}});
    });
  },cleanup(){
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
    gateway.stop();
  }};
}

describe('explicit live-test instance and safe rollback switches',()=>{
  it('requires exact test metadata and disables unknown rollback options',()=>{
    for (const bad of [null,{}, {...liveTest,authId:one}, {...liveTest,projectId:'..'}, {...liveTest,projectId:'a/b'},
      {...liveTest,instanceId:'ABC'}, {...liveTest,model:'unsafe'}]){
      expect(()=>new Gateway({...config,liveTest:bad as any})).toThrow(/liveTest/);
    }
    for (const bad of [null,[],{artifactTransfer:true},{historyIndex:'false'},{disableAll:true}]){
      expect(()=>new Gateway({...config,rollback:bad as any})).toThrow(/rollback/);
    }
  });
  it('does not opt in by default',async()=>{
    const {request,hello,cleanup}=await open({});
    try {
      const me = await (await request(one)).json();
      expect(me).not.toHaveProperty('liveTest');
      expect(me).toMatchObject({artifacts:true});
      expect(await hello()).toMatchObject({artifacts:true});
    } finally {cleanup();}
  });
  it('publishes the dedicated project only to the designated credential without host access',async()=>{
    const {gateway,request,cleanup}=await open({liveTest});
    try {
      const mine = await (await request(one)).json();
      expect(mine).toHaveProperty('liveTest',{instanceId:liveTest.instanceId,projectId:liveTest.projectId});
      expect(await (await request(two)).json()).not.toHaveProperty('liveTest');
      expect((await request(newSecret())).status).toBe(401);
      gateway.state.update(id,{policy:{...policy,nativeOnly:false,host:true}});
      expect(await (await request(one)).json()).not.toHaveProperty('liveTest');
      expect(gateway.manage({op:'status'})).not.toHaveProperty('liveTest');
    } finally {cleanup();}
  });
  it('rejects transfers before resolving any path and switches both histories to sequential paging',async()=>{
    const {gateway,request,hello,cleanup}=await open({rollback:{artifactTransfer:false,historyIndex:false}});
    try {
      expect(await hello()).toMatchObject({artifacts:false});
      expect(await (await request(one)).json()).toMatchObject({artifacts:false});
      for(const op of ['resolve','ticket/download','ticket/preview']){
        const r = await request(one,'projects/x/artifacts/'+op);
        expect(r.status).toBe(403);
        expect(await r.json()).toMatchObject({error:{code:'ARTIFACT_DISABLED'}});
      }
      expect(gateway.manage({op:'status'})).toMatchObject({executionOnly:false,rollback:{artifactTransfer:false,historyIndex:false}});
      const index = vi.spyOn(JsonlHistory.prototype,'page');
      const session = gateway.native.create(id,dir);
      for (const n of [1,2,3]) gateway.native.record(session,{kind:'text',role:'user',content:String(n)});
      expect(await gateway.native.history(session,1,1)).toMatchObject({messages:[{content:'2'}],total:3,hasMore:true});
      const agy = gateway.agy.create(dir);
      expect(await gateway.agy.history(agy.id,10,0)).toMatchObject({messages:[]});
      expect(index).not.toHaveBeenCalled();
    } finally {cleanup();}
  });
});

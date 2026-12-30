import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Gateway } from '../src/server.js';
import { digestOf, GatewayState, policyOf, type KeyRecord } from '../src/state.js';
import {
  checkUserChange, effectiveKey, executionRoot, grantFor, parseProfile, verifyMapping, type ExecutionProfile,
} from '../src/execution-profile.js';

let dir: string, state: GatewayState, profile: ExecutionProfile, key: KeyRecord;
const compat = { nativeOnly: false, native: true, host: true, files: true, codexWorkspaceOnly: true };
const online = { state:'online', engines:['native','codex','claude','agy'] } as const;
const catalog = () => ({ skills:[{ name: 'public', description: 'approved', instructions: 'share' }], revision: 1 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),'sr-execution-'));
  state = new GatewayState(dir);
  const user = state.saveUser({name:'A', account:'sr_a', enabled:true, limits:{cpuPercent:110,concurrency:2}, revision:0}).users[0]!;
  profile = { version:1, userId:user.id, account:'sr_a', uid:3011, gid:3012, sharedGid:3001,
    root:executionRoot(user.id),socket:'/run/smartrouter/'+user.id+'.sock', limits:{cpuPercent:110},
    engines:['native'], codexBin:'/opt/codex',cloudcliEntry:'/opt/cloud/index.js' };
  key = state.issue(digestOf('first'),'A1',user.id);
});
afterEach(()=>rmSync(dir,{force:true,recursive:true,maxRetries:5}));

describe('execution credentials and permissions', () => {
  it('requires the exact administrator deployment and matching resource limits', () => {
    expect(parseProfile(profile)).toEqual(profile);
    const user = state.user(profile.userId);
    verifyMapping(profile,user);
    for (const invalid of [{version:2},{uid:0},{gid:0},{sharedGid:profile.gid},{account:'sr-shared'}, {engines:['unknown']},
      {root:'/other'},{socket:'/tmp/test'},{codexBin:undefined},{codexBin:'../bin'},{cloudcliEntry:'/opt/../user/server.js'},
      {engines:['agy']}, {limits:{concurrency:1}},{command:['node']},{password:'secret'}]) {
      expect(()=>parseProfile({...profile,...invalid})).toThrow();
    }
    for (const patch of [{limits:{}},{limits:{cpuPercent:100}},{account:'different'},{enabled:false}]) {
      expect(()=>verifyMapping(profile,{...user,...patch})).toThrow();
    }
    expect(()=>state.saveUser({name:'no-account', enabled:true, revision:state.directory.revision, limits:{diskMiB:500}})).toThrow(/Linux/);
  });

  it('grants only the selected user, never a full digest or controller host configuration', () => {
    const other = state.saveUser({name:'B', enabled:true,revision:state.directory.revision}).users[1]!;
    const b = state.issue(digestOf('second'),'B1',other.id);
    state.setHost(key.id,{username:'private-test-user',hostname:'private-host',hostKey:'private-public-key'});
    const grant = grantFor(state, profile, catalog);
    const json = JSON.stringify(grant);
    for (const text of [key.digest, b.id, b.digest, other.id,'private-test-user','private-host','share"']) expect(json).not.toContain(text);
    expect(grant.keys.map(k=>k.id)).toEqual([key.id]);
    expect(grant.catalog.skills).toEqual([]);
    expect(()=>effectiveKey(b, profile)).toThrow();
    expect(effectiveKey(key,{...profile,engines:[]}).providers).toEqual([]);
    state.update(key.id,{policy:{...policyOf(key),publicSkills:true}});
    expect(grantFor(state,profile,catalog).catalog).toEqual(catalog());
    state.assignProject(key.id,'/legacy/path');
    expect(()=>grantFor(state,profile,catalog)).toThrow();
  });

  it('keeps local folders after rotation and changes schedule revision even after offline disable and resume', () => {
    const path = resolve(profile.root,'projects',key.id,'demo-23aa45');
    state.update(key.id,{policy:compat});
    profile.engines.push('codex');
    state.assignProject(key.id,path);
    const worker = new GatewayState(join(dir,'worker'));
    worker.installExecution(grantFor(state,profile,catalog));
    worker.setFolder(key.id,path,'C:\\project',0);
    const updated = state.rotate(key.id,digestOf('next'),state.directory.revision);
    worker.installExecution(grantFor(state,profile,catalog));
    expect(worker.folderOf(key.id,path)).toBe('C:\\project');
    expect(worker.byDigest(updated.digest)).toBeUndefined();
    expect(worker.byId(key.id).digest.slice(0,16)).toEqual(updated.digest.slice(0,16));
    for (const enabled of [false,true]) state.saveUser({name:'A',userId:profile.userId,enabled,account:'sr_a',revision:state.directory.revision});
    expect(grantFor(state,profile,catalog).keys[0]!.executionRevision).toBe(3);
    expect(state.userLimit(key.id)).toEqual({userId:profile.userId,concurrency:2});
    expect(()=>state.saveUser({name:'A',userId:profile.userId,enabled:true,limits:{},revision:state.directory.revision})).toThrow(/迁移/);
  });

  it('does not interrupt a run or cancel plans on idempotent policy saves', () => {
    const first = state.update(key.id,{policy:{...policyOf(key),files:true}});
    const original = grantFor(state,profile,catalog).keys[0]!.executionRevision;
    expect(original).toBe(1);
    const same = { ...policyOf(first), publicSkills:false, personalSkills:false, artifactDownload:false };
    for (const patch of [{policy:same}, {providers:['codex']}, {revoked:false}, {note:'new'}]) {
      state.update(key.id,patch);
      expect(grantFor(state,profile,catalog).keys[0]!.executionRevision).toBe(original);
    }
    expect(state.update(key.id,{revoked:true}).executionRevision).toBe(2);
    expect(state.update(key.id,{revoked:true}).executionRevision).toBe(2);
    expect(state.update(key.id,{revoked:false}).executionRevision).toBe(3);
    expect(state.update(key.id,{providers:[]}).executionRevision).toBe(4);
  });

  it.each([true,false])('invalidates old folder revisions and prompts when a path returns (online=%s)', online => {
    const path = resolve(profile.root,'projects',key.id,'demo-123456');
    const kept = resolve(profile.root,'projects',key.id,'demo-654321');
    const root = join(dir,'reused');
    state.update(key.id,{policy:compat});
    profile.engines.push('codex');
    state.assignProject(key.id,path);
    state.assignProject(key.id,kept);
    let worker = new GatewayState(root);
    worker.installExecution(grantFor(state,profile,catalog));
    worker.setFolder(key.id,kept,'C:\\other',0);
    for (const round of [0,1]) {
      const previous = worker.folderRevision(key.id,path);
      worker.setFolder(key.id,path,'C:\\old',previous);
      worker.setPrompt(key.id,path,'header','footer');
      const before = worker.folderRevision(key.id,path);
      state.unassignProject(key.id,path);
      if (online) worker.installExecution(grantFor(state,profile,catalog));
      state.assignProject(key.id,path,true);
      worker = new GatewayState(root);
      worker.installExecution(grantFor(state,profile,catalog));
      expect(worker.folderOf(key.id,path)).toBeUndefined();
      expect(worker.byId(key.id).projectPrompts?.[path]).toBeUndefined();
      expect(worker.byId(key.id).executionRevision).toBe(round+2);
      expect(worker.folderRevision(key.id,path)).toBe(before+1);
      expect(()=>worker.setFolder(key.id,path,'C:\\stale',before)).toThrow(/版本/);
      expect(worker.folderOf(key.id,kept)).toBe('C:\\other');
      expect(worker.folderRevision(key.id,kept)).toBe(1);
    }
  });

  it('requires online verified engines before expanding access and accepts offline reductions', () => {
    const grant = {state:online.state,engines:[...online.engines]};
    for (const status of [undefined, {state:'offline' as const}, {state:'online' as const,engines:profile.engines}]) {
      expect(()=>checkUserChange(key,{policy:compat,providers:['codex']},status)).toThrow();
    }
    checkUserChange(key,{policy:compat,providers:['codex']},grant);
    const active = state.update(key.id,{policy:compat,providers:['codex','claude']});
    checkUserChange(active,{providers:['codex']},{state:'offline'});
    checkUserChange(active,{revoked:true},{state:'offline'});
    expect(()=>checkUserChange(active,{providers:['agy']},{state:'offline'})).toThrow();
    expect(effectiveKey(active,profile).providers).toEqual([]);
    const reader = { ...active, providers: [], revokedAt: 1 };
    checkUserChange(reader, {revoked:false}, grant);
    expect(()=>checkUserChange(reader,{revoked:false},{state:'offline'})).toThrow();
    expect(()=>state.update(key.id,{policy:{...compat,personalSkills:true}})).toThrow(/原生/);
    expect(new GatewayState(dir).byId(active.id).policy?.host).toBe(true);
  });

  it('preserves a historical working directory only for the registered work root and same stable Key', () => {
    const legacy = '/home/workspace/claudefans-projects';
    const compatible = parseProfile({...profile,legacyWorkRoot:legacy});
    const project = resolve(legacy,key.id,'work-ff1122');
    state.assignProject(key.id,project);
    expect(grantFor(state,compatible,catalog).keys[0]?.projects).toEqual([project]);
    expect(()=>grantFor(state,profile,catalog)).toThrow();
    for (const legacyWorkRoot of ['/home/root','/srv/legacy','/home/a/../claudefans-projects',legacy+'/']) {
      expect(()=>parseProfile({...profile,legacyWorkRoot})).toThrow();
    }
    expect(()=>effectiveKey({...key,projects:[resolve(legacy,'e'.repeat(16),'work-123456')]},compatible)).toThrow();
  });

  it('persists an unavailable account without falling back to the controller', async () => {
    const gateway = new Gateway({stateDir:dir,workRoot:join(dir,'legacy'),listen:{host:'127.0.0.1',port:0},
      cloudcli:{baseUrl:'http://127.0.0.1:1',username:'',password:''},tls:'static',codexBin:false,agy:{bin:false}});
    try {
      expect(gateway.pool!.status(state.user(profile.userId)).state).toBe('pending');
      expect(()=>gateway.manage({op:'keys.update',id:key.id,policy:compat})).toThrow(/未在线/);
      expect(()=>gateway.environments.forKey(key)).toThrow(/执行服务/);
      await expect(gateway.pool!.effective(key,state.user(profile.userId))).rejects.toMatchObject({code:'USER_UNAVAILABLE'});
      expect(gateway.keyUsage(key,'codex')).toEqual([]);
    } finally { gateway.stop(); }
  });
});

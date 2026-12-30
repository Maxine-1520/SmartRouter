import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { cloudCodexPaths } from '../src/execution-profile.js';
import { ControlPeer } from '../src/execution-control.js';
import { executionProjects } from '../src/execution-status.js';
import { monitorClient } from '../src/heartbeat.js';
import { Gateway } from '../src/server.js';
import { digestOf } from '../src/state.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sr-controller-')); });
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive:true, force:true, maxRetries:5 });
});

it('rejects legacy keys and never contacts the administrator CloudCLI in execution-only mode', async () => {
  const config = {stateDir:dir, workRoot:join(dir,'legacy'), executionOnly:true,
    listen:{host:'127.0.0.1',port:0}, tls:'static' as const, codexBin:false as const, agy:{bin:false as const}};
  const gateway = new Gateway(config);
  const request = (value: string) => ({headers:{authorization:'Bearer '+value}} as IncomingMessage);
  try {
    const old = gateway.state.issue(digestOf('x'.repeat(43)));
    expect(gateway.authenticate(request('x'.repeat(43)))).toBeNull();
    expect(gateway.keyUsage(old)).toEqual([]);
    expect(() => gateway.manage({op:'users.save',name:'anonymous',enabled:true,revision:0})).toThrow(/独立/);
    const account = gateway.state.saveUser({name:'user',account:'sr_worker',enabled:true,revision:0}).users[0]!;
    expect(() => gateway.manage({op:'keys.issue',digest:digestOf('y'.repeat(43))})).toThrow(/Linux/);
    const current = gateway.state.issue(digestOf('y'.repeat(43)),'user',account.id);
    expect(gateway.authenticate(request('y'.repeat(43)))?.id).toBe(current.id);
    await expect(gateway.manageAsync({op:'quota',refresh:true})).rejects.toThrow(/共享/);
    expect(await gateway.manageAsync({op:'cloudcli.projects'})).toEqual([]);
    await expect(gateway.cloud.request('GET','/')).rejects.toMatchObject({ code:'EXECUTION_ONLY' });
    expect(() => new Gateway({...config,executionOnly:false})).toThrow(/CloudCLI/);
    expect(() => new Gateway({...config,executionOnly:1 as any})).toThrow(/executionOnly/);
  } finally { gateway.stop(); }
});

it('requires the SDK and CloudCLI to resolve the same installed Codex package', () => {
  const modules = join(dir,'node_modules');
  const entry = join(modules,'@cloudcli-ai','cloudcli','dist-server','server','index.js');
  const tree = (file:string) => {
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,'{}');
  };
  for (const pkg of ['codex','codex-sdk','codex-linux-x64','codex-linux-arm64']) {
    tree(join(modules,'@openai',pkg,'package.json'));
  }
  tree(join(modules,'@openai','codex','bin','codex.js'));
  for (const arch of ['x64','arm64']) {
    const { executable, metadata } = cloudCodexPaths(entry,arch);
    expect(executable).toContain('codex-linux-'+arch);
    expect(executable.endsWith(join('bin','codex'))).toBe(true);
    expect(metadata.some(p => p.endsWith('codex-package.json'))).toBe(true);
  }
  expect(()=>cloudCodexPaths(entry,'invalid')).toThrow();
  const other = join(dir,'nested','node_modules','@openai','codex-sdk');
  tree(join(other,'package.json'));
  tree(join(other,'node_modules','@openai','codex','package.json'));
  expect(()=>cloudCodexPaths(join(dir,'nested','server.js'),'x64')).toThrow();
});

it('requires a pong from the public device and stops probing as soon as it closes', () => {
  vi.useFakeTimers();
  const ws = Object.assign(new EventEmitter(), { readyState:WebSocket.OPEN, ping:vi.fn(), terminate:vi.fn() });
  monitorClient(ws as unknown as WebSocket);
  vi.advanceTimersByTime(15_000);
  expect(ws.ping).toHaveBeenCalledTimes(1);
  ws.emit('pong');
  vi.advanceTimersByTime(15_000);
  expect(ws.ping).toHaveBeenCalledTimes(2);
  expect(ws.terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(15_000);
  expect(ws.terminate).toHaveBeenCalledTimes(1);
  ws.emit('close');
  vi.advanceTimersByTime(60_000);
  expect(ws.terminate).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('drops delayed read-only responses without ending active sessions, but fails closed on grant timeout', async () => {
  vi.useFakeTimers();
  const socket = Object.assign(new EventEmitter(), {
    readyState:WebSocket.OPEN, ping:vi.fn(), terminate:vi.fn(), send:vi.fn(), bufferedAmount:0,
  });
  const stop = vi.fn();
  const peer = new ControlPeer(socket as unknown as WebSocket,()=>{},stop);
  const reply = () => {
    const request = JSON.parse(socket.send.mock.lastCall![0]);
    socket.emit('message',JSON.stringify({reply:request.seq,payload:true}),false);
  };
  for (const method of ['projects','background','usage']) {
    const pending = expect(peer.call(method, {}, 150)).rejects.toMatchObject({code:'USER_UNAVAILABLE'});
    await vi.advanceTimersByTimeAsync(151);
    await pending;
    reply();
    const admission = peer.call('admission',{},150);
    reply();
    expect(await admission).toBe(true);
    expect(stop).not.toHaveBeenCalled();
  }
  const grant = expect(peer.call('grant',{},150)).rejects.toMatchObject({code:'USER_UNAVAILABLE'});
  await vi.advanceTimersByTimeAsync(151);
  await grant;
  expect(stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('retains healthy project lists after another service goes offline during inventory', async () => {
  const gateway = new Gateway({stateDir:dir,workRoot:join(dir,'legacy'),executionOnly:true,
    listen:{host:'127.0.0.1',port:0},tls:'static',codexBin:false,agy:{bin:false}});
  try {
    const users = ['a','b'].map(account=>gateway.state.saveUser({name:account,account:'sr_'+account,
      enabled:true,revision:gateway.state.directory.revision}).users.find(u=>u.name===account)!);
    const a = gateway.state.issue(digestOf('a'),'A',users[0]!.id);
    const path = resolve('/srv/smartrouter/users',a.userId!,'projects',a.id,'demo-315ace');
    const project = {path,projectId:'example',sessions:3,displayName:'test'};
    gateway.state.assignProject(a.id,path);
    vi.spyOn(gateway.pool!,'projectRoot').mockReturnValue(resolve('/srv/smartrouter/users',a.userId!,'projects'));
    vi.spyOn(gateway.pool!,'status').mockReturnValue({state:'online'});
    vi.spyOn(gateway.pool!,'read').mockImplementation(async user=>{
      if (user.id !== a.userId) throw Error('offline');
      return [project];
    });
    expect(await executionProjects(gateway)).toEqual([{...project,owner:a.id,executionKeyId:a.id}]);
  } finally { gateway.stop(); }
});

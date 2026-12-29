import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { GatewayClient } from '../../client/src/main/gateway';
import { ChatPanel } from '../src/panel';

const info = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<string | undefined>>());
const web = vi.hoisted(() => ({
  sent: [] as any[], html: '', cspSource: 'https://test.invalid', asWebviewUri: (uri: string) => uri,
  receive: (_m: any) => {},
  onDidReceiveMessage(fn: (m: any) => void) { this.receive = fn; return { dispose() {} }; },
  postMessage(m: any) { this.sent.push(m); },
}));
vi.mock('vscode', () => ({
  Uri: { joinPath: (_base: string, name: string) => name },
  ViewColumn: { Beside: 2 },
  workspace: { isTrusted:true },
  window: {
    createWebviewPanel: () => ({
      webview: web, reveal() {}, dispose() {},
      onDidDispose: () => ({ dispose() {} }), onDidChangeViewState: () => ({ dispose() {} }),
    }),
    showInformationMessage: info,
    showWarningMessage: vi.fn(async (_message:string, _options:unknown, ok:string) => ok),
  },
}));

it('webview never receives secrets or arbitrary HTTP access, sends selected settings and restores a failed draft', async () => {
  const client = Object.assign(new EventEmitter(), {
    ticket: { secret: 'private-token' }, state: () => ({ status: 'connected' }),
    watch: vi.fn(), unwatch: vi.fn(), send: vi.fn(() => 'mid1'), interject: vi.fn(() => 'mid2'),
    http: vi.fn(async (_method, route: string) => route.includes('/models') ? { models: { OPTIONS: [
      { value: 'model-a', label: 'A', effort: { values: [{ value: 'high' }] } },
    ] } } : { messages: [], hasMore: false }),
  });
  const changes = vi.fn(async (_diff: string) => {});
  const panel = new ChatPanel('extension' as unknown as vscode.Uri, client as unknown as GatewayClient,
    'cx-example', '项目', '测试', vi.fn(), vi.fn(), vi.fn(), vi.fn(), changes);
  try {
    web.receive({ kind: 'ready' });
    await vi.waitFor(() => expect(web.sent.some((x) => x.kind === 'chat')).toBe(true));
    expect(web.html).toContain("connect-src 'none'");
    expect(web.html).not.toContain('private-token');
    client.emit('frame', { kind: 'cf_codex_diff', sessionId: 'cx-example', diff: 'private-diff' });
    web.receive({ kind: 'changes' });
    expect(changes).toHaveBeenCalledWith('private-diff');
    client.emit('frame', { kind: 'cf_policy', policy: { files: false } });
    web.receive({ kind: 'changes' });
    expect(changes).toHaveBeenCalledTimes(1);
    panel.insert('选区 · 代码');
    expect(web.sent).toContainEqual({ kind: 'insert', text: '选区 · 代码' });
    web.receive({ kind: 'send', text: '/status' });
    expect(web.sent).toContainEqual({ kind: 'sent', original: '/status' });
    expect(client.send).not.toHaveBeenCalled();
    web.receive({ kind: 'http', url: '/v1/other' });
    expect(client.http).toHaveBeenCalledTimes(2);
    web.receive({ kind: 'send', text: '复核', model: 'model-a', effort: 'high', permissionMode: 'bypassPermissions', session: 'other' });
    expect(client.send).toHaveBeenCalledWith('cx-example', '复核', { model: 'model-a', effort: 'high', permissionMode: 'acceptEdits' });
    client.emit('frame', { kind: 'protocol_error', sessionId: 'cx-example', error: '发送失败', clientMessageId: 'mid1' });
    expect(web.sent).toContainEqual({ kind: 'insert', text: '复核' });
    client.emit('frame', { kind: 'cf_dispatched', sessionId: 'cx-example' });
    web.receive({ kind: 'send', text: '状态过期', steer: false });
    expect(client.send).toHaveBeenCalledTimes(1);
    web.receive({ kind: 'send', text: '补充', steer: true });
    expect(client.interject).toHaveBeenCalledWith('cx-example', '补充');
    client.emit('frame', { kind: 'stream_delta', sessionId: 'unrelated', content: 'private-data' });
    expect(JSON.stringify(web.sent)).not.toMatch(/private-token|private-data|private-diff/);
  } finally { panel.dispose(); }
  expect(client.unwatch).toHaveBeenCalledWith('cx-example');
  expect(client.listenerCount('frame')).toBe(0);
});
it('CloudCLI uses only host-confirmed access, applies Key restrictions, and verifies Goal changes without starting a turn', async () => {
  const policy = { host:true, native:false, files:false, nativeOnly:false, codexWorkspaceOnly:false };
  const goal = {status:'active', objective:'test', tokensUsed:10, timeUsedSeconds:2, tokenBudget:20};
  const client = Object.assign(new EventEmitter(), {
    ticket:{secret:'hidden-test-token',origin:'https://127.0.0.1',id:'sample'},
    state:()=>({status:'connected',policy}),watch:vi.fn(),unwatch:vi.fn(),send:vi.fn(()=>'send1'),
    http:vi.fn(async (method:string,route:string,body?:any) => {
      if (route.endsWith('/control')) {
        expect(method).toBe('POST');
        expect(body.revision).toBe('r1');
        return { ready:true, goal:{...goal,status:'paused'}, revision:'r2' };
      }
      if (route.endsWith('/goal')) return { ready:true, goal, revision:'r1' };
      return { messages:[],hasMore:false };
    }),
  });
  let full=false;
  const prefs={get:()=>full,update:vi.fn(async (_key:string,v:boolean)=>{full=v})};
  const panel = new ChatPanel('extension' as unknown as vscode.Uri, client as unknown as GatewayClient,
    'sess-01','项目','测试',vi.fn(),vi.fn(),vi.fn(),vi.fn(),vi.fn(),prefs as unknown as vscode.Memento);
  try{
    web.sent.length=0;
    web.receive({kind:'ready'});
    await vi.waitFor(()=>expect(web.sent.some(m=>m.kind==='chat'&&m.full===false)).toBe(true));
    web.receive({kind:'send',text:'fake',full:true,permissionMode:'bypassPermissions'});
    expect(client.send).not.toHaveBeenCalled();
    await panel.goal();
    const shown=web.sent.find(m=>m.kind==='target');
    expect(shown.drafts.map((d:any)=>d.label)).toEqual(['暂停','继续','清除']);
    web.receive({kind:'goalAction',command:'/goal pause',revision:'stale'});
    expect(client.http.mock.calls.some(c=>c[0]==='POST')).toBe(false);
    web.receive({kind:'goalAction',command:'/goal pause',revision:'r1'});
    await vi.waitFor(()=>expect(web.sent.some(m=>m.kind==='target'&&m.revision==='r2')).toBe(true));
    expect(client.send).not.toHaveBeenCalled();
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce(undefined);
    web.receive({kind:'mode'});
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(prefs.update).not.toHaveBeenCalled();
    web.receive({kind:'mode'});
    await vi.waitFor(()=>expect(prefs.update).toHaveBeenCalledWith('cloudcli.full.https://127.0.0.1.sample',true));
    policy.codexWorkspaceOnly=true;
    web.receive({kind:'send',text:'restricted',full:true});
    expect(client.send).not.toHaveBeenCalled();
    policy.codexWorkspaceOnly=false;
    web.receive({kind:'send',text:'ok',full:true});
    expect(client.send).toHaveBeenCalledWith('sess-01','ok',expect.objectContaining({permissionMode:'bypassPermissions'}));
    expect(JSON.stringify(web.sent)).not.toContain('hidden-test-token');
  } finally {panel.dispose();}
});

const policyDefaults = { host:true, files:true, native:true, codexWorkspaceOnly:false };
function permissionPanel(session: string, initialPolicy: unknown) {
  const connection = { status: 'connected', policy: initialPolicy };
  const client = Object.assign(new EventEmitter(), {
    ticket: { origin:'https://example.invalid', id:'example' }, state: () => connection,
    send: vi.fn(() => 'msg'), watch: vi.fn(), unwatch: vi.fn(),
    http: vi.fn(async () => ({messages:[], hasMore:false})),
  });
  const create = vi.fn(async () => {});
  const prefs = { get: vi.fn(() => true), update: vi.fn(async () => {}) };
  const panel = new ChatPanel('extension' as unknown as vscode.Uri, client as unknown as GatewayClient,
    session, '样例项目', '标题', vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(), prefs as unknown as vscode.Memento, vi.fn(), create);
  info.mockReset();
  web.sent.length = 0;
  web.receive({kind:'ready'});
  return { panel, client, connection, prefs, create };
}

it('native Full Access applies to the same thread only after confirmation, independent of CloudCLI', async () => {
  const fullPolicy = {...policyDefaults,nativeOnly:true,host:false,nativeFullAccess:true};
  const {panel,client,prefs,create} = permissionPanel('cx-original', fullPolicy);
  try {
    const snapshot = () => web.sent.filter(m=>m.kind==='chat').at(-1);
    await vi.waitFor(()=>expect(snapshot()).toMatchObject({canChoose:true,full:false}));
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce(undefined);
    await panel.changeAccess();
    web.receive({kind:'send',text:'forged',full:true,nativeFullAccess:true});
    expect(client.send).not.toHaveBeenCalled();
    await panel.changeAccess();
    await vi.waitFor(()=>expect(snapshot()?.full).toBe(true));
    expect(prefs.update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    web.receive({kind:'send',text:'work',full:true});
    expect(client.send).toHaveBeenCalledWith('cx-original','work',expect.objectContaining({nativeFullAccess:true,permissionMode:'acceptEdits'}));
    client.emit('frame',{sessionId:'cx-original',kind:'cf_dispatched',clientMessageId:'msg'});
    client.emit('frame',{sessionId:'cx-original',kind:'cf_codex_access',access:'dangerFullAccess',approval:'never'});
    await vi.waitFor(()=>expect(snapshot()?.access).toContain('本轮 · 完全放行'));
    client.emit('frame',{sessionId:'cx-original',kind:'complete'});
    await panel.changeAccess();
    await vi.waitFor(()=>expect(snapshot()?.full).toBe(false));
    web.receive({kind:'send',text:'normal',full:false,nativeFullAccess:true});
    expect(client.send).toHaveBeenLastCalledWith('cx-original','normal',expect.not.objectContaining({nativeFullAccess:true}));
  } finally {panel.dispose();}
});

it('a reconnect or policy revocation removes the native grant and invalidates outstanding confirmations', async () => {
  const policy = {...policyDefaults,nativeFullAccess:true};
  const {panel,connection,client}=permissionPanel('cx-temporary',policy);
  try {
    const snapshot = () => web.sent.filter(m=>m.kind==='chat').at(-1);
    await panel.changeAccess();
    await vi.waitFor(()=>expect(snapshot()?.full).toBe(true));
    connection.status='reconnecting'; client.emit('state');
    connection.status='connected'; client.emit('state');
    await vi.waitFor(()=>expect(snapshot()?.full).toBe(false));
    const consent = panel.changeAccess();
    connection.policy=policyDefaults;client.emit('frame',{kind:'cf_policy',policy:policyDefaults});
    connection.policy=policy;client.emit('state');
    await consent;
    web.receive({kind:'send',text:'stale',full:true});
    expect(client.send).not.toHaveBeenCalled();
    await panel.changeAccess();
    await vi.waitFor(()=>expect(snapshot()?.full).toBe(true));
    connection.policy=policyDefaults;client.emit('state');
    await vi.waitFor(()=>expect(snapshot()).toMatchObject({canChoose:false,full:false}));
  } finally {panel.dispose();}
});

it('shows native permissions, keeps the saved CloudCLI mode separate and only opens a new chat on explicit choice', async () => {
  const { panel, client, create, prefs } = permissionPanel('cx-native', policyDefaults);
  try {
    expect(web.html).toMatch(/id="mode"[^>]*>权限<\/button>/);
    expect(web.html).not.toMatch(/id="mode"[^>]*hidden/);
    client.emit('frame', {kind:'cf_codex_access', sessionId:'cx-native', access:'workspaceWrite', approval:'on-request'});
    web.receive({kind:'mode', projectId:'untrusted-id', full:true});
    await vi.waitFor(() => expect(info).toHaveBeenCalledOnce());
    expect(info).toHaveBeenCalledWith(expect.stringContaining('样例项目'),
      expect.objectContaining({modal:true, detail:expect.stringContaining('工作区 · 按需审批')}), '新建 CloudCLI 对话');
    expect(create).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(web.sent).toContainEqual(expect.objectContaining({kind:'chat',canChoose:false,full:false})));
    info.mockResolvedValueOnce('新建 CloudCLI 对话');
    await panel.changeAccess();
    expect(create).toHaveBeenCalledExactlyOnceWith();
    expect(client.send).not.toHaveBeenCalled();
    expect(prefs.update).not.toHaveBeenCalled();
    web.receive({kind:'send',text:'test',full:true});
    expect(client.send).not.toHaveBeenCalled();
  } finally { panel.dispose(); }
});

it('rechecks Key policy after confirmation and explains native-only and forced workspace restrictions', async () => {
  const { panel, connection, create, prefs } = permissionPanel('cx-locked', policyDefaults);
  try {
    info.mockImplementationOnce(async () => {
      connection.policy = {...policyDefaults, nativeOnly:true, host:false, codexWorkspaceOnly:true};
      return '新建 CloudCLI 对话';
    });
    await expect(panel.changeAccess()).rejects.toThrow('Key 权限已变化');
    await panel.changeAccess();
    expect(info).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({detail:expect.stringContaining('仅限原生 Codex')}));
    connection.policy = {...policyDefaults, codexWorkspaceOnly:true};
    await panel.changeAccess();
    expect(info).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({detail:expect.stringContaining('强制 Codex 仅写工作区')}));
    expect(create).not.toHaveBeenCalled();
    expect(prefs.update).not.toHaveBeenCalled();
  } finally { panel.dispose(); }
});

it('allows a valid legacy CloudCLI Key without nativeOnly, rejects incomplete or restricted policies', async () => {
  const { panel, connection, prefs, client } = permissionPanel('sess-older', {...policyDefaults,native:false});
  try {
    await vi.waitFor(() => expect(web.sent).toContainEqual(expect.objectContaining({kind:'chat',canChoose:true,full:true})));
    for (const policy of [{codexWorkspaceOnly:false}, {...policyDefaults, nativeOnly:'false'}, {...policyDefaults, codexWorkspaceOnly:true}]) {
      connection.policy = policy;
      await panel.changeAccess();
      web.receive({kind:'send',text:'ignore',full:true});
    }
    expect(info).toHaveBeenCalledTimes(3);
    expect(client.send).not.toHaveBeenCalled();
    expect(prefs.update).not.toHaveBeenCalled();
    connection.policy = {...policyDefaults,native:false};
    web.receive({kind:'send',text:'test',full:true});
    expect(client.send).toHaveBeenCalledWith('sess-older','test',expect.objectContaining({permissionMode:'bypassPermissions'}));
  } finally { panel.dispose(); }
});

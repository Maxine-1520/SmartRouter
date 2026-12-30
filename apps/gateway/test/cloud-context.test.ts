import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as modules from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { Admission } from '../src/admission.js';
import { ChatHub, type ChatContext } from '../src/chat.js';
import { verifiedCodexAdapter } from '../src/cloud-context.js';
import { socketBootstrap } from '../src/execution-cloud.js';
import type { ExecutionProfile } from '../src/execution-profile.js';
import { applyCloudContext, effectiveFor, resolveRunContext } from '../src/run-context.js';
import { ScheduledQueue } from '../src/scheduled.js';
import { Gateway } from '../src/server.js';
import { sessionOptions } from '../src/session-policy.js';
import { digestOf, GatewayState, type KeyRecord } from '../src/state.js';

type Frame = Record<string, unknown>;
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sr-cloud-context-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const inherited = { model: null, window: null, compact: null };
const raw = {
  model: 'alpha', modelContextWindow: 128_000, modelAutoCompactTokenLimit: 90_000, permissionMode: 'bypassPermissions',
  srContext: { model: 'foreign', window: 999_999 }, config: { model_context_window: 999_999 }, approvalPolicy: 'never',
};
const expected = { model: 'alpha', window: 128_000, compact: 90_000 };

function setup(verified = true) {
  const state = new GatewayState(dir, undefined, verified ? {codexContext:true} : {});
  const user = state.saveUser({ name: 'fixture', account: 'sr_mock', enabled: true, revision: 0 }).users[0]!;
  const issue = (name: string) => {
    const key = state.issue(digestOf(name), name, user.id);
    state.update(key.id, { policy: { host: false, files: false, native: false, codexWorkspaceOnly: true } });
    state.assignProject(key.id, '/test/' + name);
    return state.byId(key.id);
  };
  const a = issue('first'), b = issue('second');
  state.setContextPolicy({ ...state.contextPolicy, keys: {
    [a.id]: [{ engine: 'codex', model: 'alpha', maxWindow: 160_000, allowWindow: true, allowCompact: true }],
    [b.id]: [{ engine: 'codex', model: 'beta', defaultWindow: 100_000, defaultCompact: 70_000 }],
  } });
  const options = (key: KeyRecord, data: Frame) => applyCloudContext(state,
    sessionOptions(key, 'codex', data), resolveRunContext(state, key.id, 'codex', data));
  return { state, a, b, options };
}

// 在独立子进程运行生产的同步模块钩子。先用内存监听器替换 listen，全程不绑定端口或套接字。
const listener = 'data:text/javascript;base64,' + Buffer.from(
  "import {Server} from 'node:net';Server.prototype.listen=function(options,cb){" +
  "if(options.path!=='test-only'||!options.exclusive) throw Error('listener');cb();return this};",
).toString('base64');
const providerCode = [
  "import {Codex} from '@openai/codex-sdk';",
  'export async function query({options, resolved, resume}) {',
  '  const resolvedModel = await Promise.resolve(resolved ?? options.model);',
  '  let codex;',
  '  codex = new Codex();',
  "  const threadOptions = { model:resolvedModel, sandboxMode:'workspace-write', approvalPolicy:'on-request',",
  "    workingDirectory:'/test/private', skipGitRepoCheck:true, modelReasoningEffort:'high' };",
  '  const thread = resume ? codex.resumeThread(resume,threadOptions) : codex.startThread(threadOptions);',
  '  return thread.runStreamed();',
  '}',
].join('\n');

function fakeRuntime() {
  const write = (relative: string, source: string) => {
    const path = join(dir, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
    return path;
  };
  write('package.json', '{"type":"module"}');
  const pkg = 'node_modules/@openai/';
  write(pkg + 'codex-sdk/package.json', '{"type":"module","main":"dist/index.js","version":"0.156.1"}');
  const sdk = write(pkg + 'codex-sdk/dist/index.js', [
    'export class Codex {',
    '  constructor(settings=null) {this.settings = settings;}',
    '  startThread(opts) {return this.resumeThread(null,opts);}',
    '  resumeThread(id,opts) {return {runStreamed:async()=>{',
    "    await new Promise(r=>setTimeout(r,opts.model==='alpha'?10:1));",
    '    return {settings:this.settings,id,opts};',
    '  }}}',
    '}',
  ].join('\n'));
  const provider = write('modules/providers/list/codex/codex-runtime.provider.js', providerCode);
  const entry = write('index.js', [
    "import {query} from './modules/providers/list/codex/codex-runtime.provider.js';",
    "import {readFileSync} from 'node:fs';import {Server} from 'node:net';",
    "new Server().listen(3001,'127.0.0.1',()=>{});",
    "const input=JSON.parse(readFileSync(0,'utf8'));",
    'const results=await Promise.all(input.map(async args=>{',
    '  try { return await query(args); } catch(error) { return {error:error.message}; }',
    '}));',
    'console.log(JSON.stringify(results));',
  ].join('\n'));
  const adapter = { provider: pathToFileURL(provider).href, sdk: pathToFileURL(sdk).href };
  const launch = (input: unknown[], paths = adapter) => spawnSync(process.execPath, [
    '--import', listener, '--import', socketBootstrap('test-only', paths), entry,
  ], {
    cwd: dir, windowsHide: true, timeout: 10_000, encoding: 'utf8', input: JSON.stringify(input),
    env: { HOME: dir, USERPROFILE: dir, CODEX_HOME: dir, TEMP: dir, TMP: dir, TMPDIR: dir, SystemRoot: process.env.SystemRoot },
  });
  const run = (input: unknown[]) => {
    const result = launch(input);
    expect(result.status, result.stderr || result.error?.message).toBe(0);
    expect(readFileSync(provider, 'utf8')).toBe(providerCode);
    return JSON.parse(result.stdout) as Frame[];
  };
  return { write, provider, entry, adapter, launch, run };
}

describe.skipIf(typeof modules.registerHooks !== 'function')('private Codex SDK adapter', () => {
  it('keeps concurrent keys, new and resumed threads and CLI defaults independent', () => {
    const { a, b, options } = setup();
    const first = options(a, raw);
    expect(first).toEqual({ model: 'alpha', permissionMode: 'acceptEdits', srContext: expected });
    const second = options(b, { model: 'beta', srContext: inherited });
    const results = fakeRuntime().run([
      { options: first }, { options: second, resume: 'thread-b' },
      { options: { srContext: inherited }, resolved: 'default' },
      { options: { model: 'alpha', srContext: { ...expected, compact: null } }, resume: 'thread-a' },
      { options: { model: 'beta', srContext: { model: 'beta', window: null, compact: 40_000 } } },
    ]);
    const opts = { sandboxMode: 'workspace-write', approvalPolicy: 'on-request', workingDirectory: '/test/private',
      skipGitRepoCheck: true, modelReasoningEffort: 'high' };
    expect(results).toEqual([
      { id: null, opts: { ...opts, model: 'alpha' }, settings: { config: { model_context_window: 128000, model_auto_compact_token_limit: 90000 } } },
      { id: 'thread-b', opts: { ...opts, model: 'beta' }, settings: { config: { model_context_window: 100000, model_auto_compact_token_limit: 70000 } } },
      { id: null, opts: { ...opts, model: 'default' }, settings: null },
      { id: 'thread-a', opts: { ...opts, model: 'alpha' }, settings: { config: { model_context_window: 128000 } } },
      { id: null, opts: { ...opts, model: 'beta' }, settings: { config: { model_auto_compact_token_limit: 40000 } } },
    ]);
  });

  it('refuses missing fields, malformed overrides and mismatched requested or resolved models', () => {
    const invalid = [
      undefined, null, [], {}, { window: 128000, compact: 90000 }, { model: 'alpha', window: 128000 },
      { model: 'alpha', compact: 90000 }, { ...expected, model: null }, { ...expected, model: 'beta' },
      { ...expected, compact: 115201 }, { ...expected, window: 0 }, { ...expected, compact: '90000' },
      { ...expected, window: 1.1 }, { ...expected, window: Number.MAX_SAFE_INTEGER + 1 },
      { ...expected, approvalPolicy: 'never' },
    ];
    const cases = [
      ...invalid.map(srContext => ({ options: { model: 'alpha', srContext } })),
      { options: { srContext: expected }, resolved: 'alpha' },
      { options: { model: 'alpha', srContext: expected }, resolved: 'beta', resume: 'old-thread' },
    ];
    const result = fakeRuntime().run(cases);
    expect(result).toHaveLength(cases.length);
    for (const row of result) expect(row).toEqual({ error: expect.stringContaining('上下文') });
  });

  it('cannot open the listener when the provider, SDK or constructor site no longer matches', () => {
    const { adapter, launch, provider } = fakeRuntime();
    for (const paths of [{ ...adapter, sdk: adapter.sdk + '.other' }, { ...adapter, provider: adapter.provider + '.other' }]) {
      const child = launch([], paths);
      expect(child.status).not.toBe(0);
      expect(child.stderr).toMatch(/Unexpected Codex SDK|Codex provider not verified/);
    }
    for (const source of [providerCode.replace('new Codex()', 'new Codex({})'), providerCode + '\n// codex = new Codex();']) {
      writeFileSync(provider, source);
      const child = launch([]);
      expect(child.status).not.toBe(0);
      expect(child.stderr).toContain('Unsupported Codex provider');
    }
  }, 20_000);
});

describe('verified compatibility runtime only', () => {
  it('does not trust a version label alone or carry a runtime capability across restart', () => {
    const { entry, write } = fakeRuntime();
    const pkg = 'node_modules/@openai/';
    write(pkg + 'codex/package.json', '{"version":"0.179.0"}');
    write(pkg + 'codex/bin/codex.js', '');
    write(pkg + 'codex-linux-x64/package.json', '{}');
    write(pkg + 'codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-package.json',
      '{"version":"0.179.0","target":"x86_64-unknown-linux-musl","entrypoint":"bin/codex"}');
    const profile = { cloudcliEntry: entry, engines: ['codex'] } as ExecutionProfile;
    expect(verifiedCodexAdapter(profile)).toBeUndefined();
    const { a, b } = setup();
    const unverified = new GatewayState(dir);
    expect(effectiveFor(unverified, a.id, 'codex', 'alpha')).toMatchObject({ windowSupported: false, compactSupported: false });
    expect(() => resolveRunContext(unverified, b.id, 'codex', { model: 'beta' })).toThrow(/不支持/);
    expect(() => resolveRunContext(unverified, a.id, 'codex', raw)).toThrow(/不支持/);
    unverified.setContextPolicy({ ...unverified.contextPolicy, keys: {} });
    const untouched = sessionOptions(a, 'codex', raw);
    expect(applyCloudContext(unverified, untouched, resolveRunContext(unverified, a.id, 'codex', { model: 'alpha' })))
      .toEqual({ model: 'alpha', permissionMode: 'acceptEdits' });
  });

  it('reads the current thread after an edit and keeps estimated windows separate from SDK reports', async () => {
    let thread = 'first';
    const gateway = {
      cloud: { data: async () => ({ sessionId: thread }) },
      codexUsage: { context: (id: string) => ({ used: 23, total: id === 'first' ? 121600 : id === 'next' ? 95000 : 0 }) },
    } as unknown as Gateway;
    const page = { messages: [{ provider: 'codex' }], tokenUsage: { used: 50000, total: 200000 } };
    const read = () => Gateway.prototype.codexContext.call(gateway, 'same-session', page);
    expect(await read()).toMatchObject({ tokenUsage: { used: 23, total: 121600, reportedWindow: 121600 } });
    thread = 'next';
    expect(await read()).toMatchObject({ tokenUsage: { used: 23, total: 95000, reportedWindow: 95000 } });
    thread = 'unreported';
    expect(await read()).toEqual({ ...page, tokenUsage: { used: 23, total: 200000 } });
  });

  it('rejects client privilege escalation, stale revisions, unknown models and invalid ranges', () => {
    const { state, a, b, options } = setup();
    expect(() => options(a, { ...raw, model: 'beta' })).toThrow(/模型/);
    expect(() => options(a, { ...raw, model: undefined })).toThrow(/模型/);
    expect(() => options(a, { ...raw, contextRevision: 0 })).toThrow(/策略已更新/);
    expect(() => options(a, { ...raw, modelContextWindow: 160001 })).toThrow(/上限/);
    expect(() => options(a, { ...raw, modelAutoCompactTokenLimit: 115201 })).toThrow(/90%/);
    expect(() => resolveRunContext(state, a.id, 'codex', raw, 120000)).toThrow(/上限/);
    expect(() => options(b, { model: 'beta', modelContextWindow: 90000 })).toThrow(/未授权/);
    expect(() => options(b, { model: 'beta', modelAutoCompactTokenLimit: 30000 })).toThrow(/未授权/);
    expect(options(a, { model: 'alpha' }).srContext).toEqual({ model: 'alpha', window: 160000, compact: null });
    state.setContextPolicy({ ...state.contextPolicy, keys: {} });
    expect(() => options(a, raw)).toThrow(/未授权/);
    expect(options(a, { model: 'alpha', srContext: expected }).srContext).toEqual(inherited);
    expect(applyCloudContext(state, {}, resolveRunContext(state, a.id, 'native', raw))).toEqual({});
    expect(() => resolveRunContext(state, a.id, 'claude', raw)).toThrow(/不支持/);
  });
});

function schedule() {
  const { state, a } = setup();
  const path = a.projects[0]!, projectId = 'first', sessionId = 'one';
  const send = vi.fn(async (_frame: Frame, _confirm: boolean) => {});
  const ctx = {
    state, busy: () => false, admission: new Admission(() => state.limits),
    cloudModelLimit: vi.fn(async () => 180000), knownModelLimit: vi.fn(() => 180000),
    cloud: { data: async () => ({ sessions: [] }) },
    ownership: { refreshSession: async () => ({ path, provider: 'codex' }), allProjects: async () => [{ projectId, path }] },
    hostSsh: { alias: () => 'pc', configPath: () => '/never' },
    hub: { notifyAll: vi.fn(), notifyWatchers: vi.fn(), runDispatched: vi.fn(), announceContext: vi.fn(), gatewaySender: vi.fn(async () => send) },
    stopGuard: { cancel: vi.fn() },
  };
  const open = () => new ScheduledQueue(dir, ctx as unknown as ConstructorParameters<typeof ScheduledQueue>[1], vi.fn());
  const original = open();
  const plan = original.create(a, { sessionId, projectId, projectPath: path, provider: 'codex', content: 'fixture',
    scheduledFor: new Date(100).toISOString(), mobile: true, folderRevision: 0 }, raw, 180000);
  original.stop();
  return { state, a, send, ctx, plan, queue: open() };
}

describe('scheduled Codex settings', () => {
  it('stores only checked overrides and reconstructs the private marker at dispatch after restart', async () => {
    const { state, queue, a, plan, send, ctx } = schedule();
    expect(plan.options).toEqual({ model: raw.model, permissionMode: 'acceptEdits',
      modelContextWindow: raw.modelContextWindow, modelAutoCompactTokenLimit: raw.modelAutoCompactTokenLimit });
    await queue.runDue(200);
    expect(ctx.cloudModelLimit).toHaveBeenCalledWith(a, 'codex', plan.options);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].options).toEqual({ model: 'alpha', permissionMode: 'acceptEdits', srContext: expected });
    expect(ctx.hub.announceContext).toHaveBeenCalledWith(a.id, plan.sessionId,
      expect.objectContaining({ modelContextWindow: 128000, modelAutoCompactTokenLimit: 90000, contextRevision: state.contextRevision }));
    expect(queue.list(a.id)).toHaveLength(0);
  });

  it('checks the latest model limit synchronously after waiting for a sender', async () => {
    const { queue, a, ctx, send } = schedule();
    ctx.hub.gatewaySender.mockImplementationOnce(async () => {
      ctx.knownModelLimit.mockReturnValue(100000);
      return send;
    });
    await queue.runDue(200);
    expect(send).not.toHaveBeenCalled();
    expect(queue.list(a.id)).toMatchObject([{ status: 'failed', failureReason: expect.stringMatching(/上限/) }]);
    expect(ctx.admission.isActive('one')).toBe(false);
  });

  it.each([
    { event: { kind: 'error', seq: 1, content: 'upstream detail' }, accepted: false },
    { event: { kind: 'complete', seq: 1, exitCode: 1 }, accepted: false },
    { event: { kind: 'complete', seq: 1, aborted: true }, accepted: false },
    { event: { kind: 'complete', seq: 1, exitCode: 0 }, accepted: true },
    { event: { kind: 'text', seq: 1, role: 'assistant' }, accepted: true },
  ])('handles the first provider event $event without retrying', async ({ event, accepted }) => {
    const { queue, a, ctx, send } = schedule();
    const socket = new Wire();
    const hub = new ChatHub({
      ...ctx, cloud: { openSocket: async () => socket }, interjections: { sessionFinished: vi.fn() },
    } as unknown as ChatContext);
    try {
      send.mockImplementation(await hub.gatewaySender());
      const due = queue.runDue(200);
      await vi.waitFor(() => expect(socket.frames).toHaveLength(1));
      socket.receive({ kind: 'text', seq: 1, sessionId: 'unrelated' });
      socket.receive({ kind: 'chat_subscribed', seq: 0, sessionId: 'one' });
      socket.receive({ sessionId: 'one', ...event });
      if (event.kind !== 'complete') socket.receive({ kind: 'complete', sessionId: 'one', seq: 2, exitCode: accepted ? 0 : 1 });
      await due;
      await queue.runDue(300);
      expect(socket.frames).toHaveLength(1);
      if (accepted) expect(queue.list(a.id)).toHaveLength(0);
      else expect(queue.list(a.id)).toMatchObject([{ status: 'failed', failureReason: expect.stringMatching(/拒绝|失败/) }]);
      expect(ctx.admission.isActive('one')).toBe(false);
    } finally { hub.closeAll(); }
  });

  it.each(['policy', 'model'])('does not execute after a %s change before the timer fires', async change => {
    const { state, queue, a, send, ctx } = schedule();
    if (change === 'policy') state.setContextPolicy(state.contextPolicy);
    else ctx.cloudModelLimit.mockResolvedValue(100000);
    await queue.runDue(200);
    expect(send).not.toHaveBeenCalled();
    expect(queue.list(a.id)).toMatchObject([{ status: 'failed', failureReason: expect.stringMatching(/上限|策略已更新/) }]);
  });
});

describe('legacy policy compatibility', () => {
  it.each([true, false])('reads old Codex ratios (enabled=%s) but never grants them on a turn or new write', enabled => {
    const { a } = setup();
    const path = join(dir, 'state.json');
    const old = JSON.parse(readFileSync(path, 'utf8'));
    old.contextPolicy = { enabled, revision: 2, keys: {},
      server: [{ engine: 'codex', model: '*', defaultWindow: 100000, defaultCompact: 95000 }] };
    writeFileSync(path, JSON.stringify(old));
    const controller = new GatewayState(dir);
    const worker = new GatewayState(join(dir, 'worker'), undefined, {codexContext:true});
    worker.installExecution({
      user: controller.user(a.userId!), limits: controller.limits, contextPolicy: controller.contextPolicy,
      keys: controller.keys().map(k => ({ ...k, digest: k.id + '0'.repeat(48) })),
    });
    for (const state of [controller, worker]) {
      expect(state.contextPolicy).toEqual(old.contextPolicy);
      expect(() => state.setContextPolicy(state.contextPolicy)).toThrow(/90%/);
      expect(() => resolveRunContext(state, a.id, 'codex', raw)).toThrow();
      const run = () => resolveRunContext(state, a.id, 'codex', { model: 'alpha' });
      if (enabled) expect(run).toThrow(state.cloudContext.codexContext ? /90%/ : /不支持/);
      else {
        expect(run()).toEqual({ engine: 'codex', model: 'alpha', contextRevision: 2, contextManaged: false });
        expect(effectiveFor(state, a.id, 'codex', 'alpha')).toMatchObject({ canWindow: false, canCompact: false });
      }
    }
    old.contextPolicy.keys['0'.repeat(16)] = [];
    writeFileSync(path, JSON.stringify(old));
    expect(() => new GatewayState(dir)).toThrow(/不存在的 Key/);
  });
});

class Wire extends EventEmitter {
  readyState = 1;
  frames: Frame[] = [];
  send(raw: string) { this.frames.push(JSON.parse(raw)); }
  close() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit('close');
  }
  receive(frame: Frame) { this.emit('message', JSON.stringify(frame), false); }
}

function chats() {
  const { state, a, b } = setup();
  const client = new Wire(), upstream = new Wire();
  const admission = new Admission(() => state.limits);
  const known = vi.fn(() => 180_000);
  const hub = new ChatHub({
    state, admission, cloud: { openSocket: async () => upstream },
    ownership: { ownsSession: async () => true, sessionPath: async () => a.projects[0], sessionProvider: async () => 'codex' },
    stopGuard: { cancel: vi.fn() }, tunnels: { dropPeer: vi.fn(), scheduleStop: vi.fn() },
    loadNativeModels: vi.fn(async () => []), knownModelLimit: known,
  } as unknown as ChatContext);
  hub.attach(client as unknown as WebSocket, a, true);
  const send = (options: Frame, id = 'first') =>
    client.receive({ type: 'chat.send', content: 'fixture', sessionId: 'chat', clientMessageId: id, options });
  const wait = async (kind: string) => vi.waitFor(() => {
    const frame = client.frames.find(f => f.kind === kind);
    expect(frame).toBeDefined();
    return frame!;
  }, { timeout: 2_000, interval: 10 });
  return { client, upstream, hub, state, a, b, admission, known, send, wait };
}

describe('CloudCLI chat dispatch', () => {
  it('derives settings only on the private send and preserves overrides for an interjection retry', async () => {
    const { hub, admission, send, client, upstream, wait } = chats();
    try {
      send(raw);
      await wait('cf_dispatched');
      expect(upstream.frames.map(f => f.options)).toEqual([{ model: 'alpha', permissionMode: 'acceptEdits', srContext: expected }]);
      expect(await wait('cf_run_context')).toMatchObject({ engine: 'codex', model: 'alpha',
        modelContextWindow: 128000, modelAutoCompactTokenLimit: 90000 });
      admission.release('chat');
      client.receive({ type: 'cf.interject', sessionId: 'chat', content: 'next', clientMessageId: 'follow' });
      expect((await wait('cf_interject_fallback')).options).toEqual({
        model: 'alpha', permissionMode: 'acceptEdits', folderRevision: 0, contextRevision: 1,
        modelContextWindow: 128000, modelAutoCompactTokenLimit: 90000,
      });
      expect(JSON.stringify(client.frames)).not.toContain('srContext');
    } finally { hub.closeAll(); }
  });

  it.each(['revision', 'model'])('rechecks the %s before sending a queued message', async change => {
    const { hub, admission, state, a, known, send, upstream, wait } = chats();
    try {
      state.setLimits({ codexPerKey: 1 });
      admission.markRunning('busy', a.id, 'codex');
      send(raw);
      await wait('cf_queued');
      if (change === 'revision') state.setContextPolicy(state.contextPolicy);
      else known.mockReturnValue(100000);
      admission.release('busy');
      expect(await wait('protocol_error')).toMatchObject({ code: 'INVALID_OPTIONS', sessionId: 'chat' });
      expect(upstream.frames).toHaveLength(0);
    } finally { hub.closeAll(); }
  });
});

// 由 test_codex_context.py 放在隔离目录充当入口。这里没有真实的 Codex 可执行文件。
import assert from 'node:assert/strict';
import processApi from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';

const mode = process.argv[2];
const enabled = mode === 'supported' || mode === 'older-routes' || mode === 'older-channel';
const pkg = 'node_modules/@openai/codex-' + process.platform + '-' + process.arch;
const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const target = { linux: 'unknown-linux-musl', win32: 'pc-windows-msvc', darwin: 'apple-darwin' }[process.platform];
const vendor = pkg + '/vendor/' + arch + '-' + target;
mkdirSync(vendor + '/bin', { recursive: true });
writeFileSync(pkg + '/package.json', '{}');
writeFileSync(vendor + '/codex-package.json', '{}');
writeFileSync(vendor + '/bin/' + (process.platform === 'win32' ? 'codex.exe' : 'codex'), '');

// 拦截 SDK 真正调用 CLI 的边界，断言最终参数而非仅检查构造器。
const calls = [];
const updates = [];
const bindings = new Map([['B', 'native-B']]);
let savedGoal = null;
function goalServer() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
  const thread = { id: 'native-goal', cwd: process.cwd() };
  let loaded = false;
  child.stdin.on('data', raw => {
    const { id, method, params } = JSON.parse(String(raw));
    if (method === 'initialized') return;
    let result = {};
    if (method === 'thread/start') { loaded = true; result = { thread }; }
    else if (method === 'thread/read') { assert.equal(params.includeTurns, false); result = { thread }; }
    else if (method === 'thread/goal/get') result = { goal: savedGoal };
    else if (method === 'thread/goal/set') {
      assert.equal(params.threadId, thread.id);
      assert.equal(params.origin, 'user');
      // 目标进入 active 时应用线程必须已卸载，避免创建一轮不受监控的请求。
      if (params.status === 'active') assert.equal(loaded, false);
      updates.push(params.status);
      savedGoal = { ...savedGoal, ...params };
      result = { goal: savedGoal };
    } else assert.equal(method, 'initialize');
    child.stdout.write(JSON.stringify({ id, result }) + '\n');
  });
  child.stdin.on('finish', () => { child.stdout.end(); child.emit('close', 0); });
  return child;
}
processApi.execFile = (_bin, _args, _options, callback) => callback(null, '  --effort <level>');
processApi.spawn = (_bin, args) => {
  if (args[1] === 'app-server') return goalServer();
  calls.push(args);
  const p = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: null, kill() {},
  });
  setImmediate(() => {
    p.stdout.end('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n');
    p.emit('exit', 0, null);
  });
  return p;
};
syncBuiltinESMExports();

const { CodexProviderAuth } = await import('./modules/providers/list/codex/codex-auth.provider.js');
const { codexRuntime } = await import('./modules/providers/list/codex/codex-runtime.provider.js');
const auth = new CodexProviderAuth();
auth.checkInstalled = () => ({ installed: true, version: '0.180.0' });
auth.checkCredentials = async () => ({ authenticated: true });
assert.equal((await auth.getStatus()).smartRouterContext, enabled ? 1 : undefined, mode);
assert.equal((await auth.getStatus()).smartRouterGoals, enabled ? 1 : undefined, mode);
assert.equal(Boolean((await auth.getStatus()).smartRouterTurn), mode === 'supported', mode);
auth.checkInstalled = () => ({ installed: true, version: '0.179.0' });
assert.equal((await auth.getStatus()).smartRouterContext, undefined);

async function run(sessionId, model, options, selected = model) {
  const sent = [];
  const writer = { isWebSocketWriter: true, send: frame => sent.push(frame), setSessionId: value => bindings.set(sessionId, value) };
  await codexRuntime.run('hello', { sessionId, model, ...options }, writer, {
    resolveProviderSessionId: id => bindings.get(id) ?? null,
    resolveResumeModel: async () => selected,
    getProviderModels: async () => ({ OPTIONS: [{ value: selected, effort: { values: [{ value: 'high' }, { value: 'persistent' }] } }] }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });
  return sent.find(m => m.kind === 'complete')?.exitCode;
}

const overrides = args => args.filter(s => /^model_(context_window|auto_compact_token_limit)=/.test(s));
assert.equal(await run('plain', 'm0', {}), 0);
assert.deepEqual(overrides(calls.pop()), []);
if (enabled) {
  const codes = await Promise.all([
    run('A', 'm1', { modelContextWindow: 400000, modelAutoCompactTokenLimit: 350000, effort: 'high', config: { model_provider: 'blocked' } }),
    run('B', 'm2', { modelAutoCompactTokenLimit: 98000, effort: 'persistent' }),
    run('C', 'm3', { modelContextWindow: 128000 }),
    run('D', 'm4', {}),
  ]);
  assert.deepEqual(codes, [0, 0, 0, 0]);
  const byModel = id => calls.find(args => args[args.indexOf('--model') + 1] === id);
  assert.deepEqual(overrides(byModel('m1')), ['model_context_window=400000', 'model_auto_compact_token_limit=350000']);
  assert.equal(byModel('m1').includes('high'), true);
  assert.deepEqual(overrides(byModel('m2')), ['model_auto_compact_token_limit=98000']);
  assert.equal(byModel('m2')[byModel('m2').indexOf('--effort') + 1], 'persistent');
  assert.deepEqual(byModel('m2').slice(-3), ['resume', '--', 'native-B']);
  assert.deepEqual(overrides(byModel('m3')), ['model_context_window=128000']);
  assert.deepEqual(overrides(byModel('m4')), []);
  assert.equal(calls.flat().some(s => s.includes('blocked')), false);
  assert.equal(await run('B', 'm2', {}), 0);
  assert.deepEqual(overrides(calls.pop()), []);

  const previous = console.error;
  console.error = () => {};
  try {
    if (mode === 'supported') {
      assert.equal(await run('E','m5',{smartRouterRun:'1'.repeat(48), smartRouterServiceTier:'priority'},'m6'),1);
      assert.equal(await run('E','m5',{smartRouterRun:'malformed',goal:{objective:'must not persist'}}),1);
      assert.equal(savedGoal,null);
    }
    assert.equal(await run('E', 'm5', { modelContextWindow: '1' }), 1);
    assert.equal(await run('E', 'm5', { modelContextWindow: 100, modelAutoCompactTokenLimit: 91 }), 1);
    assert.equal(await run('E', 'm5', { modelContextWindow: 5000 }, 'm6'), 1);
    assert.equal(calls.length, 4);
    assert.equal(await run('G', 'm1', { goal: { objective: 'Build', tokenBudget: 2000 }, modelContextWindow: 128000 }), 0);
    const first = calls.pop();
    assert.deepEqual(first.slice(-3), ['resume', '--', 'native-goal']);
    assert.deepEqual(overrides(first), ['model_context_window=128000']);
    assert.deepEqual(updates, ['paused', 'active']);
    assert.equal(savedGoal.objective, 'Build');
    assert.equal(savedGoal.tokenBudget, 2000);
    assert.equal(await run('G', 'm1', { goal: { objective: 'Do not replace' } }), 1);
    assert.equal(await run('H', 'm1', { goal: { objective: 'Other', threadId: 'native-goal' } }), 1);
    assert.equal(savedGoal.objective, 'Build');
    assert.deepEqual(updates, ['paused', 'active']);
    assert.equal(calls.length, 4);
  } finally {
    console.error = previous;
  }
}
console.log('OK', mode, process.version);

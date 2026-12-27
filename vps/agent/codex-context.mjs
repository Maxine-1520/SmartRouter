/**
 * 仅由部署模块给 CloudCLI 服务的 Node 主进程预加载。1.37.7 的 WebSocket
 * 已将 options 传给 queryCodex，但 new Codex() 未接收 SDK 的 config。
 * 核验 npm 发布文件后，只在内存中接入这个构造点和能力探测；不改 node_modules、
 * process.env 或工作用户的 config.toml。换版本须重新核对下面的摘要和入口。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const cloud = new URL('./node_modules/@cloudcli-ai/cloudcli/', import.meta.url);
const server = new URL('dist-server/server/', cloud);
const codex = new URL('modules/providers/list/codex/', server);
const version = '0.180.0';

// The writer belongs to exactly one run. An interrupt can arrive while
// CloudCLI is still resolving the model, before an abort controller exists.
// A later run on the same session has a different writer.
const interrupted = new WeakSet();
export const wasInterrupted = writer => interrupted.has(writer);
export const interruptWriter = writer => interrupted.add(writer);
const sha256 = (body) => createHash('sha256').update(body).digest('hex');
const metadata = (path) => JSON.parse(readFileSync(path, 'utf8'));
let ready = false;
let launcher;
let turns;
let nativeRoutes = false;
try {
  const api = await import('./codex-turn.mjs');
  if (![api.nativeEvents, api.steerTurn, api.waitPrevious, api.shutdown,
        api.inputRequests?.resolve, api.inputRequests?.listPending].every(fn => typeof fn === 'function')) {
    throw new Error('incomplete turn adapter');
  }
  turns = api;
} catch {
  console.warn('[SmartRouter] 未安装同轮补充组件，保留 SDK 运行方式。');
}
export const inputRequests = {
  listPending: sessionId => turns?.inputRequests.listPending(sessionId) ?? [],
  resolve: (requestId, decision) => turns?.inputRequests.resolve(requestId, decision) ?? false,
};
export const turnProtocol = installedVersion => nativeRoutes && turns ? contextProtocol(installedVersion) : undefined;
export function steerTurn(sessionId, request) {
  return ready && nativeRoutes && turns ? turns.steerTurn(sessionId, request) : { state:'unsupported' };
}
export async function prepareTurn(options, sessionId, model, selectedModel, signal) {
  if (options.smartRouterRun === undefined) return;
  if (!ready || !nativeRoutes || !turns || !/^[0-9a-f]{48}$/.test(options.smartRouterRun)) {
    throw new Error('服务器的原生运行组件已变更，请重新连接');
  }
  if (options.smartRouterPlan !== undefined && (options.smartRouterPlan !== true || options.goal !== undefined ||
      !options.model || options.model !== model || model !== selectedModel?.value)) {
    throw new Error('请检查模型，计划与目标不能同时提交');
  }
  const tier = options.smartRouterServiceTier;
  if (tier !== undefined && tier !== 'default' && tier !== 'priority') throw new Error('不支持该速度');
  if (tier === 'priority' && (!options.model || options.model !== model || model !== selectedModel?.value)) {
    throw new Error('快速模式与当前模型不符，请重新选择模型');
  }
  await turns.waitPrevious(sessionId, signal);
}
export function openTurn(args) {
  if (!ready || !nativeRoutes || !turns) throw new Error('服务器的原生运行组件已变更，请重新连接');
  if (args.serviceTier !== undefined && !['priority','default'].includes(args.serviceTier)) throw new Error('不支持该速度');
  return { events:turns.nativeEvents({ ...args, launcher }) };
}

// 在实际加载的 runtime 内解析 SDK，避免将顶层安装误认为嵌套依赖。
export function checkSdk(entry) {
  try {
    const sdk = new URL(entry);
    const info = metadata(new URL('../package.json', sdk));
    const resolve = nodeModule.createRequire(sdk).resolve;
    const cli = metadata(resolve('@openai/codex/package.json'));
    launcher = resolve('@openai/codex/bin/codex.js');
    ready = info.name === '@openai/codex-sdk' && info.version === version &&
      cli.name === '@openai/codex' && cli.version === version &&
      sha256(readFileSync(sdk)) === 'aebb954760774e502e1c58be8cb9b749872665e9c3932539b598911e16599379';
  } catch {
    ready = false;
  }
}

export function contextProtocol(installedVersion) {
  return ready && installedVersion === version ? 1 : undefined;
}

// 直接访问 CloudCLI 的连接也只能传这两个数值。每个调用都创建独立配置，
// 不能透传客户端提供的任意 --config、执行路径、环境变量或跨轮的共享状态。
export function contextOptions(options, resolvedModel, selectedModel) {
  const { model, modelContextWindow: window, modelAutoCompactTokenLimit: limit } = options;
  if (window === undefined && limit === undefined) return undefined;
  if (!ready) throw new Error('此版本的 Codex 不支持自定义上下文，请恢复默认值');
  if (typeof model !== 'string' || !model || model.length > 256 || model.trim() !== model ||
      model !== resolvedModel || model !== selectedModel?.value) {
    throw new Error('上下文设置与当前模型不符，请重新选择模型');
  }
  if ([window, limit].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1)) ||
      (window !== undefined && limit !== undefined && BigInt(limit) * 10n > BigInt(window) * 9n)) {
    throw new Error('上下文窗口或自动压缩阈值无效');
  }
  const config = {};
  if (window !== undefined) config.model_context_window = window;
  if (limit !== undefined) config.model_auto_compact_token_limit = limit;
  return { config };
}

// 只用于用户主动创建目标的首轮。每个 app-server 在结束时关闭 stdin 并等待退出，
// 避免与随后 SDK 的 exec resume 抢同一条会话的写锁。这里永远不调用 turn/start。
async function withGoalServer(signal, work) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [launcher, 'app-server'], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached:process.platform !== 'win32', signal,
  });
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const closed = new Promise(resolve => child.once('close', resolve));
  const fail = () => { reader.close(); child.kill(); };
  child.on('error', () => reader.close());
  child.stdin.on('error', fail);
  reader.on('error', fail);
  const timer = setTimeout(fail, 20_000);
  let id = 0;
  const write = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const call = async (method, params) => {
    signal.throwIfAborted();
    write({ method, id: ++id, params });
    while (true) {
      const line = await lines.next();
      signal.throwIfAborted();
      if (line.done) throw new Error('Codex 目标服务提前退出或超时，请重试');
      let response;
      try { response = JSON.parse(line.value); } catch { continue; }
      if (response?.id !== id || response.method) continue;
      if (response.error) throw new Error('Codex 未能设置目标，请检查该会话是否空闲、服务器是否支持目标');
      return response.result;
    }
  };
  try {
    await call('initialize', { clientInfo: { name: 'smartrouter-goals', version: '1' } });
    write({ method: 'initialized', params: {} });
    return await work(call);
  } finally {
    clearTimeout(timer);
    reader.close();
    if (turns) await turns.shutdown(child,closed);
    else {
      child.stdin.end();
      let stop;
      await Promise.race([closed,new Promise(resolve => { stop = setTimeout(() => { child.kill(); resolve(); }, 3_000); })]);
      clearTimeout(stop);
    }
  }
}

// 新会话先以 paused 落盘。只对未加载的原生线程设 active，这样不会在 CloudCLI
// 之外触发自动 turn。原生 ID 一律由 CloudCLI 查询或由 Codex 新建，绝不接受客户端指定。
export async function beginGoal({ options, sessionId, providerSessionId, model, cwd, context, ws, signal }) {
  const goal = options.goal;
  if (!ready || !sessionId || typeof ws.setSessionId !== 'function') throw new Error('当前运行环境不支持创建目标');
  if (!goal || typeof goal.objective !== 'string' || !goal.objective.trim() || [...goal.objective].length > 4_000 ||
      (goal.tokenBudget != null && (!Number.isSafeInteger(goal.tokenBudget) || goal.tokenBudget < 1)) ||
      Object.keys(goal).some(k => k !== 'objective' && k !== 'tokenBudget')) throw new Error('目标参数无效');
  const spec = { objective: goal.objective.trim(), tokenBudget: goal.tokenBudget ?? null };
  const verify = (thread, expectedId) => {
    if (!thread || !/^[\w-]{8,80}$/.test(thread.id) || (expectedId && thread.id !== expectedId) ||
        !thread.cwd || relative(cwd, thread.cwd) || thread.ephemeral || thread.threadSource === 'subagent') {
      throw new Error('目标与当前会话或项目不匹配');
    }
    return thread.id;
  };
  const threadId = providerSessionId || await withGoalServer(signal, async call => {
    const started = await call('thread/start', { cwd, model, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: false });
    const id = verify(started?.thread);
    const saved = await call('thread/goal/set', { threadId: id, origin: 'user', ...spec, status: 'paused' });
    if (saved?.goal?.threadId !== id || saved.goal.status !== 'paused') throw new Error('无法保存新会话的目标');
    return id;
  });
  if (!providerSessionId) ws.setSessionId(threadId);
  await withGoalServer(signal, async call => {
    const read = await call('thread/read', { threadId, includeTurns: false });
    verify(read?.thread, threadId);
    const { goal: previous } = await call('thread/goal/get', { threadId });
    if (providerSessionId && previous?.status !== 'complete' && previous !== null) throw new Error('会话已有未完成的目标，请先编辑或清除');
    if (!providerSessionId && (previous?.status !== 'paused' || previous.objective !== spec.objective)) throw new Error('新会话目标已更改，请刷新重试');
    if (context.resolveProviderSessionId(sessionId) !== threadId) throw new Error('会话关联已变化，请刷新后重试');
    const update = { threadId, origin: 'user', status: 'active', ...(providerSessionId ? spec : {}) };
    const result = await call('thread/goal/set', update);
    if (result?.goal?.threadId !== threadId || result.goal.status !== 'active') throw new Error('未能激活当前目标');
  });
  signal.throwIfAborted();
  return threadId;
}

function install() {
  if (!isMainThread || !process.argv[1] || pathToFileURL(process.argv[1]).href !== new URL('index.js', server).href) return;
  if (typeof nodeModule.registerHooks !== 'function' || metadata(new URL('package.json', cloud)).version !== '1.37.7') return;

  const runtime = new URL('codex-runtime.provider.js', codex);
  const auth = new URL('codex-auth.provider.js', codex);
  const runSource = readFileSync(runtime, 'utf8');
  const authSource = readFileSync(auth, 'utf8');
  if (sha256(runSource) !== '25f3b640cdec28326cb416f1d464e503056a160126476a9c1def5604ae252fba' ||
      sha256(authSource) !== 'f87ae5e6b491d31a3913e57aa5e95460376d74b8367585d6dac21b2130c57419') return;

  const routes = new URL('modules/providers/provider.routes.js', server);
  const chat = new URL('modules/websocket/services/chat-websocket.service.js', server);
  let chatSource;
  let routesSource;
  try {
    const channel = readFileSync(chat, 'utf8');
    if (sha256(channel) === '58ec3d159405399fedca9f450f81e64818bfba1e89e78b7c6bf73e28ec02fb11') chatSource = channel;
    const file = readFileSync(routes, 'utf8');
    if (turns && chatSource && sha256(file) === '6b0c65ed1fc14572ef4e0e442009326270ed1ee2c61e9ba2bc29a1016e8c9c09') {
      routesSource = file;
      nativeRoutes = true;
    }
  } catch { /* Legacy SDK mode without native steering. */ }

  const self = JSON.stringify(import.meta.url);
  const modules = new Map([
    [runtime.href, 'import { checkSdk, contextOptions, beginGoal, openTurn, prepareTurn, inputRequests, wasInterrupted } from ' + self + ';\n' +
      "checkSdk(import.meta.resolve('@openai/codex-sdk'));\n" +
      runSource.replace('const providerSessionId =', 'let providerSessionId =')
        .replace('abort: abortCodexSession,', 'abort: abortCodexSession, permissions:inputRequests,')
        .replace('codex = new Codex();', `
          if (wasInterrupted(ws)) return;
          if (options.smartRouterRun !== undefined) {
            activeCodexSessions.set(sessionId, { status:'running', abortController, startedAt:new Date().toISOString() });
            await prepareTurn(options, sessionId, resolvedModel, selectedModel, abortController.signal);
          }
          const contextProfile = contextOptions(options, resolvedModel, selectedModel);
          codex = options.smartRouterRun === undefined ? new Codex(contextProfile) : null;
          if (options.goal !== undefined) {
            activeCodexSessions.set(sessionId, { status: 'running', abortController, startedAt: new Date().toISOString() });
            providerSessionId = await beginGoal({
              options, sessionId, providerSessionId, model: resolvedModel, cwd: workingDirectory,
              context, ws, signal: abortController.signal
            });
            capturedSessionId = providerSessionId;
          }
        `)
        // The normalizer also emits a terminal frame for turn_complete. Wait
        // for the runtime's real exitCode, after usage and writer shutdown.
        .replace('const normalizedMsgs = context.normalizeMessage(transformed,',
          "const normalizedMsgs = event.type === 'turn.completed' ? [] : context.normalizeMessage(transformed.itemType === 'reasoning' ? { ...transformed, isReasoning:true } : transformed,")
        .replace("if (session) {", "if (session?.abortController === abortController) {")
        .replace("const wasAborted = session?.status === 'aborted' ||", "const wasAborted = abortController.signal.aborted || session?.status === 'aborted' ||")
        .replace('if (providerSessionId) {', 'if (!codex) { thread = { id:providerSessionId }; } else if (providerSessionId) {')
        .replace(/const streamedTurn = await thread\.runStreamed\(turnInput, \{\s*signal: abortController\.signal\s*\}\);/,
          `const streamedTurn = options.smartRouterRun === undefined
             ? await thread.runStreamed(turnInput, { signal:abortController.signal })
             : openTurn({ sessionId, previous:providerSessionId, run:options.smartRouterRun,
                 options:threadOptions, input:turnInput, signal:abortController.signal, config:contextProfile?.config,
                 planning:options.smartRouterPlan, serviceTier:options.smartRouterServiceTier, stream:part => sendMessage(ws, createNormalizedMessage({
                   ...part, sessionId:capturedSessionId || sessionId, provider:'codex'
                 })) });`)],
    [auth.href, 'import { contextProtocol, turnProtocol } from ' + self + ';\n' +
      authSource.replace('installedVersion,', 'installedVersion, smartRouterContext: contextProtocol(installedVersion), smartRouterGoals: contextProtocol(installedVersion), smartRouterTurn: turnProtocol(installedVersion),')],
  ]);
  if (chatSource) {
    // Stop before admission, during an edit lookup, or while resolving
    // catalog information without starting another provider turn.
    modules.set(chat.href, 'import { wasInterrupted, interruptWriter } from ' + self + ';\n' +
      'const pendingEdits = new Map();\n' +
      chatSource
        .replace('await beforeRun?.(run);', `await beforeRun?.(run);
          if (provider === 'codex' && (wasInterrupted(run.writer) || run.status !== 'running')) return;`)
        .replace('chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });',
          'if (!wasInterrupted(run.writer)) chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });')
        .replace('const success = await dependencies.runtime.abort(run.provider, sessionId);', `
          if (run.provider === 'codex') interruptWriter(run.writer);
          let success = false;
          try { success = await dependencies.runtime.abort(run.provider, sessionId); }
          catch (error) { if (run.provider !== 'codex') throw error; }
        `)
        .replace('const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);', `
          const ticket = { ws };
          if (provider === 'codex') {
            if (pendingEdits.has(sessionId) || chatRunRegistry.isProcessing(sessionId)) {
              sendProtocolError(ws, 'RUN_IN_PROGRESS', 'Session is already running.', sessionId);
              return;
            }
            pendingEdits.set(sessionId, ticket);
          }
          let anchor;
          try {
            anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
          } finally {
            if (pendingEdits.get(sessionId) === ticket) pendingEdits.delete(sessionId);
          }
          if (ticket.stopped) return;`)
        .replace("if (!run || run.status !== 'running') {", `if (!run || run.status !== 'running') {
          const ticket = pendingEdits.get(sessionId);
          if (ticket) {
            ticket.stopped = true;
            pendingEdits.delete(sessionId);
            for (const connection of new Set([ticket.ws, ws])) {
              sendJson(connection, { kind:'complete', provider:'codex', sessionId, aborted:true, exitCode:1 });
            }
            return;
          }`));
  }
  if (nativeRoutes) {
    modules.set(routes.href, 'import { steerTurn } from ' + self + ';\n' +
      routesSource.replace("router.get('/sessions/:sessionId/provider-id',", `
        router.post('/sessions/:sessionId/smartrouter-turn', asyncHandler(async (req, res) => {
          const sessionId = parseSessionId(req.params.sessionId);
          res.json(createApiSuccessResponse(await steerTurn(sessionId, req.body)));
        }));
        router.get('/sessions/:sessionId/provider-id',`));
  }
  const hooks = nodeModule.registerHooks({
    load(url, context, nextLoad) {
      const source = modules.get(url);
      if (!source) return nextLoad(url, context);
      modules.delete(url);
      if (!modules.size) hooks.deregister();
      return { format: 'module', shortCircuit: true, source };
    },
  });
}

try {
  install();
} catch {
  // 可选适配不可用时不宣告能力，保留 CloudCLI 原有启动和对话路径。
  console.warn('[SmartRouter] 上下文配置适配器不可用，继续使用 Codex 默认设置。');
}

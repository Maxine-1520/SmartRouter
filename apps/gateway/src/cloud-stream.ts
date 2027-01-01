import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as modules from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CodexChannel, type NativeFrame as Frame } from './codex-channel.js';
import { accessRequest, verifiedAccess } from './native-access.js';

// CloudCLI 1.37.7 keeps the app ID, run registry, transcript indexing and abort
// controller. Only its per-turn transport changes. Never retry a started turn.
interface ThreadOptions {
  workingDirectory: string;
  model?: string;
  modelReasoningEffort?: string;
  sandboxMode: string;
  approvalPolicy: string;
}
interface Exec { executablePath: string; pathDirs: string[]; configOverrides?: Frame }

function compatItem(item: Frame, done: boolean) {
  const base = { id: item.id, status: done ? item.status ?? 'completed' : 'in_progress' };
  switch (item.type) {
    case 'agentMessage':
    case 'plan':
      return done && { ...base, type: 'agent_message', text: item.text };
    case 'reasoning':
      return done && Array.isArray(item.summary) && item.summary.length &&
        { ...base, type: 'reasoning', text: item.summary.join('\n') };
    case 'commandExecution':
      return { ...base, type: 'command_execution', command: item.command, aggregated_output: item.aggregatedOutput, exit_code: item.exitCode };
    case 'fileChange':
      return done && { ...base, type: 'file_change', changes: Array.isArray(item.changes)
        ? item.changes.map(c => ({ path: c.path, kind: c.kind?.type ?? 'update' })) : [] };
    case 'mcpToolCall':
      return { ...item, ...base, type: 'mcp_tool_call' };
    case 'webSearch':
      return done && { ...base, type: 'web_search', query: item.query };
  }
}

/** The exec JSONL protocol delivers assistant text only on item.completed.
 * Use the same resolved executable and thread, through its stdio App Server. */
export async function* streamTurn(exec: Exec, options: ThreadOptions, resume: string | undefined,
    input: string | Frame[], signal: AbortSignal): AsyncGenerator<Frame> {
  const { workingDirectory: cwd, sandboxMode, approvalPolicy, model, modelReasoningEffort: effort } = options;
  const full = sandboxMode === 'danger-full-access';
  if ((!full && sandboxMode !== 'workspace-write') || (full && approvalPolicy !== 'never') ||
      !['never','on-request'].includes(approvalPolicy)) throw Error('不支持的 Codex 权限组合');
  if (signal.aborted) return;
  const request = accessRequest(cwd, false, !full && approvalPolicy === 'never', false, full);
  const config = { ...('config' in request ? request.config : {}), ...exec.configOverrides };
  const settings = { ...request, model, config };
  const parts = (typeof input === 'string' ? [{ type: 'text', text: input }] : input).map((p: Frame) => {
    if (p.type === 'local_image' && typeof p.path === 'string') return { type: 'localImage', path: p.path };
    if (p.type === 'text' && typeof p.text === 'string') return { ...p, text_elements: [] };
    throw Error('Codex 输入格式无效');
  });
  let threadId: string | undefined, turnId: string | undefined;
  let wake: (() => void) | undefined, ended = false, usage: Frame | undefined;
  const events: Frame[] = [];
  const push = (event: Frame) => { events.push(event); wake?.(); };
  const env = { ...process.env, PATH: [...(exec.pathDirs ?? []), process.env.PATH].join(':') };
  const rpc = new CodexChannel([exec.executablePath], cwd, undefined, {
    closed() { ended = true; wake?.(); },
    event(method, p, id) {
      // Like non-interactive exec, this adapter never grants reverse requests.
      if (id !== undefined) return rpc.reply(id);
      if (ended || signal.aborted || !threadId || p.threadId !== threadId) return;
      if (method === 'turn/started') {
        const value = (p.turn as Frame)?.id;
        if (!turnId && typeof value === 'string') turnId = value;
      } else if (method === 'turn/completed') {
        const turn = p.turn as Frame;
        if (!turnId || turn?.id !== turnId) return;
        ended = true;
        if (turn.status === 'completed') push({ type: 'turn.completed', usage });
        else push({ type: 'turn.failed', error: { message: 'Codex 未完成本轮请求' } });
      } else if (turnId && p.turnId === turnId) {
        if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') {
          if (typeof p.delta === 'string' && p.delta) push({ type: 'sr.delta', content: p.delta });
        } else if (method === 'item/started' || method === 'item/completed') {
          const done = method === 'item/completed';
          const item = p.item && compatItem(p.item as Frame, done);
          if (item) push({ type: done ? 'item.completed' : 'item.started', item });
        } else if (method === 'thread/tokenUsage/updated') {
          const t = p.tokenUsage as Frame;
          const last = t?.last as Frame;
          if (last) usage = { input_tokens: last.inputTokens, output_tokens: last.outputTokens,
            cached_input_tokens: last.cachedInputTokens, info: { last_token_usage: {total_tokens: last.totalTokens},
              model_context_window: t.modelContextWindow } };
        }
      }
    },
  }, env);
  const stop = () => {
    if (threadId && turnId && !ended) void rpc.request('turn/interrupt', { threadId, turnId }).catch(() => {});
    rpc.close();
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    await rpc.request('initialize', { clientInfo: { name: 'smartrouter_cloud', version: '1' }, capabilities: { experimentalApi: true } });
    if (resume) {
      const prior = (await rpc.request('thread/read', { threadId: resume, includeTurns: false })).thread as Frame;
      if (prior?.id !== resume || prior.cwd !== cwd) throw Error('Codex 线程目录已变化');
    }
    const result = resume ? await rpc.request('thread/resume', { ...settings, threadId: resume, excludeTurns: true, deferGoalContinuation: true })
      : await rpc.request('thread/start', settings);
    const thread = result.thread as Frame;
    if (!verifiedAccess(request, result) || thread?.cwd !== cwd || typeof thread.id !== 'string' || !thread.id ||
        (resume && thread.id !== resume) || (exec.configOverrides && model && result.model !== model)) {
      throw Error('Codex 未确认线程、模型或沙箱权限');
    }
    threadId = thread.id;
    yield { type: 'thread.started', thread_id: threadId };
    const reply = await rpc.request('turn/start', { threadId, input: parts, model, effort });
    const id = (reply.turn as Frame)?.id;
    if (typeof id !== 'string' || !id || (turnId && id !== turnId)) throw Error('Codex 轮次未确认');
    turnId = id;
    yield { type: 'turn.started' };
    while (!signal.aborted) {
      const event = events.shift();
      if (event) {
        yield event;
        if (event.type === 'turn.completed' || event.type === 'turn.failed') return;
      } else if (ended) throw Error('Codex 连接已中断');
      else await new Promise<void>(resolve => { wake = resolve; });
    }
  } finally {
    signal.removeEventListener('abort', stop);
    rpc.close();
  }
}

const codexHash = '25f3b640cdec28326cb416f1d464e503056a160126476a9c1def5604ae252fba';
const claudeHash = '3cf191d56e7558640a2441f44fcddf08e02427df1947c544f794424b3fdf3e30';

/** Scope the loader to the exact provider builds. Unknown versions retain the upstream transport. */
export function enableCloudStreams(entry: string) {
  if (typeof modules.registerHooks !== 'function') return;
  const base = join(dirname(entry), 'modules/providers/list');
  const provider = (name: string) => pathToFileURL(join(base, name, name + '-runtime.provider.js')).href;
  const claude = provider('claude'), codex = provider('codex');
  const waiting = new Set([claude, codex]);
  const hook = modules.registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (!waiting.delete(url)) return result;
      if (!waiting.size) hook.deregister();
      if (result.format !== 'module' || !result.source) return result;
      const source = Buffer.from(result.source as Uint8Array).toString('utf8');
      const hash = createHash('sha256').update(source).digest('hex');
      if (url === claude && hash === claudeHash) {
        return { ...result, source: source.replace('const sdkOptions = {};', 'const sdkOptions = {includePartialMessages:true};')
          .replace('for await (const rawMessage of queryInstance) {', `
            const srReports = new Set();
            for await (const rawMessage of queryInstance) {
              if (rawMessage.type === 'system' && rawMessage.subtype === 'task_notification' &&
                !rawMessage.parent_tool_use_id && rawMessage.status !== 'stopped' && rawMessage.task_id)
                srReports.add(rawMessage.task_id);
              if (rawMessage.type === 'result' && srReports.size) {
                ws.send({kind:'cf_background_complete',sessionId:capturedSessionId || sessionId,
                  taskIds:[...srReports],failed:!!rawMessage.is_error});
                srReports.clear();
              }`)
          .replace('const transformedMessage = transformMessage(message);', `
            if (message.type === 'stream_event') {
              const e = message.event;
              if (!message.parent_tool_use_id && e?.type === 'content_block_delta' &&
                  e.delta?.type === 'text_delta' && typeof e.delta.text === 'string' && e.delta.text)
                ws.send(createNormalizedMessage({kind:'stream_delta', content:e.delta.text,
                  sessionId: capturedSessionId || sessionId, provider:'claude'}));
              continue;
            }
            const transformedMessage = transformMessage(message);`) };
      }
      if (url !== codex || hash !== codexHash) return result;
      return { ...result, source: 'import { streamTurn as srStreamTurn } from ' + JSON.stringify(import.meta.url) + ';\n' +
        source.replace('const streamedTurn = await thread.runStreamed(turnInput, {', `
          const exe = codex.exec?.executablePath;
          const manifest = exe && srVersion(exe);
          const streamedTurn = manifest === '0.179.0' && sessionId
            ? {events:srStreamTurn(codex.exec,threadOptions,providerSessionId,turnInput,abortController.signal)}
            : await thread.runStreamed(turnInput, {`)
        .replace('for await (const event of streamedTurn.events) {', `
          for await (const event of streamedTurn.events) {
            if (event.type === 'sr.delta') {
              sendMessage(ws, createNormalizedMessage({kind:'stream_delta',content:event.content,
                sessionId:capturedSessionId || sessionId,provider:'codex'}));
              continue;
            }`) + '\nimport { cliVersion as srVersion } from ' + JSON.stringify(import.meta.url) + ';\n' };
    },
  });
}

export function cliVersion(exe: string) {
  const file = join(dirname(exe), '..', 'codex-package.json');
  try { if (existsSync(file)) return JSON.parse(readFileSync(file,'utf8')).version; } catch { /* older CLI */ }
}

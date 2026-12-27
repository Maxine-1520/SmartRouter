/**
 * The CloudCLI writer still owns the run, session mapping, uploads, replay and
 * notifications. Only the per-turn SDK transport is replaced. Each conversation
 * gets one stdio app-server, never a network listener or a second thread writer.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { relative } from 'node:path';
import { createInterface } from 'node:readline';

const active = new Map();
const textItem = text => ({ type: 'text', text, text_elements: [] });
const limit = 20_000;
const validKey = value => typeof value === 'string' && /^[0-9a-f]{48}$/.test(value);


// CloudCLI's approval dispatcher only passes a request ID. Server request
// numbers are local to a stdio connection, so never expose them to a client.
const pending = new Map();
function closeQuestion(entry, result) {
  const { owner, view, rpcId } = entry;
  if (!pending.delete(view.requestId)) return false;
  owner.questions.delete(rpcId);
  if (result) owner.transport.send({ id:rpcId, result });
  owner.stream({ kind:result ? 'permission_resolved' : 'permission_cancelled', requestId:view.requestId });
  if (result) {
    const answered = Object.keys(result.answers).length > 0;
    owner.stream({ kind:'tool_use', toolId:entry.itemId, toolName:view.toolName,
      toolInput:{ ...view.input, answers:result.answers },
      toolResult:{ content:answered ? '' : '已跳过', isError:!answered } });
  }
  return true;
}

export const inputRequests = {
  listPending(sessionId) {
    const current = active.get(sessionId);
    if (!current || current.signal.aborted || current.ended) return [];
    return [...current.questions.values()].map(entry => entry.view);
  },
  resolve(requestId, decision) {
    const entry = pending.get(requestId);
    if (!entry || typeof decision?.allow !== 'boolean') return false;
    const { owner, sessionId, view } = entry;
    if (active.get(sessionId) !== owner || owner.ended || owner.signal.aborted) return false;
    // Only the selected labels or one free-text answer can reach Codex.
    // No tool inputs, commands or permission scopes are forwarded.
    const result = { answers:{} };
    if (decision?.allow === true) {
      const data = decision.updatedInput?.answers;
      const values = [];
      for (const q of view.input.questions) {
        const answer = data && Object.hasOwn(data, q.id) && data[q.id]?.answers;
        if (!Array.isArray(answer) || answer.length !== 1 || typeof answer[0] !== 'string' ||
            !answer[0].trim() || answer[0].length > 4_000) return false;
        const selected = q.options.find(o => o.label === answer[0]);
        if (!q.isOther && q.options.length && !selected) return false;
        values.push([q.id, { answers:[selected?.label ?? answer[0].trim()] }]);
      }
      result.answers = Object.fromEntries(values);
    }
    return closeQuestion(entry, result);
  },
};

function presentQuestion(owner, sessionId, rpcId, p) {
  const skip = () => owner.transport.send({ id:rpcId, result:{answers:{}} });
  if (!owner.planning || p?.threadId !== owner.threadId || p.turnId !== owner.turnId ||
      !Array.isArray(p.questions) || !p.questions.length || p.questions.length > 3 ||
      owner.questions.size >= 4 || owner.questions.has(rpcId)) return skip();
  const questions = [];
  const short = (s, max) => typeof s === 'string' && s.length <= max;
  for (const q of p.questions) {
    if (!q || q.isSecret || !short(q.id, 128) || !q.id.trim() || Object.hasOwn(Object.prototype, q.id) ||
        questions.some(row => row.id === q.id) || !short(q.question, 4_000) || !q.question.trim()) return skip();
    const options = q.options ?? [];
    if (!Array.isArray(options) || options.length > 12 ||
        options.some(o => !short(o?.label, 500) || !o.label.trim() || !short(o.description ?? '', 2_000))) return skip();
    questions.push({ id:q.id, question:q.question, isOther:q.isOther === true || !options.length, header:short(q.header, 160) ? q.header : '',
      options:options.map(({label, description}) => ({label, description})) });
  }
  const requestId = 'sr-question-' + randomUUID();
  const view = { requestId, toolName:'request_user_input', input:{questions} };
  const entry = { sessionId, owner, view, rpcId, itemId:p.itemId };
  owner.questions.set(rpcId, entry);
  pending.set(requestId, entry);
  owner.stream({ kind:'permission_request', ...view });
}

function rpcError(message, rejected = false) {
  return Object.assign(new Error(message), { rejected });
}

// The production Linux launcher is an npm wrapper with a native child.
// Only signal this operation's private process group, and never wait forever
// for an inherited pipe after the process itself has exited.
export async function shutdown(child, closed) {
  let done = false;
  const kill = sig => {
    if (done || !child.pid) return;
    try {
      if (process.platform === 'win32') child.kill(sig);
      else process.kill(-child.pid, sig);
    } catch { /* already gone */ }
  };
  if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
  const soft = setTimeout(() => kill('SIGTERM'), 1_800);
  let timer;
  const hard = new Promise(resolve => {
    timer = setTimeout(() => {
      kill('SIGKILL');
      child.stdout.destroy();
      child.stdin.destroy();
      resolve();
    }, 4_000);
  });
  await Promise.race([closed,hard]);
  done = true;
  clearTimeout(timer);
  clearTimeout(soft);
}

export async function waitPrevious(sessionId, signal) {
  const prior = active.get(sessionId);
  if (!prior) return;
  if (!prior.signal.aborted && !prior.ended) throw rpcError('会话仍在运行，请等待或补充到当前任务');
  await prior.closed;
  signal.throwIfAborted();
}

class Transport {
  next = 0;
  ended = false;
  pending = new Map();
  inbox = [];
  wake;
  failure;
  constructor(launcher, cwd) {
    const child = this.child = spawn(process.execPath, [launcher, 'app-server'], {
      cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32',
    });
    const reader = this.reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.closed = new Promise(resolve => child.once('close', resolve));
    const lost = () => this.fail(rpcError('Codex 原生通道已关闭，请刷新会话确认状态'));
    child.once('error', lost);
    child.stdin.on('error', lost);
    reader.once('error', lost);
    reader.once('close', lost);
    child.once('close', lost);
    reader.on('line', line => {
      if (this.ended || this.failure) return;
      let packet;
      try { packet = JSON.parse(line); } catch { return; }
      if (!packet || typeof packet !== 'object') return;
      if (typeof packet.method === 'string') {
        if ('id' in packet && packet.method !== 'item/tool/requestUserInput') this.decline(packet);
        else if (!packet.method.startsWith('codex/event/')) {
          this.inbox.push(packet);
          this.wake?.();
        }
        return;
      }
      const item = this.pending.get(packet.id);
      if (!item) return;
      this.pending.delete(packet.id);
      clearTimeout(item.timer);
      if (packet.error) {
        const detail = typeof packet.error.message === 'string' ? packet.error.message.slice(0, 600) : '';
        item.reject(rpcError('Codex 未接受 ' + item.method + (detail ? '。' + detail : ''), true));
      } else item.resolve(packet.result);
    });
  }
  send(packet) {
    if (this.ended || this.child.stdin.destroyed || this.child.stdin.writableEnded) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc:'2.0', ...packet }) + '\n');
  }
  // Plan questions are separate from permissions. Never infer an approval
  // from a project's access selection or automatically run requested tools.
  decline({ id, method }) {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      this.send({ id, result:{ decision:'decline' } });
    } else if (method === 'item/permissions/requestApproval') {
      this.send({ id, result:{ permissions:{}, scope:'turn' } });
    } else if (method === 'mcpServer/elicitation/request') {
      this.send({ id, result:{ action:'decline' } });
    } else {
      this.send({ id, error:{ code:-32601, message:'This desktop transport does not grant interactive requests' } });
    }
  }
  fail(e) {
    this.failure ??= e;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(this.failure);
    }
    this.pending.clear();
    this.wake?.();
  }
  call(method, params, timeout = 25_000) {
    if (this.failure || this.ended) return Promise.reject(this.failure || rpcError('本轮已结束'));
    const id = ++this.next;
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(rpcError('Codex 未及时确认 ' + method + '，请先检查会话再重试'));
      }, timeout);
      this.pending.set(id, { timer, resolve, reject, method });
      this.send({ id, method, params });
    });
  }
  async receive() {
    while (!this.inbox.length) {
      if (this.failure) throw this.failure;
      await new Promise(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
    return this.inbox.shift();
  }
  async stop() {
    this.fail(rpcError('本轮已结束'));
    this.ended = true;
    await shutdown(this.child, this.closed);
    this.reader.close();
  }
}

function inputItems(value) {
  if (typeof value === 'string') return [textItem(value)];
  return value.map(item => {
    if (item.type === 'text' && typeof item.text === 'string') return textItem(item.text);
    if (item.type === 'local_image' && typeof item.path === 'string') return { type:'localImage', path:item.path };
    throw rpcError('无法读取这条消息的附件，请移除后重试');
  });
}

// Preserve the item's ID from start through completion. The pinned runtime
// consumes the SDK JSONL shapes and normalizes them before forwarding.
function convert(item, output) {
  const { id, status: raw } = item;
  const status = raw === 'inProgress' ? 'in_progress' : raw;
  switch (item.type) {
    case 'agentMessage': return { type:'agent_message', id, text:item.text };
    case 'reasoning': {
      // Only user-visible summaries. Never use raw reasoning content.
      const text = Array.isArray(item.summary) ? item.summary.join('\n\n') : '';
      return text ? { type:'reasoning', id, text } : undefined;
    }
    case 'commandExecution':
      return { id, type:'command_execution', command:item.command, status, aggregated_output:item.aggregatedOutput ?? output ?? '', exit_code:item.exitCode };
    case 'fileChange':
      return { id, type:'file_change', status, changes:(item.changes ?? []).map(c => ({ path:c.path, kind:c.kind?.type ?? c.kind })) };
    case 'mcpToolCall':
      return { id, type:'mcp_tool_call', status, server:item.server, tool:item.tool, arguments:item.arguments, result:item.result, error:item.error };
    case 'webSearch': return { id, type:'web_search', query:item.query };
    case 'imageView': return { id, type:'image_view', path:item.path };
    case 'collabAgentToolCall':
      return { id, type:'collab_tool_call', tool:item.tool, status, receiver_thread_ids:item.receiverThreadIds, agents_states:item.agentsStates };
    default: return;
  }
}

function budget(usage) {
  const u = usage?.last;
  if (!u || !Number.isSafeInteger(usage.modelContextWindow) || usage.modelContextWindow < 1) return;
  return { input_tokens:u.inputTokens, cached_input_tokens:u.cachedInputTokens, output_tokens:u.outputTokens,
    total_tokens:u.totalTokens, reasoning_output_tokens:u.reasoningOutputTokens, model_context_window:usage.modelContextWindow };
}

/** Called by one authenticated CloudCLI route. An opaque per-run receipt
 * prevents a delayed request from steering the following turn of this thread.
 * Neither the Codex thread ID nor the expectedTurnId is supplied by a client.
 */
export async function steerTurn(sessionId, request) {
  const { run, clientMessageId, text } = request ?? {};
  if (!validKey(run) || typeof clientMessageId !== 'string' || !clientMessageId || clientMessageId.length > 80 ||
      typeof text !== 'string' || !text.trim() || text.length > limit) return { state:'invalid' };
  const current = active.get(sessionId);
  if (!current || current.run !== run || current.signal.aborted) return { state:'inactive' };
  const previous = current.receipts.get(clientMessageId);
  if (previous) return previous;
  if (!current.turnId) return { state:'preparing' };
  if (current.ended) return { state:'inactive' };
  if (current.receipts.size >= 512) return { state:'invalid' };
  const { turnId, threadId } = current;
  const delivered = current.transport.call('turn/steer', {
    threadId, expectedTurnId:turnId, input:[textItem(text)], clientUserMessageId:clientMessageId,
  }, 12_000).then(result => ({ state:result?.turnId === turnId ? 'accepted' : 'uncertain' }),
    error => ({ state:error.rejected ? 'rejected' : 'uncertain' }));
  current.receipts.set(clientMessageId, delivered);
  return delivered;
}

// Recheck on the exact app-server used by this turn. Model availability
// shown in the UI is a hint and can change after a login or config update.
async function checkPriority(transport, model) {
  const unavailable = () => rpcError('当前模型或账户已不支持 Fast，请改用标准速度');
  if (!model) throw unavailable();
  const { config } = await transport.call('config/read', { includeLayers:false });
  const flags = config?.features;
  if (!config || (flags?.fast_mode !== undefined && flags.fast_mode !== true)) throw unavailable();
  const auth = await transport.call('account/read', { refreshToken:false });
  if (!['chatgpt','apiKey'].includes(auth?.account?.type)) throw unavailable();
  const visible = row => row && row.hidden !== true && row.disabled !== true && row.enabled !== false && row.available !== false;
  const seen = new Set();
  let cursor;
  let offered = false;
  for (let n = 0; n < 8; n++) {
    const page = await transport.call('model/list', { includeHidden:false, limit:100, ...(cursor && {cursor}) });
    if (!Array.isArray(page?.data)) throw unavailable();
    for (const row of page.data) {
      if (row?.model !== model && row?.id !== model) continue;
      if (!visible(row) || !Array.isArray(row.serviceTiers) ||
          !row.serviceTiers.some(tier => tier?.id === 'priority' && visible(tier))) throw unavailable();
      offered = true;
    }
    cursor = page.nextCursor;
    if (cursor == null || cursor === '') {
      if (offered) return;
      throw unavailable();
    }
    if (typeof cursor !== 'string' || cursor.length > 2048 || seen.has(cursor)) throw unavailable();
    seen.add(cursor);
  }
  throw unavailable();
}

export async function* nativeEvents({ launcher, sessionId, run, previous, options, input, signal, config, stream, serviceTier, planning }) {
  signal.throwIfAborted();
  if (!validKey(run) || !sessionId || active.has(sessionId)) throw rpcError('本次运行标识无效，或会话仍在运行');
  const { workingDirectory:cwd, sandboxMode:sandbox, approvalPolicy, model, modelReasoningEffort:effort } = options;
  if (!['workspace-write','danger-full-access','read-only'].includes(sandbox) ||
      !['never','on-request'].includes(approvalPolicy) || !cwd) throw rpcError('当前项目的授权信息不完整');
  if (planning && !model) throw rpcError('请选择用于计划的模型');
  const transport = new Transport(launcher, cwd);
  const drain = Promise.withResolvers();
  const current = { run, signal, transport, stream, planning, questions:new Map(), receipts:new Map(), closed:drain.promise };
  active.set(sessionId, current);
  const abort = () => {
    if (current.turnId && !current.ended) {
      transport.send({ id:++transport.next, method:'turn/interrupt', params:{ threadId:current.threadId, turnId:current.turnId } });
    }
    transport.fail(signal.reason || rpcError('已停止'));
  };
  signal.addEventListener('abort', abort, { once:true });
  try {
    const init = await transport.call('initialize', { clientInfo:{ name:'smartrouter-desktop', version:'3.1.0' },
      capabilities:{experimentalApi:true} });
    if (!/^smartrouter-desktop\/0\.180\.0(?: |$)/.test(init?.userAgent ?? '')) {
      throw rpcError('Codex 运行版本已改变，请刷新服务器组件和连接');
    }
    transport.send({ method:'initialized', params:{} });
    if (serviceTier === 'priority') await checkPriority(transport, model);
    const params = { cwd, sandbox, approvalPolicy, model:model || undefined, config };
    const result = previous
      ? await transport.call('thread/resume', { ...params, threadId:previous, excludeTurns:true })
      : await transport.call('thread/start', { ...params, ephemeral:false });
    const threadId = result?.thread?.id;
    if (typeof threadId !== 'string' || !threadId || (previous && previous !== threadId) ||
        !result.thread.cwd || relative(cwd, result.thread.cwd) !== '' || result.thread.ephemeral ||
        !['readOnly','workspaceWrite','dangerFullAccess'].includes(result.sandbox?.type) ||
        (sandbox === 'read-only' && result.sandbox.type !== 'readOnly') ||
        (sandbox !== 'danger-full-access' && result.sandbox.type === 'dangerFullAccess')) {
      throw rpcError('Codex 返回的项目、权限或会话与请求不符');
    }
    current.threadId = threadId;
    yield { type:'thread.started', thread_id:threadId };
    signal.throwIfAborted();
    const submitted = await transport.call('turn/start', {
      threadId, input:inputItems(input), model:model || undefined, effort, approvalPolicy, cwd,
      serviceTierForTurn:serviceTier ?? 'default',
      // A resumed thread retains Plan instructions until explicitly switched back.
      collaborationMode:{ mode:planning ? 'plan' : 'default',
        settings:{ model:model || result.model, reasoning_effort:effort ?? null, developer_instructions:null } },
    });
    const turnId = submitted?.turn?.id;
    if (!turnId) throw rpcError('Codex 没有返回本次运行标识');
    current.turnId = turnId;
    yield { type:'turn.started' };
    const output = new Map();
    const commands = new Map();
    const lastUpdate = new Map();
    let usage;
    while (true) {
      signal.throwIfAborted();
      const { method, id, params:p } = await transport.receive();
      if (id !== undefined && method === 'item/tool/requestUserInput') {
        presentQuestion(current, sessionId, id, p);
        continue;
      }
      if (!p || p.threadId !== threadId || (p.turnId && p.turnId !== turnId)) continue;
      if (method === 'serverRequest/resolved') {
        const request = current.questions.get(p.requestId);
        if (request) closeQuestion(request);
      } else if (method === 'thread/tokenUsage/updated') {
        const step = budget(p.tokenUsage);
        if (step) {
          usage = step;
          stream({ kind:'status', text:'token_budget', smartRouterUsage:1,
            tokenBudget:{ used:step.total_tokens, total:step.model_context_window } });
        }
      } else if ((method === 'item/agentMessage/delta' || method === 'item/plan/delta') && typeof p.delta === 'string' && p.delta) {
        stream({ kind:'stream_delta', content:p.delta });
      } else if (method === 'turn/plan/updated' && Array.isArray(p.plan)) {
        yield { type:'item.updated', item:{ type:'todo_list', id:turnId + '/plan',
          items:p.plan.map(row => ({ text:row.step, completed:row.status === 'completed' })) } };
      } else if (method === 'item/commandExecution/outputDelta' && typeof p.delta === 'string') {
        const command = commands.get(p.itemId);
        if (!command) continue;
        const value = ((output.get(p.itemId) ?? '') + p.delta).slice(-64_000);
        output.set(p.itemId, value);
        if (Date.now() - (lastUpdate.get(p.itemId) ?? 0) >= 120) {
          lastUpdate.set(p.itemId, Date.now());
          yield { type:'item.updated', item:convert(command, value) };
        }
      } else if (method === 'item/started' || method === 'item/completed') {
        const item = p.item;
        if (!item) continue;
        const started = method === 'item/started';
        if (started && item.type === 'commandExecution') commands.set(item.id, item);
        if (item.type === 'plan') {
          // The CLI removed the plan delimiters. Match CloudCLI's saved
          // proposal card without treating generation as an approval.
          if (!started && item.text?.trim()) stream({ kind:'tool_use', toolName:'ExitPlanMode',
            toolId:item.id, toolInput:{plan:item.text.trim()} });
          continue;
        }
        if (item.type === 'contextCompaction') {
          stream({ kind:'text', role:'assistant', content:started ? '正在压缩上下文' : '已压缩上下文',
            compact:{ phase:started ? 'running' : 'done', trigger:'auto' } });
        }
        const normalized = convert(item, output.get(item.id));
        if (!started) { output.delete(item.id); commands.delete(item.id); lastUpdate.delete(item.id); }
        if (normalized) yield { type:started ? 'item.started' : 'item.completed', item:normalized };
      } else if (method === 'turn/completed' && p.turn?.id === turnId) {
        current.ended = true;
        if (p.turn.status === 'completed' && !p.turn.error) yield { type:'turn.completed', usage };
        else yield { type:'turn.failed', error:{ message:p.turn.error?.message || 'Codex 本轮未完成，请检查会话状态' } };
        return;
      }
    }
  } finally {
    current.ended = true;
    signal.removeEventListener('abort', abort);
    for (const entry of current.questions.values()) closeQuestion(entry);
    try { await transport.stop(); }
    finally {
      if (active.get(sessionId) === current) active.delete(sessionId);
      drain.resolve();
    }
  }
}

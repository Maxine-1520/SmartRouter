// Isolated by test_codex_turn.py. The HTTP listener only serves synthetic text to a local binary.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { codexRuntime } from './modules/providers/list/codex/codex-runtime.provider.js';
import { CodexSessionsProvider } from './modules/providers/list/codex/codex-sessions.provider.js';
import { sessionsDb } from './modules/database/index.js';
import './modules/providers/provider.routes.js';

const { fromHistory, mergeInterjections, mergeTail, keepPending } = await import(pathToFileURL(join(process.cwd(), 'desktop-chat.mts')));
const sessions = new CodexSessionsProvider();
const official = process.env.OFFICIAL_LAUNCHER === '1';

const model = 'gpt-6.3-astra';
const sessionId = '8eafdc05-58ac-44e0-8461-0fb432a463f6';
const cwd = join(process.cwd(), 'repo');
const draft = '首字' + '一二三四五'.repeat(1_800) + '末字';
const extra = '第二条补充放在长消息后面';
const requests = [];
const frames = [];
const converted = [];
let nativeId, run, boundAt, onRequest, failed, questionAction;
const steer = (text, clientMessageId, token = run) => new Promise((resolve, reject) => {
  globalThis.steer({ params:{ sessionId }, body:{ run:token, text, clientMessageId } },
    { json:r => resolve(r.data.state) }, reject);
});

async function checkHistory(prompts) {
  const dir = join(process.env.CODEX_HOME, 'sessions');
  const file = readdirSync(dir, { recursive:true }).find(n => n.endsWith(nativeId + '.jsonl'));
  assert(file);
  const path = join(dir, file);
  const entries = readFileSync(path, 'utf8').trim().split('\n').map(s=>JSON.parse(s));
  const raw = entries.filter(e=>e.type === 'event_msg' && e.payload?.type === 'item_completed' && e.payload?.item?.type === 'UserMessage');
  assert.equal(raw.length, prompts.length);
  for (const marker of [draft, extra]) assert.equal(raw.filter(e=>JSON.stringify(e).includes(marker)).length, 1);
  // Use the same history reader, role conversion and transcript filtering used in production.
  sessionsDb.getSessionById = id => id === sessionId ? { jsonl_path:path, provider_session_id:nativeId } : null;
  const receipts = [draft,extra].map((text,i) => ({
    id:i ? 'second' : 'first', text, native:true, deliveredAt:Date.now() + i,
  }));
  const optimistic = receipts.map(({id,text}) => ({
    type:'user', id, text, interject:true, pending:true, clientMessageId:id,
  }));
  let loaded = [];
  for (let pass = 0; pass < 2; pass++) {
    const { messages } = await sessions.fetchHistory(sessionId);
    const visible = messages.filter(m=>m.kind === 'text' && m.role === 'user').map(m=>m.content);
    assert.equal(visible.length, prompts.length);
    for (const [i, prompt] of prompts.entries()) assert(visible[i] === prompt, 'Prompt missing, duplicated or out of order at ' + i);
    loaded = mergeTail(loaded, messages).raw;
    const desktop = mergeInterjections(fromHistory(loaded), receipts);
    assert.equal(desktop.filter(item => item.type === 'user').length, prompts.length);
    assert.deepEqual(desktop.filter(item => item.interject).map(item => item.id), ['ij-first', 'ij-second']);
    assert.equal(keepPending(optimistic, desktop, new Set(messages.map(m => m.id))).length, 0);
  }
}

// Exercise the actual CloudCLI dispatch, ledger, writer and attachment
// filters. The transport below has the same surface as a local websocket.
async function checkDesktopConnection() {
  const { handleChatConnection } = await import('./modules/websocket/services/chat-websocket.service.js');
  const { chatRunRegistry } = await import('./modules/websocket/services/chat-run-registry.service.js');
  const { sessionsService } = await import('./modules/providers/index.js');
  const { EventEmitter } = await import('node:events');
  const session = { provider:'codex', project_path:cwd, provider_session_id:nativeId };
  sessionsDb.getSessionById = id => id === sessionId ? session : null;
  sessionsDb.assignProviderSessionId = (id, value) => {
    assert.equal(id, sessionId);
    assert.equal(value, nativeId);
  };
  let meta = context.resolveResumeModel;
  const runtime = {
    hasRuntime:provider => provider === 'codex',
    hasBackgroundWork:() => false,
    abort:(_provider,id) => codexRuntime.abort(id),
    run:(_provider,command,opts,writer) => codexRuntime.run(command,opts,writer,{...context,resolveResumeModel:meta}),
    getPendingApprovalsForSession:codexRuntime.permissions.listPending,
    resolveToolApproval:codexRuntime.permissions.resolve,
  };
  const connect = () => {
    const ws = new EventEmitter();
    ws.frames = [];
    ws.readyState = 1;
    ws.send = data => ws.frames.push(JSON.parse(data));
    ws.receive = data => ws.listeners('message')[0](JSON.stringify(data));
    ws.close = () => { ws.readyState = 3; ws.emit('close'); };
    handleChatConnection(ws, {user:{id:11}}, {runtime});
    return ws;
  };
  const message = () => ({ type:'chat.send', sessionId, content:'连接恢复测试',
    options:{model,effort:'high',permissionMode:'acceptEdits',smartRouterRun:randomBytes(24).toString('hex'),smartRouterPlan:true} });
  const first = connect();
  const count = requests.length;
  const checkStop = async (job, resume = () => {}) => {
    await first.receive({type:'chat.abort',sessionId});
    resume();
    await job;
    assert.equal(requests.length, count);
    assert.equal(chatRunRegistry.isProcessing(sessionId),false);
    assert.deepEqual(first.frames.map(f=>[f.kind,f.aborted]),[['complete',true]]);
    first.frames.length = 0;
  };
  try {
    await checkStop(first.receive(message()));
    const started = Promise.withResolvers();
    const waitForCatalog = Promise.withResolvers();
    meta = () => { started.resolve(); return waitForCatalog.promise; };
    const polling = first.receive(message());
    await started.promise;
    await checkStop(polling,()=>waitForCatalog.resolve(model));
    meta = context.resolveResumeModel;
    const lookup = Promise.withResolvers();
    sessionsService.resolveEditAnchor = () => lookup.promise;
    const editing = first.receive({ ...message(), type:'chat.edit-send',anchorId:'synthetic' });
    await checkStop(editing,()=>lookup.resolve({found:true}));
    console.log('OK immediate abort, abort during model discovery and cancel before editing all issued zero requests');
    onRequest = n => n === count+1 ? 'ask' : 'plan';
    const task = first.receive(message());
    const timeout = setTimeout(()=>first.receive({type:'chat.abort',sessionId}),20000);
    try {
      for (let i=0;i<750 && !first.frames.some(f=>f.kind==='permission_request');i++) await delay(25);
      const question = first.frames.find(f=>f.kind==='permission_request');
      assert.ok(question);
      assert.equal(question.sessionId,sessionId);
      first.close();
      const next = connect();
      const subscribe = lastSeq => next.receive({type:'chat.subscribe',sessions:[{sessionId,lastSeq}]});
      await subscribe(0);
      const ack = next.frames[0];
      assert.equal(ack.kind,'chat_subscribed');
      assert.equal(ack.pendingPermissions.length,1);
      assert.equal(ack.pendingPermissions[0].requestId,question.requestId);
      assert.equal(next.frames.filter(f=>f.kind==='permission_request').length,1);
      next.frames.length=0;
      await subscribe(ack.lastSeq);
      assert.equal(next.frames.length,1);
      assert.equal(next.frames[0].pendingPermissions.length,1);
      await next.receive({type:'chat.permission-response',requestId:question.requestId,allow:true,
        updatedInput:{answers:{layout:{answers:['另一个布局']}}}});
      await task;
      if (failed) throw failed;
      assert.equal(requests.length,count+2);
      assert.deepEqual(JSON.parse(requests.at(-1).input.at(-1).output),{answers:{layout:{answers:['另一个布局']}}});
      assert.equal(next.frames.filter(f=>f.kind==='permission_resolved').length,1);
      assert.deepEqual(next.frames.filter(f=>f.kind==='complete').map(f=>f.exitCode),[0]);
      assert.equal(next.frames.at(-1).kind,'complete');
      await subscribe(0);
      assert.deepEqual(next.frames.at(-1).pendingPermissions,[]);
      assert.equal(next.frames.at(-1).isProcessing,false);
      next.close();
      console.log('OK resumed pending question, replay after reconnect, free text and exactly one completion on the new connection');
    } finally {
      clearTimeout(timeout);
      if (chatRunRegistry.isProcessing(sessionId)) await first.receive({type:'chat.abort',sessionId});
      await task;
    }
  } finally {
    if (first.readyState === 1) first.close();
    chatRunRegistry.clearAll();
  }
}

const fixture = createServer(async (req, res) => {
  try {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.url, '/v1/responses');
    let body = '';
    req.setEncoding('utf8');
    for await (const s of req) body += s;
    const data = JSON.parse(body);
    requests.push(data);
    assert.equal(data.model, model);
    const n = requests.length;
    assert(n < 15);
    const action = await onRequest?.(n);
    if (action === 'fail') {
      res.writeHead(400, { 'Content-Type':'application/json' });
      res.end(JSON.stringify({ error:{ message:'Loopback rejection', type:'invalid_request_error' } }));
      return;
    }
    const text = action === 'plan' ? '<proposed_plan>\n# 本机验证\n\n第一步，检查项目。\n</proposed_plan>' : '本机验证 ' + n;
    const response = { id:'resp_' + n, model };
    const item = { type:'message', id:'msg_' + n, role:'assistant', phase:'final_answer', status:'completed', content:[{ type:'output_text', text }] };
    const usage = { input_tokens:50, output_tokens:12, total_tokens:62, input_tokens_details:{ cached_tokens:0 }, output_tokens_details:{ reasoning_tokens:0 } };
    const summary = { type:'reasoning', id:'rs_' + n, summary:[{ type:'summary_text', text:'仅供验证的公开摘要' }] };
    const events = [
      { type:'response.created', response:{ ...response, status:'in_progress' } },
      { type:'response.output_item.added', output_index:0, item:{ ...summary, summary:[] } },
      { type:'response.output_item.done', output_index:0, item:summary },
      { type:'response.output_item.added', output_index:1, item:{ ...item, content:[], status:'in_progress' } },
      { type:'response.output_text.delta', item_id:item.id, output_index:1, content_index:0, delta:text },
      { type:'response.output_item.done', output_index:1, item },
      { type:'response.completed', response:{ ...response, status:'completed', usage } },
    ];
    if (action === 'ask') {
      const call = { type:'function_call', name:'request_user_input', call_id:'call_q_' + n, id:'fc_' + n, status:'completed',
        arguments:JSON.stringify({ questions:[{id:'layout', header:'展示方式', question:'希望保留哪一栏？',
          options:[{label:'文件树',description:'便于切换文件'},{label:'历史',description:'浏览提交记录'}]}] }) };
      events.splice(1, 5,
        { type:'response.output_item.added',output_index:0,item:{...call,arguments:'',status:'in_progress'} },
        { type:'response.output_item.done',output_index:0,item:call });
    }
    res.setHeader('content-type','text/event-stream');
    res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''));
  } catch (error) {
    failed = error;
    res.writeHead(400).end();
  }
});
await new Promise(resolve => fixture.listen(0,'127.0.0.1',resolve));
writeFileSync(join(process.env.CODEX_HOME,'config.toml'), `model_provider = "local_test"
model = "${model}"
cli_auth_credentials_store = "file"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
analytics.enabled = false
[model_providers.local_test]
name = "Local Only"
wire_api = "responses"
requires_openai_auth = false
base_url = "http://127.0.0.1:${fixture.address().port}/v1"
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 5000
`);
const writer = { isWebSocketWriter:true, send:frame => {
  frames.push(frame);
  if (frame.kind === 'permission_request') {
    queueMicrotask(() => {
      try { questionAction(frame); }
      catch (error) { failed = error; codexRuntime.abort(sessionId); }
    });
  }
}, setSessionId:value => {
  assert(!nativeId || nativeId === value);
  nativeId = value;
  boundAt ??= requests.length;
} };
const context = {
  resolveProviderSessionId:() => nativeId ?? null,
  resolveResumeModel:async () => model,
  getProviderModels:async () => ({ OPTIONS:[{ value:model, effort:{ values:[{value:'high'}] } }] }),
  normalizeMessage:(event, id) => { converted.push(event); return sessions.normalizeMessage(event, id); },
  isProviderInstalled:async () => true,
};
async function turn(text, options = {}) {
  frames.length = converted.length = 0;
  run = randomBytes(24).toString('hex');
  await codexRuntime.run(text, { sessionId, cwd, model, effort:'high', permissionMode:'acceptEdits', smartRouterRun:run, ...options }, writer, context);
  if (failed) throw failed;
  assert.equal(frames.find(m => m.kind === 'complete')?.exitCode, 0, JSON.stringify(frames).slice(-600));
  assert.equal(converted.filter(e => e.type === 'turn_started').length, 1);
  assert.equal(converted.filter(e => e.type === 'turn_complete').length, 0);
  assert.equal(frames.filter(e => e.kind === 'complete').length, 1);
  assert.equal(frames.at(-1).kind,'complete');
  assert(frames.some(e=>e.smartRouterUsage === 1 && e.tokenBudget.used===62));
  assert.equal(converted.some(e => e.itemType === 'agent_message' && e.message.content.includes('本机验证')), true);
  assert.ok(frames.some(m => m.kind === 'stream_delta' && m.content.includes('本机验证')));
  assert(frames.some(m => m.kind === 'thinking' && m.content === '仅供验证的公开摘要'));
  assert.equal(frames.filter(m => m.kind === 'text' && m.role === 'assistant' && m.content.includes('本机验证')).length, 1);
  assert.equal(await steer('本轮已经结束', 'closed'), 'inactive');
  return frames.find(frame => frame.text === 'token_budget')?.tokenBudget;
}
try {
  assert.equal(typeof globalThis.steer, 'function');
  onRequest = async n => {
    if (n !== 1) return;
    assert(nativeId);
    assert.equal(await steer(extra,'wrong','a'.repeat(48)), 'inactive');
    assert.equal(await steer('长'.repeat(20001),'invalid'), 'invalid');
    assert.equal(await steer(draft,'first'), 'accepted');
    assert.equal(await steer(draft,'first'), 'accepted');
    assert.equal(await steer(extra,'second'), 'accepted');
  };
  const error = console.error;
  try {
    console.error = () => {};
    await codexRuntime.run('拒绝跨模型加速', { sessionId, cwd, model:'different-model', permissionMode:'acceptEdits',
      smartRouterRun:randomBytes(24).toString('hex'), smartRouterServiceTier:'priority' }, writer, context);
    assert.equal(frames.find(frame => frame.kind === 'complete')?.exitCode, 1);
    assert.match(frames.find(frame => frame.kind === 'error')?.content ?? '', /模型/);
    frames.length = 0;
    await codexRuntime.run('未登录不能启用优先速度', { sessionId, cwd, model, permissionMode:'acceptEdits',
      smartRouterRun:randomBytes(24).toString('hex'), smartRouterServiceTier:'priority' }, writer, context);
    assert.equal(frames.find(frame => frame.kind === 'complete')?.exitCode, 1);
    assert.equal(requests.length, 0);
    assert.equal(nativeId, undefined);
  } finally { console.error = error; }
  if (!official) process.env.FIXTURE_SIGNED_IN = '1';
  const first = await turn('离线本轮', { modelContextWindow:128000, smartRouterServiceTier:official ? 'default' : 'priority' });
  assert.equal(boundAt, 0);
  assert.equal(requests.length, 2);
  const users = requests[1].input.filter(item => item.role === 'user').flatMap(item => item.content.map(c => c.text));
  for (const marker of [draft, extra]) assert.equal(users.filter(text => text === marker).length, 1);
  assert(users.indexOf(draft) < users.indexOf(extra));
  assert.equal(first?.total, 121600);
  assert.equal(first?.used, 62);
  assert.ok(requests.every(r => r.service_tier === (official ? undefined : 'priority')));
  const prompts = ['离线本轮',draft,extra];
  await checkHistory(prompts);
  console.log(official ? 'OK official npm launcher, no simulated login' : 'OK simulated account check for Fast');
  console.log('OK real provider, native thread, route handler, 9000+ characters, two steers, dedup, late/invalid rejection, summary, stream and context');
  const previous = run;
  onRequest = async () => assert.equal(await steer('旧轮重试', 'late', previous), 'inactive');
  const second = await turn('恢复标准速度', { smartRouterServiceTier:'default' });
  assert.equal(requests.length, 3);
  await checkHistory([...prompts,'恢复标准速度']);
  console.log('OK both steers appear once, in order, in native, normalized and desktop history before and after resume');
  assert.equal(requests[2].service_tier, undefined);
  assert.equal(second?.total, 258400);
  assert(!JSON.stringify(requests[2]).includes('旧轮重试'));
  console.log('OK same-ID resume, previous turn cannot be steered, default tier and context restored');
  onRequest = async () => { await delay(30); assert.equal(codexRuntime.abort(sessionId), true); await delay(80); };
  run = randomBytes(24).toString('hex');
  frames.length = 0;
  await codexRuntime.run('停止这一轮', { sessionId, cwd, model, permissionMode:'acceptEdits', smartRouterRun:run }, writer, context);
  if (failed) throw failed;
  assert.equal(await steer(extra,'aborted'), 'inactive');
  assert.equal(requests.length, 4);
  assert.equal(frames.some(frame => frame.kind === 'complete'), false);
  console.log('OK stop on live turn, rejects late input, no extra Responses call');
  onRequest = undefined;
  nativeId = undefined;
  const goal = await turn('离线目标', { goal:{objective:'离线目标',tokenBudget:8000},modelContextWindow:400000 });
  assert.equal(goal.total, 380000);
  assert.equal(requests.length, 5);
  assert.equal(requests[4].service_tier, undefined);
  console.log('OK native goal created, single visible turn using requested context, no priority inheritance');
  onRequest = () => 'fail';
  nativeId = undefined;
  frames.length = 0;
  await codexRuntime.run('离线失败', { sessionId, cwd, model, permissionMode:'acceptEdits',
    smartRouterRun:randomBytes(24).toString('hex') }, writer, context);
  if (failed) throw failed;
  assert.equal(requests.length, 6);
  assert.equal(frames.filter(frame => frame.kind === 'error').length, 1);
  assert.deepEqual(frames.filter(frame => frame.kind === 'complete').map(frame => frame.exitCode), [1]);
  console.log('OK rejected Responses request produces one error and one final failure');
  nativeId = undefined;
  frames.length = 0;
  run = randomBytes(24).toString('hex');
  const { listPending, resolve } = codexRuntime.permissions;
  let asked = 0;
  onRequest = n => n === 7 ? 'ask' : 'plan';
  questionAction = frame => {
    asked++;
    const {requestId} = frame;
    assert.equal(frame.input.questions[0].id, 'layout');
    assert.equal(frame.toolName, 'request_user_input');
    assert.match(requestId, /^sr-question-/);
    assert.deepEqual(listPending('unrelated'), []);
    assert.equal(listPending(sessionId).length, 1);
    assert.equal(listPending(sessionId)[0].requestId, requestId);
    assert.equal(resolve('other', {allow:true}), false);
    assert.equal(resolve(requestId,{allow:'false'}),false);
    assert.equal(resolve(requestId,{allow:true,updatedInput:{answers:{layout:{answers:['长'.repeat(4_001)]}}}}),false);
    assert.equal(listPending(sessionId).length, 1);
    const decision = { allow:true, updatedInput:{ answers:{ layout:{answers:['文件树']}, extra:{answers:['无关内容']} } } };
    assert.equal(resolve(requestId, decision), true);
    assert.equal(resolve(requestId, decision), false);
    assert.deepEqual(listPending(sessionId), []);
  };
  const guard = setTimeout(()=>codexRuntime.abort(sessionId), 12000);
  try {
    await codexRuntime.run('制定计划', { sessionId, cwd, model, effort:'high', permissionMode:'acceptEdits',
      smartRouterRun:run, smartRouterPlan:true }, writer, context);
  } finally { clearTimeout(guard); }
  if (failed) throw failed;
  const developer = body => body.input.filter(i => i.role === 'developer' && i.type === 'message');
  assert(developer(requests[6]).some(i => /plan mode/i.test(JSON.stringify(i.content))));
  assert(!JSON.stringify(requests[6].input).includes('【计划模式】'));
  assert.equal(requests[7].input.at(-1).type, 'function_call_output');
  assert.deepEqual(JSON.parse(requests[7].input.at(-1).output),{answers:{layout:{answers:['文件树']}}});
  assert.equal(frames.filter(m=>m.kind==='tool_use' && m.toolName==='ExitPlanMode').length,1);
  assert.equal(frames.filter(m=>m.kind==='tool_use' && m.toolName==='request_user_input').length,1);
  assert.equal(asked, 1);
  assert.equal(requests.length, 8);
  assert.equal(frames.filter(f=>f.kind==='permission_resolved').length, 1);
  assert.equal(frames.at(-1).exitCode,0);
  const sessionRoot = join(process.env.CODEX_HOME, 'sessions');
  const activePath = join(sessionRoot, readdirSync(sessionRoot,{recursive:true}).find(n=>n.endsWith(nativeId + '.jsonl')));
  sessionsDb.getSessionById = id => id === sessionId ? { jsonl_path:activePath, provider_session_id:nativeId } : null;
  const messages = await sessions.fetchHistory(sessionId);
  const history = fromHistory(messages.messages);
  const advice = history.find(m => m.name === 'ExitPlanMode');
  assert.equal(advice?.input?.plan, '# 本机验证\n\n第一步，检查项目。');
  assert.equal(advice?.result, undefined);
  assert.equal(history.find(m => m.name === 'AskUserQuestion')?.input?.answers?.['希望保留哪一栏？'], '文件树');
  console.log('OK native Plan, one interactive answer, duplicate and invalid replies refused, reloadable proposal');
  onRequest = undefined;
  await turn('退出计划');
  assert.equal(requests.length,9);
  assert(/default mode/i.test(JSON.stringify(developer(requests[8]).at(-1).content)));
  console.log('OK same thread explicitly returned to default mode');
  // Cancel while the native tool is waiting. No empty reply and no second model call.
  onRequest = () => 'ask';
  let cancelled;
  questionAction = frame => {
    cancelled = frame.requestId;
    assert.equal(codexRuntime.abort(sessionId),true);
  };
  const stopGuard = setTimeout(()=>codexRuntime.abort(sessionId),12000);
  frames.length = 0;
  try {
    await codexRuntime.run('停止等待中的问题', { sessionId, cwd, model, permissionMode:'acceptEdits',
      smartRouterRun:randomBytes(24).toString('hex'),smartRouterPlan:true },writer,context);
  } finally { clearTimeout(stopGuard); }
  if (failed) throw failed;
  assert(cancelled);
  assert.equal(frames.filter(f=>f.kind==='permission_cancelled' && f.requestId===cancelled).length,1);
  assert.equal(resolve(cancelled,{allow:false}),false);
  assert.deepEqual(listPending(sessionId),[]);
  assert.equal(requests.length,10);
  console.log('OK interrupt while asking clears pending questions and sends no extra response');
  await checkDesktopConnection();
} finally {
  fixture.close();
  fixture.closeAllConnections();
}

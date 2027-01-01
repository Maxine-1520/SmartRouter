/**
 * 端到端：假 CloudCLI（HTTP + /ws）+ 真网关（自签证书）+ ws 客户端。
 * 验证 Key 鉴权、按 Key 隔离项目/会话、聊天转发过滤、排队与断线后补发。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Tasks } from '../src/tasks.js';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { connect, createServer as createTcpServer } from 'node:net';
import { Gateway } from '../src/server.js';
import type { BigHistory } from '../src/bighistory.js';
import { adminSocketPath } from '../src/cert.js';
import { emptyContextPolicy, type ContextPolicy, type ContextRule } from '../../../packages/core/src/context-policy.js';
import { digestOf, newSecret, GatewayState } from '../src/state.js';
import { encodeProjectDir } from '../src/usage.js';
import { imageDigest } from '../src/historyimages.js';
import { agyCli, fakeAgy } from './fakeagy.js';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

type Frame = Record<string, unknown>;
const sessions = new Map<string, string>(); // sessionId -> projectPath
const projects: Array<{ projectId: string; path: string; displayName: string }> = [];
let running = new Set<string>();
const upstreamSockets = new Set<WebSocket>();
/** 收到停止也不停的会话（模拟 CloudCLI 停不下来） */
const stubborn = new Set<string>();
const aborts: string[] = [];
/** 这一轮已结束、只剩后台任务的会话 */
const backgroundOnly = new Set<string>();
/** 收到的"停止后台任务"指令（会话:任务） */
const stoppedTasks: string[] = [];
/** 后台任务停不下来的会话 */
const stubbornTasks = new Set<string>();
/** 在别处（例如 CloudCLI 网页）已经有一轮在运行的会话：CloudCLI 拒绝新消息 */
const busyElsewhere = new Set<string>();
/** 经 CloudCLI 删除的项目（ID:force） */
const deletedProjects: string[] = [];
/** 向 CloudCLI 要过对话记录的会话 */
const historyAsked: string[] = [];
const usageAsked: string[] = [];
const providerOverrides = new Map<string, string | null>(); // null 模拟旧版没有 provider-id 接口
const awaitingIndex = new Set<string>();
let onHistoryRead: (() => void) | undefined;
const claudeProjectsDir = mkdtempSync(join(tmpdir(), 'cfgw-projects-'));
/** 每个会话当前这一轮的事件（订阅时补发） */
const runEvents = new Map<string, Frame[]>();
/** 新建会话时收到的类型（会话 ID → provider） */
const resumes: Frame[] = [];
const sessionNames = new Map<string, string>();
const createdProviders = new Map<string, string>();
const noThread = new Set<string>();
const forks: string[] = [];
let beforeForkReply: (() => Promise<void>) | undefined;
let beforeLegacyList: (() => Promise<void>) | undefined;
let unavailableLegacyList = false;
const receivedSchedule = new Map<string, Frame>();
/** 已上传过的那张图（对话记录里出现同样内容时网关给原路径） */
const UPLOADED_PNG = Buffer.from('uploaded-png');
const scheduled: Array<{ id: string; sessionId: string; content: string; scheduledFor: string; status: string; options?: unknown }> = [];

function fakeCloudCli(): Promise<Server> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const isJson = String(req.headers['content-type'] ?? '').includes('json');
    const body = chunks.length && isJson ? JSON.parse(raw.toString()) : {};
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/api/auth/login') return send(200, { success: true, token: 'jwt-token' });
    if (req.headers.authorization !== 'Bearer jwt-token') return send(401, { error: 'no' });
    if (url.pathname === '/api/assets/images' || url.pathname === '/api/assets/files') {
      const field = url.pathname.endsWith('images') ? 'images' : 'attachments';
      const name = /filename="([^"]+)"/.exec(raw.toString('latin1'))?.[1] ?? 'f';
      return send(200, { [field]: [{ name, path: '/assets/' + Date.now() + '-' + name, size: raw.length, mimeType: 'image/png' }] });
    }
    if (url.pathname === '/api/projects') return send(200, projects.map((p) => ({ ...p, sessions: [] })));
    const projectSessions = url.pathname.match(/^\/api\/projects\/([\w-]+)\/sessions$/);
    if (projectSessions && req.method === 'GET') {
      const path = projects.find((p) => p.projectId === projectSessions[1])?.path;
      const list = [...sessions].filter(([, p]) => p === path).map(([id]) => ({ id, provider: createdProviders.get(id) ?? 'claude', summary: id, messageCount: 1, lastActivity: '2026-01-01T00:00:00.000Z' }));
      return send(200, { sessions: list, total: list.length, hasMore: false });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/projects/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/projects/'.length));
      deletedProjects.push(`${id}${url.searchParams.get('force') === 'true' ? ':force' : ''}`);
      projects.splice(projects.findIndex((p) => p.projectId === id) >>> 0, 1);
      return send(200, { success: true });
    }
    if (url.pathname === '/api/providers/search/sessions') {
      // 模拟 CloudCLI 的 SSE 搜索：每个项目各命中一个会话（包括不属于该 Key 的项目）
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const p of projects) {
        const sessionId = [...sessions].find(([, path]) => path === p.path)?.[0];
        if (!sessionId) continue;
        const projectResult = { projectId: p.projectId, projectName: p.path, sessions: [{ sessionId, matches: [{ snippet: '…' + url.searchParams.get('q') + '…' }] }] };
        res.write(`event: result\ndata: ${JSON.stringify({ projectResult })}\n\n`);
      }
      res.write('event: done\ndata: {}\n\n');
      return res.end();
    }
    if (url.pathname === '/api/projects/create-project') {
      const p = { projectId: 'p' + (projects.length + 1), path: body.path, displayName: body.customName };
      projects.push(p);
      return send(200, { success: true, project: p });
    }
    if (url.pathname === '/api/providers/sessions' && req.method === 'POST') {
      const id = 'sess-' + (sessions.size + 1).toString().padStart(4, '0');
      sessions.set(id, body.projectPath);
      createdProviders.set(id, body.provider);
      sessionNames.set(id, body.initialMessage);
      return send(201, { success: true, data: { sessionId: id, provider: body.provider, projectPath: body.projectPath } });
    }
    const models = url.pathname.match(/^\/api\/providers\/(claude|codex)\/models$/);
    if (models) return send(200, { success: true, data: { provider: models[1], models: { OPTIONS: [{ value: models[1] === 'codex' ? 'gpt-5.6-sol' : 'opus', label: models[1] }] } } });
    if (url.pathname === '/api/providers/codex/auth/status') {
      return send(200, { success: true, data: { installed: true, provider: 'codex', authenticated: true, email: 'someone@example.com', method: 'credentials_file' } });
    }
    if (url.pathname === '/api/providers/sessions/running')
      return send(200, { success: true, data: { sessions: [...[...running].map((sessionId) => ({ sessionId })), ...[...backgroundOnly].map((sessionId) => ({ sessionId, background: true, canInterrupt: false, tasks: [{ taskId: 'bg-1', taskType: 'local_bash', description: 'npm test', startedAt: 1 }] }))] } });
    const pid = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)\/provider-id$/);
    if (pid && noThread.has(pid[1]!)) return send(409, { error: { code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE' } });
    if (pid && createdProviders.get(pid[1]!) === 'codex') writeFileSync(join(codexHome, 'prov-' + pid[1]), sessions.get(pid[1]!)!);
    if (pid && providerOverrides.get(pid[1]!) === null) return send(404, { error: 'Not Found' });
    if (pid) return send(200, { success: true, data: { sessionId: providerOverrides.get(pid[1]!) ?? 'prov-' + pid[1] } });
    const usage = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)\/token-usage$/);
    if (usage) {
      usageAsked.push(usage[1]!);
      return send(200, { success: true, data: { used: 42 } });
    }
    const fork = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)\/fork$/);
    if (fork && req.method === 'POST') {
      const source = fork[1]!;
      if (noThread.has(source)) return send(409, { error: { code: 'FORK_SOURCE_NOT_READY' } });
      if (Object.keys(body).length) return send(400, { error: 'unexpected arguments' });
      forks.push(source);
      const projectPath = sessions.get(source)!;
      const id = 'sess-' + (sessions.size + 1).toString().padStart(4, '0');
      sessions.set(id, projectPath);
      createdProviders.set(id, 'codex');
      await beforeForkReply?.();
      return send(201, { success: true, data: { sessionId: id, projectPath, provider: 'codex' } });
    }
    if (url.pathname === '/api/scheduled-messages' && req.method === 'GET') {
      await beforeLegacyList?.();
      if (unavailableLegacyList) return send(503, { error: 'not available' });
      const sid = url.searchParams.get('sessionId');
      return send(200, { success: true, data: scheduled.filter((x) => x.status === 'pending' && (!sid || x.sessionId === sid)) });
    }
    if (url.pathname === '/api/scheduled-messages' && req.method === 'POST') {
      const item = { id: 'sm' + (scheduled.length + 1), sessionId: body.sessionId, content: body.content, options: body.options, scheduledFor: body.scheduledFor, status: 'pending' };
      scheduled.push(item);
      return send(201, { success: true, data: item });
    }
    const sm = url.pathname.match(/^\/api\/scheduled-messages\/([\w-]+)$/);
    if (sm && req.method === 'DELETE') {
      const item = scheduled.find((x) => x.id === sm[1]);
      if (item) item.status = 'cancelled';
      return send(200, { success: true, data: { cancelled: true } });
    }
    const m = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)(\/messages)?$/);
    if (m) {
      const path = sessions.get(m[1]!);
      if (!path) return send(404, { error: 'nope' });
      if (m[2]) {
        historyAsked.push(m[1]!);
        onHistoryRead?.();
        if (awaitingIndex.has(m[1]!)) return send(200, { success: true, data: {
          messages: [], total: 0, hasMore: false, tokenUsage: { used: 0, total: 200000 },
        } });
      }
      if (m[2] && url.searchParams.get('limit') === '7') {
        // 大段工具输出：网关只转发界面会显示的前 4000 字左右
        const big = 'x'.repeat(50_000);
        return send(200, { success: true, data: { messages: [{ kind: 'text', role: 'assistant', content: big }, { kind: 'tool_use', toolName: 'Bash', toolInput: { command: big }, toolResult: { content: big } }, { kind: 'tool_use', toolName: 'ExitPlanMode', toolInput: { plan: big } }], total: 3 } });
      }
      if (m[2] && url.searchParams.get('limit') === '9') {
        // Claude 记录里的图片是整张 Base64
        const images = [
          { data: 'data:image/png;base64,' + UPLOADED_PNG.toString('base64') },
          { data: 'data:image/jpeg;base64,' + Buffer.from('other-jpg').toString('base64') },
          { data: 'data:image/svg+xml;base64,PHN2Zy8+' },
        ];
        return send(200, { success: true, data: { messages: [{ kind: 'text', role: 'user', content: 'look', images }], total: 1 } });
      }
      if (m[2]) return send(200, { success: true, data: { messages: [{ kind: 'text', content: 'hello' }], total: 1 } });
      if (req.method === 'PUT') sessionNames.set(m[1]!, body.summary);
      return send(200, { success: true, data: { sessionId: m[1], summary: sessionNames.get(m[1]!), project: { path } } });
    }
    send(404, { error: 'unknown ' + url.pathname });
  });
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    upstreamSockets.add(ws);
    ws.on('close', () => upstreamSockets.delete(ws));
    ws.on('message', (raw) => {
      const f = JSON.parse(String(raw)) as Frame;
      const sid = f.sessionId as string;
      if (f.type === 'chat.send' && busyElsewhere.has(sid)) {
        return ws.send(JSON.stringify({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: 'busy', sessionId: sid }));
      }
      if (f.type === 'chat.send') {
        if (String(f.content).startsWith('后台命令 ')) resumes.push(f);
        if (String(f.content).startsWith('定时回连')) receivedSchedule.set(sid, f);
        running.add(sid);
        // 和真实 CloudCLI 一样：新一轮的事件只推给发起它的连接，并记下来供订阅时补发
        runEvents.set(sid, [{ kind: 'stream_delta', sessionId: sid, content: 'hi', seq: 1 }]);
        ws.send(JSON.stringify({ kind: 'stream_delta', sessionId: sid, content: 'hi', seq: 1, optionsSeen: f.options, cwdSeen: (f.options as Frame)?.cwd ?? null, contentSeen: f.content, imagesSeen: (((f.options as Frame)?.images as Frame[]) ?? []).map((d) => d.path), filesSeen: (((f.options as Frame)?.files as Frame[]) ?? []).map((d) => d.name) }));
        // 广播给所有连接（真实 CloudCLI 的 session_upserted 就是广播）
        for (const s of upstreamSockets) s.send(JSON.stringify({ kind: 'session_upserted', sessionId: sid }));
        if (String(f.content).startsWith('/compact')) {
          ws.send(JSON.stringify({ kind: 'text', role: 'assistant', sessionId: sid, content: 'Compacted manual', compact: { phase: 'done', trigger: 'manual' } }));
        }
        if (f.content === 'stubborn') stubborn.add(sid);
        if (f.content !== 'hold' && f.content !== 'stubborn') {
          running.delete(sid);
          ws.send(JSON.stringify({ kind: 'complete', sessionId: sid, seq: 2 }));
        }
      }
      if (f.type === 'chat.subscribe') {
        for (const t of f.sessions as Frame[]) {
          const id = t.sessionId as string;
          ws.send(JSON.stringify({ kind: 'chat_subscribed', sessionId: id, isProcessing: running.has(id) }));
          if (running.has(id)) for (const e of runEvents.get(id) ?? []) if ((e.seq as number) > Number(t.lastSeq ?? 0)) ws.send(JSON.stringify(e));
        }
      }
      if (f.type === 'chat.stop-task') {
        stoppedTasks.push(`${sid}:${String(f.taskId)}`);
        if (!stubbornTasks.has(sid)) backgroundOnly.delete(sid);
      }
      if (f.type === 'chat.abort') {
        aborts.push(sid);
        if (stubborn.has(sid)) return; // 停不下来
        running.delete(sid);
        ws.send(JSON.stringify({ kind: 'complete', sessionId: sid, aborted: true }));
      }
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

let cloud: Server;
let gateway: Gateway;
let base: string;
const secretA = 'A'.repeat(43);
const secretB = 'B'.repeat(43);

async function api(secret: string, method: string, path: string, body?: unknown, origin = base) {
  const res = await fetch(origin + path, { method, headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function client(secret: string, mobile: boolean | 'vscode' = false, origin = base): Promise<{ ws: WebSocket; frames: Frame[]; next(pred: (f: Frame) => boolean, ms?: number): Promise<Frame> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(origin.replace('https', 'wss') + '/v1/ws' + (mobile === 'vscode' ? '?client=vscode' : mobile ? '?client=mobile' : ''), { headers: { authorization: 'Bearer ' + secret } });
    const frames: Frame[] = [];
    const waiters: Array<{ pred: (f: Frame) => boolean; resolve: (f: Frame) => void }> = [];
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const f = JSON.parse(String(raw)) as Frame;
      frames.push(f);
      for (const w of [...waiters]) if (w.pred(f)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(f);
      }
    });
    const next = (pred: (f: Frame) => boolean, ms = 3000) =>
      new Promise<Frame>((res, rej) => {
        const found = frames.find(pred);
        if (found) return res(found);
        const t = setTimeout(() => rej(new Error('timeout waiting frame; got ' + JSON.stringify(frames))), ms);
        waiters.push({ pred, resolve: (f) => (clearTimeout(t), res(f)) });
      });
    ws.once('unexpected-response', (_q, r) => reject(new Error('status ' + r.statusCode)));
    ws.once('open', () => resolve({ ws, frames, next }));
  });
}

let settingsPath: string;
let codexHome: string;

/**
 * 假的 Codex app-server：hooks/list 按 hooks.json 列出钩子（都未受信任），config/batchWrite 把收到的修改写进 batch.json。
 */
const FAKE_CODEX = `
const fs = require('fs'), path = require('path'), readline = require('readline');
const home = process.env.CODEX_HOME;
const uid = () => require('node:crypto').randomUUID();
let threadId, turnId, cwd;
const notice = (method, fields) => send({method, params:{threadId, turnId, ...fields}});
const finish = (status='completed') => notice('turn/completed', {turn:{id:turnId,status}});
const echo = (text) => notice('item/completed', {item:{type:'agentMessage',id:uid(),text}});
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'model/list') return send({ id:m.id, result:{ data:[
    { model:'mock', displayName:'Test', maxContextWindow:400000, defaultReasoningEffort:'high', supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'persistent'}] },
    { id:'hidden', hidden:true },
  ] } });
  if (m.method === 'account/read') return send({id:m.id,result:{account:null,requiresOpenaiAuth:false}});
  if (m.method === 'config/read') return send({id:m.id,result:{config:{skills:null}}});
  if (m.method === 'skills/extraRoots/set') return send({id:m.id,result:{}});
  if (m.method === 'skills/list') {
    if (path.dirname(home) === process.env.HOME && path.basename(home)==='.codex') {
      return send({id:m.id,result:{data:[{cwd:m.params.cwds[0],skills:[],errors:[]}]}});
    }
    const cwd = m.params.cwds[0];
    const root = path.join(cwd, '.agents', 'skills');
    const skills = fs.existsSync(root) ? fs.readdirSync(root).map(name => ({
      path: path.join(root, name, 'SKILL.md'), name, scope: 'repo', enabled: !process.argv.some(a=>a.startsWith('skills.config=') && a.includes(name)), description: 'test'
    })) : [];
    skills.push({ path: path.join(home, 'skills', 'other', 'SKILL.md'), name: 'private', scope: 'user', enabled: !process.argv.some(a=>a.startsWith('skills.config=') && a.includes('other')), description: 'excluded' });
    return send({id:m.id, result:{data:[{cwd,skills,errors:[]}]}});
  }
  if (m.method === 'skills/config/write') return send({id:m.id,result:{effectiveEnabled:m.params.enabled}});
  if (['thread/start','thread/resume','thread/fork'].includes(m.method)) {
    cwd = m.params.cwd;
    threadId = m.method === 'thread/resume' ? m.params.threadId : uid();
    fs.writeFileSync(path.join(home,threadId),cwd);
    if (m.params.config?.model_context_window) fs.writeFileSync(path.join(home, 'native-settings.json'), JSON.stringify(m.params));
    fs.writeFileSync(path.join(home, 'context-'+threadId), JSON.stringify({method:m.method,params:m.params}));
    const named = m.params.permissions;
    const profile = named && m.params.config?.permissions?.[named];
    const activePermissionProfile = profile ? {id:named,extends:profile.extends} : null;
    return send({id:m.id,result:{thread:{id:threadId,cwd},cwd,activePermissionProfile,model:'mock',approvalPolicy:m.params.approvalPolicy,
      approvalsReviewer:m.params.approvalsReviewer,runtimeWorkspaceRoots:m.params.runtimeWorkspaceRoots,
      sandbox:m.params.sandbox==='danger-full-access'?{type:'dangerFullAccess'}:{type:m.params.sandbox==='read-only'||profile?.extends===':read-only'?'readOnly':'workspaceWrite',networkAccess:false,
        writableRoots:[],excludeTmpdirEnvVar:true,excludeSlashTmp:true}}});
  }
  if (m.method === 'turn/start' || m.method === 'review/start' || m.method === 'thread/compact/start') {
    turnId = uid();
    send({id:m.id,result:{turn:{id:turnId}}});
    notice('turn/started',{turn:{id:turnId}});
    if (m.method === 'thread/compact/start') {
      notice('item/completed',{item:{type:'contextCompaction',id:uid()}});
      return finish();
    }
    if (m.method === 'review/start') { echo(m.params.target.type);return finish() }
    const text = m.params.input[0]?.text;
    if (text === 'persistent-test') echo(m.params.effort + '/' + m.params.collaborationMode.settings.reasoning_effort);
    if (text === 'approve') {
      return send({id:m.id,method:'item/commandExecution/requestApproval',params:{threadId,turnId,command:'echo sample',cwd}});
    }
    if (text === 'hold') return;
    notice('item/agentMessage/delta',{threadId:uid(),delta:'foreign'});
    notice('item/agentMessage/delta',{delta:'hello'});
    notice('turn/plan/updated',{plan:[{step:'verify',status:'inProgress'}]});
    notice('turn/diff/updated',{diff:'first-patch'});
    notice('turn/diff/updated',{diff:'final-patch'});
    echo(m.params.collaborationMode.mode + ':' + text);
    if (text === '整理摘要') notice('thread/goal/updated', {goal:{threadId,status:'complete'}});
    return finish();
  }
  if (m.method === 'turn/steer') {
    if (m.params.expectedTurnId !== turnId) return send({id:m.id,error:{message:'wrong turn'}});
    send({id:m.id,result:{turnId}});
    return echo(m.params.input[0].text);
  }
  if (m.method === 'turn/interrupt') {
    send({id:m.id,result:{}});
    return finish('interrupted');
  }
  const stored = (m.params?.threadId||'').startsWith('prov-') ? path.join(home, m.params.threadId+'-goal') : undefined;
  if(stored && m.method==='thread/goal/clear'){
    fs.writeFileSync(stored,'null');
    return send({id:m.id,result:{cleared:true}});
  }
  if(stored && m.method==='thread/goal/set'){
    const goal={...JSON.parse(fs.readFileSync(stored,'utf8')),status:m.params.status};
    fs.writeFileSync(stored,JSON.stringify(goal));
    return send({id:m.id,result:{goal}});
  }
  if (m.method === 'thread/goal/set') {
    return send({id:m.id,result:{goal:{...m.params,threadId}}});
  }
  if (!m.method && m.result?.decision) {echo('decision:' + m.result.decision); return finish()}
  if (m.method === 'thread/read') {
    const id = m.params.threadId;
    if (m.params.includeTurns !== false) return send({ id: m.id, error: { message: 'no history' } });
    return send({ id: m.id, result: { thread: { id, cwd: fs.readFileSync(path.join(home, id), 'utf8') } } });
  }
  if (m.method === 'thread/goal/get') {
    if(stored && fs.existsSync(stored))return send({id:m.id,result:{goal:JSON.parse(fs.readFileSync(stored,'utf8'))}});
    // 同号反向请求不应冒充应答，中文被拆在两个数据块中也不能损坏。
    send({ id: m.id, method: 'mock/serverRequest', params: {} });
    const goal = { threadId: m.params.threadId, status: 'complete', objective: '测试目标', tokenBudget: 100, tokensUsed: 7, timeUsedSeconds: 8, extra: 'private' };
    const line = Buffer.from(JSON.stringify({ id: m.id, result: { goal } }) + '\\n');
    const cut = line.indexOf(Buffer.from('测试')) + 1;
    process.stdout.write(line.subarray(0, cut));
    return setTimeout(() => process.stdout.write(line.subarray(cut)), 20);
  }
  if (m.method === 'hooks/list') {
    const file = path.join(home, 'hooks.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hooks = [];
    for (const [event, groups] of Object.entries(config.hooks)) groups.forEach((g, i) => g.hooks.forEach((h, j) => hooks.push({ key: file + ':' + event + ':' + i + ':' + j, command: h.command, currentHash: 'sha256:' + h.command.length, trustStatus: 'untrusted', isManaged: false })));
    return send({ id: m.id, result: { data: [{ cwd: home, hooks }] } });
  }
  if (m.method === 'account/rateLimits/read') return send({ id: m.id, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: null }, rateLimitsByLimitId: { codex: { planType: 'plus', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1900500000 } } } } });
  if (m.method === 'config/batchWrite') {
    fs.writeFileSync(path.join(home, 'batch.json'), JSON.stringify(m.params));
    return send({ id: m.id, result: { status: 'ok' } });
  }
});
`;

/** 假的整机内存占用（百分比） */
let memoryUsed = 10;

beforeAll(async () => {
  cloud = await fakeCloudCli();
  // 用户原有的 Claude Code 设置：登记插话钩子时必须原样保留
  settingsPath = join(mkdtempSync(join(tmpdir(), 'cfgw-claude-')), 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  // 用户原有的 Codex 钩子同样要保留，并且不能替用户确认信任
  codexHome = mkdtempSync(join(tmpdir(), 'cfgw-codex-'));
  writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo my-stop' }] }] } }));
  writeFileSync(join(codexHome, 'fake-codex.js'), FAKE_CODEX);
  const stateDir = mkdtempSync(join(tmpdir(), 'cfgw-state-'));
  // 使用固定的测试证书，不依赖本机 openssl（Windows 上常见的 openssl 版本过旧）
  copyFileSync(fileURLToPath(new URL('./fixtures/cert.pem', import.meta.url)), join(stateDir, 'cert.pem'));
  copyFileSync(fileURLToPath(new URL('./fixtures/key.pem', import.meta.url)), join(stateDir, 'key.pem'));
  gateway = new Gateway({
    listen: { host: '127.0.0.1', port: 0 },
    tls: 'static',
    stateDir,
    workRoot: mkdtempSync(join(tmpdir(), 'cfgw-work-')),
    sshDir: mkdtempSync(join(tmpdir(), 'cfgw-ssh-')),
    cloudcli: { baseUrl: `http://127.0.0.1:${(cloud.address() as { port: number }).port}`, username: 'u', password: 'p' },
    offlineStopMs: 1_500,
    memory: () => ({ usedBytes: memoryUsed * 1024 ** 3, totalBytes: 100 * 1024 ** 3 }),
    claudeSettingsPath: settingsPath,
    claudeProjectsDir,
    bigTranscriptBytes: 20_000,
    claudeSessionsDir: mkdtempSync(join(tmpdir(), 'cfgw-sessions-')),
    codexHome,
    codexBin: join(codexHome, 'fake-codex.js'),
    stopSteps: [150, 300, 450, 600, 750, 900],
    taskStopSteps: [100, 200, 300],
    assetsDir: '/assets',
    agy: { launcher: fakeAgy().launcher, cli: agyCli, cancelGraceMs: 300 },
  });
  gateway.state.setLimits({ total: 1, perKey: 1, codexTotal: 1, codexPerKey: 1, queue: 3 });
  gateway.state.issue(digestOf(secretA), 'A');
  gateway.state.issue(digestOf(secretB), 'B');
  // 同机可能已有正式网关在监听 47100。给测试 Key 预留系统选择的回环端口，不连接真实服务。
  const probe = createTcpServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((done) => probe.close(() => done()));
  const registerHost = gateway.state.setHost.bind(gateway.state);
  gateway.state.setHost = (id, host) => {
    const key = gateway.state.byId(id);
    if (!key.host) key.host = { ...host, port, updatedAt: Date.now() };
    return registerHost(id, host);
  };
  await gateway.start();
  base = `https://127.0.0.1:${gateway.port}`;
});

afterAll(() => {
  gateway?.stop();
  cloud?.close();
});

describe('gateway', () => {
  let projectA: string;
  let sessionA: string;
  let sessionB: string;

  it('reports info for local ticket issuing and issues idempotently', async () => {
    const info = gateway.manage({ op: 'gateway.info' }) as { version: string; tls: { state: string } };
    expect(info.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(info.tls.state).toBe('ok');
    const digest = digestOf('Z'.repeat(43));
    const a = gateway.manage({ op: 'keys.issue', digest, note: 'x' }) as { id: string };
    const b = gateway.manage({ op: 'keys.issue', digest, note: 'x' }) as { id: string; digest?: string };
    expect(b.id).toBe(a.id);
    expect(b.digest).toBeUndefined();
  });

  it('rejects requests without a valid key', async () => {
    expect((await fetch(base + '/v1/projects')).status).toBe(404);
    expect((await api('C'.repeat(43), 'GET', '/v1/projects')).status).toBe(401);
  });

  it('scopes projects and sessions to their key', async () => {
    projectA = (await api(secretA, 'POST', '/v1/projects', { name: '论文' })).body.project.projectId;
    const projectB = (await api(secretB, 'POST', '/v1/projects', { name: 'other' })).body.project.projectId;
    expect((await api(secretA, 'GET', '/v1/projects')).body.projects.map((p: any) => p.projectId)).toEqual([projectA]);
    expect((await api(secretA, 'GET', `/v1/projects/${projectB}/sessions`)).status).toBe(404);
    sessionA = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    sessionB = (await api(secretB, 'POST', '/v1/sessions', { projectId: projectB })).body.sessionId;
    // 没绑定本机文件夹之前不能发消息
    const early = await client(secretA);
    await early.next((f) => f.kind === 'cf_hello');
    early.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'nofolder' }));
    expect((await early.next((f) => f.code === 'FOLDER_REQUIRED')).kind).toBe('protocol_error');
    early.ws.close();
    expect((await api(secretA, 'PUT', `/v1/projects/${projectA}/folder`, { folder: 'relative\\path' })).status).toBe(400);
    expect((await api(secretA, 'PUT', `/v1/projects/${projectB}/folder`, { folder: 'C:\\x' })).status).toBe(404);
    expect((await api(secretA, 'PUT', `/v1/projects/${projectA}/folder`, { folder: 'C:\\Users\\me\\论文\\' })).body.project.localFolder).toBe('C:\\Users\\me\\论文');
    await api(secretB, 'PUT', `/v1/projects/${projectB}/folder`, { folder: 'D:\\work' });
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages`)).status).toBe(200);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionB}/messages`)).status).toBe(404);
    expect((await api(secretA, 'POST', '/v1/projects', { name: '../escape' })).status).toBe(400);
  });

  it('manages only explicitly enabled project skills and rechecks the Key on every request', async () => {
    const secret = 'V'.repeat(43);
    const { id } = gateway.state.issue(digestOf(secret), 'skills');
    try {
      const { projectId } = (await api(secret, 'POST', '/v1/projects', { name: 'skills' })).body.project;
      const route = (skill = '') => '/v1/skills' + (skill ? '/' + skill : '') + '?projectId=' + projectId;
      const policy = { codexWorkspaceOnly: true, host: false, native: true, files: false };
      expect((await api(secret, 'GET', route())).status).toBe(403);
      gateway.manage({ op: 'keys.update', id, policy: { ...policy, projectSkills: true } });
      expect((await api(secret, 'GET', '/v1/skills?projectId=not-owned')).status).toBe(404);
      expect((await api(secret, 'GET', route())).body.skills).toEqual([]);
      const input = { name: 'check-paper', description: '论文', instructions: '核对引用' };
      expect((await api(secret, 'POST', route(), { ...input, name: '../bad' })).status).toBe(400);
      const { skill } = (await api(secret, 'POST', route(), input)).body;
      expect(skill).toMatchObject({ name: input.name, scope: 'repo', canToggle: true });
      expect((await api(secret, 'POST', route(), input)).status).toBe(409);
      expect((await api(secret, 'GET', route(skill.id))).body.content).toContain(input.instructions);
      expect((await api(secret, 'PUT', route(skill.id), { enabled: false })).body.skill.enabled).toBe(false);
      gateway.manage({ op: 'keys.update', id, policy });
      expect((await api(secret, 'GET', route(skill.id))).status).toBe(403);
    } finally {
      gateway.state.update(id, { revoked: true });
      gateway.state.remove(id);
    }
  });

  it('names a blank session on real dispatch once, preserving a manual title even if it is 新对话', async () => {
    const secret = newSecret();
    const { id } = gateway.state.issue(digestOf(secret), 'titles');
    const peer = await client(secret, true);
    try {
      await peer.next(f => f.kind === 'cf_hello');
      const { projectId } = (await api(secret, 'POST', '/v1/projects', { name: 'titles' })).body.project;
      const create = async (): Promise<string> => (await api(secret, 'POST', '/v1/sessions', { projectId })).body.sessionId;
      let seq = 0;
      const send = async (sessionId: string, content: string) => {
        peer.frames.length = 0;
        peer.ws.send(JSON.stringify({ type:'chat.send', sessionId, content, clientMessageId:'titles-' + ++seq }));
        await peer.next(f => f.kind === 'complete' && f.sessionId === sessionId);
      };
      const sessionId = await create();
      expect(sessionNames.get(sessionId)).toBe('新对话');
      await send(sessionId, '请帮我修复浏览器标题。第二个需求');
      await peer.next(f => f.kind === 'cf_projects_changed' && sessionNames.get(sessionId) === '修复浏览器标题');
      expect(gateway.state.byId(id).pendingTitles?.[sessionId]).toBeUndefined();
      await send(sessionId, '新的内容');
      expect(sessionNames.get(sessionId)).toBe('修复浏览器标题');
      const manual = await create();
      expect((await api(secret, 'PUT', '/v1/sessions/' + manual, {summary:'新对话'})).status).toBe(200);
      expect(gateway.state.byId(id).pendingTitles?.[manual]).toBeUndefined();
      await send(manual, '不要覆盖我的手工命名');
      expect(sessionNames.get(manual)).toBe('新对话');
    } finally {
      peer.ws.close();
      gateway.state.update(id, { revoked:true });
      gateway.state.remove(id);
    }
  });

  it('persists managed results, handles task notifications without double dispatch and enforces key ownership', async () => {
    const secret = newSecret();
    gateway.state.issue(digestOf(secret),'tasks');
    const key = gateway.state.byDigest(digestOf(secret))!;
    const project = (await api(secret,'POST','/v1/projects',{name:'managed'})).body.project;
    const sid = (await api(secret,'POST','/v1/sessions',{projectId:project.projectId})).body.sessionId;
    const path = '/v1/sessions/'+sid+'/tasks';
    const id = '11223344-1234-1234-1234-0123456789ab';
    const registration = {source:'host',id,event:'start',mode:'analyze',description:'测试命令'};
    const start = resumes.length;
    try {
      expect((await api(secretB,'POST',path,registration)).status).toBe(404);
      expect((await api(secret,'POST',path,registration)).status).toBe(200);
      const end = {source:'host',id,event:'end',exitCode:7};
      running.add(sid);
      await Promise.all([api(secret,'POST',path,end),api(secret,'POST',path,end)]);
      gateway.tasks.tick();
      await new Promise(r=>setTimeout(r,80));
      expect(resumes.length).toBe(start);
      running.delete(sid);
      gateway.tasks.tick();
      await vi.waitFor(()=>expect(gateway.tasks.view(key,sid)[0]).toMatchObject({status:'failed',exitCode:7,follow:'answered'}));
      await api(secret,'POST',path,end);
      gateway.tasks.tick();
      expect(resumes.length).toBe(start+1);
      expect(resumes.at(-1)?.sessionId).toBe(sid);
      const restored = new Tasks(gateway,gateway.config.stateDir);
      expect(restored.view(key,sid)[0]?.follow).toBe('answered');
      restored.close();
      const task = {sessionId:sid,kind:'task_status',taskId:'agent1'};
      gateway.hub.observe({...task,event:'started',description:'后台构建'});
      gateway.hub.observe({...task,event:'notification',status:'completed'});
      gateway.hub.observe({sessionId:sid,kind:'cf_background_complete',taskIds:['agent1']});
      gateway.hub.observe({...task,event:'notification',status:'completed'});
      await vi.waitFor(()=>expect(gateway.tasks.view(key,sid)[0]).toMatchObject({status:'completed',follow:'answered',source:'cloud'}));
      expect(resumes.length).toBe(start+1);
      const cancelled = {...registration,id:'a'+id.slice(1)};
      await api(secret,'POST',path,cancelled);
      gateway.tasks.cancel(key.id,sid);
      await api(secret,'POST',path,{...end,id:cancelled.id});
      expect(gateway.tasks.view(key,sid)[0]?.follow).toBe('cancelled');
      expect((await api(secretB,'GET',path)).status).toBe(404);
      gateway.state.unassignProject(key.id,project.path);
      expect(gateway.tasks.view(key,sid)).toEqual([]);
    } finally {
      running.delete(sid);
      gateway.state.update(key.id,{revoked:true});
      gateway.state.remove(key.id);
    }
  });

  it('executes the portable task reporter offline against the isolated gateway without exposing its ticket to the command', async()=>{
    const secret = newSecret();
    gateway.state.issue(digestOf(secret),'reporter');
    const key = gateway.state.byDigest(digestOf(secret))!;
    const project = (await api(secret,'POST','/v1/projects',{name:'report'})).body.project;
    const sid = (await api(secret,'POST','/v1/sessions',{projectId:project.projectId})).body.sessionId;
    const cwd = mkdtempSync(join(tmpdir(),'sr-task-'));
    try {
      const script = fileURLToPath(new URL('../../../tools/smartrouter-task.mjs',import.meta.url));
      const env = {...process.env,SMARTROUTER_TICKET:'cf2.'+Buffer.from(JSON.stringify({u:base,k:secret})).toString('base64url')};
      await promisify(execFile)(process.execPath,[script,sid,'--foreground','--',process.execPath,'-e',
        "console.log(process.env.SMARTROUTER_TICKET || 'clean')"],{cwd,env});
      const receipt = gateway.tasks.view(key,sid)[0]!;
      expect(receipt).toMatchObject({status:'completed',exitCode:0,follow:'none'});
      const dir = join(cwd,'.smartrouter-tasks');
      expect(readFileSync(join(dir,receipt.id+'.log'),'utf8').trim()).toBe('clean');
      expect(readFileSync(join(dir,receipt.id+'.json'),'utf8')).not.toContain(secret);
      await promisify(execFile)(process.execPath,[script,'--retry',receipt.id],{cwd,env});
      expect(gateway.tasks.view(key,sid)).toHaveLength(1);
      // 缺省模式会先退出启动器，独立进程在原目录写下结果并补报。
      await promisify(execFile)(process.execPath,[script,sid,'notify','--',process.execPath,'-e',
        "setTimeout(()=>process.exit(7),200)"],{cwd,env});
      await vi.waitFor(()=>expect(gateway.tasks.view(key,sid)[0]).toMatchObject({
        status:'failed',exitCode:7,follow:'none'
      }), {timeout:5000});
      expect(gateway.tasks.view(key,sid)).toHaveLength(2);
    } finally {
      gateway.state.update(key.id,{revoked:true});
      gateway.state.remove(key.id);
      rmSync(cwd,{recursive:true,force:true});
    }
  },15000);

  it('pins across desktop, browser and editor without mutating project ownership', async () => {
    const secret = newSecret();
    const { id } = gateway.state.issue(digestOf(secret), 'pins');
    const clients = await Promise.all([client(secret), client(secret,true), client(secret,'vscode'), client(secretB,true)]);
    try {
      await Promise.all(clients.map(c => c.next(f => f.kind === 'cf_hello')));
      const create = async (name: string) => (await api(secret,'POST','/v1/projects',{name})).body.project;
      const list = async () => (await api(secret,'GET','/v1/projects')).body.projects.map((p: {displayName:string})=>p.displayName);
      const a = await create('a'), b = await create('b');
      const pin = (p: typeof a, pinned: unknown, key = secret) => api(key,'PUT','/v1/projects/'+p.projectId+'/pin',{pinned});
      expect((await pin(a,'true')).status).toBe(400);
      expect((await pin(a,true,secretB)).status).toBe(404);
      expect((await pin(a,true)).body).toEqual({pinRevision:1,pinnedProjectIds:[a.projectId]});
      for (const c of clients.slice(0,3)) {
        const event = await c.next(f=>f.pinRevision===1);
        expect(event).toMatchObject({kind:'cf_projects_changed',pinnedProjectIds:[a.projectId]});
        expect(JSON.stringify(event)).not.toContain(a.path);
      }
      await pin(b,true);
      expect((await pin(a,true)).body.pinRevision).toBe(2);
      const c = await create('c');
      expect(await list()).toEqual(['b','a','c']);
      expect(new GatewayState(gateway.config.stateDir).byId(id).pinnedProjects).toEqual([b.path,a.path]);
      await pin(b,false);
      expect(await list()).toEqual(['a','c','b']);
      const move = (p: typeof a, anchorId: string, revision: number, key = secret) =>
        api(key,'PUT','/v1/projects/'+p.projectId+'/order',{anchorId,after:false,revision});
      expect((await move(b,c.projectId,3,secretB)).status).toBe(404);
      expect((await move(b,a.projectId,3)).status).toBe(400);
      expect((await move(b,c.projectId,3)).body.orderedProjectIds).toEqual([b.projectId,c.projectId,a.projectId]);
      expect((await move(c,b.projectId,3)).status).toBe(409);
      expect(await list()).toEqual(['a','b','c']);
      expect(new GatewayState(gateway.config.stateDir).byId(id).manualOrder).toEqual([b.path,c.path,a.path]);
      await Promise.all([pin(b,true),pin(c,true)]);
      expect((await list()).slice(0,2).sort()).toEqual(['b','c']);
      expect(gateway.state.byId(id).projects).toEqual([a.path,b.path,c.path]);
      const old = gateway.state.byId(id).pinRevision!;
      expect((await move(a,c.projectId,old)).status).toBe(200);
      expect((await list()).indexOf('a')).toBeLessThan((await list()).indexOf('c'));
      await move(b,a.projectId,old + 1);
      await api(secret,'DELETE','/v1/projects/'+c.projectId);
      expect(gateway.state.byId(id).pinnedProjects).toEqual([b.path,a.path]);
      expect(clients[3]!.frames.some(f=>f.pinRevision!==undefined)).toBe(false);
    } finally {
      for(const c of clients) c.ws.close();
      gateway.state.update(id,{revoked:true});
      gateway.state.remove(id);
    }
  });

  it('clears prompts and local folders when a project changes Keys, even if assigned back', async () => {
    const first = 'P'.repeat(43);
    const second = 'Q'.repeat(43);
    const { id: from } = gateway.state.issue(digestOf(first), 'original');
    const { id: to } = gateway.state.issue(digestOf(second), 'recipient');
    const list = async (secret: string) => (await api(secret, 'GET', '/v1/projects')).body.projects;
    try {
      const { projectId, path } = (await api(first, 'POST', '/v1/projects', { name: 'transfer' })).body.project;
      const route = '/v1/projects/' + projectId;
      expect((await api(first, 'PUT', route + '/pin', {pinned:true})).status).toBe(200);
      const prompt = { before: '原项目前置', after: '原项目后置' };
      const folder = 'D:\\original';
      expect((await api(first, 'PUT', route + '/prompt', prompt)).status).toBe(200);
      expect((await api(first, 'PUT', route + '/folder', { folder })).status).toBe(200);
      expect(await list(first)).toMatchObject([{ projectId, projectPrompt: prompt, localFolder: folder }]);

      gateway.manage({ op: 'keys.unassignProject', id: from, path });
      gateway.manage({ op: 'keys.assignProject', id: to, path });
      expect(await list(first)).toEqual([]);
      expect((await api(first, 'PUT', route + '/prompt', prompt)).status).toBe(404);
      expect((await api(first, 'PUT', route + '/folder', { folder })).status).toBe(404);
      expect(await list(second)).toMatchObject([{ projectId, projectPrompt: null, localFolder: null }]);

      // 重新划回原 Key 也不能恢复上次绑定的本机目录和提示词。
      gateway.manage({ op: 'keys.unassignProject', id: to, path });
      gateway.manage({ op: 'keys.assignProject', id: from, path });
      expect(await list(second)).toEqual([]);
      expect((await api(first, 'PUT', route + '/pin', {pinned:false})).body.pinRevision).toBe(2);
      expect(await list(first)).toMatchObject([{ projectId, pinned:false, projectPrompt: null, localFolder: null }]);
    } finally {
      for (const id of [from, to]) {
        gateway.state.update(id, { revoked: true });
        gateway.state.remove(id);
      }
    }
  });

  it('gives every project its own ascii directory, even with the same or a Chinese name', async () => {
    const one = (await api(secretA, 'POST', '/v1/projects', { name: '同名' })).body.project;
    const two = (await api(secretA, 'POST', '/v1/projects', { name: '同名' })).body.project;
    const mixed = (await api(secretA, 'POST', '/v1/projects', { name: 'My 论文 v2' })).body.project;
    expect(one.displayName).toBe('同名');
    expect(one.path).not.toBe(two.path);
    for (const p of [one, two]) expect(p.path).toMatch(/[\\/]p-[0-9a-f]{6}$/);
    expect(mixed.path).toMatch(/[\\/]My-v2-[0-9a-f]{6}$/);
    // 项目列表新建的在前
    const ids = (await api(secretA, 'GET', '/v1/projects')).body.projects.map((p: any) => p.projectId);
    expect(ids.slice(0, 3)).toEqual([mixed.projectId, two.projectId, one.projectId]);
    expect(ids.indexOf(projectA)).toBeGreaterThan(2);
  });

  it('streams only own sessions, strips cwd, and dedups resends', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', options: { cwd: '/etc' }, clientMessageId: 'm1' }));
    const delta = await a.next((f) => f.kind === 'stream_delta');
    expect(delta.cwdSeen).toBeNull();
    await a.next((f) => f.kind === 'complete');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'm1' }));
    await a.next((f) => f.kind === 'cf_duplicate');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'steal' }));
    expect((await a.next((f) => f.code === 'SESSION_NOT_OWNED')).kind).toBe('protocol_error');

    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi' }));
    await b.next((f) => f.kind === 'complete' && f.sessionId === sessionB);
    await new Promise((r) => setTimeout(r, 200));
    // 除了 A 自己越权请求得到的拒绝回执，A 不应收到 B 会话的任何消息（包括 CloudCLI 的广播）
    const leaked = a.frames.filter((f) => f.sessionId === sessionB && f.code !== 'SESSION_NOT_OWNED');
    expect(leaked).toEqual([]);
    expect(b.frames.some((f) => f.kind === 'session_upserted' && f.sessionId === sessionB)).toBe(true);
    a.ws.close();
    b.ws.close();
  });

  it('delivers the stream to the sender when the first frame races the upstream connection', async () => {
    const a = await client(secretA);
    // 不等 cf_hello，连上立刻发送
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'fast', clientMessageId: 'race-1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    const hello = a.frames.findIndex((f) => f.kind === 'cf_hello');
    const dispatched = a.frames.findIndex((f) => f.kind === 'cf_dispatched');
    expect(hello).toBeLessThan(dispatched);
    a.ws.close();
  });

  it('queues beyond the limit and dispatches after release, even if the sender disconnected', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'q1' }));
    await a.next((f) => f.kind === 'stream_delta');
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'q2' }));
    expect((await b.next((f) => f.kind === 'cf_queued')).position).toBe(1);
    b.ws.close(); // 排队期间 B 掉线
    await new Promise((r) => setTimeout(r, 100));
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    // B 的消息应由网关自有连接派发：假 CloudCLI 会把它标为运行后结束
    await new Promise((r) => setTimeout(r, 300));
    expect(gateway.admission.snapshot().queued).toBe(0);
    a.ws.close();
  });

  it('shows a queued message again after switching back or reconnecting, and hands it back when canceled', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'sw1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: sessionB, lastSeq: 0 }] }));
    await b.next((f) => f.kind === 'cf_not_queued' && f.sessionId === sessionB);
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: '排队的话', clientMessageId: 'sw2' }));
    expect(await b.next((f) => f.kind === 'cf_queued')).toMatchObject({ position: 1, reason: 'server', provider: 'claude', active: 1, max: 1 });
    expect((await api(secretB, 'GET', '/v1/running')).body.queued).toMatchObject([{ sessionId: sessionB }]);
    expect((await api(secretA, 'GET', '/v1/running')).body.queued).toEqual([]);
    b.ws.close();
    // 重连后重新打开：排队情况和消息原文（不含附加说明）都在；用户取消后内容还回来
    const c = await client(secretB);
    await c.next((f) => f.kind === 'cf_hello');
    c.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: sessionB, lastSeq: 0 }] }));
    expect(await c.next((f) => f.kind === 'cf_queued')).toMatchObject({ position: 1, content: '排队的话', clientMessageId: 'sw2' });
    c.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionB }));
    expect(await c.next((f) => f.kind === 'cf_canceled')).toMatchObject({ content: '排队的话', clientMessageId: 'sw2', restore: true });
    // 重连后的新连接也能收到"开始运行"
    c.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'sw3' }));
    await c.next((f) => f.kind === 'cf_queued' && f.clientMessageId === 'sw3');
    c.ws.close();
    const d = await client(secretB);
    await d.next((f) => f.kind === 'cf_hello');
    d.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: sessionB, lastSeq: 0 }] }));
    await d.next((f) => f.kind === 'cf_queued' && f.clientMessageId === 'sw3');
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await d.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'sw3');
    await d.next((f) => f.kind === 'complete' && f.sessionId === sessionB);
    // 离线太久被取消的：下次打开这个对话时还回来，只还一次
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'sw4' }));
    await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'sw4');
    d.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: '离线的话', clientMessageId: 'sw5' }));
    await d.next((f) => f.kind === 'cf_queued' && f.clientMessageId === 'sw5');
    d.ws.close();
    await new Promise((r) => setTimeout(r, 1_900));
    const e = await client(secretB);
    await e.next((f) => f.kind === 'cf_hello');
    const sub = JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: sessionB, lastSeq: 0 }] });
    e.ws.send(sub);
    expect(await e.next((f) => f.kind === 'cf_canceled')).toMatchObject({ content: '离线的话', restore: true, reason: '客户端离线' });
    e.ws.send(sub);
    await e.next((f) => f.kind === 'cf_not_queued');
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    a.ws.close();
    e.ws.close();
  }, 20_000);

  it('queues for memory with a reason and starts by itself once memory drops', async () => {
    gateway.state.setLimits({ total: 2, memoryPercent: 80 });
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'mem1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    memoryUsed = 85;
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'mem2' }));
    expect(await b.next((f) => f.kind === 'cf_queued')).toMatchObject({ position: 1, reason: 'memory' });
    expect(gateway.manage({ op: 'status' })).toMatchObject({ memoryWaiting: 1, limits: { memoryPercent: 80 } });
    expect((await api(secretB, 'GET', '/v1/me')).body).toMatchObject({ limits: { total: 2 }, byProvider: { claude: { active: 1, queued: 1 }, codex: { active: 0, queued: 0 } } });
    memoryUsed = 10;
    // 等待自动检查的完整周期（4 秒）及本地网络往返，不能使用早于周期结束的 3 秒默认超时。
    await b.next((f) => f.kind === 'complete' && f.sessionId === sessionB, 8_000);
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    a.ws.close();
    b.ws.close();
    gateway.state.setLimits({ total: 1 });
  }, 15_000);

  it('tells the manager which key is running, queued, or only has background work', async () => {
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const idB = gateway.state.byDigest(digestOf(secretB))!.id;
    type Count = { active: number; queued: number; background: number };
    const perKey = () => (gateway.manage({ op: 'status' }) as { perKey: Record<string, Count & { byProvider: Record<string, Count> }> }).perKey;
    const none = { active: 0, queued: 0, background: 0 };
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'rt1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'rt2' }));
    await b.next((f) => f.kind === 'cf_queued');
    expect(perKey()[idA]).toEqual({ active: 1, queued: 0, background: 0, byProvider: { claude: { ...none, active: 1 }, codex: none, agy: none } });
    expect(perKey()[idB]).toEqual({ active: 0, queued: 1, background: 0, byProvider: { claude: { ...none, queued: 1 }, codex: none, agy: none } });
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    await b.next((f) => f.kind === 'complete' && f.sessionId === sessionB);
    // 这一轮结束、只剩后台任务：算作这把 Key 的后台任务
    backgroundOnly.add(sessionB);
    await gateway.reconcileNow();
    expect(perKey()[idB]).toEqual({ active: 0, queued: 0, background: 1, byProvider: { claude: { ...none, background: 1 }, codex: none, agy: none } });
    expect(perKey()[idA]).toBeUndefined();
    backgroundOnly.delete(sessionB);
    await gateway.reconcileNow();
    expect(perKey()[idB]).toBeUndefined();
    a.ws.close();
    b.ws.close();
  });

  it('resets a key\'s used amount: only usage after the reset counts, for the manager and the key itself', async () => {
    const key = gateway.state.byDigest(digestOf(secretA))!;
    const rec = (id: string, ts: number) => ({ id, ts, model: 'claude-sonnet-4-5', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
    const original = gateway.usage.records.bind(gateway.usage);
    const now = Date.now();
    // 用量记录按项目读取：A 的项目里有一条一小时前、一条刚刚的
    gateway.usage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('old', now - 3_600_000), rec('new', now)] : []);
    try {
      const summary = () => gateway.manage({ op: 'usage.summary', days: 1 }) as { keys: Array<{ id: string; usageResetAt: number | null; totals: { requests: number } }>; totals: { requests: number } };
      const mine = () => summary().keys.find((k) => k.id === key.id)!;
      expect(mine().totals.requests).toBe(2);
      expect(mine().usageResetAt).toBeNull();
      const reset = gateway.manage({ op: 'keys.resetUsage', id: key.id }) as { usageResetAt: number; digest?: string };
      expect(reset.usageResetAt).toBeGreaterThanOrEqual(now);
      expect(reset.digest).toBeUndefined();
      // 归零之后的新记录才算
      gateway.usage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('old', now - 3_600_000), rec('new', now), rec('after', reset.usageResetAt + 1)] : []);
      expect(mine().totals.requests).toBe(1);
      expect(mine().usageResetAt).toBe(reset.usageResetAt);
      expect(summary().totals.requests).toBe(1);
      // 客户端里这把 Key 看到的用量也从零算起
      const own = (await api(secretA, 'GET', '/v1/usage?days=1')).body as { totals: { requests: number } };
      expect(own.totals.requests).toBe(1);
      expect((gateway.manage({ op: 'keys.list' }) as Array<{ id: string; usageResetAt?: number }>).find((k) => k.id === key.id)!.usageResetAt).toBe(reset.usageResetAt);
    } finally {
      gateway.usage.records = original;
    }
  });

  it('gives the manager a per-day breakdown for each key', () => {
    // 用 B：A 的用量在上一个用例里归零过，更早的记录不再计入
    const key = gateway.state.byDigest(digestOf(secretB))!;
    const rec = (id: string, ts: number) => ({ id, ts, model: 'claude-sonnet-4-5', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
    const original = gateway.usage.records.bind(gateway.usage);
    const now = Date.now();
    const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
    gateway.usage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('today', now), rec('earlier', now - 2 * 86_400_000)] : []);
    try {
      const summary = gateway.manage({ op: 'usage.summary', days: 7, tz: 0 }) as { keys: Array<{ id: string; byDay: Array<{ date: string; requests: number; costCny: number }> }> };
      const byDay = summary.keys.find((k) => k.id === key.id)!.byDay;
      expect(byDay).toHaveLength(7);
      expect(byDay[6]!.date).toBe(day(now));
      expect(byDay.find((d) => d.date === day(now))!.requests).toBe(1);
      expect(byDay.find((d) => d.date === day(now - 2 * 86_400_000))!.requests).toBe(1);
      expect(byDay.reduce((n, d) => n + d.requests, 0)).toBe(2);
      expect(byDay[6]!.costCny).toBeGreaterThan(0);
      // 别的 Key 没有记录：每天都是 0
      for (const k of summary.keys.filter((k) => k.id !== key.id)) expect(k.byDay.every((d) => d.requests === 0)).toBe(true);
    } finally {
      gateway.usage.records = original;
    }
  });

  it('keeps Codex usage apart from Claude usage, for the key itself and for the manager', async () => {
    const key = gateway.state.byDigest(digestOf(secretB))!;
    const now = Date.now();
    const rec = (id: string) => ({ id, ts: now, model: 'gpt-5.6-sol', provider: 'codex' as const, input: 600, output: 50, cacheRead: 400, cacheWrite: 0, cacheWrite1h: 0 });
    const original = gateway.codexUsage.records.bind(gateway.codexUsage);
    gateway.codexUsage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('codex:r1'), rec('codex:r2')] : []);
    try {
      const own = (await api(secretB, 'GET', '/v1/usage?days=7')).body as { totals: { requests: number }; codex: { totals: { requests: number; costUsd: number; cacheRead: number }; byDay: unknown[] } };
      expect(own.codex.totals).toMatchObject({ requests: 2, cacheRead: 800 });
      // 按 OpenAI API 标准价折算：gpt-5.6-sol 输入 $5、缓存读取 $0.5、输出 $30 / 百万 token
      expect(own.codex.totals.costUsd).toBeCloseTo(2 * (600 * 5 + 400 * 0.5 + 50 * 30) / 1e6, 9);
      expect(own.codex.byDay).toHaveLength(7);
      // Claude 的用量不含 Codex
      expect(own.totals.requests).toBe(0);
      const summary = gateway.manage({ op: 'usage.summary', days: 7 }) as { keys: Array<{ id: string; codex: { totals: { requests: number } } }>; codex: { totals: { requests: number } } };
      expect(summary.keys.find((k) => k.id === key.id)!.codex.totals.requests).toBe(2);
      expect(summary.keys.filter((k) => k.id !== key.id).every((k) => k.codex.totals.requests === 0)).toBe(true);
      expect(summary.codex.totals.requests).toBe(2);
    } finally {
      gateway.codexUsage.records = original;
    }
  });

  it('creates Codex conversations on request and lists the models of either kind', async () => {
    const codex = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' });
    expect(codex.status).toBe(201);
    expect(createdProviders.get(codex.body.sessionId)).toBe('codex');
    // 不指定时照旧是 Claude（旧客户端）
    const plain = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA });
    expect(createdProviders.get(plain.body.sessionId)).toBe('claude');
    expect((await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'cursor' })).status).toBe(400);
    expect((await api(secretA, 'GET', '/v1/models?provider=codex')).body.models.OPTIONS[0].value).toBe('gpt-5.6-sol');
    expect((await api(secretA, 'GET', '/v1/models')).body.models.OPTIONS[0].value).toBe('opus');
    const providers = (await api(secretA, 'GET', '/v1/providers')).body.providers as Array<{ id: string; ready: boolean; email?: string }>;
    expect(providers.map((p) => [p.id, p.ready])).toEqual([
      ['claude', true],
      ['codex', true],
    ]);
    // 不把服务器上 Codex 登录的账号透露给客户端
    expect(JSON.stringify(providers)).not.toContain('example.com');
  });

  it('reads native Goal state only for an owned Codex session and returns a minimal snapshot', async () => {
    const id = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' })).body.sessionId;
    const endpoint = `/v1/sessions/${id}/codex/goal`;
    expect((await api(secretB, 'GET', endpoint)).status).toBe(404);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/codex/goal`)).status).toBe(404);
    expect((await api(secretA, 'POST', endpoint)).status).toBe(405);
    noThread.add(id);
    expect((await api(secretA, 'GET', endpoint)).body).toEqual({ ready: false, goal: null });
    noThread.delete(id);
    expect((await api(secretA, 'GET', endpoint + '?threadId=other')).body).toEqual({
      ready: true, revision: expect.stringMatching(/^[a-f0-9]{64}$/), goal: { status: 'complete', objective: '测试目标', tokensUsed: 7, tokenBudget: 100, timeUsedSeconds: 8 },
    });
    expect(runEvents.has(id)).toBe(false);
  });

  it('controls only the current idle compatible goal, verifies revision and never starts a turn', async () => {
    const id = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' })).body.sessionId;
    const base = '/v1/sessions/' + id + '/codex/goal';
    const endpoint = base + '/control';
    const file = join(codexHome, 'prov-' + id + '-goal');
    const goal = { threadId: 'prov-' + id, status: 'active', objective: '论文', tokenBudget: 99, tokensUsed: 8, timeUsedSeconds: 4 };
    writeFileSync(file, JSON.stringify(goal));
    const [a,b] = await Promise.all([api(secretA, 'GET', base),api(secretA, 'GET', base)]);
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
    const pause = { action: 'pause', revision: a.body.revision };
    expect((await api(secretB, 'POST', endpoint, pause)).status).toBe(404);
    expect((await api(secretA, 'POST', endpoint, { ...pause, threadId: goal.threadId })).status).toBe(400);
    expect((await api(secretA, 'POST', endpoint, { ...pause, action: 'set' })).status).toBe(400);
    running.add(id);
    try { expect((await api(secretA, 'POST', endpoint, pause)).status).toBe(409); }
    finally { running.delete(id); }
    const paused = await api(secretA, 'POST', endpoint, pause);
    expect(paused.body.goal).toMatchObject({status: 'paused', objective: '论文', tokensUsed: 8, tokenBudget: 99});
    expect((await api(secretA, 'POST', endpoint, { ...pause, action: 'clear' })).status).toBe(409);
    const resumed = await api(secretA, 'POST', endpoint, {action:'resume', revision:paused.body.revision});
    expect(resumed.body.goal.status).toBe('active');
    writeFileSync(file, JSON.stringify({ ...goal, status:'budgetLimited' }));
    const limited = await api(secretA, 'GET', base);
    expect((await api(secretA, 'POST', endpoint, {action:'resume', revision:limited.body.revision})).status).toBe(409);
    expect((await api(secretA, 'POST', endpoint, {action:'clear', revision:limited.body.revision})).body.goal).toBeNull();
    expect((await api(secretA, 'GET', base)).body.goal).toBeNull();
    expect(runEvents.has(id)).toBe(false);
  });

  it('forks an idle Codex session once through CloudCLI and keeps the new id under the same Key', async () => {
    const id = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' })).body.sessionId;
    const path = `/v1/sessions/${id}/codex/fork`;
    expect((await api(secretB, 'POST', path)).status).toBe(404);
    expect((await api(secretA, 'GET', path)).status).toBe(405);
    expect((await api(secretA, 'POST', path, { cwd: '/tmp' })).status).toBe(400);
    expect((await api(secretA, 'POST', `/v1/sessions/${sessionA}/codex/fork`)).status).toBe(404);
    noThread.add(id);
    expect((await api(secretA, 'POST', path)).body.error.code).toBe('FORK_SOURCE_NOT_READY');
    noThread.delete(id);
    running.add(id);
    expect((await api(secretA, 'POST', path)).body.error.code).toBe('SESSION_BUSY');
    running.delete(id);
    gateway.admission.release(id);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const proceed = new Promise<void>((resolve) => { release = resolve; });
    beforeForkReply = () => { enter(); return proceed; };
    const first = api(secretA, 'POST', path);
    const a = await client(secretA, true);
    try {
      await entered;
      expect((await api(secretA, 'POST', path)).status).toBe(429);
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: id, content: 'overlap', clientMessageId: 'fork-overlap' }));
      expect((await a.next((f) => f.clientMessageId === 'fork-overlap')).code).toBe('SESSION_FORKING');
      expect(runEvents.has(id)).toBe(false);
    } finally {
      a.ws.close();
      beforeForkReply = undefined;
      release();
    }
    const result = await first;
    expect(result.status).toBe(201);
    expect(forks).toEqual([id]);
    const next = result.body.sessionId;
    expect(next).not.toBe(id);
    expect(sessions.get(next)).toBe(sessions.get(id));
    expect((await api(secretA, 'GET', `/v1/sessions/${next}/messages`)).status).toBe(200);
    expect((await api(secretB, 'GET', `/v1/sessions/${next}/messages`)).status).toBe(404);
  });

  it('lets the manager choose which kinds of conversation each key may use', async () => {
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const codexSession = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' })).body.sessionId as string;
    // 以前签发的 Key 没有这一项：三家都能用
    expect((gateway.manage({ op: 'keys.list' }) as Array<{ id: string; providers?: string[] }>).find((k) => k.id === idA)!.providers).toBeUndefined();
    expect((await api(secretA, 'GET', '/v1/me')).body.providers).toEqual(['claude', 'codex', 'agy']);
    expect(() => gateway.manage({ op: 'keys.update', id: idA, providers: ['cursor'] })).toThrow('对话类型无效');
    expect((gateway.manage({ op: 'keys.update', id: idA, providers: ['codex', 'claude', 'claude'] }) as { providers: string[] }).providers).toEqual(['claude', 'codex']);

    try {
      expect((gateway.manage({ op: 'keys.update', id: idA, providers: ['claude'] }) as { providers: string[] }).providers).toEqual(['claude']);
      const denied = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' });
      expect(denied.status).toBe(403);
      expect((await api(secretA, 'GET', `/v1/sessions/${codexSession}/codex/goal`)).status).toBe(403);
      expect((await api(secretA, 'POST', `/v1/sessions/${codexSession}/codex/fork`)).status).toBe(403);
      expect(denied.body.error).toEqual({ code: 'PROVIDER_DENIED', message: '这把 Key 没有开通 Codex，请联系管理员' });
      expect((await api(secretA, 'POST', `/v1/sessions/${codexSession}/scheduled`, { content: 'x', scheduledFor: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(403);
      const providers = (await api(secretA, 'GET', '/v1/providers')).body.providers as Array<{ id: string; ready: boolean; reason?: string }>;
      expect(providers.map((p) => [p.id, p.ready, p.reason])).toEqual([
        ['claude', true, undefined],
        ['codex', false, '这把 Key 没有开通 Codex，请联系管理员'],
      ]);
      // 已有的 Codex 对话也发不出消息、插不了话；Claude 照常
      const a = await client(secretA);
      await a.next((f) => f.kind === 'cf_hello');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: codexSession, content: 'hi', clientMessageId: 'p1' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED')).clientMessageId).toBe('p1');
      a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: codexSession, content: 'hi', clientMessageId: 'p2' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED' && f.clientMessageId === 'p2')).kind).toBe('protocol_error');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'p3' }));
      await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);

      // 两个都关：Key 仍能连上、看项目和历史，只是不能对话
      gateway.manage({ op: 'keys.update', id: idA, providers: [] });
      expect((await api(secretA, 'GET', '/v1/projects')).status).toBe(200);
      expect((await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.error.message).toBe('这把 Key 没有开通 Claude，请联系管理员');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'p4' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED' && f.clientMessageId === 'p4')).error).toBe('这把 Key 没有开通 Claude，请联系管理员');
      // 重新开通后，被拒的那条可以用同一个消息 ID 重发
      gateway.manage({ op: 'keys.update', id: idA, providers: ['claude'] });
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'p4' }));
      await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'p4');
      await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
      a.ws.close();
    } finally {
      gateway.manage({ op: 'keys.update', id: idA, providers: ['claude', 'codex'] });
    }
  });

  it('enforces a Key policy for Codex sends, scheduling and already open sockets', async () => {
    const secret = 't'.repeat(43);
    const { id } = gateway.state.issue(digestOf(secret), 'project member');
    const policy = { codexWorkspaceOnly: true, host: false, files: false, native: false };
    const set = (value: unknown) => gateway.manage({ op: 'keys.update', id, policy: value });
    expect(() => set({ host: 1 })).toThrow('Key 策略');
    set(policy);
    const { projectId, path } = (await api(secret, 'POST', '/v1/projects', { name: 'independent' })).body.project;
    const { sessionId } = (await api(secret, 'POST', '/v1/sessions', { projectId, provider: 'codex' })).body;
    expect((await api(secret, 'GET', '/v1/me')).body.policy).toEqual(policy);
    const files = '/v1/projects/' + projectId + '/files';
    expect((await api(secret, 'GET', files)).status).toBe(403);
    set({ ...policy, files: true });
    writeFileSync(join(path, 'brief.md'), '仅供本项目');
    expect((await api(secret, 'GET', files + '?path=brief.md')).body.content).toBe('仅供本项目');
    expect((await api(secret, 'GET', '/v1/projects/' + projectA + '/files')).status).toBe(404);
    set(policy);
    const peer = await client(secret);
    expect((await peer.next((f) => f.kind === 'cf_hello')).host).toBeUndefined();
    peer.ws.send(JSON.stringify({ type: 'cf.host.register' }));
    await peer.next((f) => f.code === 'HOST_DISABLED');
    const options = { model: 'gpt-5.4', permissionMode: 'bypassPermissions', cwd: 'unused', sandbox: 'dummy' };
    const expected = { model: 'gpt-5.4', permissionMode: 'acceptEdits' };
    const send = (mid: string) => peer.ws.send(JSON.stringify({ type: 'chat.send', clientMessageId: mid, content: 'a', sessionId, options }));
    send('p1');
    expect((await peer.next((f) => f.kind === 'stream_delta')).optionsSeen).toEqual(expected);
    await peer.next((f) => f.kind === 'complete');
    const schedule = '/v1/sessions/' + sessionId + '/scheduled';
    const task = (await api(secret, 'POST', schedule, { content: 'b', options, scheduledFor: new Date(Date.now() + 600_000).toISOString() })).body.scheduled;
    expect(gateway.schedules.list(id, sessionId).find((s) => s.id === task.id)?.options).toEqual(expected);
    await api(secret, 'DELETE', schedule + '/' + task.id);
    // 在队列中撤销 Codex 的使用权，出队时不可继续放行之前的请求。
    const blocker = 'policy-test-hold';
    gateway.admission.markRunning(blocker, id, 'codex');
    send('queued');
    await peer.next((f) => f.kind === 'cf_queued');
    gateway.manage({ op: 'keys.update', id, providers: [] });
    gateway.admission.release(blocker);
    expect((await peer.next((f) => f.code === 'ACCESS_CHANGED')).clientMessageId).toBe('queued');
    expect(gateway.admission.isActive(sessionId)).toBe(false);
    gateway.manage({ op: 'keys.unassignProject', id, path });
    send('p2');
    expect((await peer.next((f) => f.code === 'SESSION_NOT_OWNED')).clientMessageId).toBe('p2');
    const closed = new Promise<number>((resolve) => peer.ws.once('close', resolve));
    gateway.manage({ op: 'keys.update', id, revoked: true });
    expect(await closed).toBe(4001);
    expect((await api(secret, 'GET', '/v1/me')).status).toBe(401);
    gateway.manage({ op: 'keys.delete', id });
  });

  it('discards an in-flight search when the project is removed and refreshes only the former Key', async () => {
    const secret = 'x'.repeat(43);
    const { id } = gateway.state.issue(digestOf(secret), 'slow');
    const { path } = (await api(secret, 'POST', '/v1/projects', { name: 'slow' })).body.project;
    const peer = await client(secret, 'vscode');
    await peer.next((f) => f.kind === 'cf_hello');
    let proceed!: () => void;
    const waiting = new Promise<void>((ready) => { proceed = ready; });
    const spy = vi.spyOn(gateway.cloud, 'searchSessions').mockImplementationOnce(async () => { await waiting; return []; });
    try {
      const result = api(secret, 'GET', '/v1/search?q=slow-request').then((r) => r.status, () => 'closed');
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      gateway.manage({ op: 'keys.unassignProject', id, path });
      expect((await peer.next((f) => f.kind === 'cf_projects_changed')).removed).toBe(true);
      expect(await result).toBe('closed');
      expect((await api(secret, 'GET', '/v1/projects')).body.projects).toEqual([]);
    } finally {
      proceed();
      spy.mockRestore();
      peer.ws.close();
      gateway.manage({ op: 'keys.update', id, revoked: true });
      gateway.manage({ op: 'keys.delete', id });
    }
  });

  it('grants native Full Access per Key and per send, enforcing revocation for active and queued requests', async () => {
    const secret = 'F'.repeat(43);
    const { id } = gateway.state.issue(digestOf(secret), 'full-access');
    const locked = { host: false, nativeOnly: true, native: true, files: false, codexWorkspaceOnly: true };
    const allowed = { ...locked, codexWorkspaceOnly: false, nativeFullAccess: true };
    const update = (policy: unknown) => gateway.manage({ op: 'keys.update', id, policy });
    for (const change of [{host:true}, {native:false}, {restrictReads:true}, {codexWorkspaceOnly:true}, {nativeFullAccess:'true'}]) {
      expect(() => update({...allowed, ...change})).toThrow();
    }
    update(locked);
    const { projectId } = (await api(secret, 'POST', '/v1/projects', { name:'full-access' })).body.project;
    const { sessionId } = (await api(secret, 'POST', '/v1/codex/sessions', {projectId})).body;
    const peer = await client(secret, 'vscode');
    const foreign = await client(secretB, true);
    const blocker = 'full-test-blocker';
    let n = 0;
    const send = (content: string, options: Record<string, unknown> = {nativeFullAccess:true}) => {
      peer.frames.length = 0;
      peer.ws.send(JSON.stringify({ type:'chat.send', sessionId, content, options, clientMessageId:'fa-'+(++n) }));
    };
    const done = () => peer.next((f) => f.kind === 'complete', 6000);
    const access = () => peer.next((f) => f.kind === 'cf_codex_access', 6000);
    try {
      await peer.next((f) => f.kind === 'cf_hello');
      await foreign.next((f) => f.kind === 'cf_hello');
      send('unauthorized');
      await peer.next((f) => f.code === 'NATIVE_FULL_DENIED');
      update(allowed);
      expect((await peer.next((f) => f.kind === 'cf_policy')).policy).toEqual(allowed);
      expect((await api(secret, 'POST', '/v1/sessions', {projectId,provider:'codex'})).status).toBe(403);
      foreign.ws.send(JSON.stringify({type:'chat.send', sessionId, content:'foreign', options:{nativeFullAccess:true}, clientMessageId:'other'}));
      await foreign.next((f) => f.code === 'SESSION_NOT_OWNED');
      send('malformed', {nativeFullAccess:'true'});
      await peer.next((f) => f.code === 'INVALID_OPTIONS');
      send('first');
      expect(await access()).toMatchObject({ access:'dangerFullAccess', approval:'never' });
      await done();
      send('legacy', {permissionMode:'bypassPermissions',sandbox:'danger-full-access'});
      expect((await access()).access).toBe('workspaceWrite');
      await done();
      for (const text of ['/plan 规划', '/review']) {
        send(text);
        expect((await access()).access).toBe('readOnly');
        await done();
      }
      send('/goal --budget 100 整理摘要');
      expect((await access()).access).toBe('dangerFullAccess');
      await done();
      gateway.admission.markRunning(blocker,id,'codex');
      send('queued');
      await peer.next((f) => f.kind === 'cf_queued');
      update(locked);
      await peer.next((f) => f.kind === 'cf_canceled');
      expect(gateway.admission.isQueued(sessionId)).toBe(false);
      gateway.admission.release(blocker);
      update(allowed);
      send('hold');
      expect((await access()).access).toBe('dangerFullAccess');
      await peer.next((f) => f.kind === 'cf_codex_turn');
      update(locked);
      expect((await done()).aborted).toBe(true);
      send('revoked');
      await peer.next((f) => f.code === 'NATIVE_FULL_DENIED');
    } finally {
      gateway.admission.release(blocker);
      peer.ws.close();
      foreign.ws.close();
      gateway.manage({ op:'keys.update', id, revoked:true });
      gateway.manage({ op:'keys.delete', id });
    }
  }, 30_000);

  it('requires the named permission profile on new turns, resume and fork, and rejects shared uploads', async () => {
    const secret = 'J'.repeat(43);
    const { id } = gateway.state.issue(digestOf(secret), 'named');
    const policy = { host: false, nativeOnly: true, native: true, codexWorkspaceOnly: true, files: false, restrictReads: true };
    const update = (value: unknown) => gateway.manage({ op: 'keys.update', id, policy: value });
    expect(() => update({ ...policy, nativeOnly: false })).toThrow('仅原生');
    expect(() => update({ ...policy, restrictReads: 1 })).toThrow('布尔');
    update(policy);
    const project = (await api(secret, 'POST', '/v1/projects', { name: 'profile-test' })).body.project;
    const { sessionId } = (await api(secret, 'POST', '/v1/codex/sessions', { projectId: project.projectId })).body;
    const peer = await client(secret, 'vscode');
    try {
      expect((await peer.next((f) => f.kind === 'cf_hello')).policy).toEqual(policy);
      expect((await api(secret, 'POST', '/v1/assets?name=test', { example: true })).status).toBe(403);
      const send = (text: string, options = {}) => peer.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: text, options, clientMessageId: text }));
      send('asset', { images: [{ path: 'other' }] });
      await peer.next((f) => f.code === 'ASSETS_DISABLED');
      for (const [text, access] of [['/plan plan', 'readOnly'], ['experiment', 'workspaceWrite']] as const) {
        peer.frames.length = 0;
        send(text, { permissionMode: 'bypassPermissions' });
        expect(await peer.next((f) => f.kind === 'cf_codex_access')).toMatchObject({ access, restrictReads: true, approval: 'never' });
        await peer.next((f) => f.kind === 'complete');
      }
      expect((await api(secret, 'POST', '/v1/sessions/' + sessionId + '/codex/fork', {})).body.sessionId).toMatch(/^cx-/);
      peer.frames.length = 0;
      send('hold');
      await peer.next((f) => f.kind === 'cf_codex_turn');
      const closed = new Promise<number>((done) => peer.ws.once('close', done));
      update({ ...policy, restrictReads: false });
      expect(await closed).toBe(1012);
      await vi.waitFor(() => expect(gateway.admission.isActive(sessionId)).toBe(false));
    } finally {
      peer.ws.close();
      gateway.manage({ op: 'keys.update', id, revoked: true });
      gateway.manage({ op: 'keys.delete', id });
    }
  });

  it('enforces native-only Keys on HTTP, WSS, search, manual imports, live changes and older IDs', async () => {
    const secret = 'w'.repeat(43);
    const idA = digestOf(secretA).slice(0, 16);
    const { id } = gateway.state.issue(digestOf(secret), 'restricted');
    const policy = { host: false, nativeOnly: true, native: true, codexWorkspaceOnly: true, files: true };
    const update = (value: unknown) => gateway.manage({ op: 'keys.update', id, policy: value });
    expect(() => update({ ...policy, host: true })).toThrow('仅原生');
    expect(() => update({ ...policy, native: false })).toThrow('仅原生');
    const project = (await api(secret, 'POST', '/v1/projects', { name: 'restricted-test' })).body.project;
    const projectId = project.projectId;
    const body = { provider: 'codex', projectId };
    const legacy = (await api(secret, 'POST', '/v1/sessions', body)).body.sessionId;
    const previous = await client(secret, 'vscode');
    await previous.next((f) => f.kind === 'cf_hello');
    const reconnect = new Promise<number>((done) => previous.ws.once('close', done));
    update(policy);
    expect(await reconnect).toBe(1012);
    const peer = await client(secret, 'vscode');
    try {
      expect((await peer.next((f) => f.kind === 'cf_hello')).policy).toEqual(policy);
      expect((await api(secret, 'GET', '/v1/me')).body.providers).toEqual(['codex']);
      expect((await api(secret, 'GET', '/v1/projects')).body.projects[0].sessions).toHaveLength(0);
      expect((await api(secret, 'GET', '/v1/sessions/' + legacy + '/messages')).status).toBe(404);
      expect((await api(secret, 'POST', '/v1/sessions/' + legacy + '/codex/fork', {})).status).toBe(404);
      expect((await api(secret, 'POST', '/v1/sessions', body)).status).toBe(403);
      expect((await api(secret, 'POST', '/v1/sessions', { projectId, provider: 'claude' })).status).toBe(403);
      expect((await api(secret, 'GET', '/v1/scheduled')).body.scheduled).toEqual([]);
      peer.ws.send(JSON.stringify({ type: 'chat.send', sessionId: legacy, content: 'no', clientMessageId: 'old' }));
      await peer.next((f) => f.code === 'SESSION_NOT_OWNED' && f.clientMessageId === 'old');
      const { sessionId } = (await api(secret, 'POST', '/v1/codex/sessions', body)).body;
      expect(sessionId).toMatch(/^cx-/);
      const send = (text: string) => peer.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: text, clientMessageId: text }));
      send('restricted-chat');
      expect((await peer.next((f) => f.kind === 'cf_codex_access')).approval).toBe('never');
      await peer.next((f) => f.kind === 'complete');
      expect(peer.frames.filter((f) => f.kind === 'cf_codex_diff')).toEqual([
        { kind: 'cf_codex_diff', sessionId, diff: 'final-patch', tooLarge: false },
      ]);
      const page = (await api(secret, 'GET', '/v1/sessions/' + sessionId + '/messages')).body;
      expect(JSON.stringify(page)).not.toContain('final-patch');
      const list = (await api(secret, 'GET', '/v1/projects/' + projectId + '/sessions')).body;
      expect(list.sessions.map((x: { id: string }) => x.id)).toEqual([sessionId]);
      expect((await api(secret, 'GET', '/v1/search?q=restricted-chat')).body.results[0].sessions[0].sessionId).toBe(sessionId);
      expect(peer.frames.some((f) => f.kind === 'cf_quota')).toBe(false);
      peer.frames.length = 0;
      send('approve');
      await peer.next((f) => f.kind === 'complete');
      expect(peer.frames.some((f) => f.kind === 'permission_request')).toBe(false);
      expect(peer.frames.some((f) => f.content === 'decision:decline')).toBe(true);
      peer.frames.length = 0;
      send('hold');
      await peer.next((f) => f.kind === 'cf_codex_turn');
      gateway.manage({ op: 'keys.update', id, providers: [] });
      expect((await peer.next((f) => f.kind === 'complete')).aborted).toBe(true);
      expect(gateway.admission.isActive(sessionId)).toBe(false);
      gateway.manage({ op: 'keys.unassignProject', id, path: project.path });
      expect((await api(secret, 'GET', '/v1/sessions/' + sessionId)).status).toBe(404);
      gateway.manage({ op: 'keys.assignProject', id: idA, path: project.path });
      try {
        expect((await api(secretA, 'GET', '/v1/sessions/' + sessionId)).status).toBe(404);
      } finally { gateway.manage({ op: 'keys.unassignProject', id: idA, path: project.path }); }
    } finally {
      peer.ws.close();
      gateway.manage({ op: 'keys.update', id, revoked: true });
      gateway.manage({ op: 'keys.delete', id });
    }
  }, 20_000);

  it('unsubscribes a single WSS peer, checks the native run on resume and resets unverified CloudCLI cursors', async () => {
    const secret = 'R'.repeat(43);
    const { id } = gateway.state.issue(digestOf(secret), 'resume');
    const { projectId } = (await api(secret, 'POST', '/v1/projects', { name: 'resume' })).body.project;
    gateway.manage({ op: 'keys.update', id, policy: { host: false, codexWorkspaceOnly: true, files: false, native: true } });
    const { sessionId } = (await api(secret, 'POST', '/v1/codex/sessions', { projectId })).body;
    const cloud = (await api(secret, 'POST', '/v1/sessions', { projectId })).body.sessionId;
    const writer = await client(secret, true);
    const peer = await client(secret, true);
    const send = (f: Frame) => peer.ws.send(JSON.stringify(f));
    const unsubscribe = async (target: string) => {
      peer.frames.length = 0;
      send({ type: 'chat.unsubscribe', sessionId: target });
      send({ type: 'cf.ping' }); // 入站按顺序处理，以 pong 确认撤订已完成
      await peer.next(f => f.kind === 'cf_pong');
      expect(peer.frames.some(f => f.kind === 'protocol_error')).toBe(false);
      peer.frames.length = 0;
    };
    try {
      expect(await peer.next(f => f.kind === 'cf_hello')).toMatchObject({ streamResume: true });
      await writer.next(f => f.kind === 'cf_hello');
      send({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] });
      await peer.next(f => f.kind === 'chat_subscribed' && !f.isProcessing);
      await unsubscribe(sessionId);
      writer.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: 'hold', clientMessageId: 'resume-native' }));
      const { runId } = await writer.next(f => f.kind === 'cf_codex_access');
      expect(runId).toEqual(expect.any(String));
      await writer.next(f => f.kind === 'cf_codex_turn');
      await peer.next(f => f.kind === 'session_upserted' && f.sessionId === sessionId);
      expect(peer.frames.some(f => f.seq)).toBe(false);

      send({ type: 'chat.subscribe', sessions: [{ sessionId, runId, lastSeq: 1 }, { sessionId, lastSeq: 0 }] });
      send({ type: 'cf.ping' });
      await peer.next(f => f.kind === 'cf_pong');
      expect(peer.frames.filter(f => f.kind === 'chat_subscribed')).toMatchObject([{ isProcessing: true, runId }]);
      expect(peer.frames.filter(f => f.seq)).toMatchObject([{ seq: 2, runId, role: 'user' }]);
      send({ type: 'chat.subscribe', sessions: [{ sessionId, runId: 'previous', lastSeq: 1 }] });
      expect(await peer.next(f => f.seq === 1)).toMatchObject({ runId });
      writer.ws.send(JSON.stringify({ type: 'chat.abort', sessionId }));
      expect(await peer.next(f => f.kind === 'complete')).toMatchObject({ runId, aborted: true });

      running.add(cloud);
      runEvents.set(cloud, [{ kind: 'stream_delta', sessionId: cloud, runId: 'upstream', seq: 1, content: 'start' }]);
      send({ type: 'chat.subscribe', sessions: [{ sessionId: cloud, runId, lastSeq: 100 }] });
      expect((await peer.next(f => f.sessionId === cloud && f.seq === 1)).runId).toBeUndefined();
      await unsubscribe(cloud);
      for (const socket of upstreamSockets) {
        socket.send(JSON.stringify({ kind: 'stream_delta', sessionId: cloud, seq: 2, content: 'hidden' }));
        socket.send(JSON.stringify({ kind: 'permission_request', sessionId: cloud, requestId: 'hidden' }));
        socket.send(JSON.stringify({ kind: 'session_upserted', sessionId: cloud, marker: 'end' }));
      }
      await peer.next(f => f.marker === 'end');
      expect(peer.frames.filter(f => f.sessionId === cloud).map(f => f.kind)).toEqual(['session_upserted']);
      send({ type: 'chat.permission-response', sessionId: cloud, requestId: 'hidden', allow: true });
      await peer.next(f => f.code === 'UNKNOWN_REQUEST');
    } finally {
      running.delete(cloud);
      runEvents.delete(cloud);
      writer.ws.close();
      peer.ws.close();
      gateway.manage({ op: 'keys.update', id, revoked: true });
      gateway.manage({ op: 'keys.delete', id });
    }
  }, 15_000);

  it('drives native sessions without CloudCLI turns, bounds approvals and handles reconnect, steer, fork and stop', async () => {
    const secret = 'v'.repeat(43);
    const { id } = gateway.state.issue(digestOf(secret), 'native');
    const { projectId } = (await api(secret, 'POST', '/v1/projects', { name: 'native' })).body.project;
    const create = () => api(secret, 'POST', '/v1/codex/sessions', { projectId });
    expect((await create()).status).toBe(403);
    const policy = { host: false, codexWorkspaceOnly: false, files: false, native: true };
    gateway.manage({ op: 'keys.update', id, policy });
    const { sessionId } = (await create()).body;
    expect(sessionId).toMatch(/^cx-/);
    const path = '/v1/sessions/' + sessionId;
    expect((await api(secretB, 'GET', path + '/messages')).status).toBe(404);
    expect((await api(secret, 'GET', path + '/codex/goal')).body.ready).toBe(false);
    const peer = await client(secret, true);
    const other = await client(secretB, true);
    await peer.next((f) => f.kind === 'cf_hello');
    const send = (content: string) => {
      peer.frames.length = 0;
      peer.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content, options: { permissionMode: 'bypassPermissions' }, clientMessageId: 'native-' + content }));
    };
    const done = () => peer.next((f) => f.kind === 'complete', 6000);
    const answer = (socket: WebSocket, requestId: unknown) => socket.send(JSON.stringify({ type: 'chat.permission-response', requestId, allow: true }));
    const subscribe = (socket: WebSocket) => socket.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] }));
    try {
      const models = (await api(secret, 'GET', '/v1/models?provider=codex&native=1')).body.models.OPTIONS;
      expect(models.map((m: { value: string }) => m.value)).toEqual(['mock']);
      expect(models[0].effort.values).toEqual([{value:'high'}, {value:'persistent'}]);
      const custom = (options: object) => peer.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: 'persistent-test',
        options, clientMessageId: crypto.randomUUID() }));
      for (const options of [{ modelContextWindow: 8192 }, { model: 'mock', modelContextWindow: -1 },
        { model: 'mock', modelAutoCompactTokenLimit: '9000' }, {model:'mock', modelContextWindow:100,modelAutoCompactTokenLimit:91}]) {
        peer.frames.length = 0;
        custom(options);
        await peer.next(f => f.code === 'INVALID_OPTIONS');
      }
      peer.frames.length = 0;
      custom({ model:'mock', modelContextWindow:128000, modelAutoCompactTokenLimit:90000, effort:'persistent',
        config:{sandbox_workspace_write:{network_access:true}}, sandbox:'danger-full-access' });
      await done();
      expect(peer.frames.some(f => f.content === 'persistent/persistent')).toBe(true);
      expect(JSON.parse(readFileSync(join(codexHome, 'native-settings.json'), 'utf8'))).toMatchObject({
        sandbox:'workspace-write', config:{model_context_window:128000,model_auto_compact_token_limit:90000,
          sandbox_workspace_write:{network_access:false}},
      });
      peer.frames.length = 0;
      custom({model:'other', effort:'persistent'});
      await done();
      expect(peer.frames.some(f => f.kind === 'error' && String(f.content).includes('不支持'))).toBe(true);
      send('/plan 测试');
      await done();
      expect(peer.frames.find((f) => f.kind === 'cf_codex_access')?.access).toBe('readOnly');
      expect(peer.frames.some((f) => f.content === 'foreign')).toBe(false);
      expect(peer.frames.some((f) => f.content === 'plan:测试')).toBe(true);
      expect(peer.frames.some((f) => f.kind === 'cf_codex_diff')).toBe(false);
      expect(peer.frames.some((f) => f.kind === 'cf_codex_plan')).toBe(true);
      expect((await api(secret, 'GET', path + '/codex/goal')).body.goal.status).toBe('complete');
      send('approve');
      const ask = await peer.next((f) => f.kind === 'permission_request');
      expect(ask.requestId).toMatch(/^cx-ask-/);
      subscribe(other.ws);
      answer(other.ws, ask.requestId);
      await other.next((f) => f.code === 'UNKNOWN_REQUEST');
      expect(other.frames.some((f) => f.kind === 'permission_request')).toBe(false);
      const same = await client(secret, true);
      subscribe(same.ws);
      expect((await same.next((f) => f.kind === 'chat_subscribed')).pendingPermissions).toMatchObject([{requestId:ask.requestId}]);
      answer(same.ws, ask.requestId);
      await done();
      same.ws.close();
      expect(peer.frames.some((f) => f.content === 'decision:accept')).toBe(true);
      answer(peer.ws, ask.requestId);
      await peer.next((f) => f.code === 'UNKNOWN_REQUEST');
      send('hold');
      await peer.next((f) => f.kind === 'cf_dispatched');
      expect((await api(secret, 'POST', path + '/codex/fork', {})).status).toBe(409);
      peer.ws.send(JSON.stringify({ type: 'cf.interject', sessionId, content: '补充', clientMessageId: 'native-extra' }));
      await peer.next((f) => f.kind === 'cf_interject_delivered');
      peer.ws.send(JSON.stringify({ type: 'chat.abort', sessionId }));
      expect((await done()).aborted).toBe(true);
      send('/review');
      await done();
      expect(peer.frames.some((f) => f.content === 'uncommittedChanges')).toBe(true);
      send('/compact');
      await done();
      expect(peer.frames.some((f) => (f.compact as Frame)?.phase === 'done')).toBe(true);
      send('/goal --budget 300 整理摘要');
      await done();
      expect(peer.frames.some((f) => f.content === 'default:整理摘要')).toBe(true);
      const fork = (await api(secret, 'POST', path + '/codex/fork', {})).body.sessionId;
      expect(fork).toMatch(/^cx-/);
      const history = (await api(secret, 'GET', '/v1/sessions/' + fork + '/messages')).body;
      expect(history.messages.some((f: Frame) => f.content === '补充' && f.sessionId === fork)).toBe(true);
      expect((await api(secretB, 'GET', '/v1/sessions/' + fork)).status).toBe(404);
      expect((await api(secret, 'GET', '/v1/projects')).body.projects[0].sessions).toHaveLength(2);
      expect(gateway.admission.isActive(sessionId)).toBe(false);
      expect(sessions.has(sessionId)).toBe(false);
    } finally {
      peer.ws.close();
      other.ws.close();
      gateway.manage({ op: 'keys.update', id, revoked: true });
      gateway.manage({ op: 'keys.delete', id });
    }
  }, 30_000);

  it('registers the interjection hook for Codex next to the user\'s own hooks and trusts only its own', async () => {
    const batch = join(codexHome, 'batch.json');
    for (let i = 0; i < 100 && !existsSync(batch); i++) await new Promise((r) => setTimeout(r, 100));
    const hooks = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')).hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    expect(hooks.Stop!.map((g) => g.hooks[0]!.command)).toEqual(['echo my-stop', expect.stringContaining('smartrouter-interject.py')]);
    expect(hooks.Stop![1]!.hooks[0]!.command).toMatch(/smartrouter-interject\.py" stop \|\| true$/);
    expect(hooks.PostToolUse!).toHaveLength(1);
    expect(hooks.PostToolUse![0]!.hooks[0]!.command).toMatch(/smartrouter-interject\.py" post \|\| true$/);
    // Codex 的 matcher 是正则：不写，匹配全部工具
    expect(hooks.PostToolUse![0]!.matcher).toBeUndefined();
    const edits = JSON.parse(readFileSync(batch, 'utf8')).edits as Array<{ keyPath: string; mergeStrategy: string; value: Record<string, { trusted_hash: string }> }>;
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ keyPath: 'hooks.state', mergeStrategy: 'upsert' });
    const keys = Object.keys(edits[0]!.value);
    expect(keys.sort()).toEqual([expect.stringMatching(/:PostToolUse:0:0$/), expect.stringMatching(/:Stop:1:0$/)]);
    expect(Object.values(edits[0]!.value).every((v) => v.trusted_hash.startsWith('sha256:'))).toBe(true);
  });

  it('injects the host guidance once per session and again when the folder changes', async () => {
    const a = await client(secretA);
    const hello = await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'me', hostname: 'MY-PC', hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }));
    const ready = await a.next((f) => f.kind === 'cf_host_ready');
    expect(ready.alias).toBe((hello.host as Frame | undefined)?.alias ?? ready.alias);
    const sendAndSee = async (id: string) => {
      a.frames.length = 0;
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'task', clientMessageId: id }));
      return String((await a.next((f) => f.kind === 'stream_delta')).contentSeen);
    };
    const first = await sendAndSee('g1');
    expect(first.startsWith('task\n\n本机是 MY-PC')).toBe(true);
    expect(first).toContain('这类任务放到上面的本机上运行');
    expect(first).toContain('LaTeX 公式');
    expect(first).toContain('C:\\Users\\me\\论文');
    expect(first).toContain('ssh -F ');
    // SSH 登录后在用户主目录：说明里要求每条命令先进入项目目录
    expect(first).toMatch(/cd \/d "[^"]+"/);
    await a.next((f) => f.kind === 'complete');
    expect(await sendAndSee('g2')).toBe('task');
    await a.next((f) => f.kind === 'complete');
    const revision = gateway.state.folderRevision(digestOf(secretA).slice(0, 16), sessions.get(sessionA)!);
    expect((await api(secretA, 'PUT', `/v1/projects/${projectA}/folder`, { folder: 'E:\\new', expectedRevision: revision })).status).toBe(200);
    expect(await sendAndSee('g3')).toContain('E:\\new');
    await a.next((f) => f.kind === 'complete');
    // 斜杠命令原样发出（后面的文字会被当成命令参数）；压缩后下一条消息重新附上说明
    a.frames.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: '/compact', clientMessageId: 'g4' }));
    expect(String((await a.next((f) => f.kind === 'stream_delta')).contentSeen)).toBe('/compact');
    await a.next((f) => f.kind === 'complete');
    expect(await sendAndSee('g5')).toContain('本机是 MY-PC');
    await a.next((f) => f.kind === 'complete');
    expect(await sendAndSee('g6')).toBe('task');
    await a.next((f) => f.kind === 'complete');
    const route = '/v1/projects/'+projectA+'/prompt';
    const id = digestOf(secretA).slice(0,16);
    const prompt = { before:'开头', after:'结尾' };
    expect((await api(secretB,'PUT',route,prompt)).status).toBe(404);
    expect((await api(secretA,'PUT',route,{...prompt,after:'x'.repeat(4001)})).status).toBe(400);
    expect((await api(secretA,'PUT',route,prompt)).status).toBe(200);
    try {
      gateway.manage({op:'keys.update',id,guidanceTemplate:'电脑 {{host}} {{folder}}'});
      gateway.manage({op:'keys.update',id,guidanceSession:sessionA,guidanceTemplate:'独立模板'});
      expect(await sendAndSee('override')).toBe('开头\n\ntask\n\n独立模板\n\n结尾');
      await a.next((f)=>f.kind==='complete');
      gateway.manage({op:'keys.update',id,guidanceSession:sessionA,guidanceTemplate:''});
      expect(await sendAndSee('withPrompt')).toBe('开头\n\ntask\n\n电脑 MY-PC E:\\new\n\n结尾');
      await a.next((f)=>f.kind==='complete');
    } finally {
      gateway.manage({op:'keys.update',id,guidanceTemplate:''});
      await api(secretA,'PUT',route,{before:'',after:''});
    }
    // Clearing a template must restore automatic guidance once, including on existing threads.
    expect(await sendAndSee('restore-default')).toMatch(/^task\n\n本机是 MY-PC/);
    await a.next((f)=>f.kind==='complete');
    expect(await sendAndSee('after-restore')).toBe('task');
    await a.next((f)=>f.kind==='complete');
    a.ws.close();
  });

  it('accepts Windows user names with Chinese, spaces and symbols for the host bridge', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    const hostKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
    const key = gateway.state.byDigest(digestOf(secretA))!;
    try {
      for (const username of ['张三', 'John Smith', "o'neil#2", 'a@b']) {
        a.frames.length = 0;
        a.ws.send(JSON.stringify({ type: 'cf.host.register', username, hostname: 'MY-PC', hostKey }));
        await a.next((f) => f.kind === 'cf_host_ready');
        expect(readFileSync(gateway.hostSsh.configPath(key.id), 'utf8')).toContain(`  User "${username}"\n`);
      }
      // 引号、反斜杠、首尾空白会破坏 SSH 配置：拒绝
      for (const username of ['a"b', 'a\\b', ' lead', 'tab\t', '']) {
        a.frames.length = 0;
        a.ws.send(JSON.stringify({ type: 'cf.host.register', username, hostname: 'MY-PC', hostKey }));
        expect((await a.next((f) => f.kind === 'protocol_error')).code).toBe('HOST_INVALID');
      }
    } finally {
      a.frames.length = 0;
      a.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'me', hostname: 'MY-PC', hostKey }));
      await a.next((f) => f.kind === 'cf_host_ready');
      a.ws.close();
    }
  });

  it('searches conversation content only within the key\'s own projects', async () => {
    const r = (await api(secretA, 'GET', '/v1/search?q=' + encodeURIComponent('论文'))).body;
    expect(r.results).toEqual([{ projectId: projectA, sessions: [{ sessionId: sessionA, snippet: '…论文…' }] }]);
    expect((await api(secretA, 'GET', '/v1/search?q=x')).body.results).toEqual([]);
  });

  it('stops all of a key\'s tasks on request and after the client stays offline', async () => {
    const running = () => gateway.admission.activeOf(gateway.state.byDigest(digestOf(secretA))!.id).length;
    const until = async (pred: () => boolean, ms = 4000) => {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error('condition not met');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    // 1) 客户端主动要求停止（退出、睡眠、关机前）
    let a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 's1' }));
    await a.next((f) => f.kind === 'stream_delta');
    expect(running()).toBe(1);
    a.ws.send(JSON.stringify({ type: 'cf.stopAll', requestId: 'r1' }));
    expect(await a.next((f) => f.kind === 'cf_stopped')).toMatchObject({ count: 1, requestId: 'r1' });
    await until(() => running() === 0);
    a.ws.close();

    // 2) 短暂断线后重连：宽限期内回来，任务继续
    a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 's2' }));
    await a.next((f) => f.kind === 'stream_delta');
    a.ws.terminate();
    await new Promise((r) => setTimeout(r, 300));
    a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    await new Promise((r) => setTimeout(r, 1_800));
    expect(running()).toBe(1);

    // 3) 明确保留任务时，即使超过宽限期也不停止。下一次连接不继承该选择。
    const closed = new Promise<number>(resolve => a.ws.once('close', resolve));
    a.ws.close(4010, 'keep cloud tasks');
    expect(await closed).toBe(4010);
    await new Promise(r => setTimeout(r, 1900));
    expect(running()).toBe(1);
    a = await client(secretA);
    expect(await a.next(f => f.kind === 'cf_hello')).toMatchObject({ keepTasksOnExit: true });

    // 4) 突然断开且不再回来（关机、断电、进程被杀）：宽限期过后网关停止任务
    a.ws.terminate();
    await until(() => running() === 0, 4_000);
  }, 15_000); // 三次主动等待合计 4 秒，最后还需等完整的离线宽限期。

  it('registers the interjection hook idempotently and keeps the user\'s own settings', () => {
    const read = () => JSON.parse(readFileSync(settingsPath, 'utf8'));
    const first = read();
    expect(first.theme).toBe('dark');
    expect(first.hooks.PostToolUse).toHaveLength(2);
    expect(first.hooks.PostToolUse[0].hooks[0].command).toBe('echo mine');
    expect(first.hooks.PostToolUse[1].hooks[0].command).toContain('smartrouter-interject.py');
    expect(first.hooks.Stop[0].hooks[0].command).toContain(' stop');
    gateway.interjections.install();
    expect(read()).toEqual(first);
  });

  it('delivers interjections through the inbox, falls back after the turn, and drops them on stop', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'i0', options: { model: 'opus', permissionMode: 'bypassPermissions' } }));
    await a.next((f) => f.kind === 'stream_delta');
    // 1) 运行中插话：写入收件箱，钩子认领（这里直接删文件模拟）后通知已送达并留下记录
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '顺便把测试也跑一下', clientMessageId: 'ij1' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'ij1');
    const inbox = join(gateway.interjections.inbox, 'prov-' + sessionA);
    const until = async (pred: () => boolean, ms = 4000) => {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error('condition not met');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await until(() => existsSync(inbox) && readdirSync(inbox).some((n) => n.endsWith('.json')));
    const file = readdirSync(inbox).find((n) => n.endsWith('.json'))!;
    expect(JSON.parse(readFileSync(join(inbox, file), 'utf8')).text).toBe('顺便把测试也跑一下');
    unlinkSync(join(inbox, file));
    expect((await a.next((f) => f.kind === 'cf_interject_delivered')).clientMessageIds).toEqual(['ij1']);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/interjections`)).body.interjections.map((x: any) => x.text)).toEqual(['顺便把测试也跑一下']);
    expect((await api(secretB, 'GET', `/v1/sessions/${sessionA}/interjections`)).status).toBe(404);

    // 2) 这一轮在送达前就结束了：收回，请客户端用上次的选项作为下一条消息发出
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '还有这个', clientMessageId: 'ij2' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'ij2');
    await until(() => readdirSync(inbox).some((n) => n.endsWith('.json')));
    gateway.hub.observe({ kind: 'complete', sessionId: sessionA });
    const fb = await a.next((f) => f.kind === 'cf_interject_fallback' && (f.clientMessageIds as string[]).includes('ij2'), 4000);
    expect(fb).toMatchObject({ content: '还有这个', options: { model: 'opus', permissionMode: 'bypassPermissions', folderRevision: expect.any(Number) } });
    expect(readdirSync(inbox).filter((n) => n.endsWith('.json'))).toEqual([]);

    // 3) 已经不在运行：立即改作普通消息
    gateway.admission.release(sessionA);
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '空闲时', clientMessageId: 'ij3' }));
    expect((await a.next((f) => f.kind === 'cf_interject_fallback' && (f.clientMessageIds as string[]).includes('ij3'))).content).toBe('空闲时');

    // 4) 用户点了停止：未送达的插话作废，不会再自动发出
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'i5' }));
    await a.next((f) => f.kind === 'stream_delta' && a.frames.some((x) => x.clientMessageId === 'i5'));
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '作废', clientMessageId: 'ij4' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'ij4');
    await until(() => readdirSync(inbox).some((n) => n.endsWith('.json')));
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.aborted === true);
    await until(() => !readdirSync(inbox).some((n) => n.endsWith('.json')));
    await new Promise((r) => setTimeout(r, 1_800));
    expect(a.frames.some((f) => f.kind === 'cf_interject_fallback' && (f.clientMessageIds as string[]).includes('ij4'))).toBe(false);
    a.ws.close();
  });

  it('keeps retrying a stop that CloudCLI ignores and reports the outcome', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'stubborn', clientMessageId: 'st1' }));
    await a.next((f) => f.kind === 'stream_delta' && a.frames.some((x) => x.clientMessageId === 'st1'));
    aborts.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    // 停不下来：网关复查后重发停止，最后报告失败（测试环境里找不到 Claude 进程）
    expect((await a.next((f) => f.kind === 'cf_stop_status' && f.state === 'failed', 4000)).sessionId).toBe(sessionA);
    expect(aborts.filter((x) => x === sessionA).length).toBeGreaterThanOrEqual(3);
    // 恢复正常：这次真的停了
    stubborn.delete(sessionA);
    a.frames.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    expect((await a.next((f) => f.kind === 'cf_stop_status' && f.state === 'stopped', 4000)).sessionId).toBe(sessionA);
    a.ws.close();
  });

  it('schedules, lists and cancels messages only for the key\'s own sessions', async () => {
    const when = new Date(Date.now() + 3_600_000).toISOString();
    const created = (await api(secretA, 'POST', `/v1/sessions/${sessionA}/scheduled`, { content: '明早汇总进度', scheduledFor: when, options: { model: 'opus', cwd: '/etc' } })).body.scheduled;
    expect(created).toMatchObject({ sessionId: sessionA, content: '明早汇总进度', status: 'pending' });
    // 新计划由网关托管，原文和白名单选项落盘，说明在到期复核后才生成。
    const raw = gateway.schedules.list(digestOf(secretA).slice(0, 16), sessionA).find((x) => x.id === created.id)!;
    expect(raw.content).toBe('明早汇总进度');
    expect(raw.projectId).toBe(projectA);
    expect(scheduled.some((x) => x.id === created.id)).toBe(false);
    expect(raw.options).toEqual({ model: 'opus' });
    expect((await api(secretA, 'GET', '/v1/scheduled')).body.scheduled.map((x: any) => x.content)).toEqual(['明早汇总进度']);
    expect((await api(secretB, 'GET', '/v1/scheduled')).body.scheduled).toEqual([]);
    expect((await api(secretB, 'DELETE', `/v1/sessions/${sessionA}/scheduled/${created.id}`)).status).toBe(404);
    expect((await api(secretA, 'POST', `/v1/sessions/${sessionA}/scheduled`, { content: 'x', scheduledFor: '2000-01-01T00:00:00Z' })).status).toBe(400);
    expect((await api(secretA, 'DELETE', `/v1/sessions/${sessionA}/scheduled/${created.id}`)).body.cancelled).toBe(true);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/scheduled`)).body.scheduled).toEqual([]);
  });

  it('lets a phone chat without a local folder, reminds Claude about disk space, and keeps tasks running when the phone drops', async () => {
    const projectM = (await api(secretA, 'POST', '/v1/projects', { name: '手机' })).body.project.projectId;
    const sessionM = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectM })).body.sessionId;
    // 电脑：没绑定文件夹不能发
    const pc = await client(secretA);
    await pc.next((f) => f.kind === 'cf_hello');
    pc.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionM, content: 'hi', clientMessageId: 'mpc' }));
    expect((await pc.next((f) => f.code === 'FOLDER_REQUIRED')).kind).toBe('protocol_error');
    pc.ws.close();
    // 手机：可以发；第一条附上"不要把文件留在服务器上"的提醒，之后不再重复，也不带本机远程控制说明
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    const sendAndSee = async (id: string, content: string) => {
      phone.frames.length = 0;
      phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionM, content, clientMessageId: id }));
      return String((await phone.next((f) => f.kind === 'stream_delta')).contentSeen);
    };
    const first = await sendAndSee('mob1', '帮我写首诗');
    expect(first.startsWith('帮我写首诗\n\n这台服务器（VPS）的硬盘不大')).toBe(true);
    expect(first).toContain('严禁在这台服务器（VPS）上运行 CPU 或内存密集的任务');
    expect(first).toContain('LaTeX 公式');
    expect(first).not.toContain('ssh -F');
    await phone.next((f) => f.kind === 'complete');
    expect(await sendAndSee('mob2', '再来一首')).toBe('再来一首');
    await phone.next((f) => f.kind === 'complete');
    // 定时消息同样不要求文件夹
    const when = new Date(Date.now() + 3_600_000).toISOString();
    const res = await fetch(`${base}/v1/sessions/${sessionM}/scheduled`, { method: 'POST', headers: { authorization: 'Bearer ' + secretA, 'content-type': 'application/json', 'x-smartrouter-client': 'mobile' }, body: JSON.stringify({ content: '提醒我', scheduledFor: when }) });
    expect(res.status).toBe(201);
    // 手机掉线（锁屏、切后台）：任务继续，不触发离线停止
    phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionM, content: 'hold', clientMessageId: 'mob3' }));
    await phone.next((f) => f.kind === 'stream_delta' && phone.frames.some((x) => x.clientMessageId === 'mob3'));
    phone.ws.terminate();
    await new Promise((r) => setTimeout(r, 2_200));
    expect(gateway.admission.activeOf(gateway.state.byDigest(digestOf(secretA))!.id)).toContain(sessionM);
    const back = await client(secretA, true);
    await back.next((f) => f.kind === 'cf_hello');
    back.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionM }));
    await back.next((f) => f.kind === 'complete' && f.sessionId === sessionM);
    back.ws.close();
  });

  it('shows a turn started on the phone on the computer that has the conversation open', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    const other = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    const pc = await client(secretA);
    await pc.next((f) => f.kind === 'cf_hello');
    // 电脑打开着这个对话（空闲时订阅不会接上任何一轮）
    pc.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] }));
    await pc.next((f) => f.kind === 'chat_subscribed' && f.sessionId === sessionId);
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    // 第一条消息会附上说明，先发一条
    phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: 'hi', clientMessageId: 'sync0' }));
    await phone.next((f) => f.kind === 'complete' && f.sessionId === sessionId);
    await new Promise((r) => setTimeout(r, 100));
    // 另一台设备不必等这一轮结束就能看到发了什么，而且只有原话
    expect(await pc.next((f) => f.kind === 'cf_user_message' && f.clientMessageId === 'sync0')).toMatchObject({ sessionId, content: 'hi' });
    expect(phone.frames.some((f) => f.kind === 'cf_user_message')).toBe(false);
    pc.frames.length = 0;
    phone.frames.length = 0;
    // 手机发起新的一轮：电脑同样收到正在运行和流式输出
    phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: 'hold', clientMessageId: 'sync1' }));
    await phone.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionId);
    expect((await pc.next((f) => f.kind === 'chat_subscribed' && f.sessionId === sessionId && f.isProcessing === true)).isProcessing).toBe(true);
    expect((await pc.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionId)).seq).toBe(1);
    phone.ws.send(JSON.stringify({ type: 'chat.abort', sessionId }));
    await phone.next((f) => f.kind === 'complete' && f.sessionId === sessionId);
    // 电脑没打开过的对话不推给它
    phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId: other, content: 'hi', clientMessageId: 'sync2' }));
    await phone.next((f) => f.kind === 'complete' && f.sessionId === other);
    await new Promise((r) => setTimeout(r, 200));
    expect(pc.frames.some((f) => f.sessionId === other && f.kind !== 'session_upserted')).toBe(false);
    phone.ws.close();
    pc.ws.close();
  });

  it('tells every device of the key when projects or conversations change, and no other key', async () => {
    const pc = await client(secretA);
    const phone = await client(secretA, true);
    const stranger = await client(secretB);
    for (const c of [pc, phone, stranger]) await c.next((f) => f.kind === 'cf_hello');
    const changed = async (act: () => Promise<unknown>) => {
      pc.frames.length = 0;
      phone.frames.length = 0;
      await act();
      const frame = await phone.next((f) => f.kind === 'cf_projects_changed');
      expect(await pc.next((f) => f.kind === 'cf_projects_changed')).toEqual(frame);
      return frame;
    };
    let projectId = '';
    let sessionId = '';
    await changed(async () => (projectId = (await api(secretA, 'POST', '/v1/projects', { name: '同步' })).body.project.projectId));
    await changed(async () => (sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId })).body.sessionId));
    await changed(() => api(secretA, 'PUT', `/v1/projects/${projectId}/folder`, { folder: 'C:\\sync' }));
    await changed(() => api(secretA, 'PUT', `/v1/sessions/${sessionId}`, { summary: '新名字' }));
    expect(await changed(() => api(secretA, 'DELETE', `/v1/sessions/${sessionId}`))).toMatchObject({ removedSession: sessionId });
    expect(await changed(() => api(secretA, 'DELETE', `/v1/projects/${projectId}`))).toMatchObject({ removedProject: projectId });
    expect(stranger.frames.some((f) => f.kind === 'cf_projects_changed')).toBe(false);
    for (const c of [pc, phone, stranger]) c.ws.close();
  });

  it('hands an interjection that missed the turn to one device only and tells the others', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    const phone = await client(secretA, true);
    const pc = await client(secretA);
    const idle = await client(secretA, true); // 最后连上，但没打开这个对话
    for (const c of [phone, pc, idle]) await c.next((f) => f.kind === 'cf_hello');
    for (const c of [phone, pc]) {
      c.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] }));
      await c.next((f) => f.kind === 'chat_subscribed' && f.sessionId === sessionId);
    }
    expect(gateway.hub.fallbackInterject(gateway.state.keys()[0]!.id, sessionId, { kind: 'cf_interject_fallback', sessionId, clientMessageIds: ['x1'], content: '补充' })).toBe(true);
    expect((await pc.next((f) => f.kind === 'cf_interject_fallback')).content).toBe('补充');
    const told = await phone.next((f) => f.kind === 'cf_interject_fallback');
    expect(told.clientMessageIds).toEqual(['x1']);
    expect(told.content).toBeUndefined();
    expect(idle.frames.some((f) => f.kind === 'cf_interject_fallback')).toBe(false);
    for (const c of [phone, pc, idle]) c.ws.close();
  });

  it('pushes the cached server quota to clients when they connect and whenever it is read', async () => {
    const view = { state: 'available', fiveHourUsed: 30, sevenDayUsed: 40, at: Date.now() };
    (gateway.quota as unknown as { cache: unknown }).cache = view;
    const a = await client(secretA);
    expect((await a.next((f) => f.kind === 'cf_quota')).quota).toEqual(view);
    const b = await client(secretB, true);
    await b.next((f) => f.kind === 'cf_quota');
    // 一次查询的结果推给所有在线客户端（不分 Key）
    a.frames.length = 0;
    b.frames.length = 0;
    gateway.hub.broadcast({ kind: 'cf_quota', quota: { ...view, fiveHourUsed: 31 } });
    expect(((await a.next((f) => f.kind === 'cf_quota')).quota as { fiveHourUsed: number }).fiveHourUsed).toBe(31);
    expect(((await b.next((f) => f.kind === 'cf_quota')).quota as { fiveHourUsed: number }).fiveHourUsed).toBe(31);
    expect(gateway.hub.anyOnline()).toBe(true);
    a.ws.close();
    b.ws.close();
  });

  it('queries quota only when someone asks for it (manager, or a client\'s button), never automatically, and removes the project the query leaves behind', async () => {
    const probe = gateway.quota as unknown as { opts: { runner?: () => Promise<unknown> }; checkedAt: number };
    let runs = 0;
    probe.opts.runner = async () => (runs++, { state: 'available', fiveHourUsed: 12, sevenDayUsed: 34, at: Date.now() });
    // 客户端（包括旧客户端带 refresh=1）只读缓存
    const before = (await api(secretA, 'GET', '/v1/quota?refresh=1')).body as { fiveHourUsed?: number };
    expect(runs).toBe(0);
    expect(gateway.manage({ op: 'status' })).toHaveProperty('quota');
    // 管理端：不带 refresh 也只读缓存；带 refresh 才查询
    expect(await gateway.manageAsync({ op: 'quota' })).toEqual(gateway.quota.peek() ?? null);
    expect(runs).toBe(0);
    probe.checkedAt = 0;
    expect(await gateway.manageAsync({ op: 'quota', refresh: true })).toMatchObject({ fiveHourUsed: 12 });
    expect(runs).toBe(1);
    expect(((await api(secretA, 'GET', '/v1/quota')).body as { fiveHourUsed: number }).fiveHourUsed).toBe(12);
    expect(before.fiveHourUsed).not.toBe(12);
    // 客户端手动点"查询额度"：查一次并推给所有在线客户端（20 秒内重复点不再查）
    const a = await client(secretA);
    const b = await client(secretB);
    await a.next((f) => f.kind === 'cf_hello');
    await b.next((f) => f.kind === 'cf_hello');
    a.frames.length = 0;
    b.frames.length = 0;
    probe.checkedAt = 0;
    probe.opts.runner = async () => (runs++, { state: 'available', fiveHourUsed: 56, sevenDayUsed: 34, at: Date.now() });
    const refreshed = (await api(secretA, 'POST', '/v1/quota/refresh')).body as { fiveHourUsed: number; codex?: unknown };
    expect(refreshed.fiveHourUsed).toBe(56);
    // Codex 的额度在同一次刷新里经 app-server 读出（按 limitId=codex 的那一组）
    expect(refreshed.codex).toMatchObject({ state: 'available', primaryUsed: 25, primaryWindowMins: 300, primaryResetsAt: 1900000000_000, secondaryUsed: 40, secondaryWindowMins: 10080, plan: 'plus' });
    expect(runs).toBe(2);
    expect(((await b.next((f) => f.kind === 'cf_quota' && (f.quota as { fiveHourUsed?: number }).fiveHourUsed === 56)).quota as { fiveHourUsed: number }).fiveHourUsed).toBe(56);
    await a.next((f) => f.kind === 'cf_quota' && (f.quota as { fiveHourUsed?: number }).fiveHourUsed === 56);
    await api(secretB, 'POST', '/v1/quota/refresh');
    expect(runs).toBe(2);
    expect(gateway.manage({ op: 'status' })).toMatchObject({ quota: { fiveHourUsed: 56 } });
    a.ws.close();
    b.ws.close();
    // 查询留下的项目：只删查询目录对应的那个，以及以前定时查询留下的 /tmp/safe-code-usage-*；Key 名下的项目不动
    const probeDir = join(gateway.config.stateDir, 'usage-probe');
    projects.push({ projectId: 'probe', path: probeDir, displayName: 'usage-probe' });
    projects.push({ projectId: 'old1', path: '/tmp/safe-code-usage-abc', displayName: 'x' });
    projects.push({ projectId: 'old2', path: '/tmp/safe-code-usage-def', displayName: 'y' });
    deletedProjects.length = 0;
    expect(await gateway.removeProbeProjects(probeDir, 0)).toBe(1);
    expect(deletedProjects).toEqual(['probe:force']);
    expect(await gateway.manageAsync({ op: 'quota.cleanupLegacy' })).toEqual({ removed: 2 });
    expect(deletedProjects).toEqual(['probe:force', 'old1:force', 'old2:force']);
    expect(projects.some((p) => p.path.startsWith('/tmp/safe-code-usage-') || p.path === probeDir)).toBe(false);
    expect(projects.length).toBeGreaterThan(0);
  });

  it('sends history pages compressed and without tool output the interface never shows', async () => {
    const res = await fetch(`${base}/v1/sessions/${sessionA}/messages?limit=7`, { headers: { authorization: 'Bearer ' + secretA, 'accept-encoding': 'gzip' } });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const page = (await res.json()) as { messages: Array<{ content?: string; toolInput?: { command?: string; plan?: string }; toolResult?: { content: string } }> };
    // 正文照旧完整；工具的参数和输出截到 4000 字以内，并注明原长度；计划这类界面完整显示的不截
    expect(page.messages[0]!.content).toHaveLength(50_000);
    expect(page.messages[1]!.toolResult!.content.length).toBeLessThanOrEqual(4000);
    expect(page.messages[1]!.toolResult!.content).toContain('共 50000 字');
    expect(page.messages[1]!.toolInput!.command!.length).toBeLessThanOrEqual(4000);
    expect(page.messages[2]!.toolInput!.plan).toHaveLength(50_000);
    // 不接受压缩的旧客户端照旧收到原文
    const plain = await new Promise<{ encoding?: string; body: string }>((resolve, reject) => {
      httpsGet(`${base}/v1/sessions/${sessionA}/messages?limit=7`, { headers: { authorization: 'Bearer ' + secretA }, rejectUnauthorized: false }, (r) => {
        let body = '';
        r.on('data', (c) => (body += c));
        r.on('end', () => resolve({ encoding: r.headers['content-encoding'], body }));
      }).on('error', reject);
    });
    expect(plain.encoding).toBeUndefined();
    expect(JSON.parse(plain.body).messages).toHaveLength(3);
  });

  it('compresses chat traffic for clients that support it and still serves those that do not', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    expect(a.ws.extensions).toContain('permessage-deflate');
    const plain = new WebSocket(base.replace('https', 'wss') + '/v1/ws?client=mobile', { headers: { authorization: 'Bearer ' + secretA }, perMessageDeflate: false });
    const hello = await new Promise<Frame>((r, no) => (plain.once('message', (d) => r(JSON.parse(String(d)) as Frame)), plain.once('error', no)));
    expect(plain.extensions).toBe('');
    expect(hello.kind).toBe('cf_hello');
    a.ws.close();
    plain.close();
  });

  it('allows a single desktop and concurrent phone and VS Code connections without sharing host registration', async () => {
    const first = await client(secretA);
    await first.next((f) => f.kind === 'cf_hello');
    const kicked = new Promise<number>((r) => first.ws.once('close', (code) => r(code)));
    const second = await client(secretA);
    await second.next((f) => f.kind === 'cf_hello');
    expect(await kicked).toBe(4002);
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    await new Promise((r) => setTimeout(r, 200));
    const editor = await client(secretA, 'vscode');
    expect((await editor.next((f) => f.kind === 'cf_hello')).host).toBeUndefined();
    editor.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'test', hostname: 'PC', hostKey: 'test' }));
    await editor.next((f) => f.code === 'HOST_DISABLED');
    expect(second.ws.readyState).toBe(WebSocket.OPEN);
    expect(phone.ws.readyState).toBe(WebSocket.OPEN);
    editor.ws.close();
    second.ws.close();
    phone.ws.close();
  });

  it('lets the phone direct the computer when it is online, and says so when it is not', async () => {
    const pc = await client(secretA);
    await pc.next((f) => f.kind === 'cf_hello');
    pc.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'me', hostname: 'MY-PC', hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }));
    await pc.next((f) => f.kind === 'cf_host_ready');
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    const seen = async (id: string) => {
      const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
      phone.frames.length = 0;
      phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: '看看项目', clientMessageId: id }));
      const text = String((await phone.next((f) => f.kind === 'stream_delta')).contentSeen);
      await phone.next((f) => f.kind === 'complete');
      return text;
    };
    // 电脑在线：手机发的消息同样附上本机说明，Claude 会通过 SSH 操作电脑上的项目文件夹
    const online = await seen('remote1');
    expect(online).toContain('本机是 MY-PC');
    expect(online).toContain('ssh -F ');
    // 电脑下线：告诉 Claude 这次操作不了电脑
    const gone = new Promise((r) => pc.ws.once('close', r));
    pc.ws.close();
    await gone;
    await new Promise((r) => setTimeout(r, 100));
    const offline = await seen('remote2');
    expect(offline).toContain('电脑当前不在线');
    expect(offline).not.toContain('ssh -F ');
    phone.ws.close();
  });

  it('treats a session with only background work left as still working: interjections wait instead of starting a new turn', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    backgroundOnly.add(sessionId);
    await gateway.reconcileNow();
    expect((await api(secretA, 'GET', '/v1/running')).body.running).toContainEqual({ sessionId, projectId: projectA, background: true, tasks: [{ taskId: 'bg-1', taskType: 'local_bash', description: 'npm test', startedAt: 1 }] });
    expect((await api(secretB, 'GET', '/v1/running')).body.running.map((r: any) => r.sessionId)).not.toContain(sessionId);
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId, content: '后台跑完后顺便总结一下', clientMessageId: 'bgi1' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'bgi1');
    await new Promise((r) => setTimeout(r, 600));
    expect(a.frames.some((f) => f.kind === 'cf_interject_fallback')).toBe(false);
    // 后台任务结束且 Claude 没有再开一轮：会话彻底空闲后改作下一条消息
    backgroundOnly.delete(sessionId);
    await gateway.reconcileNow();
    expect((await a.next((f) => f.kind === 'cf_interject_fallback', 4000)).content).toBe('后台跑完后顺便总结一下');
    a.ws.close();
  });

  it('sends now by stopping the running turn first, then sending as a normal message', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'sn0' }));
    await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'sn0');
    a.ws.send(JSON.stringify({ type: 'cf.sendNow', sessionId: sessionA, content: '换个方向', clientMessageId: 'sn1', options: { model: 'opus' } }));
    await a.next((f) => f.kind === 'cf_sendnow_stopping' && f.clientMessageId === 'sn1');
    // 先停：CloudCLI 收到停止并结束这一轮
    expect((await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'sn1', 6000)).sessionId).toBe(sessionA);
    expect(aborts).toContain(sessionA);
    // 再发：新消息作为普通消息到达 CloudCLI
    const delta = await a.next((f) => f.kind === 'stream_delta' && String(f.contentSeen).startsWith('换个方向'), 4000);
    expect(delta.sessionId).toBe(sessionA);
    // 重连后重发同一条"立即发送"：不会再停一次、发一次
    a.ws.send(JSON.stringify({ type: 'cf.sendNow', sessionId: sessionA, content: '换个方向', clientMessageId: 'sn1' }));
    expect((await a.next((f) => f.kind === 'cf_duplicate' && f.clientMessageId === 'sn1')).sessionId).toBe(sessionA);
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA && !f.aborted);
    a.ws.close();
  });

  it('sends now right away when only background work is left: the tasks are stopped and the new turn takes over', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    backgroundOnly.add(sessionId);
    stubbornTasks.add(sessionId);
    stoppedTasks.length = 0;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    const started = Date.now();
    a.ws.send(JSON.stringify({ type: 'cf.sendNow', sessionId, content: '别等了', clientMessageId: 'snbg' }));
    // 不等后台任务真的停下（CloudCLI 开始新的一轮时会自己接管），也不会被当成"停不下来"而丢掉这条消息
    await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'snbg', 3000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(stoppedTasks).toContain(`${sessionId}:bg-1`);
    expect(a.frames.some((f) => f.kind === 'protocol_error' && f.clientMessageId === 'snbg')).toBe(false);
    stubbornTasks.delete(sessionId);
    backgroundOnly.delete(sessionId);
    a.ws.close();
  });

  it('re-sends a background task stop CloudCLI ignores, then stops the whole session when it was the last task', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    backgroundOnly.add(sessionId);
    stubbornTasks.add(sessionId);
    stoppedTasks.length = 0;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.stop-task', sessionId, taskId: 'bg-1' }));
    // 复查后重发，最后交给停止兜底（测试环境里找不到 Claude 进程，最终报告失败）
    expect((await a.next((f) => f.kind === 'cf_stop_status' && f.sessionId === sessionId && f.state === 'stopping', 3000)).sessionId).toBe(sessionId);
    expect(stoppedTasks.filter((x) => x === `${sessionId}:bg-1`).length).toBeGreaterThanOrEqual(3);
    await a.next((f) => f.kind === 'cf_stop_status' && f.sessionId === sessionId && f.state === 'failed', 4000);
    // CloudCLI 恢复正常后：停一次就停了，不再复查重发
    stubbornTasks.delete(sessionId);
    stoppedTasks.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.stop-task', sessionId, taskId: 'bg-1' }));
    await new Promise((r) => setTimeout(r, 500));
    expect(stoppedTasks).toEqual([`${sessionId}:bg-1`]);
    a.ws.close();
  });

  it('tells the client which message CloudCLI refused because another turn was already running', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    busyElsewhere.add(sessionId);
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: '你好', clientMessageId: 'rip1' }));
    const refused = await a.next((f) => f.kind === 'protocol_error' && f.code === 'RUN_IN_PROGRESS');
    expect(refused.clientMessageId).toBe('rip1');
    busyElsewhere.delete(sessionId);
    gateway.admission.release(sessionId);
    a.ws.close();
  });

  it('stops background-only work too when a key stops everything, but never another key\'s', async () => {
    const mine = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    backgroundOnly.add(mine);
    backgroundOnly.add(sessionB);
    stoppedTasks.length = 0;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'cf.stopAll', requestId: 'bgstop' }));
    await a.next((f) => f.kind === 'cf_stopped' && f.requestId === 'bgstop');
    const end = Date.now() + 4000;
    while (!stoppedTasks.includes(`${mine}:bg-1`) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(stoppedTasks).toContain(`${mine}:bg-1`);
    expect(stoppedTasks.some((x) => x.startsWith(sessionB + ':'))).toBe(false);
    backgroundOnly.delete(sessionB);
    a.ws.close();
  });

  it('tunnels TCP connections on the VPS to the client machine over its main connection', async () => {
    // "客户端电脑上的 sshd"：一个回显服务
    const echo = createTcpServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const echoPort = (echo.address() as { port: number }).port;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'me', hostname: 'MY-PC', hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }));
    const ready = await a.next((f) => f.kind === 'cf_host_ready');
    // 客户端：收到开流通知就连本机服务，数据经同一条主连接以二进制帧收发（前 16 字节是数据流编号）
    const locals = new Map<string, ReturnType<typeof connect>>();
    let closedByGateway = 0;
    a.ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        const buf = raw as Buffer;
        locals.get(buf.subarray(0, 16).toString('hex'))?.write(buf.subarray(16));
        return;
      }
      const f = JSON.parse(String(raw)) as Frame;
      if (f.kind === 'cf_tunnel_close') {
        closedByGateway++;
        locals.get(f.streamId as string)?.end();
        return;
      }
      if (f.kind !== 'cf_tunnel_open') return;
      const id = String(f.streamId);
      const local = connect(echoPort, '127.0.0.1', () => a.ws.send(JSON.stringify({ type: 'cf.tunnel.ready', streamId: id })));
      locals.set(id, local);
      local.on('data', (d) => a.ws.send(Buffer.concat([Buffer.from(id, 'hex'), d])));
    });
    // 服务器上的 ssh：连网关为这把 Key 分配的回环端口；两条同时进行，数据各走各的
    const roundTrip = (text: string) =>
      new Promise<string>((resolve, reject) => {
        const s = connect(Number(ready.port), '127.0.0.1', () => s.write(text));
        let got = '';
        s.on('data', (d) => {
          got += String(d);
          if (got.length >= text.length) (resolve(got), s.end());
        });
        s.on('error', reject);
        setTimeout(() => reject(new Error('tunnel timeout')), 5000);
      });
    const big = 'x'.repeat(300_000);
    const [one, two] = await Promise.all([roundTrip('ping-through-tunnel'), roundTrip(big)]);
    expect(one).toBe('ping-through-tunnel');
    expect(two).toBe(big);
    // ssh 那一侧关闭时通知客户端关掉本机连接
    const end = Date.now() + 3000;
    while (closedByGateway < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(closedByGateway).toBe(2);
    // 另一把 Key 不能往这些数据流里塞数据（编号对不上它的连接）
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(Buffer.concat([Buffer.alloc(16), Buffer.from('intrusion')]));
    // 已没有单独的回连通道入口
    const old = new WebSocket(base.replace('https', 'wss') + '/v1/tunnel?stream=x', { headers: { authorization: 'Bearer ' + secretA } });
    expect(await new Promise((r) => old.on('unexpected-response', (_q, res) => r(res.statusCode)))).toBe(404);
    a.ws.close();
    b.ws.close();
    echo.close();
  });

  it('uploads attachments and only lets a key send its own uploads', async () => {
    const res = await fetch(base + '/v1/assets?name=shot.png&type=image/png', { method: 'POST', headers: { authorization: 'Bearer ' + secretA }, body: Buffer.from('fakepng') });
    expect(res.status).toBe(201);
    const own = (await res.json()) as { path: string; kind: string };
    expect(own.kind).toBe('image');
    const theirs = (await (await fetch(base + '/v1/assets?name=x.txt&type=text/plain', { method: 'POST', headers: { authorization: 'Bearer ' + secretB }, body: Buffer.from('b') })).json()) as { path: string; kind: string };
    expect(theirs.kind).toBe('file');
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'look', options: { images: [{ path: own.path }, { path: theirs.path }, { path: '/etc/passwd' }] }, clientMessageId: 'att-1' }));
    const delta = await a.next((f) => f.kind === 'stream_delta' && Array.isArray(f.imagesSeen));
    expect(delta.imagesSeen).toEqual([own.path]);
    await a.next((f) => f.kind === 'complete');
    a.ws.close();
  });

  it('serves a key its own uploaded images as thumbnails, 404 once cleaned up', async () => {
    const me = (await (await fetch(base + '/v1/me', { headers: { authorization: 'Bearer ' + secretA } })).json()) as { keyId: string };
    const png = join(mkdtempSync(join(tmpdir(), 'cfgw-assets-')), 'shot.png');
    writeFileSync(png, Buffer.from('fakepng'));
    gateway.uploads.set(png, { keyId: me.keyId, at: Date.now(), name: 'shot.png' });
    const get = (secret: string, p: string) => fetch(base + '/v1/assets/image?path=' + encodeURIComponent(p), { headers: { authorization: 'Bearer ' + secret } });
    const ok = await get(secretA, png);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { dataUrl: string }).dataUrl).toBe('data:image/png;base64,' + Buffer.from('fakepng').toString('base64'));
    // 别的 Key、没登记过的路径都取不到
    expect((await get(secretB, png)).status).toBe(404);
    expect((await get(secretA, '/etc/passwd')).status).toBe(404);
    // 到期被清理后 404，客户端改显示文件图标
    unlinkSync(png);
    expect((await get(secretA, png)).status).toBe(404);
  });

  it('replaces Claude history images with paths so a reload does not download them again', async () => {
    const me = (await (await fetch(base + '/v1/me', { headers: { authorization: 'Bearer ' + secretA } })).json()) as { keyId: string };
    const png = join(mkdtempSync(join(tmpdir(), 'cfgw-assets-')), 'up.png');
    writeFileSync(png, UPLOADED_PNG);
    gateway.uploads.set(png, { keyId: me.keyId, at: Date.now(), name: '截图.png', digest: imageDigest(UPLOADED_PNG.toString('base64')) });
    const page = (await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages?limit=9`)).body as { messages: Array<{ images: Array<{ data?: string; path?: string; name?: string }> }> };
    const [own, other, svg] = page.messages[0]!.images;
    // 自己上传、还在的图：给原路径（客户端刚发时已有预览）
    expect(own).toEqual({ name: '截图.png', path: png });
    // 其余的图：网关存一份，只给路径
    expect(other!.data).toBeUndefined();
    expect(other!.path).toMatch(/^cf-history\/[0-9a-f]{16}-[0-9a-f]{64}\.jpg$/);
    // 不认得的格式照旧
    expect(svg).toEqual({ data: 'data:image/svg+xml;base64,PHN2Zy8+' });
    const get = (p: string) => fetch(base + '/v1/assets/image?path=' + encodeURIComponent(p), { headers: { authorization: 'Bearer ' + secretA } });
    expect((await api(secretB, 'GET', '/v1/assets/image?path=' + encodeURIComponent(other!.path!))).status).toBe(404);
    const res = await get(other!.path!);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { dataUrl: string }).dataUrl).toBe('data:image/jpeg;base64,' + Buffer.from('other-jpg').toString('base64'));
    expect((await get('cf-history/../cert.pem')).status).toBe(404);
    expect((await get('cf-history/' + '0'.repeat(64) + '.png')).status).toBe(404);
    // 上传的文件清理掉之后，同一张图改由网关存一份
    unlinkSync(png);
    const again = (await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages?limit=9`)).body as typeof page;
    expect(again.messages[0]!.images[0]!.path).toMatch(/^cf-history\/[0-9a-f]{16}-[0-9a-f]{64}\.png$/);
    expect(again.messages[0]!.images[0]!.name).toBe('图片');
  });

  it.each(['absent', 'zero', 'pending'])('rechecks a %s transcript after an empty first upstream response', async stage => {
    const dir = join(claudeProjectsDir, encodeProjectDir(sessions.get(sessionA)!));
    const provider = 'prov-' + sessionA;
    const file = join(dir, provider + '.jsonl');
    mkdirSync(dir, { recursive: true });
    if (stage === 'zero') writeFileSync(file, '');
    if (stage === 'pending') noThread.add(sessionA);
    awaitingIndex.add(sessionA);
    historyAsked.length = 0;
    onHistoryRead = () => {
      noThread.delete(sessionA);
      writeFileSync(file, JSON.stringify({
        type: 'assistant', sessionId: provider, uuid: 'arrived', timestamp: '2026-10-10T01:02:03Z',
        message: { role: 'assistant', content: 'late history' },
      }) + '\n');
    };
    try {
      const res = await api(secretA, 'GET', '/v1/sessions/' + sessionA + '/messages?limit=1');
      expect(res.body.messages).toMatchObject([{ content:'late history', sessionId:sessionA }]);
      expect(historyAsked).toEqual([sessionA]);
    } finally {
      noThread.delete(sessionA);
      awaitingIndex.delete(sessionA);
      onHistoryRead = undefined;
      rmSync(file, { force: true });
    }
  });

  it('reads only the current Claude transcript while CloudCLI is waiting to index the first response', async () => {
    const dir = join(claudeProjectsDir, encodeProjectDir(sessions.get(sessionA)!));
    const provider = 'prov-' + sessionA;
    const file = join(dir, provider + '.jsonl');
    mkdirSync(dir, { recursive: true });
    const line = (id: string, sessionId = provider) => JSON.stringify({
      type: 'assistant', sessionId, uuid: id, timestamp: '2026-10-10T01:02:03Z',
      message: { role: 'assistant', model: 'claude-sonnet-4-6', content: id, usage: { input_tokens: 32, output_tokens: 5 } },
    }) + '\n';
    const read = (offset = 0, secret = secretA) => api(secret, 'GET', '/v1/sessions/' + sessionA + '/messages?limit=1&offset=' + offset);
    awaitingIndex.add(sessionA);
    try {
      expect((await read()).body.total).toBe(0);
      writeFileSync(file, line('one') + line('foreign', 'another-thread') + line('two'));
      expect((await read()).body).toMatchObject({
        messages: [{ id: 'two', content: 'two', sessionId: sessionA }], total: 2, hasMore: true, tokenUsage: { used: 37 },
      });
      expect((await read(1)).body).toMatchObject({ messages: [{ id: 'one' }], hasMore: false });
      expect((await read(2)).body.messages).toEqual([]);
      expect((await read(0, secretB)).status).toBe(404);
      noThread.add(sessionA);
      expect((await read()).body.total).toBe(0);
      noThread.delete(sessionA);
      // A positive cloud page always wins for a small file, even after a local fallback.
      awaitingIndex.delete(sessionA);
      expect((await read()).body.messages[0].content).toBe('hello');
    } finally {
      awaitingIndex.delete(sessionA);
      noThread.delete(sessionA);
      rmSync(file, { force: true });
    }
  });

  it.each(['small', 'huge', 'usage'])('rejects a queued Claude %s read if edit-and-resend replaces the provider thread', async (mode) => {
    const dir = join(claudeProjectsDir, encodeProjectDir(sessions.get(sessionA)!));
    mkdirSync(dir, { recursive: true });
    const provider = 'prov-' + sessionA;
    const file = join(dir, provider + '.jsonl');
    const next = join(dir, provider + '-new.jsonl');
    const line = (sessionId: string, content: string) => JSON.stringify({
      type: 'assistant', sessionId, uuid: 'a1', timestamp: '2026-10-10T01:02:03Z',
      message: { role: 'assistant', content, usage: { input_tokens: 32, output_tokens: 5 } },
    }) + '\n';
    const history = (gateway as unknown as { bigHistory: BigHistory }).bigHistory;
    const page = history.page.bind(history);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const proceed = new Promise<void>((resolve) => { release = resolve; });
    const paused = vi.spyOn(history, 'page').mockImplementationOnce(async (...args) => {
      enter();
      await proceed;
      return page(...args);
    });
    awaitingIndex.add(sessionA);
    historyAsked.length = 0;
    try {
      writeFileSync(file, line(provider, mode === 'small' ? 'obsolete' : 'obsolete'.repeat(3000)));
      writeFileSync(next, line(provider + '-new', 'replacement'));
      const url = '/v1/sessions/' + sessionA;
      const pending = api(secretA, 'GET', url + (mode === 'usage' ? '/token-usage' : '/messages?limit=1'));
      await Promise.race([entered, pending]);
      expect(paused).toHaveBeenCalledOnce();
      providerOverrides.set(sessionA, provider + '-new');
      release();
      expect(await pending).toMatchObject({ status: 503, body: { error: { code: 'HISTORY_UNAVAILABLE' } } });
      expect(historyAsked).toEqual(mode === 'small' ? [sessionA] : []);
      expect((await api(secretA, 'GET', url + '/messages?limit=1')).body.messages).toMatchObject([{ content: 'replacement' }]);
    } finally {
      release();
      paused.mockRestore();
      providerOverrides.delete(sessionA);
      awaitingIndex.delete(sessionA);
      rmSync(file, { force: true });
      rmSync(next, { force: true });
    }
  });

  it('uses legacy CloudCLI without provider-id only when every Claude transcript is small', async () => {
    const dir = join(claudeProjectsDir, encodeProjectDir(sessions.get(sessionA)!));
    mkdirSync(dir, { recursive: true });
    const small = join(dir, 'prov-' + sessionA + '.jsonl');
    const huge = join(dir, 'different-thread.jsonl');
    const read = (suffix: string) => api(secretA, 'GET', '/v1/sessions/' + sessionA + suffix);
    providerOverrides.set(sessionA, null);
    historyAsked.length = 0;
    usageAsked.length = 0;
    try {
      writeFileSync(small, '{}\n');
      expect((await read('/messages?limit=1')).body.messages).toMatchObject([{ content: 'hello' }]);
      expect((await read('/token-usage')).body.used).toBe(42);
      expect(historyAsked).toEqual([sessionA]);
      expect(usageAsked).toEqual([sessionA]);

      // 无法确认线程时，哪怕同目录里另一份记录很大，也不能冒险交回上游整读。
      writeFileSync(huge, Buffer.alloc(20_000));
      for (const endpoint of ['/messages?limit=1', '/token-usage']) {
        expect(await read(endpoint)).toMatchObject({ status: 503, body: { error: { code: 'HISTORY_UNAVAILABLE' } } });
      }
      expect(historyAsked).toEqual([sessionA]);
      expect(usageAsked).toEqual([sessionA]);
    } finally {
      providerOverrides.delete(sessionA);
      rmSync(small, { force: true });
      rmSync(huge, { force: true });
    }
  });

  it('discards a compatible history page when access changes during the upstream read', async () => {
    const id = gateway.state.byDigest(digestOf(secretA))!.id;
    onHistoryRead = () => { gateway.state.update(id, { revoked: true }); };
    try {
      const res = await api(secretA, 'GET', '/v1/sessions/' + sessionA + '/messages');
      expect(res.status).toBe(404);
      expect(res.body.messages).toBeUndefined();
    } finally {
      onHistoryRead = undefined;
      gateway.state.update(id, { revoked: false });
    }
  });

  it('reads huge Claude conversations itself instead of asking CloudCLI', async () => {
    const provider = 'prov-' + sessionA;
    const dir = join(claudeProjectsDir, encodeProjectDir(sessions.get(sessionA)!));
    const file = join(dir, provider + '.jsonl');
    mkdirSync(dir, { recursive: true });
    const line = (i: number, content: unknown, role = 'assistant') => JSON.stringify({ type: role, uuid: 'big' + i, sessionId: provider, timestamp: new Date(1_800_000_000_000 + i * 1000).toISOString(), message: { role, model: 'claude-opus-5-6', content, usage: { input_tokens: 10, output_tokens: 5 } } }) + '\n';
    type Page = { messages: Array<{ id: string; sessionId: string; content?: string; images?: Array<{ path?: string; data?: string }> }>; hasMore: boolean; tokenUsage: { used: number; total: number } };
    const read = async (qs: string, secret = secretA) => (await api(secret, 'GET', `/v1/sessions/${sessionA}/messages?${qs}`)) as { status: number; body: Page };
    const png = Buffer.from('big-png').toString('base64');

    // 小文件：照旧由 CloudCLI 读
    writeFileSync(file, line(0, '小'));
    historyAsked.length = 0;
    expect((await read('limit=3')).body.messages[0]!.content).toBe('hello');
    expect(historyAsked).toEqual([sessionA]);

    historyAsked.length = 0;
    writeFileSync(file, Array.from({ length: 300 }, (_, i) => line(i, '回答' + i)).join('') + line(300, [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }], 'user') + line(301, '完'));
    const page = await read('limit=3');
    expect(page.status).toBe(200);
    expect(page.body.messages.map((m) => m.id)).toEqual(['big299', 'big300_text_0', 'big301']);
    expect(page.body.messages[0]!.sessionId).toBe(sessionA);
    expect(page.body.messages[1]!.images![0]!.path).toMatch(/^cf-history\/[0-9a-f]{16}-[0-9a-f]{64}\.png$/);
    expect(page.body.messages[1]!.images![0]!.data).toBeUndefined();
    expect(page.body).toMatchObject({ hasMore: true, tokenUsage: { used: 15 } });
    expect((await read('limit=3&offset=3')).body.messages.at(-1)!.content).toBe('回答298');
    // 不带条数：最多 500 条；别的 Key 看不到
    expect((await read('')).body.messages).toHaveLength(302);
    expect((await read('limit=3', secretB)).status).toBe(404);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/token-usage`)).body).toMatchObject({ used: 15 });

    // 读不了：报错，绝不退回 CloudCLI
    const broken = gateway as unknown as { bigHistory: { page: unknown } };
    const original = broken.bigHistory.page;
    broken.bigHistory.page = () => Promise.reject(new Error('EIO'));
    expect((await read('limit=3')).status).toBe(503);
    broken.bigHistory.page = original;
    expect(historyAsked).toEqual([]);
    unlinkSync(file);
  });

  it('sends Word attachments as the original file only', async () => {
    const res = await fetch(base + '/v1/assets?name=' + encodeURIComponent('报告.docx') + '&type=application/vnd.openxmlformats-officedocument.wordprocessingml.document', { method: 'POST', headers: { authorization: 'Bearer ' + secretA }, body: Buffer.from('PK fake docx') });
    const rec = (await res.json()) as { path: string; name: string };
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'read', options: { files: [{ path: rec.path, name: '报告.docx' }] }, clientMessageId: 'att-docx' }));
    const delta = await a.next((f) => f.kind === 'stream_delta' && Array.isArray(f.filesSeen) && (f.filesSeen as unknown[]).length > 0);
    expect(delta.filesSeen).toEqual(['报告.docx']);
    await a.next((f) => f.kind === 'complete');
    a.ws.close();
  });

  it('accepts the key in the websocket subprotocol (iPhone web version)', async () => {
    const url = base.replace('https', 'wss') + '/v1/ws?client=mobile';
    const ws = new WebSocket(url, ['smartrouter', 'key.' + secretA]);
    const hello = await new Promise<Frame>((resolve, reject) => {
      ws.once('message', (raw) => resolve(JSON.parse(String(raw)) as Frame));
      ws.once('unexpected-response', (_q, r) => reject(new Error('status ' + r.statusCode)));
    });
    expect(ws.protocol).toBe('smartrouter');
    expect(hello.kind).toBe('cf_hello');
    ws.close();
    const bad = new WebSocket(url, ['smartrouter', 'key.' + 'x'.repeat(43)]);
    expect(await new Promise((r) => bad.once('unexpected-response', (_q, res) => r(res.statusCode)))).toBe(401);
  });

  it('runs Antigravity conversations in the gateway itself, kept to their key like the others', async () => {
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    // A 现在只开通了 Claude 与 Codex
    const denied = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'agy' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toBe('这把 Key 没有开通 Antigravity，请联系管理员');
    // 旧客户端（不带 agy=1）看不到这一家
    expect(((await api(secretA, 'GET', '/v1/providers')).body.providers as Array<{ id: string }>).map((p) => p.id)).toEqual(['claude', 'codex']);
    gateway.manage({ op: 'keys.update', id: idA, providers: ['claude', 'codex', 'agy'] });
    try {
      const listed = (await api(secretA, 'GET', '/v1/providers?agy=1')).body.providers as Array<{ id: string; ready: boolean }>;
      expect(listed.map((p) => [p.id, p.ready])).toEqual([
        ['claude', true],
        ['codex', true],
        ['agy', true],
      ]);
      const created = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'agy' });
      expect(created.status).toBe(201);
      const sid = created.body.sessionId as string;
      expect(sid).toMatch(/^agy-/);
      expect((await api(secretA, 'GET', '/v1/models?provider=agy')).body.models.OPTIONS[0].value).toBe('gemini-4-neon');
      // 不经 CloudCLI 也出现在项目的对话列表里
      const page = (await api(secretA, 'GET', `/v1/projects/${projectA}/sessions?limit=50&offset=0`)).body as { sessions: Array<{ id: string; provider: string }> };
      expect(page.sessions.find((x) => x.id === sid)?.provider).toBe('agy');

      const a = await client(secretA);
      await a.next((f) => f.kind === 'cf_hello');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: 'say hello', clientMessageId: 'gem-1', options: { model: 'gemini-4-neon', effort: 'low' } }));
      await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'gem-1');
      expect((await a.next((f) => f.kind === 'tool_use' && f.sessionId === sid)).toolName).toBe('run_command');
      await a.next((f) => f.kind === 'complete' && f.sessionId === sid);
      const history = (await api(secretA, 'GET', `/v1/sessions/${sid}/messages?limit=50&offset=0`)).body as { messages: Array<{ kind: string; role?: string; content?: string }> };
      expect(history.messages[0]).toMatchObject({ kind: 'text', role: 'user', content: 'say hello' });
      expect(history.messages.at(-1)).toMatchObject({ kind: 'text', role: 'assistant', content: 'Done.' });
      expect(((await api(secretA, 'GET', '/v1/usage?days=7')).body.agy as { totals: { requests: number } }).totals.requests).toBe(1);
      const summary = gateway.manage({ op: 'usage.summary', days: 7 }) as { keys: Array<{ id: string; agy: { totals: { requests: number } } }>; agy: { totals: { requests: number } } };
      expect(summary.keys.find((k) => k.id === idA)!.agy.totals.requests).toBe(1);
      expect(summary.agy.totals.requests).toBe(1);

      // 别的 Key 既看不到也发不了
      expect((await api(secretB, 'GET', `/v1/sessions/${sid}/messages`)).status).toBe(404);
      const b = await client(secretB);
      await b.next((f) => f.kind === 'cf_hello');
      b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: 'steal' }));
      await b.next((f) => f.code === 'SESSION_NOT_OWNED');

      // 停止：一直不结束的一轮，点停止后结束，名额释放，可以接着发
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: 'hold on', clientMessageId: 'gem-2' }));
      await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sid && f.content === 'working');
      expect(((await api(secretA, 'GET', '/v1/running')).body.running as Array<{ sessionId: string }>).map((r) => r.sessionId)).toContain(sid);
      a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sid }));
      expect((await a.next((f) => f.kind === 'complete' && f.sessionId === sid && f.aborted === true)).aborted).toBe(true);
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: 'plain', clientMessageId: 'gem-3' }));
      await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'gem-3');
      await a.next((f) => f.kind === 'text' && f.sessionId === sid && f.content === 'ok');
      // 定时消息暂不支持
      expect((await api(secretA, 'POST', `/v1/sessions/${sid}/scheduled`, { content: 'x', scheduledFor: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(400);
      // 改名与删除
      await api(secretA, 'PUT', `/v1/sessions/${sid}`, { summary: '双子座' });
      const renamed = (await api(secretA, 'GET', `/v1/projects/${projectA}/sessions?limit=50&offset=0`)).body.sessions as Array<{ id: string; summary: string }>;
      expect(renamed.find((x) => x.id === sid)?.summary).toBe('双子座');
      await api(secretA, 'DELETE', `/v1/sessions/${sid}`);
      expect(((await api(secretA, 'GET', `/v1/projects/${projectA}/sessions?limit=50&offset=0`)).body.sessions as Array<{ id: string }>).some((x) => x.id === sid)).toBe(false);
      a.ws.close();
      b.ws.close();
    } finally {
      gateway.manage({ op: 'keys.update', id: idA, providers: ['claude', 'codex'] });
    }
  });
});

describe('folder revisions and scheduled delivery', () => {
  async function setup(bind = true) {
    const secret = newSecret();
    const { id } = gateway.state.issue(digestOf(secret), 'folder tests');
    const project = (await api(secret, 'POST', '/v1/projects', { name: 'folder', ...(bind ? { folder: 'C:\\old' } : {}) })).body.project;
    const { projectId, path } = project;
    const sessionId = (await api(secret, 'POST', '/v1/sessions', { projectId })).body.sessionId;
    const folder = '/v1/projects/' + projectId + '/folder';
    const schedule = '/v1/sessions/' + sessionId + '/scheduled';
    const when = new Date(Date.now() + 30_000).toISOString();
    const put = (expectedRevision: number, target = 'D:\\中文 路径') => api(secret, 'PUT', folder, { folder: target, expectedRevision });
    const plan = (folderRevision = 1, content = '自动任务') => api(secret, 'POST', schedule, {
      scheduledFor: when, content, options: { model: 'opus', folderRevision, cwd: 'C:\\bad' },
    });
    return { secret, id, project, sessionId, projectId, path, folder, schedule, when, put, plan };
  }

  it('supports first binding, CAS, unbind and rebind, and broadcasts revisions only to this Key', async () => {
    const { secret, project, folder, projectId, put } = await setup(false);
    expect(project).toMatchObject({ folderRevision: 0, localFolder: null });
    const peer = await client(secret, true);
    const other = await client(newSecretForObserver(), true);
    try {
      await peer.next((f) => f.kind === 'cf_hello');
      await other.next((f) => f.kind === 'cf_hello');
      const mobile = await fetch(base + folder, {
        method: 'PUT', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json', 'x-smartrouter-client': 'mobile' },
        body: JSON.stringify({ folder: 'C:\\x', expectedRevision: 0 }),
      });
      expect(mobile.status).toBe(403);
      expect((await api(secret, 'PUT', folder, { folder: 'C:\\first' })).body.project).toMatchObject({ folderRevision: 1, localFolder: 'C:\\first' });
      expect((await peer.next((f) => f.folderProject === projectId)).folderRevision).toBe(1);
      expect((await api(secret, 'PUT', folder, { folder: 'C:\\wrong' })).body.error.code).toBe('FOLDER_REVISION_CONFLICT');
      expect((await api(secret, 'DELETE', folder, {})).status).toBe(409);
      expect((await api(secret, 'PUT', folder, { folder: 'C:\\x', expectedRevision: '1' })).status).toBe(409);
      const results = await Promise.all([put(1), put(1, 'D:\\other')]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 200)?.body.project.folderRevision).toBe(2);
      expect((await api(secret, 'DELETE', folder, { expectedRevision: 1 })).status).toBe(409);
      expect((await api(secret, 'DELETE', folder, { expectedRevision: 2 })).body.project).toMatchObject({ folderRevision: 3, localFolder: null });
      expect((await api(secret, 'PUT', folder, { folder: 'C:\\old' })).status).toBe(409);
      expect((await put(3)).body.project).toMatchObject({ folderRevision: 4, localFolder: 'D:\\中文 路径' });
      expect((await api(secret, 'GET', '/v1/projects')).body.projects[0]).toMatchObject({ folderRevision: 4, localFolder: 'D:\\中文 路径' });
      await peer.next((f) => f.folderRevision === 4);
      expect(other.frames.some((f) => f.folderProject === projectId)).toBe(false);
    } finally {
      peer.ws.close();
      other.ws.close();
    }
  });

  function newSecretForObserver() {
    const secret = newSecret();
    gateway.state.issue(digestOf(secret));
    return secret;
  }

  it('blocks old external plans, running and queued work, but a native thread keeps its VPS directory', async () => {
    const { secret, projectId, path, schedule, sessionId, id, put, when } = await setup();
    const next = (await api(secret, 'POST', '/v1/sessions', { projectId })).body.sessionId;
    const item = { id: 'legacy-' + sessionId, content: 'old guidance', sessionId, scheduledFor: when, status: 'pending' };
    scheduled.push(item);
    backgroundOnly.add(next);
    try {
      const result = await put(1);
      expect(result.status).toBe(409);
      expect(result.body.error).toMatchObject({ code: 'FOLDER_BUSY' });
      expect(result.body.error.blockers).toEqual(expect.arrayContaining([
        { kind: 'scheduled', sessionId, scheduleId: item.id, scheduledFor: when },
        { kind: 'running', sessionId: next },
      ]));
      expect((await api(secret, 'GET', schedule)).body.scheduled[0].projectId).toBe(projectId);
      expect((await api(secret, 'DELETE', schedule + '/' + item.id)).status).toBe(200);
      expect(item.status).toBe('cancelled');
    } finally {
      item.status = 'cancelled';
      backgroundOnly.delete(next);
    }
    const native = gateway.native.create(id, path);
    gateway.admission.markRunning(native.id, id, 'codex');
    gateway.admission.markRunning(next, id, 'claude');
    const peer = await client(secret);
    try {
      await peer.next((f) => f.kind === 'cf_hello');
      peer.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: 'queued without revision', clientMessageId: 'legacy-queued' }));
      await peer.next((f) => f.kind === 'cf_queued');
      const result = await put(1);
      expect(result.body.error.blockers).toEqual(expect.arrayContaining([{ kind: 'queued', sessionId }, { kind: 'running', sessionId: next }]));
      expect(result.body.error.blockers.some((b: Frame) => b.sessionId === native.id)).toBe(false);
      // 模拟网关外部先解绑再绑定到同一路径。排队的旧客户端消息也须按版本阻止。
      gateway.state.setFolder(id, path, null, 1);
      gateway.state.setFolder(id, path, 'C:\\old', 2);
      gateway.admission.release(next);
      expect((await peer.next((f) => f.code === 'ACCESS_CHANGED')).clientMessageId).toBe('legacy-queued');
      expect(runEvents.has(sessionId)).toBe(false);
      expect((await put(3)).status).toBe(200);
      expect(gateway.native.get(native.id)?.projectPath).toBe(path);
    } finally {
      gateway.admission.release(next);
      gateway.admission.release(native.id);
      peer.ws.close();
    }
  });

  it('rejects stale immediate, edit, interjection, send-now and scheduled requests', async () => {
    const { secret, sessionId, put, plan } = await setup();
    const peer = await client(secret);
    try {
      await peer.next((f) => f.kind === 'cf_hello');
      expect((await put(1)).status).toBe(200);
      for (const type of ['chat.send', 'chat.edit-send', 'cf.interject', 'cf.sendNow']) {
        peer.ws.send(JSON.stringify({ type, sessionId, content: 'stale', clientMessageId: type, options: { folderRevision: 1 } }));
        const error = await peer.next((f) => f.clientMessageId === type && f.kind === 'protocol_error');
        expect(error.code).toBe('FOLDER_REVISION_CONFLICT');
      }
      expect((await plan(1)).body.error.code).toBe('FOLDER_REVISION_CONFLICT');
      peer.ws.send(JSON.stringify({ type: 'cf.interject', sessionId, content: 'current', clientMessageId: 'fallback', options: { folderRevision: 2 } }));
      expect((await peer.next((f) => f.kind === 'cf_interject_fallback')).options).toEqual({ folderRevision: 2, contextRevision: gateway.state.contextRevision });
      expect(runEvents.has(sessionId)).toBe(false);
    } finally { peer.ws.close(); }
  });

  it('locks new work while inspecting old plans, rechecks authority, and fails closed on a bad upstream response', async () => {
    const { secret, sessionId, id, path, plan, put } = await setup();
    const peer = await client(secret);
    let resume!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    try {
      await peer.next((f) => f.kind === 'cf_hello');
      beforeLegacyList = async () => { started(); await blocked; };
      const changing = put(1);
      await entered;
      expect((await plan()).body.error.code).toBe('FOLDER_BUSY');
      peer.ws.send(JSON.stringify({ type: 'chat.send', sessionId, clientMessageId: 'race', content: 'during check' }));
      await peer.next((f) => f.code === 'FOLDER_BUSY');
      gateway.state.update(id, { policy: { host: false, native: false, codexWorkspaceOnly: false, files: false } });
      resume();
      expect((await changing).status).toBe(403);
      gateway.state.update(id, { policy: { host: true, native: false, codexWorkspaceOnly: false, files: false } });
      beforeLegacyList = undefined;
      unavailableLegacyList = true;
      expect((await put(1)).body.error.code).toBe('FOLDER_CHECK_FAILED');
      unavailableLegacyList = false;
      expect(gateway.state.folderOf(id, path)).toBe('C:\\old');
      expect((await put(1)).status).toBe(200);
    } finally {
      resume();
      beforeLegacyList = undefined;
      unavailableLegacyList = false;
      peer.ws.close();
    }
  });

  it('allows precise cancellation after the session is archived and the gateway restarts', async () => {
    const { secret, id, sessionId, projectId, path, folder, schedule, when } = await setup();
    const stateDir = mkdtempSync(join(tmpdir(), 'cfgw-plan-restart-'));
    const config = { ...gateway.config, stateDir };
    const first = new Gateway(config);
    first.state.issue(digestOf(secret));
    first.state.assignProject(id, path);
    first.state.setFolder(id, path, 'C:\\original', 0);
    const plan = first.schedules.create(first.state.byId(id), {
      sessionId, projectPath: path, projectId, folderRevision: 1, content: '归档前的任务',
      provider: 'claude', scheduledFor: when, mobile: false,
    }, {});
    first.stop();
    sessions.delete(sessionId); // 重启后 CloudCLI 查询该会话返回 404
    const restarted = new Gateway(config);
    const http = createServer((req, res) => {
      void restarted.route(req, res).catch((error) => { res.writeHead(error.status ?? 500); res.end(); });
    });
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
    const request = (url: string, method = 'GET', body?: object) => fetch('http://127.0.0.1:' + (http.address() as { port: number }).port + url, {
      method, headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    try {
      expect(await restarted.ownership.sessionPath(sessionId)).toBeNull();
      expect(await (await request('/v1/scheduled')).json()).toMatchObject({ scheduled: [{ id: plan.id, projectId }] });
      const edit = () => request(folder, 'PUT', { expectedRevision: 1, folder: 'D:\\new' });
      expect((await edit()).status).toBe(409);
      expect((await request('/v1/sessions/invalid-session/scheduled/' + plan.id, 'DELETE')).status).toBe(404);
      expect((await request(schedule + '/' + plan.id, 'DELETE')).status).toBe(200);
      expect((await edit()).status).toBe(200);
      expect(restarted.schedules.list(id)).toHaveLength(0);
    } finally {
      http.close();
      restarted.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('broadcasts schedule changes, dispatches on a gateway socket and retains explicit upstream failures', async () => {
    const { secret, sessionId, id, plan, put, schedule } = await setup();
    gateway.state.setHost(id, { username: 'me', hostname: 'MOCK-PC', hostKey: 'fixture' });
    const peer = await client(secret, true);
    const event = (f: Frame) => f.kind === 'scheduled_messages_changed' && f.sessionId === sessionId;
    try {
      await peer.next((f) => f.kind === 'cf_hello');
      const first = (await plan()).body.scheduled;
      await peer.next(event);
      expect((await put(1)).body.error.blockers).toMatchObject([{ kind: 'scheduled', sessionId, scheduleId: first.id }]);
      peer.frames.length = 0;
      expect((await api(secret, 'DELETE', schedule + '/' + first.id)).status).toBe(200);
      await peer.next(event);
      await plan(1, '定时回连');
      await gateway.schedules.runDue(Date.now() + 60_000);
      expect(receivedSchedule.get(sessionId)).toMatchObject({ options: { model: 'opus' }, content: expect.stringContaining('C:\\old') });
      expect(gateway.schedules.list(id)).toHaveLength(0);
      busyElsewhere.add(sessionId);
      const rejected = (await plan()).body.scheduled;
      await gateway.schedules.runDue(Date.now() + 60_000);
      const list = (await api(secret, 'GET', schedule)).body.scheduled;
      expect(list).toMatchObject([{ id: rejected.id, status: 'failed', failureReason: expect.stringContaining('上游拒绝') }]);
      expect((await api(secret, 'DELETE', schedule + '/' + rejected.id)).status).toBe(200);
      expect((await put(1)).status).toBe(200);
    } finally {
      busyElsewhere.delete(sessionId);
      peer.ws.close();
    }
  });
});

describe('managed contexts', () => {
  const common: ContextRule = { engine: 'native', model: 'mock', maxWindow: 256_000, defaultWindow: 128_000, defaultCompact: 90_000 };

  const change = (server: ContextRule[], keys: ContextPolicy['keys'] = {}) => gateway.manage({
    op: 'context.update', policy: { revision: gateway.state.contextRevision, enabled: true, server, keys },
  }) as ContextPolicy;

  const sockets: WebSocket[] = [];
  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.close();
    change([]);
  });

  function admin(request: object): Promise<{ value: ContextPolicy; error?: string }> {
    return new Promise((resolve, reject) => {
      const socket = connect(adminSocketPath(gateway.config.stateDir));
      let buffer = '';
      socket.once('error', reject);
      socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
      socket.on('data', (data) => { buffer += String(data); });
      socket.once('end', () => resolve(JSON.parse(buffer)));
    });
  }

  async function setup(engine: 'native' | 'claude' | 'agy' | 'codex' = 'native') {
    const secret = newSecret();
    const { id } = gateway.state.issue(digestOf(secret));
    gateway.state.update(id, { policy: { host: false, files: false, native: engine === 'native', codexWorkspaceOnly: false } });
    const { projectId } = (await api(secret, 'POST', '/v1/projects', { name: 'contexts' })).body.project;
    const route = engine === 'native' ? '/v1/codex/sessions' : '/v1/sessions';
    const { sessionId } = (await api(secret, 'POST', route, { projectId, provider: engine === 'native' ? 'codex' : engine })).body;
    expect(sessionId).toBeTruthy();
    const peer = await client(secret, true);
    sockets.push(peer.ws);
    const hello = await peer.next((f) => f.kind === 'cf_hello');
    expect(hello.contextRevision).toBe(gateway.state.contextRevision);
    const send = (mid: string, options: object, content = 'hello', type = 'chat.send') => {
      peer.frames.length = 0;
      peer.ws.send(JSON.stringify({ type, sessionId, content, options, clientMessageId: mid }));
    };
    const error = (mid: string) => peer.next((f) => f.kind === 'protocol_error' && f.clientMessageId === mid);
    const finish = () => peer.next((f) => f.kind === 'complete', 6000);
    return { id, secret, sessionId, peer, send, error, finish };
  }

  it('uses the existing admin socket, CAS and model catalog, exposes only per-Key settings and broadcasts the revision', async () => {
    const a = await setup();
    const b = await setup();
    const previous = (await admin({ op: 'context.get' })).value;
    const policy: ContextPolicy = { ...previous, server: [common], keys: {
      [a.id]: [{ engine: 'native', model: '*', maxWindow: 160_000, allowWindow: true }],
    } };
    const saved = (await admin({ op: 'context.update', policy })).value;
    expect(saved).toMatchObject({ ...policy, revision: previous.revision + 1 });
    expect((await admin({ op: 'context.update', policy })).error).toContain('版本');
    const invalid = (props: object) => admin({ op: 'context.update', policy: { ...saved, ...props } });
    expect((await invalid({ keys: { '1234567890abcdef': [] } })).error).toContain('不存在');
    expect((await invalid({ server: [{ engine: 'native', model: '*', defaultWindow: 400_001 }] })).error).toContain('上限');
    expect((await invalid({ server: [{ engine: 'native', model: '*', defaultCompact: 360_001 }] })).error).toContain('90%');
    expect((await admin({ op: 'context.get' })).value).toEqual(saved);
    for (const user of [a, b]) {
      expect((await user.peer.next((f) => f.kind === 'cf_context_changed')).contextRevision).toBe(saved.revision);
      expect((await api(user.secret, 'GET', '/v1/me')).body.contextRevision).toBe(saved.revision);
      const result = (await api(user.secret, 'GET', '/v1/context?engine=native&model=MOCK')).body;
      expect(result).toMatchObject({ revision: saved.revision, managed: true, modelLimit: 400_000,
        maxWindow: user === a ? 160_000 : 256_000, defaultWindow: 128_000, canWindow: user === a, canCompact: false });
      expect(result).not.toHaveProperty('keys');
      expect(JSON.stringify(result)).not.toContain(a.id);
    }
    gateway.manage({ op: 'keys.update', id: b.id, providers: [] });
    expect((await api(b.secret, 'GET', '/v1/context?engine=native&model=mock')).status).toBe(404);
    expect((await api(a.secret, 'GET', '/v1/context?engine=unknown')).status).toBe(400);
  }, 15_000);

  it('forces inherited native settings on thread/start and resume, validates overrides and restores default options', async () => {
    const a = await setup();
    const b = await setup();
    const { revision } = change([common], { [a.id]: [{ engine: 'native', model: 'mock', maxWindow: 160_000, allowWindow: true }] });
    const settings = () => JSON.parse(readFileSync(join(codexHome, 'context-' + gateway.native.get(a.sessionId)!.threadId), 'utf8'));
    // 旧客户端省略版本和上下文，伪造的底层配置也不能改变审批、沙箱或上限。
    a.send('legacy', { model: 'mock', contextManaged: false, config: { model_context_window: 999_000 }, model_context_window: 999_000 });
    await a.finish();
    expect(a.peer.frames.find((f) => f.kind === 'cf_run_context')).toMatchObject({
      engine: 'native', model: 'mock', contextRevision: revision, modelContextWindow: 128_000, modelAutoCompactTokenLimit: 90_000,
    });
    expect(settings()).toMatchObject({ method: 'thread/start', params: { sandbox: 'workspace-write', config: {
      model_context_window: 128_000, model_auto_compact_token_limit: 90_000, sandbox_workspace_write: { network_access: false },
    } } });
    a.send('override', { model: 'mock', modelContextWindow: 150_000, contextRevision: revision });
    await a.finish();
    expect(settings()).toMatchObject({ method: 'thread/resume', params: { config: { model_context_window: 150_000, model_auto_compact_token_limit: 90_000 } } });
    a.send('restore', { model: 'mock', contextRevision: revision });
    await a.finish();
    expect(settings().params.config.model_context_window).toBe(128_000);
    for (const [name, options] of [
      ['window', { model: 'mock', modelContextWindow: 160_001 }], ['compact', { model: 'mock', modelAutoCompactTokenLimit: 80_000 }],
      ['fraction', { model: 'mock', modelContextWindow: 12.5 }], ['ratio', { model: 'mock', modelContextWindow: 90_000 }],
      ['empty', {}], ['model-switch', { model: 'other' }], ['stale', { model: 'mock', contextRevision: revision - 1 }],
    ] as const) {
      a.send(name, options);
      expect((await a.error(name)).code).toBe('INVALID_OPTIONS');
      expect(gateway.admission.isActive(a.sessionId)).toBe(false);
    }
    a.send('control-status', {}, '/goal status');
    await a.finish();
    expect(a.peer.frames.some((f) => f.kind === 'protocol_error')).toBe(false);
    a.send('control-resume', {}, '/goal resume');
    expect((await a.error('control-resume')).code).toBe('INVALID_OPTIONS');
    b.send('readonly', { model: 'mock', modelContextWindow: 140_000, contextRevision: revision });
    expect((await b.error('readonly')).effective).toMatchObject({ canWindow: false, maxWindow: 256_000 });
  }, 15_000);

  it('rejects stale queued jobs before dispatch, keeps the running snapshot and rechecks immediate sends and interjections', async () => {
    const a = await setup();
    const b = await setup();
    const { revision } = change([common]);
    a.send('holding', { model: 'mock' }, 'hold');
    await a.peer.next((f) => f.kind === 'cf_codex_access');
    b.send('queued-old', { model: 'mock' }, 'keep my draft');
    await b.peer.next((f) => f.kind === 'cf_queued');
    const next = change([{ ...common, defaultWindow: 120_000 }]);
    const observer = await client(a.secret, true);
    sockets.push(observer.ws);
    observer.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: a.sessionId }] }));
    expect(await observer.next((f) => f.kind === 'cf_run_context')).toMatchObject({ contextRevision: revision, modelContextWindow: 128_000 });
    a.send('old-now', { model: 'mock', contextRevision: revision }, 'stop', 'cf.sendNow');
    expect((await a.error('old-now')).code).toBe('INVALID_OPTIONS');
    a.send('interject', { contextRevision: next.revision }, 'add', 'cf.interject');
    expect((await a.error('interject')).code).toBe('INVALID_OPTIONS');
    expect(gateway.native.isRunning(a.sessionId)).toBe(true);
    a.peer.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: a.sessionId }));
    await a.finish();
    expect(await b.peer.next((f) => f.kind === 'cf_canceled')).toMatchObject({ clientMessageId: 'queued-old', restore: true, content: 'keep my draft' });
    expect((await b.error('queued-old')).code).toBe('INVALID_OPTIONS');
    expect(gateway.native.get(b.sessionId)?.threadId).toBeUndefined();
    expect(gateway.admission.isActive(b.sessionId)).toBe(false);
  }, 15_000);

  it('restores acknowledged drafts when the engine cannot confirm the managed model', async () => {
    const a = await setup();
    change([{ ...common, model: '*' }]);
    a.send('wrong-model', { model: 'other', contextManaged: false }, 'draft to restore');
    await a.finish();
    expect(a.peer.frames.some((f) => f.kind === 'cf_context_rejected')).toBe(false);
    expect(a.peer.frames.find((f) => f.kind === 'cf_canceled')).toMatchObject({ clientMessageId: 'wrong-model', content: 'draft to restore', restore: true });
    expect((await a.error('wrong-model')).code).toBe('INVALID_OPTIONS');
  });

  it('restricts Antigravity to explicitly delegated compression, exposing the actual default on old settings', async () => {
    const a = await setup('agy');
    const model = 'gemini-4-neon';
    a.send('old-agy', { model });
    await a.finish();
    expect(a.peer.frames.find((f) => f.kind === 'cf_run_context')).toMatchObject({ engine: 'agy', modelAutoCompactTokenLimit: 300_000 });
    const { revision } = change([{ engine: 'agy', model, defaultCompact: 105_000 }], { [a.id]: [{ engine: 'agy', model, allowCompact: true }] });
    a.send('agy-window', { model, modelContextWindow: 80_000 });
    expect((await a.error('agy-window')).code).toBe('INVALID_OPTIONS');
    a.send('agy-compact', { model, modelAutoCompactTokenLimit: 75_000, contextRevision: revision });
    await a.finish();
    expect(a.peer.frames.find((f) => f.kind === 'cf_run_context')).toMatchObject({ engine: 'agy', model, modelAutoCompactTokenLimit: 75_000 });
    expect(a.peer.frames.find((f) => f.kind === 'protocol_error')).toBeUndefined();
  });

  it.each(['codex', 'claude'] as const)('blocks unenforceable %s settings across live, replayed and scheduled messages', async (engine) => {
    const a = await setup(engine);
    const model = engine === 'codex' ? 'mock' : 'opus';
    const path = '/v1/sessions/' + a.sessionId + '/scheduled';
    const schedule = (options: object) => api(a.secret, 'POST', path, { content: 'scheduled', scheduledFor: new Date(Date.now() + 30_000).toISOString(), options });
    expect((await schedule({ model, modelContextWindow: 400 })).status).toBe(400);
    a.send('filtered', { model, contextManaged: false, model_context_window: 400, config: { model_context_window: 400 }, env: { MAX_TOKENS: '10' }, cwd: '/bad' });
    expect((await a.peer.next((f) => f.kind === 'stream_delta')).optionsSeen).toEqual({ model });
    await a.finish();
    const task = (await schedule({ model })).body.scheduled;
    expect(task.id).toBeTruthy();
    const previous = gateway.state.contextRevision;
    const { revision } = change([{ engine, model: '*', maxWindow: 75_000 }]);
    const result = (await api(a.secret, 'GET', '/v1/context?engine=' + engine + '&model=' + model)).body;
    expect(result.reason).toContain('不支持');
    for (const type of ['chat.send', 'chat.edit-send', 'cf.sendNow', 'cf.interject']) {
      a.send(type, { model, contextRevision: revision }, 'rejected', type);
      expect((await a.error(type)).code).toBe('INVALID_OPTIONS');
    }
    a.send('replay', { model, contextRevision: previous });
    expect((await a.error('replay')).code).toBe('INVALID_OPTIONS');
    expect((await schedule({ model })).body.error.effective.reason).toContain('不支持');
    await gateway.schedules.runDue(Date.now() + 60_000);
    expect(gateway.schedules.list(a.id)).toMatchObject([{ id: task.id, status: 'failed', failureReason: expect.stringContaining('策略') }]);
    expect((await api(a.secret, 'DELETE', path + '/' + task.id)).status).toBe(200);
  });
});

describe('artifact transfers', () => {
  const policy = { host: false, files: true, native: true, codexWorkspaceOnly: false, artifactPreview: true, artifactDownload: true };
  const absolute = (project: string, relative: string) => (process.platform === 'win32' ? '/' : '') + project.replaceAll('\\', '/') + '/' + relative;
  const newProject = async (secret: string, name: string) =>
    (await api(secret, 'POST', '/v1/projects', { name })).body.project as typeof projects[number];

  async function setup(engine: 'native' | 'claude' | 'agy' = 'claude', patch: object = {}) {
    const secret = newSecret();
    const { id } = gateway.state.issue(digestOf(secret));
    const update = (changes: object) => gateway.manage({ op: 'keys.update', id, policy: { ...policy, ...changes } });
    await update(patch);
    const { path, projectId } = await newProject(secret, '文件测试');
    const route = engine === 'native' ? '/v1/codex/sessions' : '/v1/sessions';
    const { sessionId } = (await api(secret, 'POST', route, { projectId, provider: engine === 'native' ? 'codex' : engine })).body;
    expect(sessionId).toBeTruthy();
    const prefix = '/v1/projects/' + projectId + '/artifacts/';
    const resolve = (name: string, overrides: object = {}) =>
      api(secret, 'POST', prefix + 'resolve', { sessionId, path: name, ...overrides });
    const get = (fileId: string, action = 'download', headers: Record<string, string> = {}) =>
      fetch(base + prefix + fileId + '/' + action, { headers: { authorization: 'Bearer ' + secret, ...headers } });
    return { secret, id, update, path, projectId, sessionId, prefix, resolve, get };
  }

  it.each(['claude', 'native', 'agy'] as const)('serves UTF-8 names and raw bytes for %s via HTTPS only after authentication', async (engine) => {
    const a = await setup(engine);
    const name = '产物 50% (2).md';
    const file = '内容 ' + '💡'.repeat(70_000);
    writeFileSync(join(a.path, name), file);
    expect((await api(a.secret, 'GET', '/v1/me')).body.artifacts).toBe(true);
    const c = await client(a.secret, true);
    try { expect((await c.next((f) => f.kind === 'cf_hello')).artifacts).toBe(true); }
    finally { c.ws.close(); }
    expect((await api(a.secret, 'GET', '/v1/projects/' + a.projectId + '/files?path=' + encodeURIComponent(name))).status).toBe(413);
    for (const path of [name, absolute(a.path, name)]) {
      const resolved = await a.resolve(path);
      expect(resolved.status).toBe(200);
      const info = resolved.body;
      expect(info).toMatchObject({
        name, kind: 'text', mime: 'text/markdown', size: Buffer.byteLength(file),
        projectId: a.projectId, sourceProjectId: a.projectId, sourceProject: '文件测试',
        crossProject: false, preview: true, download: true, canOpen: true,
      });
      expect(info.fileId).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.stringify(info)).not.toContain(a.path);
      expect(info.expiresAt - Date.now()).toBeGreaterThan(290_000);
      for (const action of ['preview', 'download']) {
        const res = await a.get(info.fileId, action, { 'Accept-Encoding': 'gzip' });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-encoding')).toBeNull();
        expect(res.headers.get('content-type')).toBe('application/octet-stream');
        expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename\*=UTF-8''/);
        expect(res.headers.get('content-length')).toBe(String(info.size));
        expect(res.headers.get('cache-control')).toContain('no-store');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(await res.text()).toBe(file);
      }
      expect((await fetch(base + a.prefix + info.fileId + '/download')).status).toBe(404);
      expect((await a.get(info.fileId, 'download', { Range: 'bytes=1-' })).status).toBe(416);
    }
    writeFileSync(join(a.path, 'empty.txt'), '');
    const bytes = await a.get((await a.resolve('empty.txt')).body.fileId);
    expect(bytes.status).toBe(200);
    expect((await bytes.arrayBuffer()).byteLength).toBe(0);
  });

  it('requires both explicit grants and size limits, preserving normal text browsing', async () => {
    const a = await setup('native', { artifactDownload: false, artifactPreview: false });
    for (const patch of [{ files: false }, { artifactDownload: false, artifactPreview: false, artifactCrossProject: true },
      { nativeOnly: true, restrictReads: true, codexWorkspaceOnly: true, artifactCrossProject: true },
      { artifactPreview: 'yes' }, ...[0, 1.5, 4 * 1024 ** 3 + 1, '10'].map((artifactMaxBytes) => ({ artifactMaxBytes }))]) {
      expect(() => gateway.state.update(a.id, { policy: { ...policy, ...patch } })).toThrow();
    }
    writeFileSync(join(a.path, 'test.txt'), 'abc');
    writeFileSync(join(a.path, 'test.pdf'), '<html>hello</html>');
    expect((await a.resolve('test.txt')).status).toBe(403);
    expect((await api(a.secret, 'GET', '/v1/projects/' + a.projectId + '/files?path=test.txt')).body.content).toBe('abc');
    await a.update({ artifactDownload: false, nativeOnly: true, restrictReads: true, codexWorkspaceOnly: true });
    const preview = (await a.resolve('test.txt')).body;
    expect(preview).toMatchObject({ download: false, preview: true, canOpen: false });
    expect(await (await a.get(preview.fileId, 'preview')).text()).toBe('abc');
    expect((await a.get(preview.fileId)).status).toBe(403);
    expect((await a.resolve('test.pdf')).status).toBe(415);
    await a.update({ artifactPreview: false, artifactMaxBytes: 3 });
    const download = (await a.resolve('test.txt')).body;
    expect(download).toMatchObject({ download: true, preview: false, canOpen: true });
    expect((await a.get(download.fileId, 'preview')).status).toBe(403);
    expect((await a.resolve('test.pdf')).status).toBe(413);
    await a.update({});
    const binary = (await a.resolve('test.pdf')).body;
    expect(binary).toMatchObject({ kind: 'binary', download: true, preview: false, canOpen: false });
    expect((await a.get(binary.fileId, 'preview')).status).toBe(403);
    expect(await (await a.get(binary.fileId)).text()).toBe('<html>hello</html>');
  });

  it('requires a known origin session, explicit target confirmation, and current ownership of both projects', async () => {
    const a = await setup();
    const b = await setup();
    const p = await newProject(a.secret, '目标');
    const name = 'results.csv';
    const ref = absolute(p.path, name);
    for (const root of [a.path, p.path, b.path]) writeFileSync(join(root, name), 'x,y');
    expect((await a.resolve(ref)).status).toBe(403);
    await a.update({ artifactCrossProject: true });
    await b.update({ artifactCrossProject: true });
    expect((await a.resolve(absolute(b.path, name))).status).toBe(404);
    expect((await b.resolve(ref)).status).toBe(404);
    expect((await a.resolve(ref, { sessionId: b.sessionId })).status).toBe(403);
    const result = (await a.resolve(ref)).body;
    expect(result).toMatchObject({ name, sourceProject: '目标', sourceProjectId: p.projectId, crossProject: true, kind: 'csv' });
    const header = { 'X-SR-Artifact-Project': p.projectId };
    const read = () => a.get(result.fileId, 'download', header);
    expect((await a.get(result.fileId)).status).toBe(403);
    expect((await a.get(result.fileId, 'preview', { 'X-SR-Artifact-Project': a.projectId })).status).toBe(403);
    expect((await b.get(result.fileId, 'preview', header)).status).toBe(410);
    expect((await api(b.secret, 'GET', a.prefix + result.fileId + '/download')).status).toBe(410);
    expect(await (await read()).text()).toBe('x,y');
    sessions.set(a.sessionId, p.path);
    expect((await read()).status).toBe(403);
    sessions.set(a.sessionId, a.path);
    gateway.state.unassignProject(a.id, p.path);
    gateway.state.assignProject(b.id, p.path);
    expect((await read()).status).toBe(410);
    expect((await a.resolve(ref)).status).toBe(404);
    expect((await b.resolve(ref)).status).toBe(404); // 属于 A 的物理根目录不能借由转移变成 B 的根目录
    gateway.state.unassignProject(b.id, p.path);
    gateway.state.assignProject(a.id, p.path);
    expect((await read()).status).toBe(410);
  });

  it('rejects path tricks, never decodes an escaped name twice, and checks links and sensitive files', async () => {
    const a = await setup();
    const name = 'public.txt';
    writeFileSync(join(a.path, name), 'visible');
    writeFileSync(join(a.path, '%2e%2e%2fpublic.txt'), 'literal');
    const info = (await a.resolve('%2e%2e%2fpublic.txt')).body;
    expect(await (await a.get(info.fileId)).text()).toBe('literal');
    for (const path of ['../public.txt', '..', './public.txt', 'a//b', 'a\\public.txt', 'a\0b', '\ud800', '//x', 'C:/test',
      'sandbox:public.txt', 'https://example.invalid/public.txt', 'sr-file:public.txt', 'x/y/', ' ', 'x\n']) {
      expect((await a.resolve(path)).status, path).toBe(400);
    }
    expect((await a.resolve(name, { projectId: a.projectId })).status).toBe(400);
    for (const path of ['.env', 'id_rsa', 'secret.txt', 'tokens.json', 'credentials.backup', 'private.pem', 'file.sqlite']) {
      writeFileSync(join(a.path, path), 'value');
      expect((await a.resolve(path)).status, path).toBe(404);
    }
    mkdirSync(join(a.path, 'dir'));
    symlinkSync(a.path, join(a.path, 'junction'), 'junction');
    linkSync(join(a.path, name), join(a.path, 'hard'));
    try {
      for (const path of ['/etc/passwd', 'junction/public.txt', 'hard', name, 'dir', '.ssh/config', absolute(a.path + '-other', name)]) {
        expect((await a.resolve(path)).status, path).toBe(404);
      }
    } finally { unlinkSync(join(a.path, 'junction')); }
  });

  it('invalidates references on change, replacement, deletion, expiry, provider revocation and revoked Key reuse', async () => {
    const a = await setup();
    const name = 'memo.txt';
    const file = join(a.path, name);
    writeFileSync(file, 'before');
    const getId = async () => (await a.resolve(name)).body.fileId;
    const changed = await getId();
    writeFileSync(file, 'after!');
    expect((await a.get(changed)).status).toBe(409);
    const replaced = await getId();
    renameSync(file, file + '.old');
    writeFileSync(file, 'after!');
    expect((await a.get(replaced)).status).toBe(409);
    const deleted = await getId();
    unlinkSync(file);
    expect((await a.get(deleted)).status).toBe(404);
    writeFileSync(file, 'new');
    const expired = await getId();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
    try { expect((await a.get(expired)).status).toBe(410); }
    finally { clock.mockRestore(); }
    const noProvider = await getId();
    gateway.state.update(a.id, { providers: ['codex'] });
    expect((await a.get(noProvider)).status).toBe(410);
    expect((await a.resolve(name)).status).toBe(403);
    gateway.state.update(a.id, { providers: ['claude'] });
    const revoked = await getId();
    gateway.state.update(a.id, { revoked: true });
    expect((await a.get(revoked)).status).toBe(401);
    gateway.state.update(a.id, { revoked: false });
    expect((await a.get(revoked)).status).toBe(410);
  });

  it('returns byte-identical binary data after caller cancellation and rejects oversized preview-only files', async () => {
    const a = await setup();
    const name = 'binary.dat';
    const file = join(a.path, name);
    const bytes = Buffer.alloc(2 * 1024 ** 2 + 123);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 251;
    writeFileSync(file, bytes);
    try {
      const info = (await a.resolve(name)).body;
      expect(info).toMatchObject({ size: bytes.length, kind: 'binary', canOpen: false, preview: false });
      for (let i = 0; i < 3; i++) {
        const stopped = await a.get(info.fileId);
        expect(stopped.status).toBe(200);
        const reader = stopped.body!.getReader();
        expect((await reader.read()).done).toBe(false);
        await reader.cancel();
      }
      const retry = await a.get(info.fileId);
      expect(retry.status).toBe(200);
      expect(Buffer.from(await retry.arrayBuffer()).equals(bytes)).toBe(true);
      await a.update({ artifactDownload: false });
      truncateSync(file, 16 * 1024 ** 2 + 1);
      const tooLarge = await a.resolve(name);
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.body.error.code).toBe('ARTIFACT_TOO_LARGE');
      await a.update({});
      expect((await a.resolve(name)).body).toMatchObject({ size: 16 * 1024 ** 2 + 1, download: true, preview: false });
    } finally { unlinkSync(file); }
  });

  it('stops pending resolution after access changes and reports unavailable metadata without upstream details', async () => {
    const a = await setup();
    writeFileSync(join(a.path, 'sample.txt'), 'value');
    const original = gateway.ownership.allProjects.bind(gateway.ownership);
    const projectsSpy = vi.spyOn(gateway.ownership, 'allProjects').mockRejectedValueOnce(new Error('private path info'))
      .mockImplementationOnce(async () => {
        const result = await original(0);
        gateway.state.update(a.id, { policy: { ...policy, artifactDownload: false } });
        gateway.state.update(a.id, { policy });
        return result;
      });
    try {
      const unavailable = await a.resolve('sample.txt');
      expect(unavailable.status).toBe(503);
      expect(unavailable.body.error.code).toBe('ARTIFACT_UNAVAILABLE');
      expect(JSON.stringify(unavailable.body)).not.toContain('private path info');
      expect((await a.resolve('sample.txt')).status).toBe(403);
      expect((await a.resolve('sample.txt')).status).toBe(200);
    } finally { projectsSpy.mockRestore(); }
  });

  it('enforces stream concurrency, withholds the last block on mutation and aborts in-flight revocations', async () => {
    const a = await setup();
    const file = join(a.path, 'bulk.dat');
    const payload = Buffer.alloc(512 * 1024 + 11, 7);
    writeFileSync(file, payload);
    const id = (await a.resolve('bulk.dat')).body.fileId;
    let resume!: () => void;
    const gate = new Promise<void>((done) => { resume = done; });
    const original = gateway.ownership.allProjects.bind(gateway.ownership);
    let checks = 0;
    const hold = vi.spyOn(gateway.ownership, 'allProjects').mockImplementation(async () => {
      if (++checks % 2 === 0) await gate;
      return original(0);
    });
    try {
      const first = await a.get(id);
      expect(first.status).toBe(200);
      const complete1 = first.arrayBuffer().then(() => true, () => false);
      await vi.waitFor(() => expect(checks).toBe(2));
      const second = await a.get(id);
      expect(second.status).toBe(200);
      const complete2 = second.arrayBuffer().then(() => true, () => false);
      await vi.waitFor(() => expect(checks).toBe(4));
      expect((await a.get(id)).status).toBe(429);
      writeFileSync(file, Buffer.alloc(payload.length, 8));
      resume();
      expect(await Promise.all([complete1, complete2])).toEqual([false, false]);
    } finally { resume(); hold.mockRestore(); }

    const fresh = (await a.resolve('bulk.dat')).body.fileId;
    checks = 0;
    const beforeEnd = new Promise<void>((done) => { resume = done; });
    const wait = vi.spyOn(gateway.ownership, 'allProjects').mockImplementation(async () => {
      if (++checks === 2) await beforeEnd;
      return original(0);
    });
    try {
      const pending = await a.get(fresh);
      expect(pending.status).toBe(200);
      const complete = pending.arrayBuffer().then(() => true, () => false);
      await vi.waitFor(() => expect(checks).toBe(2));
      gateway.state.update(a.id, { policy: { ...policy, artifactDownload: false } });
      expect(await complete).toBe(false);
      expect((await a.get(fresh)).status).toBe(410);
    } finally { resume(); wait.mockRestore(); }
  });
});

describe('managed identities over the admin socket, HTTPS and WSS', () => {
  let srv: Gateway, origin: string, dir: string;
  const sockets: WebSocket[] = [];
  const call = (secret: string, path: string, body?: unknown) => api(secret, body === undefined ? 'GET' : 'POST', path, body, origin);
  async function open(secret: string) {
    const peer = await client(secret, true, origin);
    sockets.push(peer.ws);
    const hello = await peer.next(f => f.kind === 'cf_hello');
    expect(hello.keyId).toBe(digestOf(secret).slice(0, 16));
    return peer;
  }
  function admin(request: object): Promise<any> {
    return new Promise((resolve, reject) => {
      const socket = connect(adminSocketPath(srv.config.stateDir));
      let buffer = '';
      socket.setEncoding('utf8');
      socket.once('error', reject);
      socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
      socket.on('data', data => { buffer += data; });
      socket.once('end', () => {
        const reply = JSON.parse(buffer);
        if (reply.error) reject(Error(reply.error));
        else resolve(reply.value);
      });
    });
  }
  async function addUser(name: string) {
    const result = await admin({ op: 'users.save', name, enabled: true, revision: srv.state.directory.revision });
    return result.users.find((u: { name: string }) => u.name === name).id as string;
  }
  async function issue(userId: string) {
    const secret = newSecret();
    const record = await admin({ op: 'keys.issue', userId, digest: digestOf(secret) });
    expect(record).not.toHaveProperty('digest');
    expect(record.authId).toBe(digestOf(secret).slice(0,16));
    const { project } = (await call(secret, '/v1/projects', { name: 'demo' })).body;
    expect(project.path).toBeTruthy();
    const { sessionId } = (await call(secret, '/v1/codex/sessions', { projectId: project.projectId })).body;
    expect(sessionId).toBeTruthy();
    return { secret, id: record.id as string, sessionId, project };
  }
  function send(peer: Awaited<ReturnType<typeof open>>, sessionId: string, content: string) {
    peer.frames.length = 0;
    peer.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content, options: {}, clientMessageId: content + '-1' }));
  }
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sr-users-'));
    for (const file of ['cert.pem','key.pem']) copyFileSync(join(gateway.config.stateDir, file), join(dir, file));
    const home = join(dir, 'isolated-codex');
    mkdirSync(home);
    writeFileSync(join(home, 'hooks.json'), '{"hooks":{}}');
    srv = new Gateway({ ...gateway.config, stateDir: dir, workRoot: join(dir,'projects'), codexHome: home,
      sshDir: join(dir, 'ssh'), claudeSettingsPath: join(dir, 'claude.json') });
    srv.state.setLimits({ total: 1, perKey: 1, codexTotal: 1, codexPerKey: 1, queue: 5 });
    await srv.start();
    origin = 'https://127.0.0.1:' + srv.port;
  });
  afterEach(() => { for (const w of sockets.splice(0)) w.close(); });
  afterAll(() => {
    srv?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 6 });
  });

  it('separates new user mapping, old keys and management-only public catalog writes', async () => {
    const old = srv.state.issue(digestOf(newSecret()));
    const userId = await addUser('用户甲');
    expect(srv.state.byId(old.id).userId).toBeUndefined();
    const bound = await admin({op:'keys.bindUser', id:old.id, userId, revision: srv.state.directory.revision});
    expect(bound).toMatchObject({userId, policy: {nativeOnly:true,host:false}});
    await expect(admin({op:'keys.issue', digest:digestOf(newSecret())})).rejects.toThrow(/用户/);
    const skill = {name:'shared',description:'公共说明',instructions:'示例内容'.repeat(22000)};
    const published = await admin({op:'skills.publish', revision:0, skill});
    expect(published.skills).toEqual([skill]);
    await expect(admin({op:'skills.publish', revision:0, remove:skill.name})).rejects.toThrow(/刷新/);
    const key = await issue(userId);
    expect((await call(key.secret, '/v1/users')).status).toBe(404);
    expect((await call(key.secret, '/v1/skills?projectId=' + key.project.projectId, { ...skill, scope:'admin' })).status).toBe(403);
    expect((await call(key.secret, '/v1/providers')).body.providers).toEqual([{id:'codex',label:'Codex',ready:true}]);
    expect((await call(key.secret, '/v1/models?provider=codex&native=1')).body.models.OPTIONS[0].value).toBe('mock');
    expect((await call(key.secret, '/v1/models?provider=codex')).status).toBe(404);
    expect((await call(key.secret, '/v1/me')).body).not.toHaveProperty('userId');
  });

  it('stops both keys including an in-flight native run, queue, file tickets and sockets, leaving the other user live', async () => {
    const id = await addUser('用户乙');
    const a = await issue(id), b = await issue(id), c = await issue(await addUser('用户丙'));
    await admin({op:'keys.update', id:a.id, policy:{...srv.state.byId(a.id).policy, files:true, artifactDownload:true}});
    writeFileSync(join(a.project.path, 'doc.txt'), '样例');
    const file = '/v1/projects/' + a.project.projectId + '/artifacts/';
    const ticket = (await call(a.secret, file + 'resolve', {sessionId:a.sessionId, path:'doc.txt'})).body;
    expect(ticket.fileId).toBeTruthy();
    const ap = await open(a.secret), bp = await open(b.secret), cp = await open(c.secret);
    send(ap,a.sessionId,'hold');
    await ap.next(f => f.kind === 'cf_codex_access', 8000);
    send(bp,b.sessionId,'queued');
    await bp.next(f => f.kind === 'cf_queued');
    const toggle = (enabled: boolean) => admin({ op:'users.save', userId:id, name:'用户乙', enabled, revision:srv.state.directory.revision });
    await toggle(false);
    await vi.waitFor(() => {
      expect(ap.ws.readyState).toBe(WebSocket.CLOSED);
      expect(bp.ws.readyState).toBe(WebSocket.CLOSED);
      expect(srv.native.isRunning(a.sessionId)).toBe(false);
      expect(srv.admission.isQueued(b.sessionId)).toBe(false);
    }, { timeout: 6000 });
    expect((await call(a.secret, '/v1/projects')).status).toBe(401);
    expect((await call(b.secret, '/v1/me')).status).toBe(401);
    await expect(client(b.secret,true,origin)).rejects.toThrow('401');
    expect(cp.ws.readyState).toBe(WebSocket.OPEN);
    send(cp,c.sessionId,'other');
    await cp.next(f => f.kind === 'complete', 8000);
    expect(cp.frames.some(f => f.kind === 'cf_codex_access')).toBe(true);
    await toggle(true);
    expect((await call(a.secret,file + ticket.fileId + '/download')).status).toBe(410);
    expect((await call(b.secret,'/v1/projects')).body.projects.map((p: any) => p.projectId)).toEqual([b.project.projectId]);
    expect(srv.native.get(b.sessionId)?.threadId).toBeUndefined();
  }, 30000);

  it('rotates only authentication, retaining user storage, native history, goals, forks and resume', async () => {
    const userId = await addUser('用户丁');
    const a = await issue(userId), first = await open(a.secret);
    send(first,a.sessionId,'first');
    await first.next(f => f.kind === 'complete', 8000);
    const thread = srv.native.get(a.sessionId)?.threadId;
    expect(thread).toBeTruthy();
    expect(existsSync(join(dir, 'users', userId, 'home', '.codex', thread!))).toBe(true);
    expect(existsSync(join(srv.config.codexHome!, thread!))).toBe(false);
    const secret = newSecret();
    const rotated = await admin({ op:'keys.rotate', id:a.id, digest:digestOf(secret), revision:srv.state.directory.revision });
    expect(rotated).toMatchObject({id:a.id, userId, authId:digestOf(secret).slice(0,16)});
    expect(rotated).not.toHaveProperty('digest');
    await vi.waitFor(() => expect(first.ws.readyState).toBe(WebSocket.CLOSED));
    expect((await call(a.secret, '/v1/me')).status).toBe(401);
    expect((await call(secret, '/v1/me')).body.keyId).toBe(rotated.authId);
    const next = await open(secret);
    const prefix = '/v1/sessions/' + a.sessionId + '/codex/';
    expect((await call(secret, prefix+'goal')).body.goal.objective).toBe('测试目标');
    expect((await call(secret, prefix+'fork', {})).body.sessionId).toBeTruthy();
    send(next, a.sessionId, 'second');
    await next.next(f => f.kind === 'complete', 8000);
    expect(next.frames.some(f => f.kind === 'cf_codex_access')).toBe(true);
    expect(srv.native.get(a.sessionId)?.threadId).toBe(thread);
    expect((await call(secret, '/v1/projects')).body.projects[0].path).toBe(a.project.path);
    expect(JSON.stringify(await admin({op:'keys.list'}))).not.toContain(digestOf(secret));
  }, 30000);
});

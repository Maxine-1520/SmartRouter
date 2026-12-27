/**
 * 端到端：假 CloudCLI（HTTP + /ws）+ 真网关（自签证书）+ ws 客户端。
 * 验证 Key 鉴权、按 Key 隔离项目/会话、聊天转发过滤、排队与断线后补发。
 */
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, linkSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { connect, createServer as createTcpServer } from 'node:net';
import { Gateway } from '../src/server.js';
import { CodexMcpStatus } from '../src/mcp-status.js';
import { digestOf, GatewayState } from '../src/state.js';
import { imageDigest } from '../src/historyimages.js';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

type Frame = Record<string, unknown>;
const fakeAssets = mkdtempSync(join(tmpdir(), 'cfgw-fake-assets-'));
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
/** 每个会话当前这一轮的事件（订阅时补发） */
const runEvents = new Map<string, Frame[]>();
/** 新建会话时收到的类型（会话 ID → provider） */
const createdProviders = new Map<string, string>();
const initialMessages = new Map<string, string>();
const archivedProjects = new Set<string>();
const archivedSessions = new Set<string>();
const forkPayloads = new Map<string, Frame>();
/** 已上传过的那张图（对话记录里出现同样内容时网关给原路径） */
const UPLOADED_PNG = Buffer.from('uploaded-png');
const scheduled: Array<{ id: string; sessionId: string; content: string; scheduledFor: string; status: string; options?: unknown }> = [];

const catalogModels = {
  OPTIONS: [
    { value: 'gpt-5.6-sol', label: 'Codex', effort: { default: 'low', values: [{ value: 'low' }, { value: 'ultra' }] } },
    { value: 'custom/team', label: 'Team', isCustom: true },
  ],
  DEFAULT: 'custom/team',
};
let catalogProvider: string | undefined = 'codex';
let smartRouterContext: unknown;
let smartRouterGoals: unknown;
let smartRouterTurn: unknown;
const planReplies: Frame[] = [];
const nativeRequests: Frame[] = [];
let installedVersion = '0.180.0';
const noNativeThread = new Set<string>();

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
      return send(200, { [field]: [{ name, path: join(fakeAssets, Date.now() + '-' + name), size: raw.length, mimeType: 'image/png' }] });
    }
    const rows = (path: string) => [...sessions]
      .filter(([id, p]) => p === path && !archivedSessions.has(id))
      .map(([id]) => ({ id, provider: createdProviders.get(id), summary: id, messageCount: 1, lastActivity: '2026-01-01T00:00:00.000Z' }));
    const visible = projects.filter((p) => !archivedProjects.has(p.projectId));
    if (url.pathname === '/api/projects') {
      const limit = Number(url.searchParams.get('sessionsLimit') ?? 20);
      return send(200, visible.map((p) => {
        const list = rows(p.path);
        return { ...p, sessions: list.slice(0, limit), sessionMeta: { total: list.length, hasMore: list.length > limit } };
      }));
    }
    if (url.pathname === '/api/projects/archived') {
      return send(200, { success: true, data: { projects: projects.filter((p) => archivedProjects.has(p.projectId)) } });
    }
    const restoreProject = url.pathname.match(/^\/api\/projects\/([\w-]+)\/restore$/);
    if (restoreProject && req.method === 'POST') {
      archivedProjects.delete(restoreProject[1]!);
      return send(200, { success: true });
    }
    const projectSessions = url.pathname.match(/^\/api\/projects\/([\w-]+)\/sessions$/);
    if (projectSessions && req.method === 'GET') {
      const path = visible.find((p) => p.projectId === projectSessions[1])?.path;
      const list = path ? rows(path) : [];
      const offset = Number(url.searchParams.get('offset'));
      const end = offset + Number(url.searchParams.get('limit') ?? 20);
      return send(200, { sessions: list.slice(offset, end), total: list.length, hasMore: list.length > end });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/projects/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/projects/'.length));
      deletedProjects.push(`${id}${url.searchParams.get('force') === 'true' ? ':force' : ''}`);
      archivedProjects.add(id);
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
      initialMessages.set(id, body.initialMessage);
      return send(201, { success: true, data: { sessionId: id, provider: body.provider, projectPath: body.projectPath } });
    }
    if (url.pathname === '/api/providers/codex/models') return send(200, { success: true, data: { provider: catalogProvider, models: catalogModels } });
    if (url.pathname === '/api/providers/codex/auth/status') {
      return send(200, { success: true, data: { installed: true, provider: 'codex', authenticated: true, installedVersion, smartRouterContext, smartRouterGoals, smartRouterTurn, email: 'someone@example.com', method: 'credentials_file' } });
    }
    if (url.pathname === '/api/providers/sessions/running')
      return send(200, { success: true, data: { sessions: [...[...running].map((sessionId) => ({ sessionId })), ...[...backgroundOnly].map((sessionId) => ({ sessionId, background: true, canInterrupt: false, tasks: [{ taskId: 'bg-1', taskType: 'local_bash', description: 'npm test', startedAt: 1 }] }))] } });
    if (req.method === 'POST' && url.pathname.endsWith('/smartrouter-turn')) {
      nativeRequests.push(body);
      const state = body.text === 'lost' ? 'uncertain' : body.text === 'wait' ? 'preparing' : 'accepted';
      return send(200, { success:true, data:{ state } });
    }
    const pid = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)\/provider-id$/);
    if (pid && noNativeThread.has(pid[1]!)) return send(409, { error: { code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE', message: 'not ready' } });
    if (pid) return send(200, { success: true, data: { sessionId: 'prov-' + pid[1] } });
    if (url.pathname === '/api/scheduled-messages' && req.method === 'GET') {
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
    if (url.pathname === '/api/providers/sessions/archived') {
      const items = [...archivedSessions].map((id) => {
        const p = projects.find((row) => row.path === sessions.get(id))!;
        return { sessionId: id, provider: createdProviders.get(id), projectId: p.projectId, projectPath: p.path, projectDisplayName: p.displayName, sessionTitle: id, lastActivity: null, isProjectArchived: archivedProjects.has(p.projectId) };
      });
      return send(200, { success: true, data: { sessions: items } });
    }
    const action = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)\/(fork|restore)$/);
    if (action && req.method === 'POST') {
      const sid = action[1]!;
      if (!sessions.has(sid)) return send(404, { error: 'nope' });
      if (action[2] === 'restore') {
        archivedSessions.delete(sid);
        return send(200, { success: true, data: { sessionId: sid, isArchived: false } });
      }
      const id = 'fork-' + (sessions.size + 1).toString().padStart(4, '0');
      sessions.set(id, sessions.get(sid)!);
      createdProviders.set(id, createdProviders.get(sid)!);
      forkPayloads.set(id, body);
      return send(201, { success: true, data: { sessionId: id, provider: createdProviders.get(id), projectPath: sessions.get(id), sessionName: body.title } });
    }
    const m = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)(\/messages)?$/);
    if (m) {
      const path = sessions.get(m[1]!);
      if (!path) return send(404, { error: 'nope' });
      if (m[2] && url.searchParams.get('limit') === '7') {
        // 大段工具输出：网关只转发界面会显示的前 4000 字左右
        const big = 'x'.repeat(50_000);
        return send(200, { success: true, data: { messages: [{ kind: 'text', role: 'assistant', content: big }, { kind: 'tool_use', toolName: 'Bash', toolInput: { command: big }, toolResult: { content: big } }, { kind: 'tool_use', toolName: 'ExitPlanMode', toolInput: { plan: big } }], total: 3 } });
      }
      if (m[2] && url.searchParams.get('limit') === '9') {
        // Codex 记录里的图片是整张 Base64
        const images = [
          { data: 'data:image/png;base64,' + UPLOADED_PNG.toString('base64') },
          { data: 'data:image/jpeg;base64,' + Buffer.from('other-jpg').toString('base64') },
          { data: 'data:image/svg+xml;base64,PHN2Zy8+' },
        ];
        return send(200, { success: true, data: { messages: [{ kind: 'text', role: 'user', content: 'look', images }], total: 1 } });
      }
      if (m[2]) return send(200, { success: true, data: { messages: [{ kind: 'text', content: 'hello' }], total: 1 } });
      if (req.method === 'DELETE') {
        if (url.search) return send(400, { error: 'unexpected permanent deletion' });
        archivedSessions.add(m[1]!);
        return send(200, { success: true, data: { sessionId: m[1], isArchived: true } });
      }
      return send(200, { success: true, data: { sessionId: m[1], provider: createdProviders.get(m[1]!), project: { path } } });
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
      if (f.type === 'chat.permission-response') planReplies.push(f);
      if (f.type === 'chat.send' && busyElsewhere.has(sid)) {
        return ws.send(JSON.stringify({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: 'busy', sessionId: sid }));
      }
      if (f.type === 'chat.send' || f.type === 'chat.edit-send') {
        running.add(sid);
        // 和真实 CloudCLI 一样：新一轮的事件只推给发起它的连接，并记下来供订阅时补发
        runEvents.set(sid, [{ kind: 'stream_delta', sessionId: sid, content: 'hi', seq: 1 }]);
        ws.send(JSON.stringify({ kind: 'stream_delta', sessionId: sid, content: 'hi', seq: 1, cwdSeen: (f.options as Frame)?.cwd ?? null, contentSeen: f.content, typeSeen: f.type, anchorSeen: f.anchorId, optionsSeen: f.options, imagesSeen: (((f.options as Frame)?.images as Frame[]) ?? []).map((d) => d.path), filesSeen: (((f.options as Frame)?.files as Frame[]) ?? []).map((d) => d.name) }));
        // 广播给所有连接（真实 CloudCLI 的 session_upserted 就是广播）
        for (const s of upstreamSockets) s.send(JSON.stringify({ kind: 'session_upserted', sessionId: sid }));
        if (String(f.content).startsWith('context-live')) {
          ws.send(JSON.stringify({ kind: 'status', text: 'token_budget', sessionId: sid, tokenBudget: { used: 200_000_000, total: 200_000 } }));
        }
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

async function api(secret: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function client(secret: string, mobile = false): Promise<{ ws: WebSocket; frames: Frame[]; next(pred: (f: Frame) => boolean, ms?: number): Promise<Frame> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('https', 'wss') + '/v1/ws' + (mobile ? '?client=mobile' : ''), { headers: { authorization: 'Bearer ' + secret } });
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

let codexHome: string;

/**
 * 假的 Codex app-server：hooks/list 按 hooks.json 列出钩子（都未受信任），config/batchWrite 把收到的修改写进 batch.json。
 */
const FAKE_CODEX = `
const fs = require('fs'), path = require('path'), readline = require('readline');
const home = process.env.CODEX_HOME;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'mcpServerStatus/list') {
    fs.appendFileSync(path.join(home, 'mcp-requests.log'), JSON.stringify(m.params) + '\\n');
    const name = m.params.serverName || 'personal';
    if (name === 'held') return;
    if (name === 'failed') return send({ id: m.id, error: { message: 'secret body https://private.invalid' } });
    if (name === 'oversized') return send({ id: m.id, result: { data: [], raw: 'x'.repeat(2200000) } });
    const row = {
      name, authStatus: 'oAuth', tools: { read: { name:'read', description:'raw-private-data' }, list: { inputSchema:{ hidden:true } } },
      httpUrl:'https://private.invalid', serverInfo:{name:'raw-private-data'}, toolListMeta:{env:'PRIVATE'},
    };
    if (name === 'large') {
      row.authStatus = 'https://private.invalid';
      row.tools = Object.fromEntries(Array.from({length:70}, (_, i) => ['tool_' + i, {}]));
    }
    if (name === 'tickets') Object.assign(row.tools, { 'sk-test-key':{}, 'https://private.invalid':{}, 'ghp_secret':{} });
    const data = m.params.serverName ? [row, { name:'other_key', authStatus:'unsupported', tools:{} }] : [row];
    return send({ id:m.id, result:{ data, nextCursor:null } });
  }
  if (m.method === 'hooks/list') {
    const file = path.join(home, 'hooks.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hooks = [];
    for (const [event, groups] of Object.entries(config.hooks)) groups.forEach((g, i) => g.hooks.forEach((h, j) => hooks.push({ key: file + ':' + event + ':' + i + ':' + j, command: h.command, currentHash: 'sha256:' + h.command.length, trustStatus: 'untrusted', isManaged: false })));
    return send({ id: m.id, result: { data: [{ cwd: home, hooks }] } });
  }
  if (m.method === 'account/rateLimits/read') return send({ id: m.id, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: null }, rateLimitsByLimitId: { codex: { planType: 'plus', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1900500000 } } } } });
  if (m.method === 'thread/resume' || m.method === 'thread/compact/start') {
    const state = JSON.parse(fs.readFileSync(path.join(home, 'goal-fixture.json'), 'utf8'));
    const { threadId } = state;
    if (m.params.threadId !== threadId) return send({ id:m.id, error:{ message:'wrong thread' } });
    if (m.method === 'thread/resume') {
      fs.writeFileSync(path.join(home, 'compact-resume.json'), JSON.stringify(m.params));
      return send({ id:m.id, result:{ thread:{ id:threadId }, model:m.params.model } });
    }
    const turnId = 'compact-test';
    const item = { type:'contextCompaction', id:'item-1' };
    send({ id:m.id, result:{} });
    send({ method:'turn/started', params:{ threadId, turn:{ id:turnId, status:'inProgress' } } });
    send({ method:'item/started', params:{ threadId, turnId, item } });
    fs.writeFileSync(path.join(home, 'compact-started'), 'yes');
    if (state.hold) return;
    send({ method:'item/completed', params:{ threadId, turnId, item } });
    return send({ method:'turn/completed', params:{ threadId, turn:{ id:turnId, status:'completed' } } });
  }
  if (m.method === 'thread/read' || m.method.startsWith('thread/goal/')) {
    const file = path.join(home, 'goal-fixture.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (m.params.threadId !== state.threadId) return send({ id:m.id, error:{ message:'wrong thread' } });
    if (m.method === 'thread/read') return send({ id:m.id, result:{ thread:{id:state.threadId,cwd:state.cwd} } });
    if (m.method !== 'thread/goal/get') {
      if (m.params.origin !== 'user') return send({ id:m.id, error:{ message:'missing user origin' } });
      state.goal = m.method.endsWith('/clear') ? null : {
        status:'active', tokenBudget:null, tokensUsed:123, timeUsedSeconds:5, createdAt:10, updatedAt:11,
        ...state.goal, ...m.params, privateField:'private'
      };
      fs.writeFileSync(file, JSON.stringify(state));
    }
    return send({ id:m.id, result: m.method.endsWith('/clear') ? { cleared:true } : { goal:state.goal } });
  }
  if (m.method === 'skills/list') {
    const cwd = m.params.cwds[0];
    const skills = [];
    const config = path.join(home, 'skills-state.json');
    const states = fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, 'utf8')) : {};
    const scan = (base, scope) => {
      if (!fs.existsSync(base)) return;
      for (const name of fs.readdirSync(base)) {
        const file = path.join(base, name, 'SKILL.md');
        if (!fs.existsSync(file)) continue;
        skills.push({ name, scope, description: '说明', path: file, enabled: states[file] !== false, interface: { displayName: '界面 · ' + name, defaultPrompt: '使用技能' } });
      }
    };
    scan(path.join(home, 'skills'), 'user');
    scan(path.join(home, 'skills', '.system'), 'system');
    scan(path.join(cwd, '.agents', 'skills'), 'repo');
    scan(path.join(home, 'other-project', '.agents', 'skills'), 'repo');
    return send({ id: m.id, result: { data: [{ cwd, skills, errors: [] }] } });
  }
  if (m.method === 'skills/config/write') {
    const config = path.join(home, 'skills-state.json');
    const states = fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, 'utf8')) : {};
    states[m.params.path] = m.params.enabled;
    fs.writeFileSync(config, JSON.stringify(states));
    return send({ id: m.id, result: { effectiveEnabled: m.params.enabled } });
  }
  if (m.method === 'config/batchWrite') {
    fs.writeFileSync(path.join(home, 'batch.json'), JSON.stringify(m.params));
    return send({ id: m.id, result: { status: 'ok' } });
  }
});
`;

beforeAll(async () => {
  cloud = await fakeCloudCli();
  // 用户原有的 Codex 钩子同样要保留，并且不能替用户确认信任
  codexHome = mkdtempSync(join(tmpdir(), 'cfgw-codex-'));
  writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo my-stop' }] }] } }));
  writeFileSync(join(codexHome, 'fake-codex.cjs'), FAKE_CODEX);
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
    codexHome,
    codexBin: join(codexHome, 'fake-codex.cjs'),
    stopSteps: [150, 300, 450, 600, 750, 900],
    taskStopSteps: [100, 200, 300],
    assetsDir: fakeAssets,
  });
  gateway.state.setLimits({ total: 1, perKey: 1, queue: 3 });
  gateway.state.issue(digestOf(secretA), 'A');
  gateway.state.issue(digestOf(secretB), 'B');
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

  it('accepts per-turn windows only from an owned session with a matching runtime and explicit known model', async () => {
    const a = await client(secretA);
    const b = await client(secretB);
    const model = 'gpt-5.6-sol';
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const idB = gateway.state.byDigest(digestOf(secretB))!.id;
    const supported = async () => (await api(secretA, 'GET', '/v1/providers')).body.providers[0].capabilities.contextWindow;
    const send = (id: string, options: Frame, type = 'chat.send', sid = sessionA) => a.ws.send(JSON.stringify({
      type, sessionId: sid, content: 'context window', clientMessageId: id, options, anchorId: 'row-1',
    }));
    const context = { model, modelContextWindow: 400_000, modelAutoCompactTokenLimit: 360_000 };
    const endpoint = '/v1/sessions/' + sessionA + '/scheduled';
    const later = { content: 'afterwards', options: context, scheduledFor: new Date(Date.now() + 3_600_000).toISOString() };
    try {
      await a.next(f => f.kind === 'cf_hello');
      await b.next(f => f.kind === 'cf_hello');
      expect(await supported()).toBe(false);
      const before = aborts.length;
      send('override-unsupported', context, 'cf.sendNow');
      expect((await a.next(f => f.clientMessageId === 'override-unsupported')).code).toBe('CONTEXT_WINDOW_UNAVAILABLE');
      expect(aborts.length).toBe(before);
      expect((await api(secretA, 'POST', endpoint, later)).status).toBe(409);
      send('bad-value', { ...context, modelContextWindow: '400000' });
      expect((await a.next(f => f.clientMessageId === 'bad-value')).code).toBe('INVALID_CONTEXT_WINDOW');
      smartRouterContext = '1';
      expect(await supported()).toBe(false);
      smartRouterContext = 1;
      expect(await supported()).toBe(true);
      send('wrong-owner', context, 'chat.send', sessionB);
      expect((await a.next(f => f.clientMessageId === 'wrong-owner')).code).toBe('SESSION_NOT_OWNED');
      send('bad-model', { ...context, model: 'no-longer-listed' }, 'chat.edit-send');
      expect((await a.next(f => f.clientMessageId === 'bad-model')).code).toBe('CONTEXT_MODEL_UNAVAILABLE');
      expect(a.frames.some(f => f.kind === 'stream_delta')).toBe(false);

      send('custom-window', { ...context, config: { model_provider: 'invalid' }, configOverrides: ['bad'], env: { BAD: 'test' } }, 'chat.edit-send');
      expect((await a.next(f => f.kind === 'stream_delta')).optionsSeen).toEqual(context);
      await a.next(f => f.kind === 'complete');
      expect(gateway.hub.fallbackOptionsFor(idA, sessionA)).toEqual({ ...context, permissionMode: 'acceptEdits' });
      expect(gateway.hub.fallbackOptionsFor(idB, sessionA)).toEqual({ permissionMode: 'acceptEdits' });

      b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'other key', options: { model } }));
      expect((await b.next(f => f.kind === 'stream_delta')).optionsSeen).toEqual({ model });
      await b.next(f => f.kind === 'complete');
      const created = await api(secretA, 'POST', endpoint, later);
      expect(created.status).toBe(201);
      const item = created.body.scheduled;
      expect(scheduled.find(x => x.id === item.id)?.options).toEqual({ ...context, permissionMode: 'acceptEdits' });
      expect((await api(secretA, 'DELETE', endpoint + '/' + item.id)).status).toBe(200);

      smartRouterContext = undefined;
      send('downgraded', context);
      expect((await a.next(f => f.clientMessageId === 'downgraded')).code).toBe('CONTEXT_WINDOW_UNAVAILABLE');
      send('reverted', { model });
      expect((await a.next(f => f.kind === 'stream_delta' && f.typeSeen === 'chat.send')).optionsSeen).toEqual({ model });
      await a.next(f => f.kind === 'complete');
    } finally {
      smartRouterContext = undefined;
      a.ws.close();
      b.ws.close();
    }
  });

  it('binds plan questions to the authorized connection and dispatches an explicit one-shot mode', async () => {
    const a = await client(secretA);
    const b = await client(secretB);
    const model = 'gpt-5.6-sol';
    const sid = (await api(secretA,'POST','/v1/sessions',{projectId:projectA})).body.sessionId as string;
    const send = (clientMessageId:string, options:Frame, content = '制定计划') =>
      a.ws.send(JSON.stringify({ type:'chat.send', sessionId:sid, clientMessageId, content, options }));
    const question = { sessionId:sid, kind:'permission_request', requestId:'sr-question-test', toolName:'request_user_input', input:{ questions:[] } };
    const answer = (socket:WebSocket, id:string, allow:unknown, requestId = question.requestId) =>
      socket.send(JSON.stringify({ type:'chat.permission-response', clientMessageId:id, requestId, allow,
        updatedInput:{ answers:{ format:{ answers:['简洁'] } } }, rememberEntry:{ canExecute:true } }));
    const emit = (event:Frame) => { for (const ws of upstreamSockets) ws.send(JSON.stringify(event)); };
    try {
      await a.next(f=>f.kind==='cf_hello');
      await b.next(f=>f.kind==='cf_hello');
      smartRouterTurn = undefined;
      send('old-plan',{model,planMode:true});
      expect((await a.next(f=>f.clientMessageId==='old-plan')).code).toBe('PLAN_UNAVAILABLE');
      smartRouterTurn = 1;
      send('invalid-plan',{model,planMode:'true'});
      expect((await a.next(f=>f.clientMessageId==='invalid-plan')).code).toBe('INVALID_PLAN');
      send('plan-with-goal',{model,planMode:true,goal:{objective:'one'}});
      expect((await a.next(f=>f.clientMessageId==='plan-with-goal')).code).toBe('INVALID_PLAN');
      const scheduled = await api(secretA, 'POST','/v1/sessions/' + sid + '/scheduled', {
        content:'not interactive',scheduledFor:new Date(Date.now()+3600_000).toISOString(),options:{model,planMode:true},
      });
      expect(scheduled.body.error.code).toBe('INVALID_PLAN');
      send('plan-direct',{model,smartRouterPlan:true});
      expect((await a.next(f=>f.kind==='stream_delta')).optionsSeen).not.toHaveProperty('smartRouterPlan');
      await a.next(f=>f.kind==='complete');
      send('plan-live',{model,planMode:true,permissionMode:'acceptEdits'},'hold');
      const opts = (await a.next(f=>f.kind==='stream_delta' && (f.optionsSeen as Frame)?.smartRouterPlan===true)).optionsSeen;
      expect(opts).toMatchObject({model,permissionMode:'acceptEdits',smartRouterServiceTier:'default'});
      expect(opts).not.toHaveProperty('planMode');
      emit(question);
      await a.next(f=>f.requestId===question.requestId);
      answer(b.ws,'wrong-owner',true);
      expect((await b.next(f=>f.clientMessageId==='wrong-owner')).code).toBe('UNKNOWN_REQUEST');
      expect(b.frames.some(f=>f.requestId===question.requestId)).toBe(false);
      answer(a.ws,'invalid-answer','false');
      expect((await a.next(f=>f.clientMessageId==='invalid-answer')).code).toBe('UNKNOWN_REQUEST');
      a.ws.send(JSON.stringify({ type:'chat.permission-response', clientMessageId:'overlong-answer', requestId:question.requestId,
        allow:true, updatedInput:{ answers:{ format:{ answers:['多'.repeat(4_001)] } } } }));
      expect((await a.next(f=>f.clientMessageId==='overlong-answer')).code).toBe('INVALID_ANSWER');
      answer(a.ws,'valid',true);
      answer(a.ws,'duplicate',true);
      expect((await a.next(f=>f.clientMessageId==='duplicate')).code).toBe('UNKNOWN_REQUEST');
      await vi.waitFor(()=>expect(planReplies.length).toBe(1));
      expect(planReplies[0]).toEqual({type:'chat.permission-response',requestId:question.requestId,allow:true,
        updatedInput:{answers:{format:{answers:['简洁']}}}});
      const other = question.requestId + '-2';
      emit({ ...question,requestId:other });
      await a.next(f=>f.requestId===other);
      emit({ sessionId:sid,requestId:other,kind:'permission_cancelled' });
      await a.next(f=>f.requestId===other && f.kind==='permission_cancelled');
      answer(a.ws,'late',true,other);
      expect((await a.next(f=>f.clientMessageId==='late')).code).toBe('UNKNOWN_REQUEST');
      expect(planReplies.length).toBe(1);
    } finally {
      a.ws.send(JSON.stringify({type:'chat.abort',sessionId:sid}));
      smartRouterTurn = undefined;
      await a.next(f=>f.kind==='complete' && f.aborted===true,1000).catch(()=>{});
      a.ws.close();
      b.ws.close();
    }
  });

  it('stops a pending plan on project transfer without leaking its question or stopping an unrelated session', async () => {
    const project = (await api(secretA,'POST','/v1/projects',{name:'移交等待中的问题',serverOnly:true})).body.project;
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const idB = gateway.state.byDigest(digestOf(secretB))!.id;
    const a = await client(secretA);
    const b = await client(secretB);
    const sid = (await api(secretA,'POST','/v1/sessions',{projectId:project.projectId})).body.sessionId as string;
    const ask = { kind:'permission_request', sessionId:sid, requestId:'sr-question-transfer', toolName:'request_user_input' };
    try {
      await a.next(f=>f.kind==='cf_hello');
      await b.next(f=>f.kind==='cf_hello');
      smartRouterTurn=1;
      const send = (content:string) => a.ws.send(JSON.stringify({ type:'chat.send', sessionId:sid,content,
        options:{ planMode:true,model:'gpt-5.6-sol' }, clientMessageId:'plan-move-'+content }));
      send('seed');
      await a.next(f=>f.kind==='complete' && f.sessionId===sid);
      send('hold');
      await a.next(f=>f.kind==='stream_delta' && f.sessionId===sid && f.contentSeen==='hold');
      for (const s of upstreamSockets) s.send(JSON.stringify(ask));
      await a.next(f=>f.requestId===ask.requestId);
      gateway.admission.markRunning('sibling-task',idA,'/other/project');
      stubborn.add(sid);
      gateway.manage({op:'keys.unassignProject',id:idA,path:project.path});
      gateway.manage({op:'keys.assignProject',id:idB,path:project.path});
      await vi.waitFor(()=>expect(aborts).toContain(sid));
      expect(aborts).not.toContain('sibling-task');
      expect(gateway.admission.ownerOf(sid)).toBe(idA);
      expect(gateway.hub.turns.running(sid)).toBe(false);
      for (const s of upstreamSockets) s.send(JSON.stringify(ask));
      for (const socket of [a,b]) {
        socket.ws.send(JSON.stringify({ type:'chat.permission-response',requestId:ask.requestId, allow:false }));
        await socket.next(f=>f.code==='UNKNOWN_REQUEST');
        expect(planReplies.some(f=>f.requestId===ask.requestId)).toBe(false);
      }
      expect(b.frames.some(f=>f.requestId===ask.requestId)).toBe(false);
    } finally {
      gateway.admission.release('sibling-task');
      stubborn.delete(sid);
      await gateway.hub.dispatchViaGateway({type:'chat.abort',sessionId:sid});
      await vi.waitFor(()=>expect(gateway.admission.isActive(sid)).toBe(false));
      smartRouterTurn=undefined;
      a.ws.close();
      b.ws.close();
    }
  });

  it('delivers native steers to a specific run and never inherits paid options on automatic follow-ups', async () => {
    const a = await client(secretA);
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const model = 'gpt-5.6-sol';
    const available = gateway.tiers.priority;
    const sid = (await api(secretA,'POST','/v1/sessions',{projectId:projectA})).body.sessionId;
    const send = (clientMessageId:string, content:string, options?:Frame, type = 'chat.send') =>
      a.ws.send(JSON.stringify({type, sessionId:sid, clientMessageId, content, options}));
    const supplement = (id:string, text:string) => send(id,text,undefined,'cf.interject');
    try {
      await a.next(f => f.kind === 'cf_hello');
      smartRouterTurn = '1';
      expect((await api(secretA,'GET','/v1/providers')).body.providers[0].capabilities.nativeSteer).toBeUndefined();
      send('fast-old','hold',{model,serviceTier:'priority'});
      expect((await a.next(f=>f.clientMessageId==='fast-old')).code).toBe('TIER_UNAVAILABLE');
      smartRouterTurn = 1;
      gateway.tiers.priority = async () => new Set([model]);
      expect((await api(secretA,'GET','/v1/providers')).body.providers[0].capabilities.nativeSteer).toBe(true);
      const models = (await api(secretA,'GET','/v1/models')).body.models;
      expect(models.OPTIONS.map((row:Frame)=>row.fast)).toEqual([true,undefined]);
      send('fast-invalid','hold',{model,serviceTier:'other'});
      expect((await a.next(f=>f.clientMessageId==='fast-invalid')).code).toBe('INVALID_TIER');
      send('fast-missing','hold',{model:'custom/team',serviceTier:'priority'});
      expect((await a.next(f=>f.clientMessageId==='fast-missing')).code).toBe('TIER_UNAVAILABLE');
      // Initialize the project's working-folder hint once, then hold a real WS run.
      send('native-init','initialize',{model,smartRouterRun:'client-token',smartRouterServiceTier:'priority'});
      const initial = (await a.next(f => f.kind==='stream_delta')).optionsSeen as Frame;
      expect(initial.smartRouterRun).toMatch(/^[a-f0-9]{48}$/);
      expect(initial.smartRouterServiceTier).toBe('default');
      await a.next(f => f.kind==='complete');
      send('native-active','hold',{model,serviceTier:'priority',permissionMode:'bypassPermissions'});
      const runningTurn = (await a.next(f => f.kind==='stream_delta' && (f.optionsSeen as Frame)?.smartRouterServiceTier==='priority')).optionsSeen as Frame;
      expect(runningTurn.smartRouterRun).not.toBe(initial.smartRouterRun);
      expect(gateway.hub.fallbackOptionsFor(idA,sid)).toEqual({model,permissionMode:'acceptEdits'});
      send('second-start','hold',{model});
      expect((await a.next(f=>f.clientMessageId==='second-start')).code).toBe('RUN_IN_PROGRESS');
      const scheduled = await api(secretA,'POST','/v1/sessions/' + sid + '/scheduled',{
        content:'cannot bill later', scheduledFor:new Date(Date.now()+3600_000).toISOString(),options:{model,serviceTier:'priority'},
      });
      expect(scheduled.body.error.code).toBe('INVALID_TIER');
      supplement('native-too-long','a'.repeat(20_001));
      expect((await a.next(f=>f.clientMessageId==='native-too-long')).code).toBe('INVALID_INTERJECTION');
      const long = '长'.repeat(9000);
      supplement('native-long',long);
      supplement('native-long',long);
      supplement('native-next','下一条');
      await a.next(f=>f.kind==='cf_interject_delivered' && (f.clientMessageIds as string[]).includes('native-next'));
      expect(nativeRequests).toEqual([
        {run:runningTurn.smartRouterRun,text:long,clientMessageId:'native-long'},
        {run:runningTurn.smartRouterRun,text:'下一条',clientMessageId:'native-next'},
      ]);
      const history = (await api(secretA,'GET','/v1/sessions/' + sid + '/interjections')).body.interjections;
      expect(history.map((item:Frame)=>item.native)).toEqual([true,true]);
      expect((await api(secretB,'GET','/v1/sessions/' + sid + '/interjections')).status).toBe(404);
      supplement('lost-ack','lost');
      await a.next(f=>f.kind==='cf_interject_unconfirmed' && f.clientMessageId==='lost-ack');
      supplement('active-on-stop','wait');
      await a.next(f=>f.kind==='cf_interject_queued' && f.clientMessageId==='active-on-stop');
      a.ws.send(JSON.stringify({type:'chat.abort',sessionId:sid}));
      await a.next(f=>f.kind==='complete' && f.aborted===true);
      await a.next(f=>f.kind==='cf_interject_unconfirmed' && f.clientMessageId==='active-on-stop');
      expect(a.frames.some(f=>f.kind==='cf_interject_fallback')).toBe(false);
      expect(nativeRequests.filter(row=>row.text==='lost')).toHaveLength(1);
      supplement('native-late-a','甲');
      supplement('native-late-b','乙');
      const late = await a.next(f=>f.kind==='cf_interject_fallback');
      expect(late.clientMessageIds).toEqual(['native-late-a','native-late-b']);
      expect(late.content).toBe('甲\n\n乙');
      expect(late.options).toEqual({model,permissionMode:'acceptEdits'});
    } finally {
      smartRouterTurn = undefined;
      gateway.tiers.priority = available;
      await api(secretA,'GET','/v1/providers');
      running.delete(sid);
      gateway.hub.observe({kind:'complete',sessionId:sid,aborted:true});
      a.ws.close();
    }
  });

  it('uses live native context without exposing the cumulative CloudCLI fallback', async () => {
    const a = await client(secretA);
    try {
      await a.next(f => f.kind === 'cf_hello');
      const home = join(codexHome, 'sessions');
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'rollout-2026-prov-' + sessionA + '.jsonl'), JSON.stringify({
        type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 121_600, last_token_usage: { total_tokens: 10_000 } } },
      }) + '\n');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'context-live' }));
      expect((await a.next(f => f.text === 'token_budget')).tokenBudget).toEqual({ used: 10_000, total: 121_600 });
      await a.next(f => f.kind === 'complete');
    } finally { a.ws.close(); }
  });

  it('scopes native goals to the mapped project and never accepts an external thread id', async () => {
    const endpoint = '/v1/sessions/' + sessionA + '/goal';
    const file = join(codexHome, 'goal-fixture.json');
    const fixture = { threadId: 'prov-' + sessionA, cwd: gateway.ownership.knownPath(sessionA), goal: null };
    const body = { objective: '完成回归测试', tokenBudget: 4_000 };
    const a = await client(secretA);
    const start = (id: string, goal: Frame, type = 'chat.send') => a.ws.send(JSON.stringify({
      type, clientMessageId: id, content: 'begin', sessionId: sessionA, options: { goal, permissionMode: 'acceptEdits' },
    }));
    try {
      await a.next(f => f.kind === 'cf_hello');
      start('no-goals', body);
      expect((await a.next(f => f.clientMessageId === 'no-goals')).code).toBe('GOALS_UNAVAILABLE');
      smartRouterGoals = 1;
      expect((await api(secretA, 'GET', '/v1/providers')).body.providers[0].capabilities.goals).toBe(true);
      expect((await api(secretB, 'GET', endpoint)).status).toBe(404);
      expect((await api(secretB, 'DELETE', endpoint)).status).toBe(404);
      noNativeThread.add(sessionA);
      expect((await api(secretA, 'GET', endpoint)).body).toEqual({ goal: null });
      expect((await api(secretA, 'PUT', endpoint, body)).status).toBe(409);
      start('foreign-goal', { ...body, threadId: 'other' });
      expect((await a.next(f => f.clientMessageId === 'foreign-goal')).code).toBe('INVALID_GOAL');
      start('goal-edit', body, 'chat.edit-send');
      expect((await a.next(f => f.clientMessageId === 'goal-edit')).code).toBe('INVALID_GOAL');
      start('goal-first', body);
      expect((await a.next(f => f.kind === 'stream_delta')).optionsSeen).toEqual({ goal: body, permissionMode: 'acceptEdits' });
      await a.next(f => f.kind === 'complete');
      const keyId = gateway.state.byDigest(digestOf(secretA))!.id;
      expect(gateway.hub.fallbackOptionsFor(keyId, sessionA)).toEqual({ permissionMode: 'acceptEdits' });
      noNativeThread.delete(sessionA);
      expect((await api(secretA, 'POST', '/v1/sessions/' + sessionA + '/scheduled', {
        content: 'x', scheduledFor: new Date(Date.now() + 3600000).toISOString(), options: { goal: body },
      })).status).toBe(400);

      for (const invalid of [{}, { threadId: 'other' }, { status: 'complete' }, { objective: ' ' },
        { objective: '字'.repeat(4_001) }, { tokenBudget: -1 }, { tokenBudget: '1234' }]) {
        expect((await api(secretA, 'PUT', endpoint, invalid)).status).toBe(400);
      }
      writeFileSync(file, JSON.stringify({ ...fixture, cwd: gateway.ownership.knownPath(sessionB) }));
      expect((await api(secretA, 'GET', endpoint)).status).toBe(404);
      writeFileSync(file, JSON.stringify(fixture));
      expect((await api(secretA, 'GET', endpoint)).body).toEqual({ goal: null });
      const created = await api(secretA, 'PUT', endpoint, body);
      expect(created.body).toEqual({ goal: { ...body, tokensUsed: 123, timeUsedSeconds: 5, status: 'active', createdAt: 10, updatedAt: 11 } });
      expect((await api(secretA, 'PUT', endpoint, { status: 'paused' })).body.goal.status).toBe('paused');
      expect((await api(secretA, 'GET', endpoint)).body.goal.status).toBe('paused');
      expect((await api(secretA, 'PUT', endpoint, { status: 'active', tokenBudget: null })).body.goal.tokenBudget).toBeNull();

      gateway.admission.admit({ sessionId: sessionA, keyId, enqueuedAt: Date.now(), dispatch: () => {} });
      try {
        expect((await api(secretA, 'DELETE', endpoint)).status).toBe(409);
        expect((await api(secretA, 'GET', endpoint)).body.goal.status).toBe('active');
      } finally { gateway.admission.release(sessionA); }
      expect((await api(secretA, 'DELETE', endpoint)).body).toEqual({ goal: null });
      expect((await api(secretA, 'GET', endpoint)).body).toEqual({ goal: null });
    } finally {
      noNativeThread.delete(sessionA);
      smartRouterGoals = undefined;
      a.ws.close();
    }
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

  it('tells the manager which key is running, queued, or only has background work', async () => {
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const idB = gateway.state.byDigest(digestOf(secretB))!.id;
    const perKey = () => (gateway.manage({ op: 'status' }) as { perKey: Record<string, { active: number; queued: number; background: number }> }).perKey;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'rt1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'rt2' }));
    await b.next((f) => f.kind === 'cf_queued');
    expect(perKey()[idA]).toEqual({ active: 1, queued: 0, background: 0 });
    expect(perKey()[idB]).toEqual({ active: 0, queued: 1, background: 0 });
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    await b.next((f) => f.kind === 'complete' && f.sessionId === sessionB);
    // 这一轮结束、只剩后台任务：算作这把 Key 的后台任务
    backgroundOnly.add(sessionB);
    await gateway.reconcileNow();
    expect(perKey()[idB]).toEqual({ active: 0, queued: 0, background: 1 });
    expect(perKey()[idA]).toBeUndefined();
    backgroundOnly.delete(sessionB);
    await gateway.reconcileNow();
    expect(perKey()[idB]).toBeUndefined();
    a.ws.close();
    b.ws.close();
  });

  it('resets a key\'s used amount: only usage after the reset counts, for the manager and the key itself', async () => {
    const key = gateway.state.byDigest(digestOf(secretA))!;
    const rec = (id: string, ts: number) => ({ id, ts, model: 'gpt-5.6-sol', provider: 'codex' as const, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
    const original = gateway.codexUsage.records.bind(gateway.codexUsage);
    const now = Date.now();
    // 用量记录按项目读取：A 的项目里有一条一小时前、一条刚刚的
    gateway.codexUsage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('old', now - 3_600_000), rec('new', now)] : []);
    try {
      const summary = () => gateway.manage({ op: 'usage.summary', days: 1 }) as { keys: Array<{ id: string; usageResetAt: number | null; totals: { requests: number } }>; totals: { requests: number } };
      const mine = () => summary().keys.find((k) => k.id === key.id)!;
      expect(mine().totals.requests).toBe(2);
      expect(mine().usageResetAt).toBeNull();
      const reset = gateway.manage({ op: 'keys.resetUsage', id: key.id }) as { usageResetAt: number; digest?: string };
      expect(reset.usageResetAt).toBeGreaterThanOrEqual(now);
      expect(reset.digest).toBeUndefined();
      // 归零之后的新记录才算
      gateway.codexUsage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('old', now - 3_600_000), rec('new', now), rec('after', reset.usageResetAt + 1)] : []);
      expect(mine().totals.requests).toBe(1);
      expect(mine().usageResetAt).toBe(reset.usageResetAt);
      expect(summary().totals.requests).toBe(1);
      // 客户端里这把 Key 看到的用量也从零算起
      const own = (await api(secretA, 'GET', '/v1/usage?days=1')).body as { totals: { requests: number } };
      expect(own.totals.requests).toBe(1);
      expect((gateway.manage({ op: 'keys.list' }) as Array<{ id: string; usageResetAt?: number }>).find((k) => k.id === key.id)!.usageResetAt).toBe(reset.usageResetAt);
    } finally {
      gateway.codexUsage.records = original;
    }
  });

  it('gives the manager a per-day breakdown for each key', () => {
    // 用 B：A 的用量在上一个用例里归零过，更早的记录不再计入
    const key = gateway.state.byDigest(digestOf(secretB))!;
    const rec = (id: string, ts: number) => ({ id, ts, model: 'gpt-5.6-sol', provider: 'codex' as const, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
    const original = gateway.codexUsage.records.bind(gateway.codexUsage);
    const now = Date.now();
    const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
    gateway.codexUsage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('today', now), rec('earlier', now - 2 * 86_400_000)] : []);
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
      gateway.codexUsage.records = original;
    }
  });

  it('reports Codex usage for the key and manager without double counting', async () => {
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
      expect(own.totals.requests).toBe(2);
      const summary = gateway.manage({ op: 'usage.summary', days: 7 }) as { keys: Array<{ id: string; codex: { totals: { requests: number } } }>; codex: { totals: { requests: number } } };
      expect(summary.keys.find((k) => k.id === key.id)!.codex.totals.requests).toBe(2);
      expect(summary.keys.filter((k) => k.id !== key.id).every((k) => k.codex.totals.requests === 0)).toBe(true);
      expect(summary.codex.totals.requests).toBe(2);
    } finally {
      gateway.codexUsage.records = original;
    }
  });

  it('defaults to Codex and lists only the installed Codex models', async () => {
    const codex = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' });
    expect(codex.status).toBe(201);
    expect(createdProviders.get(codex.body.sessionId)).toBe('codex');
    // 没有 provider 的旧客户端也只会创建 Codex 对话
    const plain = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA });
    expect(createdProviders.get(plain.body.sessionId)).toBe('codex');
    expect((await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'cursor' })).status).toBe(400);
    expect((await api(secretA, 'GET', '/v1/models?provider=codex')).body.models.OPTIONS[0].value).toBe('gpt-5.6-sol');
    expect((await api(secretA, 'GET', '/v1/models')).body.models.OPTIONS[0].value).toBe('gpt-5.6-sol');
    expect((await api(secretA, 'GET', '/v1/models?provider=unsupported')).status).toBe(400);
    const providers = (await api(secretA, 'GET', '/v1/providers')).body.providers as Array<{ id: string; ready: boolean; email?: string }>;
    expect(providers.map((p) => [p.id, p.ready])).toEqual([
      ['codex', true],
    ]);
    // 不把服务器上 Codex 登录的账号透露给客户端
    expect(JSON.stringify(providers)).not.toContain('example.com');
  });

  it('keeps custom models, effort levels and server defaults while rejecting incompatible model catalogs', async () => {
    const models = '/v1/models?provider=codex';
    expect((await api(secretA, 'GET', models)).body).toEqual({ provider: 'codex', models: catalogModels });
    expect((await api(secretA, 'GET', models + '&provider=unsupported')).status).toBe(400);
    try {
      catalogProvider = undefined;
      expect((await api(secretA, 'GET', models)).body).toEqual({ provider: 'codex', models: catalogModels });
      catalogProvider = 'unsupported';
      expect((await api(secretA, 'GET', models)).status).toBe(502);
    } finally {
      catalogProvider = 'codex';
    }
  });

  it('lets the manager disable Codex for a key, preserving read-only history', async () => {
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const codexSession = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' })).body.sessionId as string;
    expect((gateway.manage({ op: 'keys.list' }) as Array<{ id: string; providers?: string[] }>).find((k) => k.id === idA)!.providers).toEqual(['codex']);
    expect((await api(secretA, 'GET', '/v1/me')).body.providers).toEqual(['codex']);
    expect(() => gateway.manage({ op: 'keys.update', id: idA, providers: ['cursor'] })).toThrow('仅支持 Codex');

    try {
      expect((gateway.manage({ op: 'keys.update', id: idA, providers: [] }) as { providers: string[] }).providers).toEqual([]);
      const denied = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' });
      expect(denied.status).toBe(403);
      expect(denied.body.error).toEqual({ code: 'PROVIDER_DENIED', message: '这把 Key 没有开通 Codex，请联系管理员' });
      expect((await api(secretA, 'POST', `/v1/sessions/${codexSession}/scheduled`, { content: 'x', scheduledFor: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(403);
      const providers = (await api(secretA, 'GET', '/v1/providers')).body.providers as Array<{ id: string; ready: boolean; reason?: string }>;
      expect(providers.map((p) => [p.id, p.ready, p.reason])).toEqual([
        ['codex', false, '这把 Key 没有开通 Codex，请联系管理员'],
      ]);
      expect((await api(secretA, 'GET', '/v1/skills')).status).toBe(403);
      expect((await api(secretA, 'GET', '/v1/models')).status).toBe(403);
      expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages`)).status).toBe(200);
      const a = await client(secretA);
      await a.next((f) => f.kind === 'cf_hello');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: codexSession, content: 'hi', clientMessageId: 'p1' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED')).clientMessageId).toBe('p1');
      a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: codexSession, content: 'hi', clientMessageId: 'p2' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED' && f.clientMessageId === 'p2')).kind).toBe('protocol_error');
      expect((await api(secretA, 'GET', '/v1/projects')).status).toBe(200);
      expect((await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.error.message).toBe('这把 Key 没有开通 Codex，请联系管理员');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'p4' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED' && f.clientMessageId === 'p4')).error).toBe('这把 Key 没有开通 Codex，请联系管理员');
      // 重新开通后，被拒的那条可以用同一个消息 ID 重发
      gateway.manage({ op: 'keys.update', id: idA, providers: ['codex'] });
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'p4' }));
      await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'p4');
      await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
      a.ws.close();
    } finally {
      gateway.manage({ op: 'keys.update', id: idA, providers: ['codex'] });
    }
  });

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
    expect(first).toContain('LaTeX 公式');
    expect(first).toContain('C:\\Users\\me\\论文');
    expect(first).toContain('ssh -F ');
    // SSH 登录后在用户主目录：说明里要求每条命令先进入项目目录
    expect(first).toMatch(/cd \/d "[^"]+"/);
    await a.next((f) => f.kind === 'complete');
    expect(await sendAndSee('g2')).toBe('task');
    await a.next((f) => f.kind === 'complete');
    await api(secretA, 'PUT', `/v1/projects/${projectA}/folder`, { folder: 'E:\\new' });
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

    // 3) 突然断开且不再回来（关机、断电、进程被杀）：宽限期过后网关停止任务
    a.ws.terminate();
    await until(() => running() === 0, 4_000);
  }, 12_000);

  it('registers the interjection hook idempotently and keeps the user\'s own settings', () => {
    const read = () => JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8'));
    const first = read();
    expect(first.hooks.Stop).toHaveLength(2);
    expect(first.hooks.Stop[0].hooks[0].command).toBe('echo my-stop');
    expect(first.hooks.Stop[1].hooks[0].command).toContain('smartrouter-interject.py');
    expect(first.hooks.PostToolUse).toHaveLength(1);
    gateway.interjections.install();
    expect(read()).toEqual(first);
  });

  it('delivers interjections through the inbox, falls back after the turn, and drops them on stop', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'i0', options: { model: 'gpt-5.6-sol', effort: 'high', permissionMode: 'bypassPermissions' } }));
    expect((await a.next((f) => f.kind === 'stream_delta')).optionsSeen).toEqual({
      model: 'gpt-5.6-sol', effort: 'high', permissionMode: 'bypassPermissions',
    });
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

    // 2) 这一轮在送达前就结束了：收回，仅复用模型与强度，不能沿用全权限
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '还有这个', clientMessageId: 'ij2' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'ij2');
    await until(() => readdirSync(inbox).some((n) => n.endsWith('.json')));
    running.delete(sessionA);
    gateway.hub.observe({ kind: 'complete', sessionId: sessionA });
    const fb = await a.next((f) => f.kind === 'cf_interject_fallback' && (f.clientMessageIds as string[]).includes('ij2'), 4000);
    expect(fb.content).toBe('还有这个');
    expect(fb.options).toEqual({ model: 'gpt-5.6-sol', effort: 'high', permissionMode: 'acceptEdits' });
    expect(readdirSync(inbox).filter((n) => n.endsWith('.json'))).toEqual([]);

    // 3) 已经不在运行：立即改作普通消息
    gateway.admission.release(sessionA);
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '空闲时', clientMessageId: 'ij3' }));
    const idle = await a.next((f) => f.kind === 'cf_interject_fallback' && (f.clientMessageIds as string[]).includes('ij3'));
    expect(idle.content).toBe('空闲时');
    expect(idle.options).toEqual(fb.options);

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
  }, 12_000);

  it('keeps retrying a stop that CloudCLI ignores and reports the outcome', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'stubborn', clientMessageId: 'st1' }));
    await a.next((f) => f.kind === 'stream_delta' && a.frames.some((x) => x.clientMessageId === 'st1'));
    aborts.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    // 停不下来：网关复查后重发停止，最后报告失败（测试环境里找不到 Codex 进程）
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
    const created = (await api(secretA, 'POST', `/v1/sessions/${sessionA}/scheduled`, { content: '明早汇总进度', scheduledFor: when, options: { model: 'gpt-5.6-sol', cwd: '/etc' } })).body.scheduled;
    expect(created).toMatchObject({ sessionId: sessionA, content: '明早汇总进度', status: 'pending' });
    // 发给 CloudCLI 的内容带本机说明，选项里的 cwd 被去掉；客户端看到的是原文
    const raw = scheduled.find((x) => x.id === created.id)!;
    expect(raw.content.startsWith('明早汇总进度\n\n本机是 ')).toBe(true);
    expect(raw.options).toEqual({ model: 'gpt-5.6-sol', permissionMode: 'acceptEdits' });
    expect((await api(secretA, 'GET', '/v1/scheduled')).body.scheduled.map((x: any) => x.content)).toEqual(['明早汇总进度']);
    expect((await api(secretB, 'GET', '/v1/scheduled')).body.scheduled).toEqual([]);
    expect((await api(secretB, 'DELETE', `/v1/sessions/${sessionA}/scheduled/${created.id}`)).status).toBe(404);
    expect((await api(secretA, 'POST', `/v1/sessions/${sessionA}/scheduled`, { content: 'x', scheduledFor: '2000-01-01T00:00:00Z' })).status).toBe(400);
    expect((await api(secretA, 'DELETE', `/v1/sessions/${sessionA}/scheduled/${created.id}`)).body.cancelled).toBe(true);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/scheduled`)).body.scheduled).toEqual([]);
  });

  it('forces workspace write on delayed dispatch and flags existing full-access schedules without touching them', async () => {
    const endpoint = '/v1/sessions/' + sessionA + '/scheduled';
    const scheduledFor = new Date(Date.now() + 3_600_000).toISOString();
    const options = { model: 'future-model', effort: 'medium', permissionMode: 'bypassPermissions', networkAccessEnabled: true, cwd: '/other' };
    const result = await api(secretA, 'POST', endpoint, { content: '检查报告', scheduledFor, options });
    expect(result.status).toBe(201);
    const item = result.body.scheduled;
    const existing = scheduled.find((x) => x.id === item.id)!;
    try {
      expect(existing.options).toEqual({ model: 'future-model', effort: 'medium', permissionMode: 'acceptEdits' });
      expect(item).not.toHaveProperty('fullAccess');
      // Simulate a pre-upgrade task that CloudCLI has already accepted.
      existing.options = options;
      for (const url of [endpoint, '/v1/scheduled']) {
        const old = (await api(secretA, 'GET', url)).body.scheduled.find((x: Frame) => x.id === item.id);
        expect(old).toMatchObject({ fullAccess: true, content: '检查报告' });
        expect(old).not.toHaveProperty('options');
      }
      expect(existing.options).toBe(options);
      expect((await api(secretB, 'GET', '/v1/scheduled')).body.scheduled).toEqual([]);
      expect((await api(secretB, 'GET', endpoint)).status).toBe(404);
    } finally {
      await api(secretA, 'DELETE', endpoint + '/' + item.id);
    }
  });

  it('lets a phone chat without a local folder, reminds Codex about disk space, and keeps tasks running when the phone drops', async () => {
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

  it('pushes the cached server quota to clients when they connect and whenever it is read', async () => {
    const view = { state: 'available', primaryUsed: 30, secondaryUsed: 40, at: Date.now() };
    (gateway.quota as unknown as { cache: unknown }).cache = view;
    const a = await client(secretA);
    expect((await a.next((f) => f.kind === 'cf_quota')).quota).toEqual(view);
    const b = await client(secretB, true);
    await b.next((f) => f.kind === 'cf_quota');
    // 一次查询的结果推给所有在线客户端（不分 Key）
    a.frames.length = 0;
    b.frames.length = 0;
    gateway.hub.broadcast({ kind: 'cf_quota', quota: { ...view, primaryUsed: 31 } });
    expect(((await a.next((f) => f.kind === 'cf_quota')).quota as { primaryUsed: number }).primaryUsed).toBe(31);
    expect(((await b.next((f) => f.kind === 'cf_quota')).quota as { primaryUsed: number }).primaryUsed).toBe(31);
    expect(gateway.hub.anyOnline()).toBe(true);
    a.ws.close();
    b.ws.close();
  });

  it('hides shared subscription data from keys without Codex access on HTTP and both WebSocket quota paths', async () => {
    const secret = 'W'.repeat(43);
    const { id } = gateway.manage({ op: 'keys.issue', digest: digestOf(secret), note: 'disabled' }) as { id: string };
    gateway.manage({ op: 'keys.update', id, providers: [] });
    const visitor = await client(secret, true);
    try {
      await visitor.next((f) => f.kind === 'cf_hello');
      expect((await api(secret, 'GET', '/v1/quota')).status).toBe(403);
      expect((await api(secret, 'POST', '/v1/codex/quota/refresh')).status).toBe(403);
      gateway.hub.broadcast({ kind: 'cf_quota', quota: { state: 'available', primaryUsed: 42 } });
      gateway.hub.notifyAll(id, { kind: 'test_quota_barrier' });
      await visitor.next((f) => f.kind === 'test_quota_barrier');
      expect(visitor.frames.some((f) => f.kind === 'cf_quota')).toBe(false);
    } finally {
      visitor.ws.close();
      gateway.manage({ op: 'keys.update', id, revoked: true });
      gateway.manage({ op: 'keys.delete', id });
    }
  });

  it('only queries Codex on manual quota refresh and shares the cached reply', async () => {
    const probe = gateway.quota as unknown as { opts: { codex: () => Promise<unknown> }; checkedAt: number };
    let runs = 0;
    const original = probe.opts.codex;
    probe.opts.codex = async () => (runs++, { state: 'available', primaryUsed: 12, secondaryUsed: 34, at: Date.now() });
    // 客户端（包括旧客户端带 refresh=1）只读缓存
    const before = (await api(secretA, 'GET', '/v1/quota?refresh=1')).body as { primaryUsed?: number };
    expect(runs).toBe(0);
    expect(gateway.manage({ op: 'status' })).toHaveProperty('quota');
    // 管理端：不带 refresh 也只读缓存；带 refresh 才查询
    expect(await gateway.manageAsync({ op: 'quota' })).toEqual(gateway.quota.peek() ?? null);
    expect(runs).toBe(0);
    probe.checkedAt = 0;
    expect(await gateway.manageAsync({ op: 'codex.quota', refresh: true })).toMatchObject({ primaryUsed: 12 });
    expect(await gateway.manageAsync({ op: 'quota', refresh: true })).toMatchObject({ codex: { primaryUsed: 12 } });
    expect(runs).toBe(1);
    expect(((await api(secretA, 'GET', '/v1/quota')).body as { primaryUsed: number }).primaryUsed).toBe(12);
    expect(before.primaryUsed).not.toBe(12);
    // 客户端手动点"查询额度"：查一次并推给所有在线客户端（20 秒内重复点不再查）
    const a = await client(secretA);
    const b = await client(secretB);
    await a.next((f) => f.kind === 'cf_hello');
    await b.next((f) => f.kind === 'cf_hello');
    a.frames.length = 0;
    b.frames.length = 0;
    probe.checkedAt = 0;
    probe.opts.codex = async () => (runs++, original());
    const refreshed = (await api(secretA, 'POST', '/v1/codex/quota/refresh')).body as { primaryUsed: number; codex?: unknown };
    expect(refreshed.primaryUsed).toBe(25);
    // Codex 的额度在同一次刷新里经 app-server 读出（按 limitId=codex 的那一组）
    expect(refreshed.codex).toMatchObject({ state: 'available', primaryUsed: 25, primaryWindowMins: 300, primaryResetsAt: 1900000000_000, secondaryUsed: 40, secondaryWindowMins: 10080, plan: 'plus' });
    expect(runs).toBe(2);
    expect(((await b.next((f) => f.kind === 'cf_quota' && (f.quota as { primaryUsed?: number }).primaryUsed === 25)).quota as { primaryUsed: number }).primaryUsed).toBe(25);
    await a.next((f) => f.kind === 'cf_quota' && (f.quota as { primaryUsed?: number }).primaryUsed === 25);
    await api(secretB, 'POST', '/v1/quota/refresh');
    expect(runs).toBe(2);
    expect(gateway.manage({ op: 'status' })).toMatchObject({ quota: { primaryUsed: 25 } });
    a.ws.close();
    b.ws.close();
    probe.opts.codex = original;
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

  it('allows one computer per key (the newest wins) while phones are unlimited', async () => {
    const first = await client(secretA);
    await first.next((f) => f.kind === 'cf_hello');
    const kicked = new Promise<number>((r) => first.ws.once('close', (code) => r(code)));
    const second = await client(secretA);
    await second.next((f) => f.kind === 'cf_hello');
    expect(await kicked).toBe(4002);
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    await new Promise((r) => setTimeout(r, 200));
    expect(second.ws.readyState).toBe(WebSocket.OPEN);
    expect(phone.ws.readyState).toBe(WebSocket.OPEN);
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
    // 电脑在线：手机发的消息同样附上本机说明，Codex 会通过 SSH 操作电脑上的项目文件夹
    const online = await seen('remote1');
    expect(online).toContain('本机是 MY-PC');
    expect(online).toContain('ssh -F ');
    // 电脑下线：告诉 Codex 这次操作不了电脑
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
    // 后台任务结束且 Codex 没有再开一轮：会话彻底空闲后改作下一条消息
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
    a.ws.send(JSON.stringify({ type: 'cf.sendNow', sessionId: sessionA, content: '换个方向', clientMessageId: 'sn1', options: { model: 'gpt-5.6-sol' } }));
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
    // 复查后重发，最后交给停止兜底（测试环境里找不到 Codex 进程，最终报告失败）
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

  it('replaces Codex history images with paths so a reload does not download them again', async () => {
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
    expect(other!.path).toMatch(/^cf-history\/[0-9a-f]{64}\.jpg$/);
    // 不认得的格式照旧
    expect(svg).toEqual({ data: 'data:image/svg+xml;base64,PHN2Zy8+' });
    const get = (p: string) => fetch(base + '/v1/assets/image?path=' + encodeURIComponent(p), { headers: { authorization: 'Bearer ' + secretA } });
    const res = await get(other!.path!);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { dataUrl: string }).dataUrl).toBe('data:image/jpeg;base64,' + Buffer.from('other-jpg').toString('base64'));
    expect((await api(secretB, 'GET', '/v1/assets/image?path=' + encodeURIComponent(other!.path!))).status).toBe(404);
    expect((await get('cf-history/../cert.pem')).status).toBe(404);
    expect((await get('cf-history/' + '0'.repeat(64) + '.png')).status).toBe(404);
    // 上传的文件清理掉之后，同一张图改由网关存一份
    unlinkSync(png);
    const again = (await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages?limit=9`)).body as typeof page;
    expect(again.messages[0]!.images[0]!.path).toMatch(/^cf-history\/[0-9a-f]{64}\.png$/);
    expect(again.messages[0]!.images[0]!.name).toBe('图片');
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

  it('edits using an explicit anchor, filtering command options and unsupported engines', async () => {
    const a = await client(secretA);
    try {
      await a.next((f) => f.kind === 'cf_hello');
      const edit = { type: 'chat.edit-send', sessionId: sessionA, content: '修改后的问题', clientMessageId: 'edit-1' };
      a.ws.send(JSON.stringify({ ...edit, provider: 'unsupported' }));
      await a.next((f) => f.code === 'INVALID_PROVIDER');
      a.ws.send(JSON.stringify(edit));
      await a.next((f) => f.code === 'ANCHOR_REQUIRED');
      a.ws.send(JSON.stringify({ ...edit, anchorId: 'row-1', options: { model: 'gpt-5.6-sol', effort: 'high', permissionMode: 'default', cwd: '/other', sessionId: sessionB, persist: true } }));
      const seen = await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
      expect(seen).toMatchObject({ typeSeen: 'chat.edit-send', anchorSeen: 'row-1' });
      expect(seen.optionsSeen).toEqual({ model: 'gpt-5.6-sol', effort: 'high', permissionMode: 'default' });
      await a.next((f) => f.kind === 'complete');
    } finally {
      a.ws.close();
    }
  });

  it('forks a Codex conversation on the original project and soft-archives and restores it', async () => {
    const url = `/v1/sessions/${sessionA}/fork`;
    expect((await api(secretB, 'POST', url, {})).status).toBe(404);
    expect((await api(secretA, 'POST', url, { upToAnchorId: ' ' })).status).toBe(400);
    const fork = await api(secretA, 'POST', url, { title: '分支', upToAnchorId: 'row-1', projectId: 'elsewhere' });
    expect(fork.status).toBe(201);
    expect(fork.body).toMatchObject({ provider: 'codex', sessionName: '分支', projectPath: sessions.get(sessionA) });
    const sid = fork.body.sessionId as string;
    expect(sid).not.toBe(sessionA);
    expect(forkPayloads.get(sid)).toEqual({ title: '分支', upToAnchorId: 'row-1' });
    const path = `/v1/sessions/${sid}`;
    expect((await api(secretB, 'GET', path)).status).toBe(404);
    expect((await api(secretA, 'DELETE', path + '?force=true')).body.isArchived).toBe(true);
    expect((await api(secretB, 'GET', '/v1/sessions/archived')).body.sessions).toHaveLength(0);
    expect((await api(secretA, 'GET', '/v1/sessions/archived')).body.sessions).toMatchObject([{ sessionId: sid, projectId: projectA, provider: 'codex' }]);
    expect((await api(secretB, 'POST', path + '/restore')).status).toBe(404);
    expect((await api(secretA, 'POST', path + '/restore')).body).toMatchObject({ sessionId: sid, isArchived: false });
    expect((await api(secretA, 'GET', '/v1/sessions/archived')).body.sessions).toHaveLength(0);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages`)).status).toBe(200);
    expect(archivedSessions.has(sessionA)).toBe(false);
  });

  it('can explicitly opt into a VPS-only project and recover it from the archive', async () => {
    expect((await api(secretA, 'POST', '/v1/projects', { name: 'invalid', serverOnly: true, folder: 'D:\\source' })).status).toBe(400);
    const project = (await api(secretA, 'POST', '/v1/projects', { name: '云端', serverOnly: true })).body.project;
    const projectId = project.projectId;
    expect(project).toMatchObject({ localFolder: null, serverOnly: true });
    const created = (await api(secretA, 'POST', '/v1/sessions', { projectId, initialMessage: '只在云端工作' })).body;
    expect(initialMessages.get(created.sessionId)).toBe('只在云端工作');
    const a = await client(secretA);
    try {
      await a.next((f) => f.kind === 'cf_hello');
      a.ws.send(JSON.stringify({ type: 'chat.send', content: '云端', sessionId: created.sessionId, clientMessageId: 'vps-only' }));
      const delta = await a.next((f) => f.kind === 'stream_delta');
      expect(delta.contentSeen).toContain('云端');
      expect(delta.contentSeen).not.toContain('ssh -F');
      await a.next((f) => f.kind === 'complete');
    } finally {
      a.ws.close();
    }
    const due = new Date(Date.now() + 60_000).toISOString();
    const messages = `/v1/sessions/${created.sessionId}/scheduled`;
    const item = await api(secretA, 'POST', messages, { scheduledFor: due, content: '定时发送' });
    expect(item.status).toBe(201);
    expect(item.body.scheduled.content).toBe('定时发送');
    expect((await api(secretA, 'DELETE', messages + '/' + item.body.scheduled.id)).status).toBe(200);
    const path = `/v1/projects/${projectId}`;
    expect((await api(secretA, 'DELETE', path + '?force=true')).status).toBe(200);
    expect(deletedProjects.at(-1)).toBe(projectId);
    expect((await api(secretA, 'GET', '/v1/projects/archived')).body.projects).toMatchObject([{ projectId, serverOnly: true }]);
    expect((await api(secretB, 'GET', '/v1/projects/archived')).body.projects).toEqual([]);
    expect((await api(secretB, 'POST', path + '/restore')).status).toBe(404);
    expect((await api(secretA, 'POST', path + '/restore')).body.ok).toBe(true);
    expect((await api(secretA, 'GET', path + '/sessions')).body.sessions).toMatchObject([{ id: created.sessionId, provider: 'codex' }]);
    expect((await api(secretA, 'PUT', path + '/folder', { folder: 'D:\\source' })).body.project.serverOnly).toBe(false);
  });

  it('filters mixed historical sessions before paging and refuses their direct IDs', async () => {
    const project = (await api(secretA, 'POST', '/v1/projects', { name: '历史项目', serverOnly: true })).body.project;
    const expected = [];
    for (let i = 0; i < 229; i++) {
      const id = 'history-' + i;
      sessions.set(id, project.path);
      if (i % 3 === 0) {
        createdProviders.set(id, 'codex');
        expected.push(id);
      } else if (i % 3 === 1) createdProviders.set(id, 'unsupported');
    }
    const list = (await api(secretA, 'GET', '/v1/projects')).body.projects.find((p: Frame) => p.projectId === project.projectId);
    expect(list.sessions.map((s: Frame) => s.id)).toEqual(expected.slice(0, 20));
    expect(list.sessionMeta).toEqual({ total: expected.length, hasMore: true });
    const page = (await api(secretA, 'GET', `/v1/projects/${project.projectId}/sessions?offset=20&limit=100`)).body;
    expect(page.sessions.map((s: Frame) => s.id)).toEqual(expected.slice(20));
    expect(page.hasMore).toBe(false);
    for (const id of ['history-1', 'history-2']) {
      expect((await api(secretA, 'GET', `/v1/sessions/${id}/messages`)).status).toBe(404);
      expect((await api(secretA, 'POST', `/v1/sessions/${id}/fork`)).status).toBe(404);
      expect((await api(secretA, 'DELETE', `/v1/sessions/${id}`)).status).toBe(404);
      expect(sessions.get(id)).toBe(project.path);
    }
    expect((await api(secretA, 'GET', '/v1/sessions/history-0/messages')).status).toBe(200);
  });
  it('uses the app-server protocol and scopes skill IDs, reads, updates and creation to the key and project', async () => {
    const project = (await api(secretA, 'POST', '/v1/projects', { name: '技能项目', serverOnly: true })).body.project;
    const global = join(codexHome, 'skills', 'global-reports');
    const sys = join(codexHome, 'skills', '.system', 'system-reports');
    const foreign = join(codexHome, 'other-project', '.agents', 'skills', 'private');
    const linked = join(project.path, '.agents', 'skills', 'linked');
    for (const directory of [global, sys, foreign, linked]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(global, 'SKILL.md'), 'GLOBAL');
    writeFileSync(join(sys, 'SKILL.md'), 'SYSTEM');
    writeFileSync(join(foreign, 'SKILL.md'), 'PRIVATE');
    linkSync(join(foreign, 'SKILL.md'), join(linked, 'SKILL.md'));
    const route = (id?: string) => '/v1/skills' + (id ? '/' + id : '') + '?projectId=' + project.projectId;
    const list = (await api(secretA, 'GET', route())).body.skills;
    expect(list).toMatchObject([
      { name: 'global-reports', scope: 'user', enabled: true, canToggle: false, displayName: '界面 · global-reports' },
      { name: 'system-reports', scope: 'system', enabled: true, canToggle: false },
    ]);
    expect(JSON.stringify(list)).not.toContain(codexHome);
    const id = list[0].id;
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect((await api(secretB, 'GET', route())).status).toBe(404);
    expect((await api(secretB, 'GET', route(id))).status).toBe(404);
    expect((await api(secretA, 'GET', route(id))).body.content).toBe('GLOBAL');
    expect((await api(secretA, 'PUT', route(id), { enabled: false })).status).toBe(403);
    const userSkill = (await api(secretA, 'GET', '/v1/skills')).body.skills[0];
    expect(userSkill.id).not.toBe(id);
    expect((await api(secretB, 'GET', '/v1/skills/' + userSkill.id)).status).toBe(404);
    const spec = { name: 'report-tool', description: '含标点 “案例” : #1', instructions: '整理汇总并输出 Markdown。' };
    expect((await api(secretB, 'POST', route(), spec)).status).toBe(404);
    expect((await api(secretA, 'GET', route(id) + '&projectId=' + projectA)).status).toBe(400);
    expect((await api(secretA, 'POST', route(), { ...spec, projectId: projectA })).status).toBe(400);
    expect((await api(secretA, 'POST', route(), { ...spec, scope: 'user' })).status).toBe(400);
    expect((await api(secretA, 'POST', '/v1/skills', spec)).status).toBe(400);
    expect((await api(secretA, 'POST', route(), { ...spec, name: '../escape' })).status).toBe(400);
    const created = await api(secretA, 'POST', route(), spec);
    expect(created.status).toBe(201);
    expect(created.body.skill).toMatchObject({ name: spec.name, scope: 'repo', enabled: true, canToggle: true });
    const skillUrl = route(created.body.skill.id);
    expect((await api(secretA, 'PUT', skillUrl, { enabled: false, path: join(global, 'SKILL.md') })).body.skill.enabled).toBe(false);
    expect((await api(secretA, 'PUT', skillUrl, { enabled: 'false' })).status).toBe(400);
    const response = await api(secretA, 'GET', skillUrl);
    expect(response.body.skill.enabled).toBe(false);
    expect(response.body.content).toContain('description: ' + JSON.stringify(spec.description));
    expect(response.body.content).toContain(spec.instructions);
    expect((await api(secretA, 'POST', route(), { ...spec, instructions: '不能覆盖' })).status).toBe(409);
    expect(readFileSync(join(project.path, '.agents', 'skills', spec.name, 'SKILL.md'), 'utf8')).toBe(response.body.content);
    expect((await api(secretA, 'GET', route(id))).body.skill.enabled).toBe(true);
  }, 60_000);
  it('revokes cached conversation access on project transfer and never reuses the former key’s permissions', async () => {
    const project = (await api(secretA, 'POST', '/v1/projects', { name: '移交', serverOnly: true })).body.project;
    const sid = (await api(secretA, 'POST', '/v1/sessions', { projectId: project.projectId })).body.sessionId;
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const idB = gateway.state.byDigest(digestOf(secretB))!.id;
    const a = await client(secretA);
    const b = await client(secretB);
    try {
      await Promise.all([a.next((f) => f.kind === 'cf_hello'), b.next((f) => f.kind === 'cf_hello')]);
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: '初始消息', clientMessageId: 'before-transfer', options: { model: 'custom-model', permissionMode: 'bypassPermissions' } }));
      await a.next((f) => f.kind === 'complete' && f.sessionId === sid);
      expect(gateway.hub.fallbackOptionsFor(idA, sid)).toEqual({ model: 'custom-model', permissionMode: 'acceptEdits' });
      gateway.manage({ op: 'keys.unassignProject', id: idA, path: project.path });
      gateway.manage({ op: 'keys.assignProject', id: idB, path: project.path });
      expect(gateway.hub.fallbackOptionsFor(idB, sid)).toEqual({ permissionMode: 'acceptEdits' });
      expect((await api(secretA, 'GET', `/v1/sessions/${sid}/messages`)).status).toBe(404);
      expect((await api(secretB, 'GET', `/v1/sessions/${sid}/messages`)).status).toBe(200);
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: '旧 Key', clientMessageId: 'after-transfer' }));
      await a.next((f) => f.code === 'SESSION_NOT_OWNED');
      a.frames.length = 0;
      b.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sid, content: '新 Key', clientMessageId: 'transfer-interject' }));
      expect((await b.next((f) => f.kind === 'cf_interject_fallback')).options).toEqual({ permissionMode: 'acceptEdits' });
      b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: '无绑定', clientMessageId: 'transfer-retry' }));
      await b.next((f) => f.code === 'FOLDER_REQUIRED');
      await api(secretB, 'PUT', `/v1/projects/${project.projectId}/folder`, { folder: 'D:\\transfer' });
      b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: '已绑定', clientMessageId: 'transfer-retry' }));
      await b.next((f) => f.kind === 'complete' && f.sessionId === sid);
      expect(a.frames.some((f) => f.sessionId === sid)).toBe(false);
    } finally {
      a.ws.close();
      b.ws.close();
    }
  }, 12_000);
  it('isolates standalone chats in new VPS directories, surviving archive, restore and transfer', async () => {
    const providers = (await api(secretA, 'GET', '/v1/providers')).body.providers;
    expect(providers).toMatchObject([{ id: 'codex', capabilities: { standalone: true } }]);
    const create = (body: Frame) => api(secretA, 'POST', '/v1/projects', { name: '独立聊天', ...body });
    expect((await create({ standalone: 'true' })).status).toBe(400);
    expect((await create({ standalone: true, serverOnly: false })).status).toBe(400);
    expect((await create({ standalone: true, folder: 'D:\\work' })).status).toBe(400);
    const first = (await create({ standalone: true })).body.project;
    const second = (await create({ standalone: true, serverOnly: true, path: first.path })).body.project;
    const regular = (await create({ serverOnly: true })).body.project;
    const mode = { standalone: true, serverOnly: true, localFolder: null };
    expect(first).toMatchObject(mode);
    expect(second).toMatchObject(mode);
    expect(second.path).not.toBe(first.path);
    expect(second.projectId).not.toBe(first.projectId);
    expect(regular.standalone).toBeUndefined();
    expect(readdirSync(first.path)).toEqual([]);
    expect(readdirSync(second.path)).toEqual([]);
    const path = '/v1/projects/' + first.projectId;
    const rebind = (secret: string) => api(secret, 'PUT', path + '/folder', { folder: 'D:\\transfer' });
    expect((await rebind(secretA)).body.error.code).toBe('STANDALONE_PROJECT');
    expect((await rebind(secretB)).status).toBe(404);

    const start = (projectId: string) => api(secretA, 'POST', '/v1/sessions', { projectId, provider: 'codex' });
    const results = await Promise.all([start(first.projectId), start(first.projectId)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const sid = results.find((r) => r.status === 201)!.body.sessionId;
    expect(sessions.get(sid)).toBe(first.path);
    expect((await start(second.projectId)).body.projectPath).toBe(second.path);
    const persisted = new GatewayState(gateway.config.stateDir);
    const idA = persisted.byDigest(digestOf(secretA))!.id;
    const idB = persisted.byDigest(digestOf(secretB))!.id;
    expect(persisted.isStandalone(first.path)).toBe(true);
    expect(persisted.standaloneSession(first.path)).toBe(sid);
    expect(persisted.isServerOnly(idA, first.path)).toBe(true);
    expect(() => persisted.setFolder(idA, first.path, 'E:\\x')).toThrow('独立聊天');
    expect(persisted.isStandalone(regular.path)).toBe(false);

    const listed = async (secret: string, suffix = '') =>
      (await api(secret, 'GET', '/v1/projects' + suffix)).body.projects.find((project: Frame) => project.projectId === first.projectId);
    expect(await listed(secretA)).toMatchObject(mode);
    expect((await api(secretA, 'DELETE', path)).status).toBe(200);
    expect(await listed(secretA, '/archived')).toMatchObject(mode);
    expect((await api(secretA, 'POST', path + '/restore')).status).toBe(200);
    expect((await start(first.projectId)).body.error.code).toBe('STANDALONE_IN_USE');
    gateway.manage({ op: 'keys.unassignProject', id: idA, path: first.path });
    gateway.manage({ op: 'keys.assignProject', id: idB, path: first.path });
    expect(await listed(secretA)).toBeUndefined();
    expect(await listed(secretB)).toMatchObject(mode);
    expect((await rebind(secretB)).status).toBe(409);
  }, 12_000);
});

describe('gateway REST manual compaction', () => {
  let sessionA: string;
  let sessionB: string;

  beforeAll(async () => {
    const setup = async (secret: string) => {
      const { project } = (await api(secret, 'POST', '/v1/projects', { name: 'compact', serverOnly: true })).body;
      return (await api(secret, 'POST', '/v1/sessions', { projectId: project.projectId })).body.sessionId as string;
    };
    gateway.state.setLimits({ total: 1, perKey: 1, queue: 3 });
    sessionA = await setup(secretA);
    sessionB = await setup(secretB);
  });

  it('does not let an earlier websocket disconnect cancel a separate live HTTP compaction', () => {
    const keyId = gateway.state.byDigest(digestOf(secretA))!.id;
    let canceled = false;
    const release = gateway.admission.reserveExclusive(keyId,sessionA,()=>{ canceled=true; });
    expect(release).toBeTypeOf('function');
    try {
      gateway.hub.stopKey(keyId,'客户端离线',false);
      expect(canceled).toBe(false);
      gateway.hub.stopKey(keyId);
      expect(canceled).toBe(true);
    } finally { release?.(); }
  });

  it('requires key ownership, current runtime and explicit consent for REST compaction', async () => {
    const path = '/v1/sessions/' + sessionA + '/compact';
    const model = 'gpt-5.6-sol';
    const body = { confirmed: true, model };
    const keyId = gateway.state.byDigest(digestOf(secretA))!.id;
    const post = (input: unknown) => api(secretA, 'POST', path, input);
    const file = join(codexHome, 'goal-fixture.json');
    const fixture = { threadId: 'prov-' + sessionA, cwd: gateway.ownership.knownPath(sessionA) };
    const resume = join(codexHome, 'compact-resume.json');
    try {
      expect((await api(secretB, 'POST', path, body)).status).toBe(404);
      expect((await post({ model })).body.error.code).toBe('COMPACT_CONFIRMATION_REQUIRED');
      expect((await post({ ...body, confirmed: 'true' })).status).toBe(400);
      expect((await post({ ...body, threadId: 'prov-' + sessionB })).body.error.code).toBe('INVALID_COMPACT');
      expect((await post(body)).body.error.code).toBe('COMPACT_UNAVAILABLE');
      smartRouterGoals = 1;
      expect((await api(secretA, 'GET', '/v1/providers')).body.providers[0].capabilities.compact).toBe(true);
      expect((await post({ ...body, modelContextWindow: 128000 })).body.error.code).toBe('COMPACT_UNAVAILABLE');
      expect((await post({ ...body, model: 'unlisted' })).body.error.code).toBe('CONTEXT_MODEL_UNAVAILABLE');
      const schedule = '/v1/sessions/' + sessionA + '/scheduled';
      const imminent = await api(secretA, 'POST', schedule, {
        scheduledFor: new Date(Date.now() + 60_000).toISOString(), content: 'due shortly',
      });
      expect(imminent.status).toBe(201);
      try {
        expect((await post(body)).body.error.code).toBe('COMPACT_SCHEDULED');
      } finally {
        await api(secretA, 'DELETE', schedule + '/' + imminent.body.scheduled.id);
      }
      noNativeThread.add(sessionA);
      expect((await post(body)).body.error.code).toBe('COMPACT_EMPTY');
      noNativeThread.delete(sessionA);
      writeFileSync(file, JSON.stringify({ ...fixture, cwd: gateway.ownership.knownPath(sessionB), goal: null }));
      expect((await post(body)).status).toBe(404);
      writeFileSync(file, JSON.stringify({ ...fixture, goal: { threadId: fixture.threadId, status: 'active' } }));
      expect((await post(body)).body.error.code).toBe('COMPACT_ACTIVE_GOAL');
      gateway.manage({ op: 'keys.update', id: keyId, providers: [] });
      expect((await post(body)).status).toBe(403);
      expect((await api(secretA, 'DELETE', path)).status).toBe(403);
      expect(existsSync(resume)).toBe(false);
      expect(gateway.admission.isActive(sessionA)).toBe(false);
    } finally {
      gateway.manage({ op: 'keys.update', id: keyId, providers: ['codex'] });
      noNativeThread.delete(sessionA);
      smartRouterGoals = undefined;
    }
  });

  it('serializes compaction against chat, goal edits and archive and releases the slot after cancellation or success', async () => {
    const session = '/v1/sessions/' + sessionA;
    const path = session + '/compact';
    const body = { confirmed: true, model: 'gpt-5.6-sol', modelContextWindow: 128000, modelAutoCompactTokenLimit: 100000 };
    const post = () => api(secretA, 'POST', path, body);
    const started = join(codexHome, 'compact-started');
    const file = join(codexHome, 'goal-fixture.json');
    const fixture = { threadId: 'prov-' + sessionA, cwd: gateway.ownership.knownPath(sessionA), goal: null };
    const waitFor = async (pred: () => boolean) => {
      const end = Date.now() + 5000;
      while (!pred() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
      expect(pred()).toBe(true);
    };
    smartRouterGoals = smartRouterContext = 1;
    const a = await client(secretA);
    try {
      await a.next(f => f.kind === 'cf_hello');
      writeFileSync(file, JSON.stringify({ ...fixture, hold: true }));
      const held = post();
      await waitFor(() => existsSync(started));
      expect(gateway.admission.exclusive(sessionA)).toBe(true);
      expect((await post()).body.error.code).toBe('COMPACT_BUSY');
      const other = await api(secretB, 'POST', '/v1/sessions/' + sessionB + '/compact', body);
      expect(other.status).toBe(429);
      expect(other.body.error.code).toBe('COMPACT_LIMIT');
      expect((await api(secretB, 'DELETE', path)).status).toBe(404);
      expect((await api(secretA, 'PUT', session + '/goal', { status: 'paused' })).body.error.code).toBe('GOAL_BUSY');
      expect((await api(secretA, 'POST', session + '/scheduled', {
        scheduledFor: new Date(Date.now() + 60_000).toISOString(), content: 'during compact',
      })).body.error.code).toBe('COMPACT_BUSY');
      expect((await api(secretA, 'DELETE', session)).body.error.code).toBe('COMPACT_BUSY');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, clientMessageId: 'during-compact', content: 'wait' }));
      expect((await a.next(f => f.clientMessageId === 'during-compact')).code).toBe('COMPACT_BUSY');
      expect((await api(secretA, 'DELETE', path)).body).toEqual({ cancelled: true });
      expect((await held).body.error.code).toBe('COMPACT_CANCELLED');
      expect(gateway.admission.isActive(sessionA)).toBe(false);
      expect((await api(secretA, 'DELETE', path)).body).toEqual({ cancelled: false });

      unlinkSync(started);
      const control = new AbortController();
      const disconnected = fetch(base + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + secretA, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: control.signal,
      }).catch((error: Error) => error.name);
      await waitFor(() => existsSync(started));
      control.abort();
      expect(await disconnected).toBe('AbortError');
      await waitFor(() => !gateway.admission.isActive(sessionA));

      unlinkSync(started);
      const interrupted = post();
      await waitFor(() => existsSync(started));
      const id = gateway.state.byDigest(digestOf(secretA))!.id;
      try {
        gateway.manage({ op: 'keys.update', id, providers: [] });
        expect((await interrupted).body.error.code).toBe('COMPACT_CANCELLED');
        expect(gateway.admission.isActive(sessionA)).toBe(false);
      } finally {
        gateway.manage({ op: 'keys.update', id, providers: ['codex'] });
      }

      writeFileSync(file, JSON.stringify(fixture));
      expect((await post()).body).toEqual({ compacted: true });
      expect(gateway.admission.isActive(sessionA)).toBe(false);
      const resume = JSON.parse(readFileSync(join(codexHome, 'compact-resume.json'), 'utf8'));
      expect(resume).toMatchObject({
        threadId: fixture.threadId, model: body.model, cwd: fixture.cwd, sandbox: 'read-only', approvalPolicy: 'never',
        config: { model_context_window: 128000, model_auto_compact_token_limit: 100000 },
      });
    } finally {
      gateway.compactions.cancelAll();
      smartRouterGoals = smartRouterContext = undefined;
      a.ws.close();
    }
  }, 20_000);
});

describe('gateway MCP discovery', () => {
  const endpoint = '/v1/codex/mcp';
  const get = (secret = secretA) => api(secret, 'GET', endpoint);
  const capability = async (secret: string) => (await api(secret, 'GET', '/v1/providers')).body.providers[0].capabilities.mcpStatus;
  const trace = () => join(codexHome, 'mcp-requests.log');
  const keyA = () => gateway.state.byDigest(digestOf(secretA))!.id;

  it('limits multi-key discovery to server-side names and strips metadata, secrets and URLs', async () => {
    try {
      expect(await capability(secretA)).toBeUndefined();
      expect((await get()).status).toBe(403);
      gateway.config.mcpServersByKey = { [keyA()]: ['tickets', 'large', 'tickets'] };
      installedVersion = '0.179.0';
      expect(await capability(secretA)).toBeUndefined();
      expect((await get()).body.error.code).toBe('MCP_STATUS_UNAVAILABLE');
      installedVersion = '0.180.0';
      expect(await capability(secretA)).toBe(true);
      expect(await capability(secretB)).toBeUndefined();
      expect((await get(secretB)).status).toBe(403);
      expect((await api(secretA, 'GET', endpoint + '?serverName=other_key')).status).toBe(400);
      expect(existsSync(trace())).toBe(false);
      const answer = await get();
      expect(answer.status).toBe(200);
      expect(answer.body.servers).toHaveLength(2);
      expect(answer.body.servers[0]).toEqual({ name: 'tickets', authStatus: 'oAuth', tools: ['list', 'read'], toolCount: 5 });
      expect(answer.body.servers[1]).toMatchObject({ name: 'large', authStatus: 'unknown', toolCount: 70 });
      expect(answer.body.servers[1].tools).toHaveLength(64);
      expect(answer.body.truncated).toBe(true);
      expect(JSON.stringify(answer.body)).not.toMatch(/private|https|secret|other_key|sk-test|schema/i);
      expect(readFileSync(trace(), 'utf8').trim().split('\n').map(line => JSON.parse(line))).toEqual([
        { detail: 'toolsAndAuthOnly', limit: 1, serverName: 'tickets' },
        { detail: 'toolsAndAuthOnly', limit: 1, serverName: 'large' },
      ]);
    } finally {
      delete gateway.config.mcpServersByKey;
      installedVersion = '0.180.0';
      if (existsSync(trace())) unlinkSync(trace());
    }
  });

  it('only permits unscoped requests with one key and checks authorization again before disclosure', async () => {
    const state = new GatewayState(mkdtempSync(join(tmpdir(), 'cfgw-mcp-')));
    const key = state.issue(digestOf(secretA), 'personal');
    const mcp = new CodexMcpStatus(state, gateway.cloud, { codexHome, codexBin: gateway.config.codexBin });
    const read = () => mcp.read(key, new AbortController());
    try {
      expect(await read()).toEqual({ servers: [{ name: 'personal', authStatus: 'oAuth', tools: ['list', 'read'], toolCount: 2 }] });
      expect(JSON.parse(readFileSync(trace(), 'utf8'))).toEqual({ detail: 'toolsAndAuthOnly', limit: 16 });
      const pending = read();
      state.issue(digestOf(secretB), 'second');
      await expect(pending).rejects.toMatchObject({ status: 403 });
      expect(readFileSync(trace(), 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      if (existsSync(trace())) unlinkSync(trace());
    }
  });

  it('bounds concurrent requests, cancels on permission changes and hides RPC failures', async () => {
    const id = keyA();
    const select = (name: string) => { gateway.config.mcpServersByKey = { [id]: [name] }; };
    try {
      select('held');
      const pending = get();
      const end = Date.now() + 5000;
      while (!existsSync(trace()) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
      expect(existsSync(trace())).toBe(true);
      expect((await get()).status).toBe(429);
      gateway.manage({ op: 'keys.update', id, providers: [] });
      expect((await pending).status).toBe(403);
      expect((await get()).status).toBe(403);
      gateway.manage({ op: 'keys.update', id, providers: ['codex'] });
      for (const name of ['failed', 'oversized']) {
        select(name);
        const answer = await get();
        expect(answer.status).toBe(502);
        expect(JSON.stringify(answer.body)).not.toMatch(/secret|https|private/);
      }
    } finally {
      gateway.manage({ op: 'keys.update', id, providers: ['codex'] });
      delete gateway.config.mcpServersByKey;
      if (existsSync(trace())) unlinkSync(trace());
    }
  }, 20_000);
});

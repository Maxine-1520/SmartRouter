/** 仅使用本机回环、仓库测试根证书和随机临时票据。绝不继承真实联调环境。 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { parseTicket } from '../src/main/ticket';
import type { Frame } from '../src/shared/types';
import { runLive } from './live-probe';

const fx = (name: string) => readFileSync(fileURLToPath(new URL('../../gateway/test/fixtures/le/' + name, import.meta.url)), 'utf8');
const tls = { cert: fx('leaf-127.0.0.1.pem'), key: fx('leaf-127.0.0.1.key') };
const root = fx('root.pem');
const projectId = 'test_only-one';
const projectPath = '/temporary/test';
const policy = { host: false, files: false, native: true, codexWorkspaceOnly: true };
const authorization = 'ALLOW_PAID_TEST';
type Engine = 'native' | 'codex' | 'claude' | 'agy';
type Fault =
  | 'ticket-origin' | 'ticket-id' | 'legacy' | 'instance' | 'remote-id' | 'project' | 'host' | 'ws-host' | 'ws-key'
  | 'denied' | 'model' | 'provider' | 'busy' | 'missing' | 'bound' | 'changed' | 'duplicate' | 'existing'
  | 'post' | 'post-id' | 'post-path' | 'detail' | 'old-messages' | 'fallback' | 'wrong-ack' | 'wrong-model' | 'wrong-revision'
  | 'early-drop' | 'early-drop-queued' | 'reject' | 'queued' | 'changed-owner' | 'changed-grant' | 'stale-complete' | 'wrong-role' | 'archive';

async function simulate(fault?: Fault, engine: Engine = 'native') {
  const native = engine === 'native';
  const provider = native ? 'codex' : engine;
  const model = engine === 'claude' ? 'fixture[1m]' : 'fixture';
  const sessionId = (native ? 'cx-' : engine === 'agy' ? 'agy-' : '') + randomUUID();
  const sessionPath = '/v1/sessions/' + sessionId;
  const secret = randomBytes(32).toString('base64url');
  const instanceId = randomBytes(16).toString('hex');
  const id = parseTicket('cf2.' + Buffer.from(JSON.stringify({ u: 'https://127.0.0.1', k: secret })).toString('base64url')).id;
  const project = { projectId, path: projectPath, localFolder: fault === 'bound' ? 'D:\\temp' : null,
    folderRevision: fault === 'changed' ? 2 : 0 };
  const session = { sessionId, provider, ...(native ? { engine } : {}) };
  const requests: string[] = [], sockets: string[] = [], commands: string[] = [], aborted: string[] = [];
  let created: unknown, options: unknown;
  let marker = '';
  let historyReads = 0;
  const server = createServer(tls, async (req, res) => {
    const send = (body: unknown, status = 200) => res.writeHead(status).end(JSON.stringify(body));
    const url = req.url!;
    requests.push(req.method + ' ' + url);
    if (req.headers.authorization !== 'Bearer ' + secret) return send({}, 401);
    if (url === '/v1/me') return send({
      keyId: fault === 'remote-id' ? 'another-key' : id,
      policy: { ...policy, host: fault === 'host' }, contextRevision: 3,
      providers: fault === 'denied' ? [] : [provider], mine: { active: fault === 'busy' ? 1 : 0, queued: 0 },
      liveTest: fault === 'legacy' || (fault === 'changed-grant' && marker) ? undefined : {
        instanceId: fault === 'instance' ? 'other-instance' : instanceId,
        projectId: fault === 'project' ? 'other-project' : projectId,
      },
    });
    if (url === '/v1/providers?agy=1') return send({ providers: [{ id: provider, ready: true }] });
    if (url === '/v1/models?provider=' + provider + (native ? '&native=1' : '')) {
      return send({ provider: fault === 'provider' ? 'claude' : provider, models: { OPTIONS: [{ value: fault === 'model' ? 'other-model' : model }] } });
    }
    if (url === '/v1/projects') {
      const other = { ...project, projectId: 'first', path: '/unrelated', sessions: [{ id: 'dont-touch' }] };
      return send({ projects: [other, ...(fault === 'missing' ? [] : [project]), ...(fault === 'duplicate' ? [project] : [])] });
    }
    if (url === '/v1/projects/' + projectId + '/sessions?limit=1&offset=0') {
      const sessions = fault === 'existing' ? [{ id: 'existing' }] : [];
      return send({ sessions, total: sessions.length, hasMore: false });
    }
    if (req.method === 'POST' && url === '/v1/sessions') {
      let data = '';
      for await (const chunk of req) data += chunk;
      created = JSON.parse(data);
      if (fault === 'post') return send({ error: { message: secret } }, 500);
      const path = fault === 'post-path' ? '/unrelated' : projectPath;
      return send({ ...session, sessionId: fault === 'post-id' ? '../other-session' : sessionId,
        ...(native ? { project: { path } } : { projectPath: path }) }, 201);
    }
    if (req.method === 'GET' && url === sessionPath) {
      const moved = fault === 'detail' || (fault === 'changed-owner' && marker);
      return send({ ...session, project: { projectId, path: moved ? '/unrelated' : projectPath } });
    }
    if (url === sessionPath + '/messages?offset=0&limit=1') {
      const messages = fault === 'old-messages' ? [{ role: 'user', content: 'old' }] : [];
      return send({ messages, total: messages.length, hasMore: false });
    }
    if (url === sessionPath + '/messages?offset=0&limit=50') {
      const messages = ++historyReads === 1 ? [] : [
        { sessionId, role: 'user', kind: 'text', content: marker },
        { sessionId, role: 'assistant', kind: 'text', content: fault === 'wrong-role' ? 'old' : marker },
      ];
      return send({ messages, total: messages.length, hasMore: false });
    }
    if (url === '/v1/running') return send({ running: [{ sessionId: 'other-running', projectId: 'first' }],
      queued: (fault === 'queued' || fault === 'early-drop-queued') && !aborted.length ? [{ sessionId, projectId }] : [] });
    if (req.method === 'DELETE' && url === sessionPath) {
      if (fault === 'archive') return send({ error: { message: secret } }, 409);
      return send(native || engine === 'agy' ? { sessionId, archived: true } :
        { sessionId, action: 'archived', deletedFromDisk: false });
    }
    return send({}, 404);
  });
  const wss = new WebSocketServer({ server, path: '/v1/ws' });
  wss.on('connection', (ws, request) => {
    sockets.push(request.url!);
    const send = (frame: Frame) => ws.send(JSON.stringify({ sessionId, ...frame }));
    if (request.headers.authorization !== 'Bearer ' + secret) return ws.close(4001);
    ws.send(JSON.stringify({ kind: 'cf_hello', keyId: fault === 'ws-key' ? 'other' : id,
      policy: { ...policy, host: fault === 'ws-host' }, streamResume: true, contextRevision: 3 }));
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw)) as Frame;
      commands.push(String(frame.type));
      if (frame.type === 'chat.abort') aborted.push(String(frame.sessionId));
      if (frame.type === 'chat.subscribe') {
        if (sockets.length === 1 || fault !== 'stale-complete') send({ kind: 'chat_subscribed', isProcessing: false });
      }
      if (frame.type !== 'chat.send' || frame.sessionId !== sessionId) return;
      marker = String(frame.content).match(/SR[0-9a-f]{16}/)?.[0] ?? '';
      options = frame.options;
      if (!marker) return send({ kind: 'protocol_error' });
      if (fault === 'early-drop' || fault === 'early-drop-queued') return ws.terminate();
      if (fault === 'fallback') return send({ kind: 'cf_interject_fallback', content: 'do not resend' });
      if (fault === 'queued') return send({ kind: 'cf_queued', clientMessageId: frame.clientMessageId });
      if (fault && ['reject', 'changed-owner', 'changed-grant', 'archive'].includes(fault)) {
        return send({ kind: 'protocol_error', clientMessageId: frame.clientMessageId, error: secret });
      }
      send({ kind: 'cf_run_context', engine, model: fault === 'wrong-model' ? 'other' : model, contextRevision: fault === 'wrong-revision' ? 4 : 3 });
      send({ kind: 'cf_dispatched', clientMessageId: fault === 'wrong-ack' ? 'other' : frame.clientMessageId });
      send({ kind: 'complete' }); // 在强制断线之前到达，不能算作重连后已完成。
    });
  });
  const dir = mkdtempSync(join(tmpdir(), 'sr-live-test-'));
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'https://127.0.0.1:' + (server.address() as { port: number }).port;
    const file = join(dir, 'synthetic-ticket');
    writeFileSync(file, 'cf2.' + Buffer.from(JSON.stringify({ u: origin, k: secret })).toString('base64url'));
    const env = {
      CF_LIVE_AUTHORIZATION: authorization, CF_TICKET_FILE: file,
      CF_LIVE_ORIGIN: fault === 'ticket-origin' ? 'https://127.0.0.1:1' : origin,
      CF_LIVE_INSTANCE_ID: instanceId, CF_LIVE_AUTH_ID: fault === 'ticket-id' ? '0'.repeat(16) : id,
      CF_LIVE_PROJECT_ID: projectId, CF_LIVE_ENGINE: engine, CF_LIVE_MODEL: model,
    };
    const waitMs = fault === 'wrong-ack' || fault === 'queued' ? 500 : 2_500;
    const result = await runLive(env, { root, waitMs }).catch((e: Error) => {
      if (e.message.includes(secret) || e.message.includes(file) || e.message.includes(origin)) throw Error('测试错误泄漏了票据或地址');
      return e.message;
    });
    const writes = requests.filter(entry => !entry.startsWith('GET '));
    return { result, writes, requests, sockets, commands, aborted, created, provider, options, model, historyReads, sessionId, sessionPath };
  } finally {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('paid test safety gates', () => {
  it('does not inspect the ticket unless explicitly authorized', async () => {
    for (const flag of [undefined, '', 'true', 'ALLOW_PAID_TEST ']) {
      const env = { CF_LIVE_AUTHORIZATION: flag, get CF_TICKET_FILE(): string { throw new Error('ticket accessed'); } };
      expect(await runLive(env)).toBe('skipped');
    }
  });

  it('rejects incomplete or ambiguous targets before accessing the ticket file', async () => {
    const env = { CF_LIVE_AUTHORIZATION: authorization, CF_TICKET_FILE: join(tmpdir(), 'unused-' + randomUUID()),
      CF_LIVE_ORIGIN: 'https://127.0.0.1', CF_LIVE_AUTH_ID: 'f'.repeat(16), CF_LIVE_INSTANCE_ID: 'a'.repeat(32),
      CF_LIVE_PROJECT_ID: projectId, CF_LIVE_ENGINE: 'native', CF_LIVE_MODEL: 'fixture' };
    for (const field of ['ORIGIN', 'AUTH_ID', 'INSTANCE_ID', 'PROJECT_ID', 'ENGINE', 'MODEL']) {
      const key = 'CF_LIVE_' + field;
      await expect(runLive({ ...env, [key]: '' })).rejects.toThrow(key);
    }
    for (const project of ['../foreign', 'a/b', 'a%2Fb', 'a?x', 'a#b']) {
      await expect(runLive({ ...env, CF_LIVE_PROJECT_ID: project })).rejects.toThrow('CF_LIVE_PROJECT_ID');
    }
    for (const origin of ['http://127.0.0.1', 'https://127.0.0.1/', 'https://127.0.0.1:99999', 'https://127.0.0.1@127.0.0.2']) {
      await expect(runLive({ ...env, CF_LIVE_ORIGIN: origin })).rejects.toThrow('CF_LIVE_ORIGIN');
    }
    await expect(runLive({ ...env, CF_LIVE_ORIGIN: 'https://192.0.2.1' }, { root })).rejects.toThrow('仅允许本机回环');
    await expect(runLive(env, { root })).rejects.toThrow(/^联调设置或测试票据不可用$/);
  });

  it.each(['ticket-origin', 'ticket-id'] as const)('refuses %s before making requests', async fault => {
    const probe = await simulate(fault);
    expect(probe.result).toContain('不匹配');
    expect(probe.requests).toEqual([]);
    expect(probe.sockets).toEqual([]);
  });

  it.each(['legacy', 'instance', 'remote-id', 'project', 'host', 'ws-host', 'ws-key', 'denied', 'model', 'provider',
    'busy', 'missing', 'bound', 'changed', 'duplicate', 'existing'] as const)('fails closed before creation on %s', async fault => {
    const probe = await simulate(fault);
    expect(probe.result).not.toBe('passed');
    expect(probe.writes).toEqual([]);
    expect(probe.commands).toEqual([]);
  });

  it.each(['post', 'post-id', 'post-path', 'detail', 'old-messages'] as const)('leaves an unverified result untouched on %s', async fault => {
    const probe = await simulate(fault);
    expect(probe.result).toContain('跳过归档');
    expect(probe.writes).toEqual(['POST /v1/sessions']);
    expect(probe.commands).toEqual([]);
  });
});

describe('loopback HTTPS + WSS test flow', () => {
  it.each(['native', 'codex', 'claude', 'agy'] as const)('runs %s only in the designated project, reconnects and reads delayed history', async engine => {
    const probe = await simulate(undefined, engine);
    expect(probe.result).toBe('passed');
    expect(probe.created).toEqual({ projectId, provider: probe.provider, ...(engine === 'native' ? { engine } : {}) });
    expect(probe.writes).toEqual(['POST /v1/sessions', 'DELETE ' + probe.sessionPath]);
    expect(probe.commands).toEqual(['chat.subscribe', 'chat.send', 'chat.subscribe']);
    expect(probe.options).toEqual({ model: probe.model, permissionMode: 'default', folderRevision: 0, contextRevision: 3 });
    expect(probe.sockets).toEqual(['/v1/ws?client=vscode', '/v1/ws?client=vscode']);
    expect(probe.historyReads).toBe(2);
  });

  it.each(['fallback', 'wrong-ack', 'wrong-model', 'wrong-revision', 'early-drop', 'early-drop-queued', 'reject', 'queued', 'stale-complete', 'wrong-role'] as const)(
    'does not resend or accept %s and only archives this new session', async fault => {
      const probe = await simulate(fault);
      expect(probe.result).not.toBe('passed');
      expect(probe.result).not.toContain('人工');
      expect(probe.writes).toEqual(['POST /v1/sessions', 'DELETE ' + probe.sessionPath]);
      expect(probe.commands.filter(x => x === 'chat.send')).toHaveLength(1);
      expect(probe.aborted).toEqual(fault === 'queued' || fault === 'early-drop-queued' ? [probe.sessionId] : []);
      if (fault === 'stale-complete') expect(probe.result).toContain('等待重连后的结束通知超时');
      if (fault === 'wrong-role') expect(probe.result).toContain('历史回读超时');
    }, 10_000);

  it.each(['changed-owner', 'changed-grant', 'archive'] as const)('reports unresolved cleanup on %s without guessing or retrying', async fault => {
    const probe = await simulate(fault);
    expect(probe.result).toContain('未能确认归档');
    expect(probe.aborted).toEqual([]);
    expect(probe.writes).toEqual(['POST /v1/sessions', ...(fault === 'archive' ? ['DELETE ' + probe.sessionPath] : [])]);
  });
});

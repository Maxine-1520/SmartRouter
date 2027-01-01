// 0.18.0 起的连接方式：只信任 Let's Encrypt 根证书并核对 IP；cf2. Key；回连数据经主连接传输。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostGrants } from '../src/main/hostbridge';
import { Connections } from '../src/main/connections';
import { chooseExit, finishTasks } from '../src/main/exit';
import { createServer, type Server } from 'node:https';
import { connect as connectTcp, createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { GatewayClient } from '../src/main/gateway';
import { OLD_KEY, parseTicket } from '../src/main/ticket';
import type { Frame } from '../src/shared/types';

const fx = (name: string) => readFileSync(fileURLToPath(new URL('../../gateway/test/fixtures/' + name, import.meta.url)), 'utf8');
const ROOT = fx('le/root.pem');
const secret = 'K'.repeat(43);
const ticket = (u: string) => 'cf2.' + Buffer.from(JSON.stringify({ u, k: secret, n: 'test' })).toString('base64url');
const keyId = parseTicket(ticket('https://127.0.0.1')).id;
const policy = { files: false, host: true, native: true, codexWorkspaceOnly: true };
const servers: Array<Server | TcpServer> = [];
afterAll(() => servers.forEach((s) => s.close()));

/** 一个只回答 /v1/me 的"网关" */
function gateway(cert: string, key: string, onWs?: (wss: WebSocketServer) => void): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer({ cert, key }, (_q, r) => r.end('{"keyId":"x"}'));
    s.keepAliveTimeout = 30_000; // 与网关相同
    if (onWs) onWs(new WebSocketServer({ server: s, path: '/v1/ws' }));
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve((s.address() as { port: number }).port));
  });
}

const me = (port: number, roots?: string[]) =>
  new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${port}`)), roots).http('GET', '/v1/me').then(
    () => 'ok',
    (e: Error) => e.message,
  );

/** 真实本地 WSS，按收到的订阅内容决定补发范围。 */
async function connectedStreams(revision?: () => number) {
  const requests: Frame[] = [];
  const received: Frame[] = [];
  const peers: WebSocket[] = [];
  const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) => {
    wss.on('connection', (ws) => {
      peers.push(ws);
      ws.on('message', (raw) => requests.push(JSON.parse(String(raw))));
      ws.send(JSON.stringify({ kind: 'cf_hello', keyId, policy, streamResume: true, contextRevision: revision?.() }));
    });
  });
  const origin = 'https://127.0.0.1:' + port;
  const client = new GatewayClient(parseTicket(ticket(origin)), [ROOT]);
  client.on('frame', (frame: Frame) => { if (frame.sessionId) received.push(frame); });
  const push = (frame: Frame) => peers.at(-1)!.send(JSON.stringify(frame));
  const deltas = (sessionId: string, first: number, last: number, runId?: string) => {
    for (let seq = first; seq <= last; seq++) push({ kind: 'stream_delta', sessionId, runId, seq, content: String(seq) });
  };
  const waitForCount = (frames: Frame[], count: number) => vi.waitFor(() => expect(frames).toHaveLength(count), { timeout: 5_000 });
  return { client, origin, requests, received, peers, push, deltas, waitForCount };
}

describe('watching running sessions', () => {
  it('keeps A/B/C subscribed once through switches, sends and background events', async () => {
    const { client, origin, requests, received, push, deltas, waitForCount } = await connectedStreams();
    try {
      client.watch('A');
      client.on('state', (state) => { if (state.status === 'connected') client.watch('B'); });
      client.start();
      await waitForCount(requests, 2);
      client.watch('C');
      await waitForCount(requests, 3);
      for (const id of ['A', 'B', 'C']) deltas(id, 1, 100, 'run-' + id);
      await waitForCount(received, 300);
      for (const id of ['B', 'C', 'B', 'A']) client.watch(id);
      for (const id of ['A', 'B', 'C']) deltas(id, 101, 120, 'run-' + id);
      push({ kind: 'complete', sessionId: 'C', runId: 'run-C', seq: 121 });
      await waitForCount(received, 361);
      client.send('C', '下一轮', {});
      await vi.waitFor(() => expect(requests.some(f => f.type === 'chat.send')).toBe(true));
      expect(requests).toHaveLength(4);
      expect(client.state().origin).toBe(origin);
      expect(requests.slice(0, 3).flatMap(f => f.sessions as Frame[]).map(s => s.sessionId).sort()).toEqual(['A', 'B', 'C']);
      for (const id of ['A', 'B', 'C']) {
        expect(received.filter(f => f.sessionId === id && f.kind === 'stream_delta').map(f => f.seq)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
      }
      client.unwatch('A');
      client.watch('A');
      await waitForCount(requests, 6);
      expect(requests.slice(-2)).toEqual([
        { type: 'chat.unsubscribe', sessionId: 'A' },
        { type: 'chat.subscribe', sessions: [{ sessionId: 'A', lastSeq: 0 }] },
      ]);
    } finally { client.stop(); }
  });

  it('resumes 100 + 20 by run, resets old upstreams and rejects delayed frames from another run', async () => {
    const { client, requests, received, peers, push, deltas, waitForCount } = await connectedStreams();
    try {
      client.watch('A');
      client.watch('B');
      client.start();
      await waitForCount(requests, 1);
      deltas('A', 1, 100, 'one');
      deltas('B', 1, 3);
      await waitForCount(received, 103);
      peers[0]!.close();
      await waitForCount(requests, 2);
      expect(requests[1]).toEqual({ type: 'chat.subscribe', sessions: [
        { sessionId: 'A', runId: 'one', lastSeq: 100 }, { sessionId: 'B', lastSeq: 0 },
      ] });
      push({ kind: 'chat_subscribed', sessionId: 'A', runId: 'one', isProcessing: true });
      deltas('A', 100, 120, 'one'); // 即便上游重复了边界帧，也只补 20 条
      push({ kind: 'chat_subscribed', sessionId: 'B', isProcessing: true, pendingPermissions: [{ requestId: 'ask' }] });
      deltas('B', 1, 1);
      await waitForCount(received, 127);
      expect(received.filter(f => f.sessionId === 'A' && f.kind === 'stream_delta')).toHaveLength(120);
      expect(received.slice(-3)).toMatchObject([
        { kind: 'history_truncated', sessionId: 'B', resetStream: true },
        { kind: 'chat_subscribed', pendingPermissions: [{ requestId: 'ask' }] },
        { kind: 'stream_delta', seq: 1 },
      ]);
      push({ kind: 'chat_subscribed', sessionId: 'A', runId: 'two', isProcessing: true });
      deltas('A', 1, 1, 'two');
      push({ kind: 'complete', sessionId: 'A', runId: 'one', seq: 121 });
      deltas('A', 2, 2, 'two');
      await waitForCount(received, 131);
      expect(received.slice(-4)).toMatchObject([
        { kind: 'history_truncated', sessionId: 'A', resetStream: true },
        { kind: 'chat_subscribed', runId: 'two' },
        { kind: 'stream_delta', seq: 1 }, { kind: 'stream_delta', seq: 2 },
      ]);
    } finally { client.stop(); }
  }, 10_000);

  it('pins zero and later context revisions and stops uncertain messages when the server changes them', async () => {
    let revision = 0;
    const { client, requests, received, peers, push, waitForCount } = await connectedStreams(() => revision);
    try {
      client.start();
      await vi.waitFor(() => expect(client.state().contextRevision).toBe(0));
      const interjection = client.interject('A', '补充', 1);
      await waitForCount(requests, 1);
      expect(requests[0]!.options).toEqual({ contextRevision: 0, folderRevision: 1 });
      revision = 1;
      push({ kind: 'cf_context_changed', contextRevision: revision });
      await vi.waitFor(() => expect(client.state().contextRevision).toBe(1));
      const follow = client.send('B', '消息', {});
      const now = client.sendNow('B', '立即', {});
      await waitForCount(requests, 4);
      expect(requests.slice(2).map(frame => frame.options)).toEqual([{ contextRevision: 1 }, { contextRevision: 1 }]);
      revision = 2;
      peers[0]!.close();
      await waitForCount(received, 3);
      expect(received.map(frame => frame.clientMessageId)).toEqual([interjection, follow, now]);
      expect(received.every(frame => frame.kind === 'protocol_error' && String(frame.error).includes('上下文'))).toBe(true);
      expect(client.state().outbox).toBe(0);
      expect(requests.filter(frame => frame.clientMessageId)).toHaveLength(3);
    } finally { client.stop(); }
  }, 10000);

  it('binds interjections and their fallback send to the original folder revision, including zero and offline retry', async () => {
    const { client, requests, peers, push, waitForCount } = await connectedStreams();
    try {
      expect(() => client.interject('A', '无效版本', -1)).toThrow(/版本/);
      expect(() => client.interject('A', '无效选项', { nativeFullAccess: true } as unknown as number)).toThrow(/版本/);
      const first = client.interject('A', '补充', 0);
      client.start();
      await waitForCount(requests, 1);
      expect(requests[0]).toEqual({ type: 'cf.interject', sessionId: 'A', content: '补充', clientMessageId: first, options: { folderRevision: 0 } });
      peers[0]!.close();
      await waitForCount(requests, 2);
      expect(requests[1]).toEqual(requests[0]);
      push({ kind: 'cf_interject_queued', sessionId: 'A', clientMessageId: first });
      push({ kind: 'cf_interject_fallback', sessionId: 'A', clientMessageIds: [first], content: '补充', options: { model: 'mock', folderRevision: 0 } });
      await waitForCount(requests, 4);
      expect(requests[3]).toMatchObject({ type: 'chat.send', sessionId: 'A', content: '补充', options: { model: 'mock', folderRevision: 0 } });
      push({ kind: 'cf_dispatched', sessionId: 'A', clientMessageId: requests[3]!.clientMessageId });
      const legacy = client.interject('B', '旧版');
      await waitForCount(requests, 5);
      expect(requests[4]).toEqual({ type: 'cf.interject', sessionId: 'B', content: '旧版', clientMessageId: legacy });
      push({ kind: 'cf_interject_queued', sessionId: 'B', clientMessageId: legacy });
      await vi.waitFor(() => expect(client.state().outbox).toBe(0));
      // 另一台设备的未送达插话由本连接代发，仍使用网关封存的版本。
      push({ kind: 'cf_interject_fallback', sessionId: 'A', clientMessageIds: ['other'], content: '跨端', options: { folderRevision: 27, nativeFullAccess: true, cwd: 'untrusted' } });
      await waitForCount(requests, 6);
      expect(requests[5]).toMatchObject({ type: 'chat.send', sessionId: 'A' });
      expect(requests[5]!.options).toEqual({ folderRevision: 27 });
    } finally { client.stop(); }
  }, 10_000);

  it('repairs a gap once, accepts truncated replay and starts fresh after complete', async () => {
    const { client, requests, received, push, deltas, waitForCount } = await connectedStreams();
    try {
      client.watch('A');
      client.start();
      await waitForCount(requests, 1);
      deltas('A', 1, 1, 'one');
      deltas('A', 3, 6, 'one');
      await waitForCount(requests, 2);
      expect(requests[1]!.sessions).toEqual([{ sessionId: 'A', runId: 'one', lastSeq: 1 }]);
      expect(received.map(f => f.seq)).toEqual([1]);
      push({ kind: 'chat_subscribed', sessionId: 'A', runId: 'one', isProcessing: true });
      deltas('A', 2, 6, 'one');
      deltas('A', 8, 9, 'one');
      await waitForCount(requests, 3);
      expect(requests[2]!.sessions).toEqual([{ sessionId: 'A', runId: 'one', lastSeq: 6 }]);
      push({ kind: 'history_truncated', sessionId: 'A', runId: 'one', dropped: 8 });
      push({ kind: 'chat_subscribed', sessionId: 'A', runId: 'one', isProcessing: true, pendingPermissions: [{ requestId: 'ask' }] });
      deltas('A', 9, 9, 'one');
      push({ kind: 'complete', sessionId: 'A', runId: 'one', seq: 10 });
      push({ kind: 'complete', sessionId: 'A', runId: 'one', seq: 10 });
      deltas('A', 1, 1, 'two');
      await waitForCount(received, 12);
      expect(received.slice(-5)).toMatchObject([
        { kind: 'history_truncated', resetStream: true },
        { kind: 'chat_subscribed', pendingPermissions: [{ requestId: 'ask' }] },
        { kind: 'stream_delta', seq: 9 }, { kind: 'complete' }, { kind: 'stream_delta', seq: 1, runId: 'two' },
      ]);
      expect(requests).toHaveLength(3);
    } finally { client.stop(); }
  }, 10_000);
});

describe('trusting the gateway', () => {
  it('connects the editor as a companion and never registers a local SSH host', async () => {
    const messages: string[] = [];
    let url = '';
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) => {
      wss.on('connection', (ws, req) => {
        url = req.url ?? '';
        ws.on('message', (raw) => messages.push(JSON.parse(String(raw)).type));
        ws.send(JSON.stringify({ kind: 'cf_hello', keyId, host: { publicKey: 'placeholder' }, policy }));
      });
    });
    const c = new GatewayClient(parseTicket(ticket('https://127.0.0.1:' + port)), [ROOT], 'vscode');
    let host = false;
    const policies: unknown[] = [];
    c.on('frame', (f) => { if (f.kind === 'cf_policy') policies.push(f.policy); });
    c.on('host-hello', () => { host = true; });
    try {
      const connected = new Promise<void>((done) => c.on('state', (s) => { if (s.status === 'connected') done(); }));
      c.start();
      await connected;
      c.registerHost({ port: 0, username: 'local', hostname: 'test', hostKey: 'test' });
      c.watch('test-session');
      await new Promise((r) => setTimeout(r, 100));
      expect(url).toBe('/v1/ws?client=vscode');
      expect(host).toBe(false);
      expect(policies).toEqual([policy]);
      expect(messages).toEqual(['chat.subscribe']);
    } finally { c.stop(); }
  });
  it('stops before replaying private messages when a reconnect drops the Key policy', async () => {
    for (const surface of ['desktop', 'vscode'] as const) {
      let handshakes = 0;
      const sent: string[] = [];
      const early: Frame[] = [];
      const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) => {
        wss.on('connection', (ws) => {
          ws.on('message', (raw) => sent.push(String(raw)));
          const first = ++handshakes === 1;
          if (!first) ws.send(JSON.stringify({ kind: 'stream_delta', sessionId: 'test-session', seq: 1, content: '握手完成前' }));
          ws.send(JSON.stringify({ kind: 'cf_hello', keyId, policy: first ? policy : undefined }));
          if (first) ws.close();
        });
      });
      const c = new GatewayClient(parseTicket(ticket('https://127.0.0.1:' + port)), [ROOT], surface);
      c.on('frame', (f: Frame) => { if (f.sessionId) early.push(f); });
      let queued = false;
      try {
        const refused = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('重连未被拒绝')), 5000);
          c.on('state', (state) => {
            if (state.status === 'reconnecting' && !queued) {
              queued = true;
              c.send('test-session', '不应重发的研究资料', {});
            } else if (state.status === 'disconnected') { clearTimeout(timer); resolve(); }
          });
        });
        c.start();
        await refused;
        expect(queued).toBe(true);
        expect(handshakes).toBe(2);
        expect(early).toEqual([]);
        expect(c.state().error).toContain('权限策略');
        expect(c.state().outbox).toBe(1);
        expect(sent).toEqual([]);
      } finally { c.stop(); }
    }
  }, 15_000);

  it('restores an unconfirmed send when the new policy widens access', async () => {
    const sent: string[] = [];
    let handshakes = 0;
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) => {
      wss.on('connection', (ws) => {
        const first = ++handshakes === 1;
        ws.on('message', (raw) => sent.push(String(raw)));
        ws.send(JSON.stringify({ kind: 'cf_hello', keyId, policy: { ...policy, host: false, nativeOnly: true, restrictReads: first } }));
        if (first) ws.close();
      });
    });
    const c = new GatewayClient(parseTicket(ticket('https://127.0.0.1:' + port)), [ROOT], 'vscode');
    let mid = '';
    try {
      const restored = new Promise<Frame>((done) => c.on('frame', (f) => { if (f.code === 'ACCESS_CHANGED') done(f); }));
      c.on('state', (s) => {
        if (s.status === 'reconnecting' && !mid && !s.outbox) mid = c.send('test-session', '等待核对', {});
      });
      c.start();
      expect(await restored).toMatchObject({ kind: 'protocol_error', clientMessageId: mid, sessionId: 'test-session' });
      await new Promise((r) => setTimeout(r, 80));
      expect(c.state().outbox).toBe(0);
      expect(c.state().status).toBe('connected');
      expect(sent.map((s) => JSON.parse(s).type)).toEqual(['chat.subscribe']);
    } finally { c.stop(); }
  });

  it('binds automatic follow-ups to the watched Key and never retries after a lost acknowledgement', async () => {
    const delivered: Frame[] = [];
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), wss => {
      wss.on('connection', ws => {
        ws.on('message', raw => {
          const frame = JSON.parse(String(raw));
          if (frame.type !== 'chat.send') return;
          delivered.push(frame);
          if (delivered.length === 1) ws.close();
        });
        ws.send(JSON.stringify({kind:'cf_hello', keyId, nativeControls:true, policy}));
      });
    });
    const c = new GatewayClient(parseTicket(ticket('https://127.0.0.1:' + port)), [ROOT]);
    try {
      const online = new Promise<void>(resolve => c.on('state', state => { if (state.status === 'connected') resolve(); }));
      const restored = new Promise<Frame>(resolve => c.on('frame', frame => { if (frame.code === 'ACCESS_CHANGED') resolve(frame); }));
      expect(() => c.send('sid','offline',{},keyId)).toThrow();
      c.start();
      await online;
      expect(c.state().nativeControls).toBe(true);
      expect(() => c.send('sid','unwatched',{},keyId)).toThrow();
      c.watch('sid');
      expect(() => c.send('sid','other',{},'other')).toThrow();
      expect(() => c.send('sid','full',{nativeFullAccess:true},keyId)).toThrow();
      const id = c.send('sid','once',{model:'mock',modelContextWindow:128000},keyId);
      expect(await restored).toMatchObject({sessionId:'sid',clientMessageId:id});
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(c.state().outbox).toBe(0);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({content:'once',options:{modelContextWindow:128000}});
      expect(delivered[0]).not.toHaveProperty('followUp');
    } finally { c.stop(); }
  });

  it('does not register SSH after the gateway disables host control', async () => {
    const sent: string[] = [];
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) => {
      wss.on('connection', (ws) => {
        ws.on('message', (raw) => sent.push(String(raw)));
        ws.send(JSON.stringify({ kind: 'cf_hello', keyId, host: { publicKey: 'fixture' }, policy }));
        ws.send(JSON.stringify({ kind: 'cf_policy', policy: { ...policy, host: false } }));
      });
    });
    const c = new GatewayClient(parseTicket(ticket('https://127.0.0.1:' + port)), [ROOT]);
    let hello: unknown;
    c.on('host-hello', (info) => { hello = info; });
    try {
      const disabled = new Promise<void>((resolve) => c.on('state', (s) => { if (s.policy?.host === false) resolve(); }));
      c.start();
      await disabled;
      expect(hello).toBeDefined();
      expect(c.acceptsHost(hello)).toBe(false);
      c.registerHost({ port: 22, username: 'local', hostname: 'PC', hostKey: 'fixture' });
      await new Promise((r) => setTimeout(r, 60));
      expect(sent).toEqual([]);
    } finally { c.stop(); }
  });
  it('accepts a certificate from the trusted root issued for the key\'s IP', async () => {
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'));
    expect(await me(port, [ROOT])).toBe('ok');
  });

  it('rejects a certificate issued for another IP, a self-signed one, and anything not from Let\'s Encrypt by default', async () => {
    const other = await gateway(fx('le/leaf-127.0.0.2.pem'), fx('le/leaf-127.0.0.2.key'));
    expect(await me(other, [ROOT])).toMatch(/IP|altnames|127\.0\.0\.1/i);
    const selfSigned = await gateway(fx('cert.pem'), fx('key.pem'));
    expect(await me(selfSigned, [ROOT])).not.toBe('ok');
    const good = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'));
    expect(await me(good)).not.toBe('ok');
  }, 20_000); // 只读请求失败会自动重试两次
});

describe('keys', () => {
  it('reads cf2 keys and asks for a fresh copy of old cf1 keys', () => {
    const t = parseTicket(ticket('https://203.0.113.7'));
    expect(t).toMatchObject({ origin: 'https://203.0.113.7', secret, name: 'test' });
    expect(t.id).toMatch(/^[a-f0-9]{16}$/);
    expect(() => parseTicket('cf1.' + Buffer.from('{}').toString('base64url'))).toThrow(OLD_KEY);
    expect(() => parseTicket('hello')).toThrow(/cf2/);
    expect(() => parseTicket('cf2.' + Buffer.from(JSON.stringify({ u: 'http://x', k: secret })).toString('base64url'))).toThrow(/地址/);
  });
});

/** 有丢包的线路：前 lost 条连接一直没有回音，之后的正常转发到 port */
function lossy(port: number, lost: number): Promise<{ port: number; count(): number }> {
  let count = 0;
  const s = createTcpServer((c) => {
    c.on('error', () => undefined);
    if (++count <= lost) return void c.resume();
    const up = connectTcp(port, '127.0.0.1');
    up.on('error', () => undefined);
    c.pipe(up).pipe(c);
    c.on('close', () => up.destroy());
  });
  servers.push(s);
  return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve({ port: (s.address() as { port: number }).port, count: () => count })));
}

describe('connecting over a lossy line', () => {
  const cert = () => [fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key')] as const;

  it('starts another connection when the first gets no answer, and opens exactly one WebSocket', async () => {
    let opened = 0;
    const port = await gateway(...cert(), (wss) =>
      wss.on('connection', (ws) => {
        opened++;
        ws.send(JSON.stringify({ kind: 'cf_hello', keyId, host: null }));
      }),
    );
    const line = await lossy(port, 2);
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${line.port}`)), [ROOT]);
    const at = Date.now();
    const connected = new Promise<void>((r) => c.on('state', () => c.state().status === 'connected' && r()));
    c.start();
    await connected;
    expect(Date.now() - at).toBeLessThan(3_000);
    // 握手阶段的时限不能留在连好的长连接上，否则空闲几秒就会断
    expect((c as unknown as { ws: { _socket: { timeout?: number } } }).ws._socket.timeout ?? 0).toBe(0);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(opened).toBe(1);
    expect(line.count()).toBe(3);
    expect(c.state().status).toBe('connected');
    c.stop();
  }, 15_000);

  it('does the same for ordinary requests, and opens a single connection when the line is fine', async () => {
    const port = await gateway(...cert());
    const bad = await lossy(port, 1);
    const at = Date.now();
    expect(await me(bad.port, [ROOT])).toBe('ok');
    expect(Date.now() - at).toBeLessThan(2_000);
    const good = await lossy(port, 0);
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${good.port}`)), [ROOT]);
    await c.http('GET', '/v1/me');
    await c.http('GET', '/v1/me');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(good.count()).toBe(1);
  }, 15_000);

  it('keeps using one connection between status polls, and drops it once the main connection was lost', async () => {
    const line = await lossy(await gateway(...cert()), 0);
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${line.port}`)), [ROOT]);
    await c.http('GET', '/v1/me');
    await new Promise((r) => setTimeout(r, 6_500));
    await c.http('GET', '/v1/me');
    expect(line.count()).toBe(1);
    (c as unknown as { agent: { dropIdle(): void } }).agent.dropIdle();
    await c.http('POST', '/v1/me', {});
    expect(line.count()).toBe(2);
  }, 15_000);

  it('stop() abandons a connection that is still being set up', async () => {
    const port = await gateway(...cert());
    const line = await lossy(port, 99);
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${line.port}`)), [ROOT]);
    c.start();
    await new Promise((r) => setTimeout(r, 200));
    c.stop();
    await new Promise((r) => setTimeout(r, 1_200));
    expect(line.count()).toBe(1);
    expect(c.state().status).toBe('disconnected');
  }, 15_000);

  it('retries after an unexpected answer instead of hanging', async () => {
    let upgrades = 0;
    const s = createServer({ cert: cert()[0], key: cert()[1] });
    const wss = new WebSocketServer({ noServer: true });
    s.on('upgrade', (req, socket, head) => {
      if (++upgrades === 1) return void socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
      wss.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify({ kind: 'cf_hello', keyId, host: null })));
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${(s.address() as { port: number }).port}`)), [ROOT]);
    const connected = new Promise<void>((r) => c.on('state', () => c.state().status === 'connected' && r()));
    c.start();
    await connected;
    expect(upgrades).toBe(2);
    c.stop();
  }, 15_000);
});

describe('host control tunnel', () => {
  it('keeps independent tunnels with identical stream IDs and revokes only the affected Key', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cf-multi-'));
    const path = join(home, 'authorized_keys');
    const grants = new HostGrants(path);
    const auth = () => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).sort();
    const echo = createTcpServer(s => s.pipe(s));
    servers.push(echo);
    await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve));
    const streamId = 'ab'.repeat(16);
    const peers = new Map<string, WebSocket>();
    const echoed: string[] = [];
    const payload = (id: string) => Buffer.concat([Buffer.from(streamId, 'hex'), Buffer.from(id)]);
    const pub = (id: string) => 'ssh-ed25519 ' + id;
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), wss => {
      wss.on('connection', (ws, req) => {
        const id = req.headers.authorization === 'Bearer ' + secret ? keyId : b.id;
        peers.set(id, ws);
        ws.send(JSON.stringify({ kind: 'cf_hello', keyId: id, policy, keepTasksOnExit: true, host: { publicKey: pub(id) } }));
        ws.on('message', (raw, binary) => {
          if (binary) return void echoed.push(id + ':' + (raw as Buffer).subarray(16).toString());
          const f = JSON.parse(String(raw));
          if (f.type === 'cf.host.register') {
            ws.send(JSON.stringify({ kind: 'cf_host_ready', alias: id }));
            ws.send(JSON.stringify({ kind: 'cf_tunnel_open', streamId }));
          }
          if (f.type === 'cf.tunnel.ready') ws.send(payload(id));
        });
      });
    });
    const origin = 'https://127.0.0.1:' + port;
    const a = parseTicket(ticket(origin));
    const b = parseTicket('cf2.' + Buffer.from(JSON.stringify({ u: origin, k: 'B'.repeat(43) })).toString('base64url'));
    const pool = new Connections({
      grants, install: async () => {},
      status: async () => ({ state: 'ready', port: (echo.address() as { port: number }).port, username: 'me', hostname: 'PC', hostKey: 'test' }),
    }, vi.fn(), vi.fn(), vi.fn(), t => new GatewayClient(t, [ROOT]));
    const wait = (check: () => void) => vi.waitFor(check, { timeout: 7000 });
    try {
      const first = pool.connect(a);
      const second = pool.connect(b);
      await wait(() => expect(echoed.sort()).toEqual([a.id + ':' + a.id, b.id + ':' + b.id].sort()));
      expect(pool.state(a.id)?.host?.state).toBe('ready');
      expect(pool.state(b.id)?.host?.state).toBe('ready');
      expect(auth()).toEqual([pub(a.id), pub(b.id)].sort());
      expect(pool.connect(a)).toBe(first);
      const peerB = peers.get(b.id)!;
      peers.get(a.id)!.terminate();
      await wait(() => expect(auth()).toEqual([pub(b.id)]));
      await wait(() => expect(echoed).toHaveLength(3));
      expect(auth()).toHaveLength(2);
      peers.get(a.id)!.send(JSON.stringify({ kind: 'cf_policy', policy: { ...policy, host: false } }));
      await wait(() => expect(auth()).toEqual([pub(b.id)]));
      expect(pool.state(a.id)?.host?.state).toBe('offline');
      pool.disconnect(a.id);
      expect(peers.get(b.id)).toBe(peerB);
      peerB.send(payload('still-online'));
      await wait(() => expect(echoed).toContain(b.id + ':still-online'));
      expect(await second.detach()).toBe(true);
      pool.disconnect(b.id);
      expect(auth()).toEqual([]);
    } finally {
      for (const c of pool.clients()) pool.disconnect(c.ticket.id);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('drops stale host grants after a disconnect during the sshd readiness check', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cf-pending-'));
    const path = join(home, 'authorized_keys');
    const grants = new HostGrants(path);
    grants.add('a', 'ssh-ed25519 AAAA');
    grants.add('b', 'ssh-ed25519 AAAA');
    grants.remove('a');
    expect(readFileSync(path, 'utf8')).toBe('ssh-ed25519 AAAA\n');
    expect(() => grants.add('c', 'ssh-ed25519 AAAA\nssh-ed25519 BBBB')).toThrow();
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), wss => {
      wss.on('connection', ws => ws.send(JSON.stringify({ kind: 'cf_hello', keyId, policy, host: {publicKey:'ssh-ed25519 CCCC'} })));
    });
    let release: (() => void) | undefined;
    const pool = new Connections({
      grants, install: async () => {},
      status: async () => {
        await new Promise<void>(resolve => { release = resolve; });
        return { state: 'ready', port: 22, username: 'me', hostname: 'PC', hostKey: 'test' };
      },
    }, vi.fn(), vi.fn(), vi.fn(), t => new GatewayClient(t, [ROOT]));
    try {
      pool.connect(parseTicket(ticket('https://127.0.0.1:' + port)));
      await vi.waitFor(() => expect(release).toBeDefined(), {timeout:5000});
      pool.disconnect(keyId);
      release!();
      await new Promise(r => setImmediate(r));
      expect(readFileSync(path, 'utf8')).toBe('ssh-ed25519 AAAA\n');
    } finally {
      pool.disconnect(keyId);
      rmSync(home, {recursive:true,force:true});
    }
  });

  it('confirms unsupported gateways, permits cancellation and fans out exit actions', async () => {
    const peer = (supports: boolean) => ({
      state: () => ({ status: 'connected' as const, keyId, outbox: 0, attempts: 0 }),
      canKeepTasks: () => supports, stopAll: vi.fn(async () => true), detach: vi.fn(async () => true),
    });
    const a = peer(true), b = peer(false);
    expect(chooseExit('keep', [a], () => 1)).toBe('keep');
    expect(chooseExit('keep', [a,b], () => 1)).toBe('cancel');
    for (const [i, result] of ['stop','keep','cancel'].entries()) {
      expect(chooseExit('ask', [a,b], () => i)).toBe(result);
    }
    expect(await finishTasks([a,b], 'keep')).toBe(0);
    expect(a.detach).toHaveBeenCalledOnce();
    expect(b.detach).not.toHaveBeenCalled();
    expect(a.stopAll).not.toHaveBeenCalled();
    a.stopAll.mockRejectedValueOnce(new Error('offline'));
    expect(await finishTasks([a,b], 'stop')).toBe(1);
    expect(b.stopAll).toHaveBeenCalledOnce();
  });

  it('carries an ssh connection over the main WebSocket as binary frames', async () => {
    // "电脑上的 sshd"：回显服务
    const echo = createTcpServer((s) => s.pipe(s));
    servers.push(echo);
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const streamId = 'ab'.repeat(16);
    const result = new Promise<{ echoed: string; closed: boolean }>((resolve, reject) => {
      setTimeout(() => reject(new Error('timeout')), 5000);
      void gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) =>
        wss.on('connection', (ws) => {
          ws.send(JSON.stringify({ kind: 'cf_hello', keyId, host: null }));
          let echoed = '';
          ws.on('message', (raw, isBinary) => {
            if (isBinary) {
              const buf = raw as Buffer;
              expect(buf.subarray(0, 16).toString('hex')).toBe(streamId);
              echoed += String(buf.subarray(16));
              if (echoed === 'hello-tunnel') ws.send(JSON.stringify({ kind: 'cf_tunnel_close', streamId }));
              return;
            }
            const f = JSON.parse(String(raw)) as Frame;
            if (f.type === 'cf.host.register') ws.send(JSON.stringify({ kind: 'cf_tunnel_open', streamId }));
            if (f.type === 'cf.tunnel.ready') ws.send(Buffer.concat([Buffer.from(streamId, 'hex'), Buffer.from('hello-tunnel')]));
            if (f.type === 'cf.tunnel.close') resolve({ echoed, closed: true });
          });
        }),
      ).then((port) => {
        const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${port}`)), [ROOT]);
        c.on('host-hello', () => c.registerHost({ port: (echo.address() as { port: number }).port, username: 'me', hostname: 'PC', hostKey: 'ssh-ed25519 AAAA' }));
        c.start();
      });
    });
    expect(await result).toEqual({ echoed: 'hello-tunnel', closed: true });
  });
});

describe('waking from sleep', () => {
  it('keeps a single connection when resume, unlock and network-online arrive together', async () => {
    // 像真网关一样：同一把 Key 的新连接把旧连接以 4002 挤下线
    let connections = 0;
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) =>
      wss.on('connection', (ws) => {
        connections++;
        for (const other of wss.clients) if (other !== ws) other.close(4002, 'key in use on another computer');
        ws.send(JSON.stringify({ kind: 'cf_hello', keyId, host: null }));
      }),
    );
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${port}`)), [ROOT]);
    const statuses: string[] = [];
    const wait = (status: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for ' + status + ': ' + statuses.join(','))), 5000);
        const on = () => {
          if (c.state().status !== status) return;
          clearTimeout(timer);
          c.off('state', on);
          resolve();
        };
        c.on('state', on);
      });
    c.on('state', () => statuses.push(c.state().status));
    c.start();
    await wait('connected');

    // 睡眠后旧连接看起来已经很久没动静 → resume；退避到点开始重连的那一刻，解锁和网络恢复又各来一次
    (c as unknown as { lastTraffic: number }).lastTraffic = 0;
    let reconnects = 0;
    c.on('state', () => {
      if (c.state().status === 'reconnecting' && ++reconnects === 2) {
        c.nudge();
        c.nudge();
      }
    });
    c.nudge(true);
    await wait('connected');
    await new Promise((r) => setTimeout(r, 300));
    expect(connections).toBe(2);
    expect(c.state().status).toBe('connected');
    expect(statuses).not.toContain('disconnected');
    c.stop();
  });
});

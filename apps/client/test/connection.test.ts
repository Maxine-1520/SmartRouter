// 0.18.0 起的连接方式：只信任 Let's Encrypt 根证书并核对 IP；cf2. Key；回连数据经主连接传输。
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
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
      const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) => {
        wss.on('connection', (ws) => {
          ws.on('message', (raw) => sent.push(String(raw)));
          const first = ++handshakes === 1;
          ws.send(JSON.stringify({ kind: 'cf_hello', keyId, policy: first ? policy : undefined }));
          if (first) ws.close();
        });
      });
      const c = new GatewayClient(parseTicket(ticket('https://127.0.0.1:' + port)), [ROOT], surface);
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

describe('host control tunnel', () => {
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

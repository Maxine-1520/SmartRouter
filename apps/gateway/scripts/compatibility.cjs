#!/usr/bin/env node
'use strict';
// Windows: call docs\local\dev-env.cmd && node apps\gateway\scripts\compatibility.cjs
// Exercise the unmodified gateway, ticket parsers and connection layers from BOTH trees.
// No installed client, live ticket, packaged web assets, real CloudCLI or model is needed.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { build } = require('esbuild');
const { WebSocket, WebSocketServer } = require('ws');

const root = resolve(__dirname, '../../..');
const baseline = '506e4ac4e9973a7623e7adcf025d6f17a298a496';
const fixtures = join(root, 'apps/gateway/test/fixtures/le');
const ca = fs.readFileSync(join(fixtures, 'root.pem'), 'utf8');
const ip = '127.0.0.1';
const mkdir = path => { fs.mkdirSync(path, { recursive: true }); return path; };

function extractBaseline(directory) {
  const opts = { cwd: root, windowsHide: true, maxBuffer: 32 * 1024 * 1024 };
  const input = execFileSync('git', ['archive', '--format=tar', baseline,
    'apps/client/src/main', 'apps/client/src/shared', 'apps/mobile/web/src',
    'apps/gateway/src', 'packages/core/src'], opts);
  execFileSync('tar', ['-xf', '-', '-C', mkdir(directory)], { ...opts, input });
}

async function compile(dir, current) {
  // The generated site is unrelated to these endpoints. Supply an empty asset manifest
  // in memory, leaving both the main tree and parallel builds untouched.
  const contents = [
    "export { Gateway, GATEWAY_VERSION } from './apps/gateway/src/server';",
    "export { digestOf } from './apps/gateway/src/state';",
    "export { GatewayClient } from './apps/client/src/main/gateway';",
    "export { parseTicket } from './apps/client/src/main/ticket';",
    "export { MobileGateway } from './apps/mobile/web/src/gateway';",
    "export { parseTicket as parseMobile } from './apps/mobile/web/src/ticket';",
    current ? "export { SessionCache } from './apps/client/src/shared/chat-sessions';" : '',
  ].join('\n');
  const result = await build({
    stdin: { contents, loader: 'ts', resolveDir: dir }, bundle: true, platform: 'node',
    format: 'cjs', target: 'node22', external: ['ws'], write: false, plugins: [{
      name: 'compatibility',
      setup(b) {
        b.onResolve({ filter: /^\.\/webassets\.generated\.js$/ }, () => ({ path: 'empty', namespace: 'site' }));
        b.onLoad({ filter: /.*/, namespace: 'site' }, () => ({ contents: 'export const WEB_ASSETS = {};' }));
        b.onResolve({ filter: /^\.\/native$/ }, args => {
          if (args.importer === join(dir, 'apps/mobile/web/src/gateway.ts'))
            return { path: join(dir, 'apps/mobile/web/src/native-browser.ts') };
        });
      },
    }],
  });
  const out = { exports: {} };
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(out, out.exports, require);
  return out.exports;
}

function browser(origin) {
  // native-browser.ts uses relative same-origin paths and the browser trust store.
  // Provide only those Node equivalents, with the same IP and fixture CA checks as desktop.
  const target = new URL(origin);
  assert.equal(target.hostname, ip);
  globalThis.location = target;
  globalThis.WebSocket = class extends WebSocket {
    constructor(url, protocols) {
      const peer = new URL(url);
      assert.equal(peer.host, target.host);
      assert.equal(peer.protocol, 'wss:');
      super(url, protocols, { ca });
      // Browsers never expose the HTTP status of a rejected WSS upgrade to onclose.
      // ws additionally emits EventEmitter.error, which a browser does not throw.
      this.on('error', () => {});
    }
  };
  globalThis.fetch = (path, options) => {
    if (!String(path).startsWith('/')) return fetchUpstream(path, options);
    const url = new URL(path, origin);
    assert.equal(url.origin, origin);
    return new Promise((resolve, reject) => {
      // Browser fetch supplies the byte length for string/byte payloads, including DELETE.
      const headers = { ...options.headers };
      if (options.body !== undefined) headers['content-length'] = Buffer.byteLength(options.body);
      const req = https.request(url, { method: options.method, headers, ca,
        signal: options.signal, agent: false }, res => {
        const data = [];
        res.on('data', d => data.push(d));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, text: async () => Buffer.concat(data).toString() }));
      });
      req.on('error', reject);
      req.end(options.body);
    });
  };
}

const realFetch = globalThis.fetch;
let upstreamUrl;
function fetchUpstream(url, options) {
  assert.equal(new URL(url).origin, upstreamUrl, 'HTTP must stay on the isolated fixture');
  return realFetch(url, options);
}
const wait = async (check, reason, ms = 6500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await delay(15);
  }
  throw Error('timeout: ' + reason);
};

async function fixture() {
  const projects = [], sessions = new Map(), dispatches = [];
  const app = http.createServer((req, res) => {
    req.resume();
    const path = new URL(req.url, 'http://localhost').pathname;
    const send = (data, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (path === '/api/auth/login') return send({ success: true, token: 'offline' });
    if (req.headers.authorization !== 'Bearer offline') return send({}, 401);
    if (path === '/api/projects') return send(projects);
    if (path === '/api/providers/sessions/running') return send({ success: true, data: { sessions: [] } });
    const match = /^\/api\/providers\/sessions\/([\w-]+)(\/messages)?$/.exec(path);
    const p = match && sessions.get(match[1]);
    if (p) {
      const data = match[2] ? { messages: [{ kind: 'text', role: 'assistant', content: 'history-' + match[1] }],
        total: 1, hasMore: false } : { project: { path: p.path }, sessionId: match[1], provider: 'codex' };
      return send({ success: true, data });
    }
    send({}, 404);
  });
  const wss = new WebSocketServer({ server: app, path: '/ws' });
  wss.on('connection', ws => {
    const reply = data => ws.send(JSON.stringify(data));
    ws.on('message', raw => {
      const f = JSON.parse(String(raw));
      if (f.type === 'chat.subscribe') for (const t of f.sessions)
        reply({ kind: 'chat_subscribed', sessionId: t.sessionId, isProcessing: false });
      if (f.type !== 'chat.send') return;
      dispatches.push(f);
      reply({ kind: 'stream_delta', sessionId: f.sessionId, seq: 1, content: 'fixture-' + f.sessionId });
      reply({ kind: 'complete', sessionId: f.sessionId, seq: 2 });
    });
  });
  await new Promise((ok, fail) => { app.on('error', fail); app.listen(0, ip, ok); });
  upstreamUrl = 'http://' + ip + ':' + app.address().port;
  return { projects, sessions, dispatches,
    async close() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      app.closeAllConnections();
      await new Promise(resolve => app.close(resolve));
    },
  };
}

function register(gateway, api, upstream, n) {
  const secret = randomBytes(32).toString('base64url');
  const { id } = gateway.state.issue(api.digestOf(secret), 'compatibility fixture');
  gateway.manage({ op: 'keys.update', id, providers: ['codex'],
    policy: { host: false, files: false, native: false, codexWorkspaceOnly: true } });
  const session = 'fixture-session-' + n;
  const projectId = 'project-' + n;
  const path = mkdir(join(gateway.config.workRoot, id, 'compat-' + n.toString(16).padStart(6, '0')));
  const project = { path, projectId, displayName: 'case-' + n,
    sessions: [{ id: session, provider: 'codex', messageCount: 1 }] };
  upstream.projects.push(project);
  upstream.sessions.set(session, project);
  gateway.state.assignProject(id, path);
  gateway.ownership.invalidate?.();
  return { secret, id, projectId, session, path };
}

// Drop only one outgoing acknowledgement. The real TLS transport remains connected
// until we have verified the upstream completed the command, then we cut the socket.
function traceHub(gateway) {
  const peers = new Map();
  const original = gateway.hub.attach.bind(gateway.hub);
  gateway.hub.attach = (ws, key, ...args) => {
    const log = peers.get(key.id) ?? { incoming: [], hellos: [], dropped: 0 };
    peers.set(key.id, log);
    log.ws = ws;
    ws.on('message', d => log.incoming.push(JSON.parse(String(d))));
    const send = ws.send.bind(ws);
    ws.send = (data, ...rest) => {
      const f = JSON.parse(String(data));
      if (f.kind === 'cf_hello') log.hellos.push(f);
      if (log.loseAck && f.kind === 'cf_dispatched') {
        log.loseAck = false;
        log.dropped++;
        return;
      }
      return send(data, ...rest);
    };
    return original(ws, key, ...args);
  };
  return peers;
}

async function clientFor(api, surface, origin, key) {
  const mobile = surface === 'mobile';
  const ticket = 'cf2.' + Buffer.from(JSON.stringify({ u: origin, k: key.secret, n: 'offline' })).toString('base64url');
  const conn = mobile ? new api.MobileGateway(await api.parseMobile(ticket))
    : new api.GatewayClient(api.parseTicket(ticket), [ca], surface);
  const frames = [];
  if (mobile) conn.onFrame(f => frames.push(f));
  else conn.on('frame', f => frames.push(f));
  assert.equal(conn.state().keyId, key.id);
  conn.start();
  const connected = () => conn.state().status === 'connected';
  try {
    await wait(connected, 'client handshake');
  } catch (err) {
    const state = conn.state();
    conn.stop();
    throw Error(err.message + ' ' + state.status + ' ' + state.error);
  }
  const get = path => conn.http('GET', '/v1/' + path);
  const next = (kind, mid) => wait(() => frames.find(f => f.kind === kind && (!mid || f.clientMessageId === mid)), kind);
  return { conn, frames, get, next, connected };
}

async function denied(promise, status, code) {
  await assert.rejects(promise, e => {
    assert.equal(e.status, status, e.message);
    if (code) assert.equal(e.code, code);
    return true;
  });
}

// A WSS failure is opaque to browsers. A still-authorized /me must preserve watches
// and recover even after a rejected upgrade, unlike the subsequent true revocation.
async function checkTransientUpgrade(gateway, peer, conn, key) {
  const { server } = gateway;
  const handlers = server.listeners('upgrade');
  let interrupted = false;
  let probes = 0;
  const count = req => { if (req.url === '/v1/me') probes++; };
  // Fail a single TLS upgrade as a restarting server would, before authentication.
  function once(req, socket, head) {
    if (!interrupted) {
      interrupted = true;
      socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    } else {
      for (const handle of handlers) handle.call(server, req, socket, head);
    }
  }
  for (const handler of handlers) server.off('upgrade', handler);
  server.on('upgrade', once);
  server.on('request', count);
  try {
    conn.watch(key.session);
    peer.ws.terminate();
    await wait(() => interrupted && probes && conn.state().status === 'connected', 'recover transient upgrade');
    assert.equal(peer.hellos.length, 2);
    assert.equal(probes, 1);
    assert(conn.watched.has(key.session));
  } finally {
    server.off('upgrade', once);
    server.off('request', count);
    for (const handler of handlers) server.on('upgrade', handler);
  }
}

async function exercise(pair, clientApi, surface, a, b) {
  const { gateway, upstream, origin, peers, modern } = pair;
  const { conn, frames, next, get, connected } = await clientFor(clientApi, surface, origin, a);
  const log = peers.get(a.id);
  const sid = a.session;
  const history = id => get('sessions/' + id + '/messages?limit=80&offset=0');
  const visible = async () => (await get('projects')).projects;
  const rejectSend = async (id, options, code) => {
    const count = upstream.dispatches.length;
    const mid = conn.send(id, 'must not dispatch', options);
    const error = await next('protocol_error', mid);
    assert.equal(error.code, code);
    assert(error.error, code + ' should give a user-facing reason');
    assert.equal(conn.state().outbox, 0);
    assert.equal(upstream.dispatches.length, count);
  };
  try {
    const hello = log.hellos[0];
    assert.equal(hello.keyId, a.id);
    assert.equal(hello.streamResume === true, modern);
    assert.equal(hello.artifacts === true, modern);
    const me = await get('me');
    assert.equal(me.keyId, a.id);
    assert.equal(me.policy.host, false);
    if (clientApi.SessionCache) {
      assert.equal(conn.state().artifacts, modern);
      assert.equal(conn.state().contextRevision, modern ? gateway.state.contextRevision : undefined);
    }
    const list = await visible();
    assert.deepEqual(list.map(p => p.projectId), [a.projectId]);
    assert.equal(list[0].folderRevision, modern ? 0 : undefined);
    assert(JSON.stringify(await history(sid)).includes('history-' + sid));
    await denied(history(b.session), 404);
    const folder = '/v1/projects/' + a.projectId + '/folder';
    await denied(conn.http('PUT', folder, { folder: 'C:\\offline' }), 403, 'HOST_DISABLED');
    await denied(conn.http('DELETE', folder, { expectedRevision: 0 }), modern ? 403 : 404);
    assert.equal((await visible())[0].localFolder, null);
    await denied(get('projects/' + a.projectId + '/files'), 403, 'FILES_DISABLED');
    await denied(conn.http('POST', '/v1/projects/' + a.projectId + '/artifacts/resolve',
      { sessionId: sid, path: 'example.txt' }), modern ? 403 : 404);
    if (modern) {
      const revision = gateway.state.contextRevision;
      const saved = gateway.manage({ op: 'context.update', policy: {
        revision, enabled: true, server: [{ engine: 'native', model: 'mock', maxWindow: 128000 + revision * 1000 }], keys: {},
      } });
      assert.equal(saved.revision, revision + 1);
      if (clientApi.SessionCache) await wait(() => conn.state().contextRevision === saved.revision, 'context update');
      const context = await get('context?engine=codex&model=mock');
      assert.equal(context.revision, gateway.state.contextRevision);
      await rejectSend(sid, { model: 'mock', folderRevision: 77 }, 'FOLDER_REVISION_CONFLICT');
      await rejectSend(sid, { model: 'mock', contextRevision: 77 }, 'INVALID_OPTIONS');
      await rejectSend(sid, { model: 'mock', modelContextWindow: 999999 }, 'INVALID_OPTIONS');
    } else {
      await denied(get('context?engine=codex&model=mock'), 404);
    }
    await rejectSend(sid, { model: 'mock', nativeFullAccess: true }, 'NATIVE_FULL_DENIED');
    await rejectSend(b.session, {}, 'SESSION_NOT_OWNED');
    conn.unwatch(b.session);
    conn.watch(sid);
    log.loseAck = true;
    const count = upstream.dispatches.length;
    const mid = conn.send(sid, 'offline compatibility', {
      model: 'mock', permissionMode: 'bypassPermissions', cwd: 'not-a-workspace',
      config: { model_context_window: 999999 }, model_context_window: 999999,
    });
    await next('complete');
    assert.equal(log.dropped, 1);
    assert.equal(conn.state().outbox, 1);
    assert.equal(upstream.dispatches.length, count + 1);
    const actual = upstream.dispatches.at(-1);
    assert.equal(actual.sessionId, sid);
    assert.equal(actual.options.permissionMode, 'acceptEdits');
    for (const field of ['cwd', 'config', 'model_context_window']) assert(!Object.hasOwn(actual.options, field));
    log.ws.terminate();
    await next('cf_duplicate', mid);
    assert(connected());
    assert.equal(conn.state().outbox, 0);
    assert.equal(log.hellos.length, 2);
    const attempts = log.incoming.filter(f => f.type === 'chat.send' && f.clientMessageId === mid);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.equal(attempts[0].options.contextRevision, modern && clientApi.SessionCache ? gateway.state.contextRevision : undefined);
    assert.equal(upstream.dispatches.length, count + 1);
    assert.equal(frames.filter(f => f.kind === 'stream_delta' && f.sessionId === sid).length, 1);

    if (modern) await checkTransfer(pair, { conn, get }, a);
    gateway.manage({ op: 'keys.update', id: a.id, providers: [] });
    await rejectSend(sid, { model: 'mock' }, 'PROVIDER_DENIED');
    // Exercise the actual shared cache against an HTTP 404 on project withdrawal.
    let record;
    if (clientApi.SessionCache) {
      const cache = new clientApi.SessionCache({ api: { history, interjections: async () => [] }, chat: conn },
        () => {}, () => {});
      cache.setOnline(true);
      record = cache.get(a.projectId, sid);
      await record.reload();
      assert(JSON.stringify(record.snapshot()).includes('history-' + sid));
    }
    gateway.state.unassignProject(a.id, a.path);
    await denied(history(sid), 404);
    if (record) {
      await record.reload();
      assert(record.disposed);
      assert.equal(record.snapshot().chat.items.length, 0);
    }
    assert.deepEqual(await visible(), []);
    gateway.manage({ op: 'keys.update', id: a.id, revoked: true });
    await wait(() => conn.state().status === 'disconnected', 'permanent revocation');
    assert.match(conn.state().error, /撤销|无效/);
    await denied(history(sid), 401, 'KEY_INVALID');
    assert(!frames.some(f => f.sessionId === b.session && f.kind === 'stream_delta'));
    const other = await clientFor(clientApi, surface, origin, b);
    try {
      assert.deepEqual((await other.get('projects')).projects.map(p => p.projectId), [b.projectId]);
      await denied(other.get('sessions/' + sid + '/messages'), 404);
      assert.equal(other.conn.state().outbox, 0);
      assert(!other.frames.some(f => f.sessionId === sid));
      if (clientApi.SessionCache) {
        if (surface === 'mobile') await checkTransientUpgrade(gateway, peers.get(b.id), other.conn, b);
        // Revoke while disconnected. The rejected upgrade is opaque in a browser.
        // Terminal state drops the renderer identity, all cached pages and follow-ups.
        peers.get(b.id).ws.terminate();
        await wait(() => other.conn.state().status === 'reconnecting', 'transport interrupted');
        other.conn.send(b.session, 'must be discarded on revocation', { model: 'mock' });
        assert.equal(other.conn.state().outbox, 1);
        gateway.manage({ op: 'keys.update', id: b.id, revoked: true });
        await wait(() => other.conn.state().status === 'disconnected', 'revocation during reconnect');
        assert.match(other.conn.state().error, /撤销|无效/);
        assert.equal(other.conn.state().outbox, 0);
        assert.equal(other.conn.state().artifacts, false);
        assert.equal(other.conn.state().nativeControls, false);
        assert.equal(other.conn.state().contextRevision, undefined);
        assert(!other.conn.watched.has(b.session));
        await denied(other.get('me'), 401, 'KEY_INVALID');
      } else if (surface === 'mobile') {
        // 0.49.0's browser code does not probe /me on an opaque failed upgrade.
        // Verify server denial independently. Label stale old UI as a known limitation.
        peers.get(b.id).ws.terminate();
        await wait(() => other.conn.state().status === 'reconnecting', 'legacy transport interrupted');
        gateway.manage({ op: 'keys.update', id: b.id, revoked: true });
        await denied(other.get('me'), 401, 'KEY_INVALID');
        await wait(() => other.conn.state().status === 'disconnected' || other.conn.state().attempts >= 3,
          'legacy browser rejection');
        assert.equal(peers.get(b.id).hellos.length, 1, 'revoked Key must not receive another handshake');
        if (other.conn.state().status !== 'disconnected') {
          console.warn('LIMIT legacy browser: gateway denied the revoked Key, reload the old site to clear cached views');
        }
      }
    } finally { other.conn.stop(); }
    assert.equal(upstream.dispatches.length, count + 1);
  } catch (error) {
    console.error('last frames', frames.slice(-8).map(f => [f.kind, f.code, f.sessionId]));
    throw error;
  } finally { conn.stop(); }
}

async function checkTransfer(pair, client, key) {
  const { gateway, rollback } = pair;
  const policy = { host: false, files: true, native: false, codexWorkspaceOnly: true, artifactDownload: true };
  gateway.manage({ op: 'keys.update', id: key.id, policy });
  const name = '兼容性 1.txt';
  const bytes = 'data-' + key.projectId;
  fs.writeFileSync(join(key.path, name), bytes);
  const path = 'projects/' + key.projectId;
  const file = await client.get(path + '/files?path=' + encodeURIComponent(name));
  assert.equal(file.content, bytes, 'ordinary file browsing must work independently');
  const request = client.conn.http('POST', '/v1/' + path + '/artifacts/resolve', { sessionId: key.session, path: name });
  if (rollback) {
    await denied(request, 403, 'ARTIFACT_DISABLED');
    for (const action of ['download', 'preview']) {
      await denied(client.get(path + '/artifacts/' + '0'.repeat(32) + '/' + action), 403, 'ARTIFACT_DISABLED');
    }
  } else {
    const metadata = await request;
    assert.equal(metadata.name, name);
    assert.equal(metadata.size, Buffer.byteLength(bytes));
    assert.equal(metadata.download, true);
    assert.equal(metadata.preview, false);
  }
}

async function checkRollback(pair, api, surface, key) {
  const client = await clientFor(api, surface, pair.origin, key);
  try {
    assert.equal(pair.peers.get(key.id).hellos[0].artifacts, false);
    assert.equal((await client.get('me')).artifacts, false);
    if (api.SessionCache) assert.equal(client.conn.state().artifacts, false);
    const page = await client.get('sessions/' + key.session + '/messages?offset=0&limit=80');
    assert(JSON.stringify(page).includes('history-' + key.session));
    await checkTransfer(pair, client, key);
  } finally {
    client.conn.stop();
  }
}

async function cases(dir, api, clients, modern, rollback = false) {
  const upstream = await fixture();
  const stateDir = mkdir(join(dir, 'state'));
  fs.copyFileSync(join(fixtures, 'leaf-127.0.0.1.pem'), join(stateDir, 'cert.pem'));
  fs.copyFileSync(join(fixtures, 'leaf-127.0.0.1.key'), join(stateDir, 'key.pem'));
  const gateway = new api.Gateway({
    listen: { host: ip, port: 0 }, tls: 'static', stateDir,
    workRoot: mkdir(join(dir, 'work')), sshDir: mkdir(join(dir, 'ssh')),
    assetsDir: mkdir(join(dir, 'assets')), claudeSettingsPath: join(dir, 'settings.json'),
    claudeProjectsDir: mkdir(join(dir, 'projects')), claudeSessionsDir: mkdir(join(dir, 'sessions')),
    codexHome: mkdir(join(dir, '.codex')), codexBin: false, agy: { bin: false },
    cloudcli: { baseUrl: upstreamUrl, username: 'fixture', password: 'fixture-only' },
    ...(rollback && { rollback: { historyIndex: false, artifactTransfer: false } }),
    memory: () => ({ usedBytes: 0, totalBytes: 100 * 1024 ** 3 }),
  });
  try {
    const peers = traceHub(gateway);
    let n = 0;
    const suite = [];
    for (const client of clients) for (const surface of ['desktop', 'vscode', 'mobile']) {
      const a = register(gateway, api, upstream, ++n);
      const b = register(gateway, api, upstream, ++n);
      suite.push({ a, b, client, surface });
    }
    await gateway.start();
    const origin = 'https://' + ip + ':' + gateway.port;
    browser(origin);
    for (const { a, b, client, surface } of suite) {
      const label = surface + ' (' + client.GATEWAY_VERSION + ' tree) -> gateway ' + api.GATEWAY_VERSION + (rollback ? ' rollback' : '');
      console.log('RUN ', label);
      const pair = { gateway, upstream, origin, modern, peers, rollback };
      if (rollback) await checkRollback(pair, client, surface, a);
      else await exercise(pair, client, surface, a, b);
      console.log('PASS', label);
    }
    assert.equal(upstream.dispatches.length, rollback ? 0 : suite.length);
  } finally {
    gateway.stop();
    await upstream.close();
  }
}

async function main() {
  const folder = fs.mkdtempSync(join(mkdir(join(root, '.cf-local/tmp')), 'compatibility-'));
  try {
    const home = mkdir(join(folder, 'home'));
    for (const name of ['HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA'])
      process.env[name] = home;
    for (const name of ['CF_TICKET_FILE', 'SSH_AUTH_SOCK', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CODEX_HOME'])
      delete process.env[name];
    const old = join(folder, 'baseline');
    extractBaseline(old);
    const legacy = await compile(old, false);
    const current = await compile(root, true);
    assert.equal(legacy.GATEWAY_VERSION, '0.49.0');
    console.log('Baseline', baseline, 'current', current.GATEWAY_VERSION);
    await cases(join(folder, 'old'), legacy, [current, legacy], false);
    await cases(join(folder, 'new'), current, [legacy, current], true);
    await cases(join(folder, 'rollback'), current, [legacy, current], true, true);
    console.log('PASS 12 TLS combinations, 12 lost acknowledgements, exactly 12 upstream dispatches, 6 rollback checks');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

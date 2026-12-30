import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactTransfers, supportsLocalView, type ArtifactHost, type FileTransport } from '../src/main/artifact-transfer';
import { GatewayClient } from '../src/main/gateway';
import type { ArtifactInfo, ArtifactTransfer } from '../src/shared/artifacts';
import type { ConnState } from '../src/shared/types';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL('../../gateway/test/fixtures/le/' + name, import.meta.url)), 'utf8');
const ref = { projectId: 'project-1', sessionId: 'cx-12345678', path: '结果 报告.txt' };
const text = Buffer.from('测试文本\nabc');
const meta = (extra?: Partial<ArtifactInfo>): ArtifactInfo => ({
  name: ref.path, projectId: ref.projectId, sourceProject: '离线测试', sourceProjectId: ref.projectId, crossProject: false,
  fileId: randomBytes(16).toString('hex'), size: text.length, mime: 'text/plain', kind: 'text', expiresAt: Date.now() + 60000,
  canOpen: true, preview: true, download: true, ...extra,
});
const request = (info: ArtifactInfo, action: ArtifactTransfer['action'] = 'save'): ArtifactTransfer =>
  ({ transferId: randomBytes(16).toString('hex'), fileId: info.fileId, projectId: info.projectId, action });
const directories: string[] = [];
const servers: Server[] = [];
const clients: GatewayClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  for (const folder of directories.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 4 });
});

function setup(item = meta()) {
  const dir = mkdtempSync(join(tmpdir(), 'artifact-client-'));
  directories.push(dir);
  const state: ConnState = { keyId: 'test', artifacts: true, status: 'connected', attempts: 0, outbox: 0,
    policy: { native: true, host: false, files: true, codexWorkspaceOnly: true, artifactDownload: true, artifactPreview: true, artifactCrossProject: true } };
  const close = vi.fn();
  const host: ArtifactHost = {
    downloads: () => dir, select: async name => join(dir, name), progress: vi.fn(),
    preview: vi.fn(async () => close), open: vi.fn(async () => undefined), reveal: vi.fn(), confirmOpen: vi.fn(async () => true),
  };
  const client: FileTransport = {
    state: () => state, http: async <T>() => item as T,
    artifactBytes: vi.fn(async () => (async function* () { yield text.subarray(0, 2); yield text.subarray(2); })()),
  };
  const store = new ArtifactTransfers(() => client, host);
  return { dir, state, host, store, client, close, item };
}

describe('桌面二进制传输和本机副本', () => {
  it('never overwrites files, uses a separate ID for opening and checks the saved version again', async () => {
    const { dir, host, store } = setup();
    const info = await store.resolve(ref);
    const original = join(dir, ref.path);
    writeFileSync(original, '原文件');
    const saved = await store.transfer(request(info));
    expect(saved.name).toBe('结果 报告 (1).txt');
    expect(readFileSync(original, 'utf8')).toBe('原文件');
    expect(readFileSync(saved.path!)).toEqual(text);
    expect(host.open).not.toHaveBeenCalled();
    await expect(store.local(saved.path!, 'open')).rejects.toThrow();
    await store.local(saved.localId!, 'reveal');
    expect(host.reveal).toHaveBeenCalledWith(saved.path);
    await store.local(saved.localId!, 'open');
    expect(host.confirmOpen).toHaveBeenCalledWith(saved.path);
    expect(host.open).toHaveBeenCalledWith(saved.path);
    writeFileSync(saved.path!, 'changed');
    await expect(store.local(saved.localId!, 'open')).rejects.toThrow('变化');
    expect(host.open).toHaveBeenCalledTimes(1);
    await expect(store.transfer(request(info, 'saveAs'))).rejects.toThrow('同名');
    expect(readdirSync(dir)).toHaveLength(2);
    host.select = async () => join(dir, '名称.exe');
    await expect(store.transfer(request(info, 'saveAs'))).rejects.toThrow('扩展名');
    host.select = async () => undefined;
    await expect(store.transfer(request(info, 'saveAs'))).rejects.toThrow('取消');
  });

  it.each(['replace', 'rewrite'])('rejects an equal-length %s of a pending download without deleting another file', async mode => {
    const { dir, client, store, host } = setup();
    const info = await store.resolve(ref);
    let original = '';
    const other = Buffer.alloc(text.length, 98);
    client.artifactBytes = async () => (async function* () {
      yield text;
      original = join(dir, readdirSync(dir).find(name => name.endsWith('.part'))!);
      if (mode === 'replace') renameSync(original, join(dir, 'original'));
      writeFileSync(original, other);
    })();
    await expect(store.transfer(request(info))).rejects.toThrow('变化');
    expect(host.open).not.toHaveBeenCalled();
    expect(readdirSync(dir)).not.toContain(ref.path);
    if (mode === 'replace') {
      expect(readFileSync(original)).toEqual(other);
      expect(readFileSync(join(dir, 'original'))).toEqual(text);
    } else expect(readdirSync(dir)).toEqual([]);
  });

  it('blocks cross-project use without matching confirmation, invalid IDs and revoked grants', async () => {
    const { store, state, client } = setup(meta({ crossProject: true, sourceProjectId: 'other' }));
    const info = await store.resolve(ref), req = request(info);
    for (const patch of [{}, { confirmedProjectId: 'wrong' }, { confirmedProjectId: 'other', projectId: 'other' },
      { confirmedProjectId: 'other', fileId: 'x' }, { confirmedProjectId: 'other', transferId: '..' }]) {
      await expect(store.transfer({ ...req, ...patch })).rejects.toThrow();
    }
    expect(client.artifactBytes).not.toHaveBeenCalled();
    const saved = await store.transfer({ ...req, confirmedProjectId: 'other' });
    state.policy!.artifactDownload = false;
    store.refresh();
    await expect(store.local(saved.localId!, 'open')).rejects.toThrow();
    await expect(store.transfer(req)).rejects.toThrow();
    expect(readFileSync(saved.path!)).toEqual(text);
  });

  it('confines previews, releases them on disconnect and never offers executable files to the shell', async () => {
    const { store, state, host, dir, close } = setup();
    const info = await store.resolve(ref);
    const result = await store.transfer(request(info, 'preview'));
    expect(result.path).toBeUndefined();
    expect(readdirSync(dir)).toHaveLength(0);
    expect(host.preview).toHaveBeenCalledWith(info, new Uint8Array(text), expect.anything());
    state.status = 'reconnecting';
    store.refresh();
    expect(close).toHaveBeenCalledOnce();
    const bad = setup(meta({ name: '脚本.cmd', kind: 'binary' }));
    const b = await bad.store.resolve(ref);
    expect(b).toMatchObject({ preview: false, canOpen: false });
    const saved = await bad.store.transfer(request(b));
    await expect(bad.store.local(saved.localId!, 'open')).rejects.toThrow();
    expect(bad.host.open).not.toHaveBeenCalled();
    for (const name of ['../file.txt', 'A:bad.exe', '文件\u202etxt.exe', 'nul.txt', 'f.', 'LPT1.pdf', 'file.txt:bad']) {
      await expect(setup(meta({ name })).store.resolve(ref)).rejects.toThrow();
    }
    expect(supportsLocalView(meta({ kind: 'pdf', name: '文件.pdf' }), Buffer.from('MZ'))).toBe(false);
    expect(supportsLocalView(meta(), Buffer.from('<script>'))).toBe(false);
    expect(supportsLocalView(meta({ kind: 'pdf', name: '原稿.pdf' }), Buffer.from('%PDF-1.4'))).toBe(true);
  });

  it.each(['short', 'extra', 'network', 'cancel', 'key', 'revoke', 'offline'])('cleans incomplete files after %s', async fail => {
    const { store, dir, state, client } = setup();
    const info = await store.resolve(ref), req = request(info);
    client.artifactBytes = async () => (async function* () {
      yield text.subarray(0, 1);
      if (fail === 'short') return;
      if (fail === 'network') throw Error('模拟中断');
      if (fail === 'cancel') store.cancel(req.transferId);
      if (fail === 'key') state.keyId = 'new';
      if (fail === 'revoke') state.policy!.artifactDownload = false;
      if (fail === 'offline') state.status = 'disconnected';
      yield fail === 'extra' ? text : text.subarray(1);
    })();
    await expect(store.transfer(req)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('saves and compares real HTTPS chunks with the pinned client, SSH disabled, without redirects', async () => {
    const data = randomBytes(2 * 1024 * 1024 + 13);
    const { store, client, state, dir, host, item } = setup(meta({
      kind: 'archive', size: data.length, name: '实验结果 压缩包.zip', mime: 'application/zip', preview: false, canOpen: false,
      crossProject: true, sourceProjectId: 'project_2',
    }));
    const seen: { method: string; url: string; auth: boolean; project?: string }[] = [];
    const secret = 'A'.repeat(43);
    let mode = 'normal';
    const server = createServer({ cert: fixture('leaf-127.0.0.1.pem'), key: fixture('leaf-127.0.0.1.key') }, (req, res) => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization === 'Bearer ' + secret,
        project: req.headers['x-sr-artifact-project'] as string | undefined });
      if (req.method === 'POST') return res.end(JSON.stringify(item));
      if (mode === 'redirect') { res.writeHead(302, { location: '/forbidden' }); return res.end(); }
      if (mode === 'mismatch') { res.writeHead(200, { 'content-length': '2' }); return res.end('no'); }
      res.writeHead(200, { 'content-length': data.length, 'content-type': 'application/octet-stream' });
      res.write(data.subarray(0, 1023));
      if (mode !== 'hang') res.end(data.subarray(1023));
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'https://127.0.0.1:' + (server.address() as {port: number}).port;
    const actual = new GatewayClient({ id: state.keyId!, name: 'test', origin, secret }, [fixture('root.pem')]);
    clients.push(actual);
    client.http = actual.http.bind(actual);
    client.artifactBytes = actual.artifactBytes.bind(actual);
    const info = await store.resolve(ref);
    const req = { ...request(info), confirmedProjectId: item.sourceProjectId };
    const local = await store.transfer(req);
    expect(seen.map(x => x.method)).toEqual(['POST', 'GET']);
    expect(seen.every(x => x.auth && !x.url.includes(secret))).toBe(true);
    expect(seen[1]!.project).toBe(item.sourceProjectId);
    expect(Buffer.compare(readFileSync(local.path!), data)).toBe(0);
    expect(host.progress).toHaveBeenLastCalledWith({ transferId: req.transferId, received: data.length, total: data.length });
    for (mode of ['redirect', 'mismatch']) await expect(store.transfer(req)).rejects.toThrow();
    expect(seen.some(x => x.url === '/forbidden')).toBe(false);
    mode = 'hang';
    host.progress = () => store.cancel(req.transferId);
    await expect(store.transfer(req)).rejects.toThrow('取消');
    expect(readdirSync(dir)).toEqual([item.name]);
  }, 15000);
});

// 在仓库根目录用客户端已安装的 Vitest 运行，见 apps/mobile 的 test:artifacts。
import { MobileArtifacts, type ArtifactPlatform } from '../web/src/artifacts';
import { browserArtifacts } from '../web/src/artifact-browser';
import { MobileGateway } from '../web/src/gateway';
import type { ArtifactInfo, ArtifactTransfer } from '../../client/src/shared/artifacts';

const sockets = vi.hoisted(() => [] as any[]);
vi.mock('../web/src/native', () => ({
  request: vi.fn(),
  openSocket: (_: unknown, __: unknown, handlers: unknown) => {
    sockets.push(handlers);
    return { close: vi.fn(), send: vi.fn() };
  },
}));

const key = 'a'.repeat(16), origin = 'https://192.0.2.1', ticket = { origin, secret: 'fake-token', id: key, name: '模拟' };
const ref = { projectId: 'p_1', sessionId: 's', path: '子目录/示例 1.txt' };
const bytes = new TextEncoder().encode('测试文本');
const policy = { files: true, native: true, codexWorkspaceOnly: true, host: false, artifactDownload: true, artifactPreview: true };
const metadata = (): ArtifactInfo => ({ fileId: 'b'.repeat(32), projectId: ref.projectId, sourceProjectId: ref.projectId,
  sourceProject: '项目', name: '示例 1.txt', kind: 'text', mime: 'text/plain', size: bytes.length, crossProject: false,
  download: true, preview: true, canOpen: true, expiresAt: Date.now() + 300000 });
const request = (): ArtifactTransfer => ({ fileId: metadata().fileId, projectId: ref.projectId, transferId: 'c'.repeat(32), action: 'preview' });
const response = (data = bytes, length = bytes.length, headers = {}) => new Response(data, { headers: { 'Content-Length': String(length), ...headers } });

function setup(platform: ArtifactPlatform = browserArtifacts) {
  const gateway = new MobileGateway(ticket);
  const artifacts = new MobileArtifacts(() => gateway, platform);
  gateway.onState(() => artifacts.changed());
  gateway.start();
  const socket = sockets.at(-1);
  socket.open();
  const emit = (frame: object) => socket.message(JSON.stringify(frame));
  emit({ kind: 'cf_hello', artifacts: true, policy, keyId: key });
  const info = metadata();
  const resolve = vi.spyOn(gateway, 'http').mockResolvedValue(info);
  return { gateway, info, emit, artifacts, resolve, socket };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('location', { origin });
  vi.stubGlobal('fetch', vi.fn(async () => response()));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sockets.length = 0;
});

it('只按当前握手启用，缺失能力或撤销读权限时不解析、不传输', async () => {
  const { gateway, artifacts, emit, resolve } = setup();
  expect(gateway.state().artifacts).toBe(true);
  emit({ kind: 'cf_hello', policy, keyId: key });
  expect(gateway.state().artifacts).toBe(false);
  await expect(artifacts.resolve(ref)).rejects.toThrow();
  emit({ kind: 'cf_hello', artifacts: true, policy: { ...policy, artifactDownload: false, artifactPreview: false }, keyId: key });
  await expect(artifacts.resolve(ref)).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('同源请求从引用解析至流式 UTF-8 预览，Key 只在请求头，进度保留字节数', async () => {
  const { artifacts, resolve } = setup();
  const events = vi.fn();
  const off = artifacts.onProgress(events);
  await artifacts.resolve(ref);
  expect(resolve).toHaveBeenCalledWith('POST', '/v1/projects/p_1/artifacts/resolve', { sessionId: ref.sessionId, path: ref.path });
  const req = request();
  await expect(artifacts.transfer(req)).resolves.toMatchObject({ name: '示例 1.txt', text: '测试文本', transferId: req.transferId });
  expect(fetch).toHaveBeenCalledWith('/v1/projects/p_1/artifacts/' + req.fileId + '/preview', expect.objectContaining({
    redirect: 'error', mode: 'same-origin', credentials: 'omit', cache: 'no-store',
    headers: expect.objectContaining({ authorization: 'Bearer ' + ticket.secret }),
  }));
  expect(events).toHaveBeenLastCalledWith({ transferId: req.transferId, received: bytes.length, total: bytes.length });
  off();
});

it('跨项目须先授权再确认；拒绝篡改的解析值、错误项目和过期 ID', async () => {
  const { artifacts, info, emit } = setup();
  Object.assign(info, { sourceProjectId: 'p-2', crossProject: true });
  await expect(artifacts.resolve(ref)).rejects.toThrow();
  emit({ kind: 'cf_policy', policy: { ...policy, artifactCrossProject: true } });
  const view = await artifacts.resolve(ref);
  view.crossProject = false;
  const req = request();
  await expect(artifacts.transfer(req)).rejects.toThrow(/确认/);
  await expect(artifacts.transfer({ ...req, projectId: 'p-2', confirmedProjectId: 'p-2' })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await artifacts.transfer({ ...req, confirmedProjectId: 'p-2' });
  expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    headers: expect.objectContaining({ 'X-SR-Artifact-Project': 'p-2' }),
  }));
  vi.setSystemTime(Date.now() + 300001);
  await expect(artifacts.transfer({ ...req, confirmedProjectId: 'p-2' })).rejects.toThrow();
});

it.each(['短包', '超长', '声明错误', '压缩', '重定向', '网关错误', '错误来源'])('拒绝 %s 且不返回残缺内容', async mode => {
  const { artifacts } = setup();
  await artifacts.resolve(ref);
  if (mode === '错误来源') vi.stubGlobal('location', { origin: 'https://192.0.2.2' });
  const bad = mode === '短包' ? response(bytes.slice(1)) : mode === '超长' ? response(new Uint8Array(30))
    : mode === '声明错误' ? response(bytes, 200) : mode === '压缩' ? response(bytes, bytes.length, { 'Content-Encoding': 'gzip' })
    : mode === '重定向' ? new Response(null, { status: 302, headers: { location: 'https://example.invalid' } })
    : new Response(JSON.stringify({ error: { message: '文件已变化' } }), { status: 403 });
  vi.mocked(fetch).mockResolvedValueOnce(bad);
  await expect(artifacts.transfer(request())).rejects.toThrow();
  if (mode === '错误来源') expect(fetch).not.toHaveBeenCalled();
});

it.each(['cancel', 'revoke', 'disconnect', 'projects'])('传输中 %s 会中止读取，不能发布临时副本', async mode => {
  const { artifacts, emit, socket } = setup();
  await artifacts.resolve(ref);
  let started!: () => void;
  const next = new Promise<void>(ok => { started = ok; });
  const cancel = vi.fn();
  const body = new ReadableStream({ pull() { started(); }, cancel });
  vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { headers: { 'content-length': String(bytes.length) } }));
  const req = request();
  const result = artifacts.transfer(req);
  await next;
  await expect(artifacts.transfer(req)).rejects.toThrow();
  if (mode === 'cancel') artifacts.cancel(req.transferId);
  if (mode === 'revoke') emit({ kind: 'cf_policy', policy: { ...policy, artifactPreview: false } });
  if (mode === 'disconnect') socket.closed(1006, '断线');
  if (mode === 'projects') artifacts.reset();
  await expect(result).rejects.toThrow();
  expect(cancel).toHaveBeenCalled();
});

it('不接受旧连接晚到的元数据，严禁越界和危险类型预览', async () => {
  const { artifacts, info, resolve } = setup();
  let finish!: (result: ArtifactInfo) => void;
  resolve.mockReturnValueOnce(new Promise(ok => { finish = ok; }));
  const late = artifacts.resolve(ref);
  artifacts.reset();
  finish(info);
  await expect(late).rejects.toThrow();
  for (const patch of [{ kind: 'image', mime: 'image/svg+xml' }, { kind: 'text', mime: 'text/html' }, { size: 16 * 1024 * 1024 + 1 }]) {
    Object.assign(info, metadata(), patch);
    await artifacts.resolve(ref);
    await expect(artifacts.transfer(request())).rejects.toThrow();
  }
  info.size = 256 * 1024 * 1024 + 1;
  await expect(artifacts.resolve(ref)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it('已创建的预览地址在关闭和断线时回收', async () => {
  const { info, artifacts, socket } = setup();
  Object.assign(info, { kind: 'image', mime: 'image/png', name: 'a.png' });
  const png = new Uint8Array(bytes.length);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  vi.mocked(fetch).mockImplementation(async () => response(png));
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  await artifacts.resolve(ref);
  const first = await artifacts.transfer(request());
  expect(first.previewUrl).toMatch(/^blob:/);
  artifacts.release(first.transferId);
  expect(revoke).toHaveBeenCalledWith(first.previewUrl);
  const second = await artifacts.transfer(request());
  socket.closed(1006, '断线');
  expect(revoke).toHaveBeenCalledWith(second.previewUrl);
});

it('浏览器默认下载只交接完整 Blob，另存为先确认再写入，系统分享收到原字节', async () => {
  const { artifacts, info } = setup();
  let handoff!: Blob;
  const click = vi.fn(), remove = vi.fn();
  const anchor = { download: '', click, remove };
  vi.stubGlobal('document', { createElement: () => anchor, body: { appendChild: vi.fn() } });
  vi.spyOn(URL, 'createObjectURL').mockImplementation(b => { handoff = b as Blob; return 'blob:fixture'; });
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  await artifacts.resolve(ref);
  await artifacts.transfer({ ...request(), action: 'save' });
  expect(click).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(anchor).toMatchObject({ href: 'blob:fixture', download: info.name });
  expect(handoff.type).toBe('application/octet-stream');
  expect(new Uint8Array(await handoff.arrayBuffer())).toEqual(bytes);
  const share = vi.fn(async () => {});
  vi.stubGlobal('navigator', { userActivation: { isActive: true }, canShare: () => true, share });
  await artifacts.transfer({ ...request(), action: 'share' });
  const file = share.mock.calls[0][0].files[0];
  expect(file.name).toBe(info.name);
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  const saved: number[] = [];
  const createWritable = vi.fn(async () => new WritableStream({ write(b) { saved.push(...b); } }));
  vi.stubGlobal('showSaveFilePicker', vi.fn(async () => ({ name: '新名称.txt', createWritable })));
  const result = await artifacts.transfer({ ...request(), action: 'saveAs' });
  expect(result.name).toBe('新名称.txt');
  expect(saved).toEqual([...bytes]);
  vi.mocked(fetch).mockResolvedValueOnce(response(bytes.slice(1)));
  await expect(artifacts.transfer({ ...request(), action: 'saveAs' })).rejects.toThrow();
  expect(createWritable).toHaveBeenCalledTimes(1);
  artifacts.reset();
  expect(revoke).toHaveBeenCalledWith('blob:fixture');
});

it('切换 Key、变更权限均不能继续使用旧文件 ID，未授权的动作不能靠改返回值开启', async () => {
  const { artifacts, emit, info } = setup();
  info.download = false;
  const copy = await artifacts.resolve(ref);
  copy.download = true;
  await expect(artifacts.transfer({ ...request(), action: 'save' })).rejects.toThrow();
  emit({ kind: 'cf_policy', policy: { ...policy, artifactPreview: false } });
  emit({ kind: 'cf_policy', policy });
  await expect(artifacts.transfer(request())).rejects.toThrow();
  await artifacts.resolve(ref);
  emit({ kind: 'cf_hello', policy, artifacts: true, keyId: 'other-key' });
  await expect(artifacts.transfer(request())).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['image', 'image/png', 'image.png', '<html>'],
  ['pdf', 'application/pdf', 'test.pdf', '<svg />'],
  ['text', 'text/plain', 'test.txt', '#!/bin/sh'],
  ['csv', 'text/csv', 'test.csv', '<script>alert(1)</script>'],
])('不因扩展名和类型正确而显示伪装的 %s', async (kind, mime, name, content) => {
  const { artifacts, info } = setup();
  const body = new TextEncoder().encode(content);
  Object.assign(info, { kind, mime, name, size: body.length });
  vi.mocked(fetch).mockResolvedValueOnce(response(body, body.length));
  await artifacts.resolve(ref);
  await expect(artifacts.transfer(request())).rejects.toThrow();
});

it('Android 桥不传文件正文，图片/文本只在私有来源取一次二进制，PDF 和分享留给 Android，支持原生取消', async () => {
  const calls: Record<string, unknown>[] = [];
  let hold = false;
  const host: any = { addEventListener() {}, SRNative: { beat() {}, call(raw: string) {
    const args = JSON.parse(raw);
    calls.push(args);
    if (args.op === 'artifactStart' && !hold) queueMicrotask(() => {
      host.__srNative.progress(args.id, args.size);
      host.__srNative.resolve(args.id, true, JSON.stringify({ name: args.name, binary: args.action === 'preview' && args.kind !== 'pdf' }));
    });
    return JSON.stringify({ ok: true });
  } } };
  vi.stubGlobal('window', host);
  vi.stubGlobal('document', { addEventListener() {} });
  const { artifactPlatform } = await vi.importActual<typeof import('../web/src/native')>('../web/src/native');
  const { artifacts, info } = setup(artifactPlatform);
  await artifacts.resolve(ref);
  await expect(artifacts.transfer(request())).resolves.toMatchObject({ text: '测试文本' });
  expect(fetch).toHaveBeenCalledWith('/_sr_preview', expect.objectContaining({ mode: 'same-origin',
    redirect: 'error', headers: { 'X-SR-Preview': request().transferId } }));
  expect(calls.find(c => c.op === 'artifactStart')).toMatchObject({ fileId: request().fileId, origin, projectId: info.projectId });
  expect(calls.find(c => c.op === 'artifactStart')).not.toHaveProperty('path');
  Object.assign(info, { name: '文档.pdf', mime: 'application/pdf', kind: 'pdf' });
  await artifacts.resolve(ref);
  await expect(artifacts.transfer(request())).resolves.toEqual({ transferId: request().transferId, name: info.name });
  await artifacts.transfer({ ...request(), action: 'share' });
  expect(fetch).toHaveBeenCalledTimes(1);
  hold = true;
  const saving = artifacts.transfer({ ...request(), action: 'save' });
  artifacts.cancel(request().transferId);
  await expect(saving).rejects.toThrow();
  expect(calls.some(c => c.op === 'artifactCancel')).toBe(true);
  expect(calls.filter(c => c.op === 'artifactRelease')).toHaveLength(4);
});

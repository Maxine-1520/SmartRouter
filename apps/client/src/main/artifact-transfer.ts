import { createHash, randomBytes } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { link, lstat, open, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { DEFAULT_ARTIFACT_BYTES, PREVIEW_ARTIFACT_BYTES, type ArtifactInfo, type ArtifactProgress,
  type ArtifactRef, type ArtifactResult, type ArtifactTransfer } from '../shared/artifacts';
import type { ConnState } from '../shared/types';

export interface FileTransport {
  state(): ConnState;
  http<T>(method: string, path: string, body?: unknown): Promise<T>;
  artifactBytes(info: ArtifactInfo, preview: boolean, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
}
export interface ArtifactHost {
  downloads(): string;
  select(name: string): Promise<string | undefined>;
  progress(event: ArtifactProgress): void;
  preview(info: ArtifactInfo, bytes: Uint8Array, signal: AbortSignal): Promise<() => void>;
  confirmOpen(path: string): Promise<boolean>;
  open(path: string): Promise<void>;
  reveal(path: string): void;
}

const idPattern = /^[a-f0-9]{32}$/;
const projectPattern = /^[\w-]{1,2048}$/;
const token = () => randomBytes(16).toString('hex');
const required = () => new Error('文件引用已失效，请重新获取');
const canceled = () => new Error('传输已取消');
const changed = () => new Error('文件或保存目录已变化，请重新核对');
const blocked = () => new Error('当前 Key 无权进行此操作，或已与网关断开连接');
const code = (e: unknown) => (e as NodeJS.ErrnoException)?.code;
const kindExtensions = {
  pdf: ['.pdf'], image: ['.png', '.jpeg', '.jpg', '.gif', '.webp'], text: ['.txt', '.md', '.log', '.json'],
  csv: ['.csv'], office: ['.docx', '.xlsx', '.pptx'], archive: [], binary: [],
} as const;
const validName = (s: unknown): s is string => typeof s === 'string' && !!s && s.length <= 220 && s === s.trim() &&
  !/^[.]|[ .]$|[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(s);
const extension = (name: string) => extname(name).toLowerCase();

function checkInfo(info: ArtifactInfo, project: string, state: ConnState): ArtifactInfo {
  const p = state.policy;
  if (!p?.files || !info || typeof info.fileId !== 'string' || !idPattern.test(info.fileId) || info.projectId !== project ||
      typeof info.sourceProjectId !== 'string' || !projectPattern.test(info.sourceProjectId) || typeof info.sourceProject !== 'string' || !validName(info.name) ||
      !Number.isSafeInteger(info.size) || info.size < 0 || info.size > (p.artifactMaxBytes ?? DEFAULT_ARTIFACT_BYTES) ||
      !Number.isSafeInteger(info.expiresAt) || info.expiresAt <= Date.now() || !Object.hasOwn(kindExtensions, info.kind) ||
      typeof info.mime !== 'string' || ![info.download, info.preview, info.canOpen].every(x => typeof x === 'boolean') ||
      info.crossProject !== (info.sourceProjectId !== project) || (info.crossProject && (!p.artifactCrossProject || p.restrictReads))) throw required();
  const matches = (kindExtensions[info.kind] as readonly string[]).includes(extension(info.name));
  const download = info.download && p.artifactDownload === true;
  const preview = info.preview && p.artifactPreview === true && matches && info.kind !== 'office' && info.size <= PREVIEW_ARTIFACT_BYTES;
  if (!download && !preview) throw Error('文件类型或大小超出允许范围，或管理员未授权下载');
  return { ...info, download, preview, canOpen: matches && download && info.canOpen };
}

/** 扩展名、网关判定和文件头三者须相符，避免以附件名选择任意系统处理程序。 */
export function supportsLocalView(info: ArtifactInfo, prefix: Uint8Array): boolean {
  const ext = extension(info.name);
  if (!(kindExtensions[info.kind] as readonly string[]).includes(ext)) return false;
  const bytes = Buffer.from(prefix);
  const start = bytes.toString('latin1', 0, 12);
  switch (info.kind) {
    case 'image':
      return ext === '.png' ? start.startsWith('\x89PNG\r\n\x1a\n') : ext === '.webp' ? start.startsWith('RIFF') && start.endsWith('WEBP')
        : ext === '.gif' ? /^GIF8[79]a/.test(start) : start.startsWith('\xff\xd8\xff');
    case 'pdf': return start.startsWith('%PDF-');
    case 'office': return start.startsWith('PK\x03\x04');
    case 'csv':
    case 'text': {
      try {
        const head = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: bytes.length < info.size });
        return !head.includes('\0') && !/^\s*(?:#!|<(?:!doctype\s+html|html|script|svg)\b)/i.test(head);
      } catch { return false; }
    }
    default: return false;
  }
}

const fileKey = (s: BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join(':');
const version = (s: BigIntStats) => [fileKey(s), s.size, s.mtimeNs, s.ctimeNs].join(':');

async function identity(path: string, directory = false) {
  const s = await lstat(path, { bigint: true });
  if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n)) throw changed();
  return directory ? fileKey(s) : version(s);
}

interface OwnedPath { path: string; key: string }
async function checkOwned(file: OwnedPath) {
  const s = await lstat(file.path, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink() || fileKey(s) !== file.key) throw changed();
  return s;
}

async function removeOwned(file: OwnedPath) {
  await checkOwned(file);
  await unlink(file.path);
}

async function writeChunk(fd: FileHandle, chunk: Uint8Array) {
  for (let offset = 0; offset < chunk.byteLength;) {
    const { bytesWritten } = await fd.write(chunk, offset);
    if (!bytesWritten) throw Error('写入下载文件失败');
    offset += bytesWritten;
  }
}

/** 从已打开的文件读回，核对接收的字节。非硬链接卷使用独占创建的句柄做同样的校验。 */
async function verifyContent(fd: FileHandle, size: number, digest: string, check: () => void, copy?: FileHandle) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(512 * 1024, size));
  for (let pos = 0; pos < size;) {
    check();
    const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - pos), pos);
    if (!bytesRead) throw changed();
    const part = buffer.subarray(0, bytesRead);
    hash.update(part);
    if (copy) await writeChunk(copy, part);
    pos += bytesRead;
  }
  if (hash.digest('hex') !== digest) throw changed();
}

async function commitFile(temp: OwnedPath, fd: FileHandle, size: number, digest: string, dir: string, dirId: string,
    name: string, saveAs: boolean, check: () => void) {
  const ext = extname(name), stem = name.slice(0, name.length - ext.length);
  await fd.sync();
  const before = await fd.stat({ bigint: true });
  if (fileKey(before) !== temp.key || before.size !== BigInt(size) || before.nlink !== 1n) throw changed();
  await verifyContent(fd, size, digest, check);
  for (let i = 0; i < 1000; i++) {
    const path = join(dir, i ? stem + ' (' + i + ')' + ext : name);
    let target: OwnedPath | undefined;
    try {
      if (await identity(dir, true) !== dirId || await identity(temp.path) !== version(before)) throw changed();
      check();
      // 同目录发布已经同步的完整文件，EEXIST 不覆盖。失败时只清理自己创建的文件。
      try {
        await link(temp.path, path);
        target = { path, key: temp.key };
      } catch (e) {
        if (!['EPERM', 'EXDEV', 'ENOTSUP', 'ENOSYS'].includes(code(e) ?? '')) throw e;
        check();
        const copy = await open(path, 'wx+', 0o600);
        try {
          target = { path, key: fileKey(await copy.stat({ bigint: true })) };
          await verifyContent(fd, size, digest, check, copy);
          await copy.sync();
          await verifyContent(copy, size, digest, check);
        } finally { await copy.close(); }
      }
      check();
      const published = await checkOwned(target);
      if (published.size !== before.size || (target.key === temp.key && published.mtimeNs !== before.mtimeNs)) throw changed();
      await fd.close();
      await removeOwned(temp);
      const final = await checkOwned(target);
      if (final.nlink !== 1n || final.size !== before.size || await identity(dir, true) !== dirId) throw changed();
      check();
      return { path, identity: version(final) };
    } catch (e) {
      if (target) await removeOwned(target).catch(() => undefined);
      if (target || code(e) !== 'EEXIST') throw e;
      if (saveAs) throw Error('目标已有同名文件，请另选名称');
    }
  }
  throw Error('同名文件过多，请使用另存为');
}

interface LocalCopy { path: string; identity: string; canOpen: boolean }
interface Active { abort: AbortController; close?(): void }

/** 文件 ID 和本机副本 ID 由主进程托管。IPC 不接受本机路径、URL 或请求头。 */
export class ArtifactTransfers {
  private client?: FileTransport;
  private grants = '';
  private generation = 0;
  private readonly info = new Map<string, ArtifactInfo>();
  private readonly active = new Map<string, Active>();
  private readonly saved = new Map<string, LocalCopy>();

  constructor(private readonly current: () => FileTransport | undefined, private readonly host: ArtifactHost) {}

  reset() {
    this.generation++;
    for (const op of this.active.values()) {
      op.abort.abort();
      op.close?.();
    }
    this.active.clear();
    this.info.clear();
    this.saved.clear();
  }

  refresh() {
    const client = this.current(), state = client?.state(), p = state?.policy;
    const grants = JSON.stringify([state?.origin, state?.keyId, state?.status, state?.artifacts, p?.files, p?.artifactDownload,
      p?.artifactPreview, p?.artifactCrossProject, p?.artifactMaxBytes, p?.restrictReads, p?.nativeOnly]);
    if (client !== this.client || grants !== this.grants) this.reset();
    this.grants = grants;
    this.client = client;
    return client;
  }

  private require() {
    const client = this.refresh(), state = client?.state();
    if (!client || !state?.keyId || state.status !== 'connected') throw blocked();
    if (!state.artifacts) throw Error('当前网关不支持文件成果，请升级至 0.53 或更高版本');
    if (!state.policy?.files || !(state.policy.artifactPreview || state.policy.artifactDownload)) throw blocked();
    return client;
  }

  async resolve(ref: ArtifactRef) {
    const client = this.require(), generation = this.generation;
    if (!ref || typeof ref.projectId !== 'string' || !projectPattern.test(ref.projectId) ||
        typeof ref.sessionId !== 'string' || !ref.sessionId || ref.sessionId.length > 512 ||
        typeof ref.path !== 'string' || !ref.path || ref.path.length > 2048) throw Error('文件引用无效');
    const raw = await client.http<ArtifactInfo>('POST', '/v1/projects/' + ref.projectId + '/artifacts/resolve',
      { path: ref.path, sessionId: ref.sessionId });
    if (this.require() !== client || generation !== this.generation) throw blocked();
    const info = checkInfo(raw, ref.projectId, client.state());
    for (const [id, saved] of this.info) if (saved.expiresAt <= Date.now()) this.info.delete(id);
    if (this.info.size >= 128) this.info.delete(this.info.keys().next().value!);
    this.info.set(info.fileId, info);
    return { ...info };
  }

  cancel(id: string) {
    const op = this.active.get(id);
    if (!op) return;
    op.abort.abort();
    op.close?.();
    if (op.close) this.active.delete(id);
  }

  async transfer(request: ArtifactTransfer): Promise<ArtifactResult> {
    const client = this.require(), generation = this.generation;
    const { transferId: id, action, projectId, fileId } = request;
    if (typeof id !== 'string' || !idPattern.test(id) || this.active.has(id) || !['save', 'saveAs', 'preview'].includes(action)) throw required();
    const entry = this.info.get(fileId);
    if (!entry) throw required();
    const info = checkInfo(entry, projectId, client.state());
    const preview = action === 'preview';
    if ((info.crossProject && info.sourceProjectId !== request.confirmedProjectId) || !(preview ? info.preview : info.download)) throw blocked();
    if (this.active.size >= 4) throw Error('正在传输或预览的文件较多，请稍后再试');
    const op: Active = { abort: new AbortController() };
    this.active.set(id, op);
    const check = () => {
      if (this.refresh() !== client || this.generation !== generation) throw blocked();
      if (op.abort.signal.aborted) throw canceled();
    };
    let temp: OwnedPath | undefined;
    let handle: FileHandle | undefined;
    const hash = createHash('sha256');
    try {
      let name = info.name, dir = '', dirId = '';
      const buffer = preview ? new Uint8Array(info.size) : undefined;
      if (!buffer) {
        const destination = action === 'saveAs' ? await this.host.select(name) : join(this.host.downloads(), name);
        if (!destination) throw canceled();
        check();
        name = basename(destination);
        if (!validName(name) || extension(name) !== extension(info.name)) throw Error('请保留原文件扩展名，并使用有效的本机文件名');
        dir = await realpath(resolve(dirname(destination)));
        dirId = await identity(dir, true);
        check();
        const path = join(dir, '.smartrouter-' + token() + '.part');
        handle = await open(path, 'wx+', 0o600);
        temp = { path, key: fileKey(await handle.stat({ bigint: true })) };
      }
      check();
      const response = await client.artifactBytes(info, preview, op.abort.signal);
      let received = 0, last = 0;
      const head = Buffer.alloc(Math.min(4096, info.size));
      for await (const part of response) {
        check();
        if (received + part.byteLength > info.size) throw changed();
        if (received < head.length) head.set(part.subarray(0, head.length - received), received);
        if (buffer) buffer.set(part, received);
        else {
          hash.update(part);
          await writeChunk(handle!, part);
        }
        received += part.byteLength;
        if (received === info.size || Date.now() - last >= 100) {
          last = Date.now();
          this.host.progress({ transferId: id, received, total: info.size });
        }
      }
      check();
      if (received !== info.size) throw Error('文件传输不完整，请重新下载');
      const viewable = supportsLocalView(info, head);
      if (buffer) {
        if (!viewable) throw Error('文件内容与预览类型不一致');
        op.close = await this.host.preview(info, buffer, op.abort.signal);
        check();
        return { transferId: id, name };
      }
      const { path, identity: file } = await commitFile(temp!, handle!, info.size, hash.digest('hex'), dir, dirId,
        name, action === 'saveAs', check);
      handle = temp = undefined;
      const localId = token();
      if (this.saved.size >= 64) this.saved.delete(this.saved.keys().next().value!);
      this.saved.set(localId, { path, identity: file, canOpen: info.canOpen && viewable });
      return { transferId: id, name: basename(path), localId, path };
    } catch (e) {
      op.close?.();
      op.close = undefined;
      if (op.abort.signal.aborted) throw canceled();
      if (code(e) === 'ENOSPC') throw Error('本机磁盘空间不足，请清理后重试');
      throw e;
    } finally {
      if (!op.close && this.active.get(id) === op) this.active.delete(id);
      await handle?.close().catch(() => undefined);
      if (temp) await removeOwned(temp).catch(() => undefined);
    }
  }

  async local(localId: string, action: 'open' | 'reveal') {
    const client = this.require(), file = this.saved.get(localId);
    if (!file || !client.state().policy?.artifactDownload || (action === 'open' && !file.canOpen)) throw blocked();
    if (action === 'open' && !await this.host.confirmOpen(file.path)) return;
    if (await identity(file.path) !== file.identity) throw changed();
    if (this.require() !== client || this.saved.get(localId) !== file) throw blocked();
    if (action === 'reveal') this.host.reveal(file.path);
    else await this.host.open(file.path);
  }
}

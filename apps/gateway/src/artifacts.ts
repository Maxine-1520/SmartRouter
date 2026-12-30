import { randomBytes } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import {
  DEFAULT_ARTIFACT_BYTES, PREVIEW_ARTIFACT_BYTES, validArtifactPolicy, type ArtifactInfo,
} from '../../../packages/core/src/artifacts.js';
import { classifyArtifact } from './artifact-kind.js';
import { UpstreamError } from './cloudcli.js';
import { managedProjectPath, NotFound, type CloudProject } from './ownership.js';
import { withProjectFile } from './project-files.js';
import type { Gateway } from './server.js';
import { policyOf, providerDenied, type KeyRecord } from './state.js';

type Scope = Pick<Gateway, 'state' | 'ownership' | 'config' | 'native' | 'agy'>;
type Action = 'download' | 'preview';
interface Ticket {
  key: KeyRecord;
  sessionId: string;
  origin: string;
  target: string;
  relative: string;
  version: string;
  info: ArtifactInfo;
}
interface Pending { key: KeyRecord; response?: ServerResponse; cancelled: boolean }

const TTL = 5 * 60_000;
const projectIdPattern = /^[\w-]{1,2048}$/;
const chunkBytes = 128 * 1024;
const version = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.nlink, stat.size, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs].join('/');
const denied = () => new UpstreamError(403, '没有权限访问此项目成果，请检查文件和会话权限', 'ARTIFACT_FORBIDDEN');
const changed = () => new UpstreamError(409, '文件已变化，请重新获取文件信息', 'ARTIFACT_CHANGED');
const expired = () => new UpstreamError(410, '文件链接已失效，请重新获取文件信息', 'ARTIFACT_EXPIRED');
const unavailable = () => new UpstreamError(503, '暂时无法核实项目和会话，请稍后重试', 'ARTIFACT_UNAVAILABLE');
const missing = () => new UpstreamError(404, '文件已删除、无法读取或不在网关可访问的项目中', 'ARTIFACT_NOT_FOUND');
const tooLarge = (limit: number) => new UpstreamError(413, '文件超出 ' + limit + ' 字节的传输上限', 'ARTIFACT_TOO_LARGE');
const posixRoot = (path: string) => process.platform === 'win32' ? '/' + path.replaceAll('\\', '/') : path;

function validateRef(body: Record<string, unknown>) {
  const { sessionId, path } = body;
  // 此处的路径已经由客户端去掉协议头并解码一次，禁止再次解码。
  if (Object.keys(body).length !== 2 || typeof sessionId !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(sessionId) ||
      typeof path !== 'string' || !path || path.length > 4096 || path !== path.trim() ||
      /[\\\x00-\x1f\x7f\ud800-\udfff]|(?:^|\/)\.{1,2}(?:\/|$)|\/\/|\/$|^[a-z][\w+.-]*:/iu.test(path)) {
    throw new UpstreamError(400, '无效的会话或文件路径', 'INVALID_ARTIFACT');
  }
  return { sessionId, path };
}

/** 一次只保留一块待发送数据。慢客户端或中断不能长期占用读句柄与并发名额。 */
function writeChunk(response: ServerResponse, chunk: Buffer, last: boolean): Promise<void> {
  return new Promise((done, reject) => {
    const close = () => finish(new Error('连接中断'));
    const timer = setTimeout(() => response.destroy(), 60_000);
    function finish(error?: Error | null) {
      clearTimeout(timer);
      response.off('close', close);
      if (error) reject(error);
      else done();
    }
    response.once('close', close);
    if (last) response.end(chunk, finish);
    else response.write(chunk, finish);
  });
}

/** ID 仅用于定位，既不落盘也不能替代 Key。所有授权都由本次 HTTPS 请求重新核实。 */
export class Artifacts {
  private readonly tickets = new Map<string, Ticket>();
  private readonly pending = new Set<Pending>();
  private readonly sweep = setInterval(() => this.prune(), 60_000).unref();

  constructor(private readonly gateway: Scope, private readonly now: () => number = () => Date.now()) {}

  invalidate(keyId: string) {
    for (const [id, task] of this.tickets) if (task.key.id === keyId) this.tickets.delete(id);
    for (const task of this.pending) {
      if (task.key.id !== keyId) continue;
      task.cancelled = true;
      task.response?.destroy();
    }
  }

  close() {
    clearInterval(this.sweep);
    for (const { key } of this.pending) this.invalidate(key.id);
    this.tickets.clear();
  }

  private prune() {
    const now = this.now();
    for (const [id, item] of this.tickets) if (now >= item.info.expiresAt) this.tickets.delete(id);
  }

  private remember(ticket: Ticket) {
    this.prune();
    const own: string[] = [];
    for (const [id, item] of this.tickets) if (item.key === ticket.key) own.push(id);
    if (own.length >= 128) this.tickets.delete(own[0]!);
    if (this.tickets.size >= 2048) this.tickets.delete(this.tickets.keys().next().value!);
    this.tickets.set(ticket.info.fileId, ticket);
  }

  private start(key: KeyRecord, response?: ServerResponse) {
    const tasks = [...this.pending].filter((task) => !!task.response === !!response);
    if (tasks.length >= (response ? 4 : 8) || tasks.filter((task) => task.key === key).length >= (response ? 2 : 4)) {
      throw new UpstreamError(429, '同时处理的文件较多，请稍后再试', 'ARTIFACT_BUSY');
    }
    const task: Pending = { key, response, cancelled: false };
    this.permission(task);
    this.pending.add(task);
    return task;
  }

  private permission(task: Pending, ticket?: Ticket, action?: Action) {
    const key = task.key;
    const policy = policyOf(key);
    if (task.cancelled || task.response?.destroyed || this.gateway.state.byDigest(key.digest) !== key ||
        !policy.files || !validArtifactPolicy(policy) || !(policy.artifactPreview || policy.artifactDownload)) throw denied();
    if (ticket) {
      if (!key.projects.includes(ticket.origin) || !key.projects.includes(ticket.target) ||
          (ticket.info.crossProject && (!policy.artifactCrossProject || policy.restrictReads)) ||
          (action && (!ticket.info[action] || !(action === 'preview' ? policy.artifactPreview : policy.artifactDownload))) ||
          ticket.info.size > (policy.artifactMaxBytes ?? DEFAULT_ARTIFACT_BYTES)) throw denied();
    }
    return policy;
  }

  private async projects(task: Pending, projectId: string, sessionId: string) {
    const { key } = task;
    const { native, agy, ownership, config } = this.gateway;
    let list: CloudProject[];
    try { list = await ownership.allProjects(0); }
    catch { throw unavailable(); }
    const policy = this.permission(task);
    const owned = list.filter((p) => key.projects.includes(p.path) && projectIdPattern.test(p.projectId) &&
      resolve(p.path) === p.path && managedProjectPath(config.workRoot, key.id, p.path));
    const matches = owned.filter((p) => p.projectId === projectId);
    if (matches.length !== 1) throw new NotFound('来源项目');
    const origin = matches[0]!;
    const local = native.get(sessionId);
    const agent = agy.get(sessionId);
    if (local) {
      if (local.keyId !== key.id || local.archived || local.projectPath !== origin.path || !policy.native ||
          providerDenied(key, 'codex')) throw denied();
    } else if (policy.nativeOnly) throw denied();
    else if (agent) {
      if (agent.archived || agent.projectPath !== origin.path || providerDenied(key, 'agy')) throw denied();
    } else {
      let cloud;
      try { cloud = await ownership.refreshSession(sessionId); }
      catch { throw unavailable(); }
      this.permission(task);
      if (cloud?.path !== origin.path || providerDenied(key, cloud.provider === 'codex' ? 'codex' : 'claude')) throw denied();
    }
    return { origin, owned };
  }

  private async recheck(task: Pending, ticket: Ticket, action: Action) {
    const { origin, owned } = await this.projects(task, ticket.info.projectId, ticket.sessionId);
    const targets = owned.filter((p) => p.projectId === ticket.info.sourceProjectId);
    if (origin.path !== ticket.origin || targets.length !== 1 || targets[0]!.path !== ticket.target) throw denied();
    this.permission(task, ticket, action);
  }

  private async file<T>(task: Pending, target: string, relative: string, callback: Parameters<typeof withProjectFile<T>>[4]) {
    try { return await withProjectFile(this.gateway.config.workRoot, task.key.id, target, relative, callback); }
    catch (error) {
      if (error instanceof NotFound) throw missing();
      throw error;
    }
  }

  async resolve(key: KeyRecord, projectId: string, body: Record<string, unknown>): Promise<ArtifactInfo> {
    const { sessionId, path } = validateRef(body);
    const task = this.start(key);
    try {
      const { origin, owned } = await this.projects(task, projectId, sessionId);
      const policy = this.permission(task);
      const matches = path.startsWith('/') ? owned.filter((p) => path.startsWith(posixRoot(p.path) + '/')) : [origin];
      if (matches.length !== 1) throw missing();
      const target = matches[0]!;
      if (owned.filter((p) => p.projectId === target.projectId).length !== 1) throw missing();
      const crossProject = target.path !== origin.path;
      if (crossProject && (policy.restrictReads || !policy.artifactCrossProject)) throw denied();
      const relative = path.startsWith('/') ? path.slice(posixRoot(target.path).length + 1) : path;
      const name = relative.split('/').at(-1)!;
      const limit = Math.min(policy.artifactMaxBytes ?? DEFAULT_ARTIFACT_BYTES,
        policy.artifactDownload ? Infinity : PREVIEW_ARTIFACT_BYTES);
      const ticket = await this.file(task, target.path, relative, async (handle, stat) => {
        if (stat.size > BigInt(limit)) throw tooLarge(limit);
        const size = Number(stat.size);
        const { kind, mime } = await classifyArtifact(handle, name, size);
        if (version(stat) !== version(await handle.stat({ bigint: true }))) throw changed();
        const download = policy.artifactDownload === true;
        const supported = kind !== 'archive' && kind !== 'binary';
        const preview = !!policy.artifactPreview && size <= PREVIEW_ARTIFACT_BYTES && supported && kind !== 'office';
        if (!preview && !download) throw new UpstreamError(415, '此文件无法预览，下载需要额外授权', 'ARTIFACT_PREVIEW_UNSUPPORTED');
        const info: ArtifactInfo = {
          fileId: randomBytes(16).toString('hex'), projectId, sourceProjectId: target.projectId,
          sourceProject: target.displayName || target.projectId,
          name, kind, mime, size, expiresAt: this.now() + TTL, crossProject, download, preview, canOpen: download && supported,
        };
        return { key, sessionId, origin: origin.path, target: target.path, relative, info, version: version(stat) };
      });
      this.permission(task, ticket);
      this.remember(ticket);
      return ticket.info;
    } finally { this.pending.delete(task); }
  }

  async send(key: KeyRecord, projectId: string, fileId: string, action: Action, confirmed: unknown, response: ServerResponse) {
    const ticket = this.tickets.get(fileId);
    if (!ticket || ticket.key !== key || ticket.info.projectId !== projectId) throw expired();
    const { info } = ticket;
    if (this.now() >= info.expiresAt) {
      this.tickets.delete(fileId);
      throw expired();
    }
    if (info.crossProject && confirmed !== info.sourceProjectId) {
      throw new UpstreamError(403, '请确认文件所在的项目后再继续', 'ARTIFACT_CONFIRM_REQUIRED');
    }
    const task = this.start(key, response);
    try {
      this.permission(task, ticket, action);
      await this.recheck(task, ticket, action);
      await this.file(task, ticket.target, ticket.relative, async (handle, stat) => {
        if (version(stat) !== ticket.version) throw changed();
        if (this.now() >= info.expiresAt) throw expired();
        const sendHeaders = () => {
          const encoded = encodeURIComponent(info.name).replace(/['()*]/g, (s) => '%' + s.charCodeAt(0).toString(16).toUpperCase());
          response.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': info.size,
            'content-disposition': "attachment; filename*=UTF-8''" + encoded,
            'cache-control': 'private, no-store, no-transform',
            'x-content-type-options': 'nosniff',
            'accept-ranges': 'none',
          });
        };
        const buf = Buffer.allocUnsafe(Math.min(chunkBytes, info.size));
        let position = 0;
        do {
          this.permission(task, ticket, action);
          const length = Math.min(buf.length, info.size - position);
          for (let offset = 0; offset < length;) {
            const { bytesRead } = await handle.read(buf, offset, length - offset, position + offset);
            if (!bytesRead) throw changed();
            offset += bytesRead;
          }
          const last = position + length === info.size;
          if (last) {
            // 不提前发出末块（包括空文件的响应头）。同时复核原始句柄和路径，防止传输途中替换、改名和链接。
            await this.recheck(task, ticket, action);
            await this.file(task, ticket.target, ticket.relative, async (_, current) => {
              if (version(current) !== ticket.version) throw changed();
            });
          }
          // 分块重新检查，文件若在原地改写也不把改变后的下一块发出去。
          if (version(await handle.stat({ bigint: true })) !== ticket.version) throw changed();
          this.permission(task, ticket, action);
          if (position === 0) sendHeaders();
          await writeChunk(response, buf.subarray(0, length), last);
          position += length;
        } while (position < info.size);
      });
    } finally { this.pending.delete(task); }
  }
}

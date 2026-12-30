import {
  DEFAULT_ARTIFACT_BYTES, HARD_ARTIFACT_BYTES, PREVIEW_ARTIFACT_BYTES, validArtifactPolicy,
  type ArtifactClient, type ArtifactInfo, type ArtifactProgress, type ArtifactRef, type ArtifactResult, type ArtifactTransfer,
} from '../../../client/src/shared/artifacts';
import type { KeyPolicy } from '@shared/types';
import type { MobileGateway } from './gateway';
import type { Endpoint } from './native';

export interface ArtifactTask {
  endpoint: Endpoint;
  info: ArtifactInfo;
  request: ArtifactTransfer;
  path: string;
  signal: AbortSignal;
  progress(received: number): void;
}
export interface ArtifactPlatform {
  saveAs: boolean;
  share: boolean;
  receive(task: ArtifactTask): Promise<{ name?: string; preview?: Blob }>;
  reset?(): void;
}

const id = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v);
const project = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,2048}$/.test(v);
const invalid = '文件信息无效或已过期，请重新获取';
const interrupted = '已取消，连接、项目或权限可能已变化';

/** 文件名只是展示和系统选择器的建议值，永远不把服务端路径用作本机路径。 */
function filename(name: string) {
  if (!name || name.length > 4096 || /[\\/\x00-\x1f\x7f]/.test(name)) throw Error(invalid);
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/^[ .]+|[ .]+$/g, '');
  if (!safe) throw Error(invalid);
  return safe;
}

function previewable(info: ArtifactInfo) {
  const ext = info.name.split('.').pop()?.toLowerCase();
  switch (info.kind) {
    case 'image': return !!ext && ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) && info.mime === 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
    case 'pdf': return ext === 'pdf' && info.mime === 'application/pdf';
    case 'text': return ((ext === 'txt' || ext === 'log') && info.mime === 'text/plain') ||
      (ext === 'md' && info.mime === 'text/markdown') || (ext === 'json' && info.mime === 'application/json');
    case 'csv': return ext === 'csv' && info.mime === 'text/csv';
    default: return false;
  }
}

async function binaryMatches(info: ArtifactInfo, blob: Blob) {
  const head = String.fromCharCode(...new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
  switch (info.mime) {
    case 'application/pdf': return head.startsWith('%PDF-');
    case 'image/png': return head.startsWith('\x89PNG\r\n\x1a\n');
    case 'image/jpeg': return head.startsWith('\xff\xd8\xff');
    case 'image/gif': return /^GIF8[79]a/.test(head);
    case 'image/webp': return head.startsWith('RIFF') && head.endsWith('WEBP');
    default: return false;
  }
}

function check(data: ArtifactInfo, projectId: string, policy: KeyPolicy): ArtifactInfo {
  if (!data || !id(data.fileId) || data.projectId !== projectId || !project(data.sourceProjectId) ||
      !['pdf', 'image', 'text', 'office', 'csv', 'archive', 'binary'].includes(data.kind) ||
      ![data.download, data.preview, data.canOpen].every(value => typeof value === 'boolean') ||
      typeof data.sourceProject !== 'string' || data.crossProject !== (data.sourceProjectId !== projectId) ||
      typeof data.name !== 'string' || typeof data.mime !== 'string' || !Number.isSafeInteger(data.expiresAt) ||
      data.expiresAt <= Date.now() || !Number.isSafeInteger(data.size) || data.size < 0) throw Error(invalid);
  if (data.crossProject && (!policy.artifactCrossProject || policy.restrictReads)) throw Error('未授权跨项目读取');
  if (data.size > Math.min(HARD_ARTIFACT_BYTES, policy.artifactMaxBytes ?? DEFAULT_ARTIFACT_BYTES)) throw Error('文件超过当前 Key 的大小上限');
  const info = { ...data, name: filename(data.name), mime: data.mime.split(';')[0]!.trim().toLowerCase(), canOpen: false };
  info.download = policy.artifactDownload === true && data.download === true;
  info.preview = policy.artifactPreview === true && data.preview === true && data.size <= PREVIEW_ARTIFACT_BYTES && previewable(info);
  if (!info.download && !info.preview) throw Error('无权下载或预览该文件，或文件类型不受支持');
  return info;
}

/** 不把票据、可重用的下载链接或临时预览地址保存到持久存储。 */
export class MobileArtifacts implements ArtifactClient {
  private owner?: MobileGateway;
  private scope = '';
  private generation = 0;
  private readonly infos = new Map<string, ArtifactInfo>();
  private readonly active = new Map<string, AbortController>();
  private readonly previews = new Map<string, string>();
  private readonly listeners = new Set<(event: ArtifactProgress) => void>();

  constructor(private readonly current: () => MobileGateway | undefined, private readonly platform: ArtifactPlatform) {}

  get saveAs() { return this.platform.saveAs; }
  get share() { return this.platform.share; }

  /** outbox 变化也触发 onState，仅身份或授权发生变化时清空。 */
  changed() {
    const c = this.current(), state = c?.state(), p = state?.policy;
    const next = state?.status === 'connected' && state.artifacts && p?.files && validArtifactPolicy(p)
      ? JSON.stringify([state.keyId, state.origin, p])
      : '';
    if (c !== this.owner || next !== this.scope) {
      if (this.scope) this.reset();
      this.owner = c;
      this.scope = next;
    }
  }

  reset() {
    this.generation++;
    this.infos.clear();
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
    for (const url of this.previews.values()) URL.revokeObjectURL(url);
    this.previews.clear();
    this.platform.reset?.();
  }

  private connection() {
    this.changed();
    const owner = this.owner;
    const policy = owner?.state().policy;
    if (!owner || !this.scope || !policy || !(policy.artifactPreview || policy.artifactDownload)) {
      throw Error('请先连接支持文件传输的网关，并确认当前 Key 的文件权限');
    }
    return { owner, policy };
  }

  async resolve(ref: ArtifactRef): Promise<ArtifactInfo> {
    const { owner, policy } = this.connection();
    const generation = this.generation;
    const { projectId, sessionId, path } = ref;
    if (!project(projectId) || !sessionId || !path) throw Error(invalid);
    const value = await owner.http<ArtifactInfo>('POST', '/v1/projects/' + projectId + '/artifacts/resolve', { sessionId, path });
    this.changed();
    if (generation !== this.generation) throw Error(interrupted);
    const info = check(value, projectId, policy);
    for (const [key, stored] of this.infos) if (stored.expiresAt <= Date.now()) this.infos.delete(key);
    if (this.infos.size >= 512) this.infos.delete(this.infos.keys().next().value!);
    this.infos.set(info.fileId, info);
    return { ...info };
  }

  async transfer(input: ArtifactTransfer): Promise<ArtifactResult> {
    const { owner, policy } = this.connection();
    const req = { ...input };
    const { transferId, fileId, projectId, action } = req;
    if (!id(transferId) || !id(fileId) || !project(projectId) || this.active.has(transferId) || this.previews.has(transferId)) throw Error(invalid);
    const stored = this.infos.get(fileId);
    if (!stored) throw Error(invalid);
    const info = check(stored, projectId, policy);
    if (info.crossProject && req.confirmedProjectId !== info.sourceProjectId) throw Error('请确认文件所在项目');
    const preview = action === 'preview';
    if (preview ? !info.preview : !info.download) throw Error(preview ? '当前文件不允许预览' : '当前文件不允许下载');
    if (!preview && action !== 'save' && !(action === 'share' && this.share) && !(action === 'saveAs' && this.saveAs)) throw Error('此设备不支持该操作');
    const controller = new AbortController();
    const { signal } = controller;
    const alive = () => { this.changed(); if (signal.aborted) throw Error(interrupted); };
    this.active.set(transferId, controller);
    let last = -1, updated = 0;
    const progress = (received: number) => {
      if (signal.aborted || !Number.isSafeInteger(received) || received <= last || received > info.size) return;
      if (last >= 0 && received < info.size && Date.now() - updated < 100) return;
      last = received;
      updated = Date.now();
      for (const cb of this.listeners) cb({ transferId, received, total: info.size });
    };
    try {
      progress(0);
      alive();
      const result = await this.platform.receive({
        endpoint: { origin: owner.ticket.origin, secret: owner.ticket.secret }, info, request: req, progress, signal,
        path: '/v1/projects/' + projectId + '/artifacts/' + fileId + '/' + (preview ? 'preview' : 'download'),
      });
      alive();
      progress(info.size);
      alive();
      const out: ArtifactResult = { transferId, name: result.name ?? info.name };
      if (result.preview) {
        if (!preview || result.preview.size !== info.size || !previewable(info)) throw Error('预览内容长度或类型不匹配');
        if (info.kind === 'text' || info.kind === 'csv') {
          const bytes = await result.preview.arrayBuffer();
          alive();
          try { out.text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
          catch { throw Error('文件不是有效的 UTF-8 文本'); }
          if (out.text.includes('\0') || /^\s*(?:#!|<(?:!doctype\s+html|html|script|svg)\b)/i.test(out.text)) throw Error('暂不支持预览此内容');
        } else {
          if (!await binaryMatches(info, result.preview)) throw Error('预览内容与文件类型不匹配');
          alive();
          out.previewUrl = URL.createObjectURL(result.preview.slice(0, info.size, info.mime));
          this.previews.set(transferId, out.previewUrl);
        }
      }
      return out;
    } catch (error) {
      if (signal.aborted) throw Error(interrupted);
      throw error;
    } finally {
      if (this.active.get(transferId) === controller) this.active.delete(transferId);
    }
  }

  onProgress(listener: (event: ArtifactProgress) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  cancel(transferId: string) {
    this.active.get(transferId)?.abort();
  }

  release(transferId: string) {
    this.cancel(transferId);
    const url = this.previews.get(transferId);
    if (url) URL.revokeObjectURL(url);
    this.previews.delete(transferId);
  }
}

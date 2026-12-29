import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { lstat, open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, normalize, parse, relative, sep } from 'node:path';
import type { Project } from '../shared/types';
import type { FileListing, Preview, WorkspaceRef } from '../shared/workspace';

const windows = process.platform === 'win32';
export const samePath = (a: string, b: string) => {
  const lower = (v: string) => windows ? v.toLowerCase() : v;
  return lower(normalize(a)) === lower(normalize(b));
};

export function isDescendant(root: string, child: string) {
  const rel = relative(root, child);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

export function checkFolder(folder: string) {
  if (typeof folder !== 'string' || !isAbsolute(folder) || /[\x00-\x1f]/.test(folder)
      || (windows && !/^[a-z]:[\\/]/i.test(folder)) || samePath(folder, parse(folder).root)) {
    throw new Error('请在本机选择一个项目目录，不能使用磁盘根目录或网络地址');
  }
}

export async function canonicalFolder(folder: string) {
  checkFolder(folder);
  const canonical = await realpath(folder).catch(() => { throw new Error('未找到绑定的本机文件夹，请重新选择'); });
  checkFolder(canonical);
  if (!(await stat(canonical)).isDirectory()) throw new Error('本机项目路径不是文件夹');
  return canonical;
}

interface LocalSelection {
  keyId: string;
  folder: string;
  canonical: string;
}

interface Grant extends LocalSelection {
  projectId: string;
}

/**
 * A remote project list alone never grants filesystem access. Only the native
 * picker or a local confirmation can grant a binding. Remember the real path so
 * replacing a folder with a junction does not silently expand the grant.
 */
export class WorkspaceRoots {
  private readonly paths = new Map<string, string>();
  private readonly selected = new Map<string, LocalSelection>();
  private grants: Grant[] = [];
  private readonly filename: string;

  constructor(dataFolder: string, private readonly key: () => string | undefined) {
    this.filename = join(dataFolder, 'workspace-roots.json');
    try {
      const grants: Grant[] = JSON.parse(readFileSync(this.filename, 'utf8'));
      if (Array.isArray(grants)) this.grants = grants.filter((x) => x && typeof x.folder === 'string' && typeof x.canonical === 'string');
    } catch { /* A missing or malformed file requires local confirmation again. */ }
  }

  clear() {
    this.selected.clear();
    this.paths.clear();
  }

  has(ref: WorkspaceRef): boolean {
    return !!ref && !!ref.keyId && this.key() === ref.keyId && !!ref.folder && this.paths.get(ref.projectId) === ref.folder;
  }

  private require(ref: WorkspaceRef) {
    if (!this.has(ref)) throw new Error('当前项目绑定已改变，请重新打开项目');
    checkFolder(ref.folder);
  }

  private grant(ref: WorkspaceRef) {
    this.require(ref);
    return this.grants.find((entry) => ref.keyId === entry.keyId && ref.projectId === entry.projectId && samePath(ref.folder, entry.folder));
  }

  trusted(ref: WorkspaceRef): boolean {
    return !!this.grant(ref);
  }

  async resolve(ref: WorkspaceRef) {
    const grant = this.grant(ref);
    if (!grant) throw new Error('请先确认本机工作区');
    const folder = await canonicalFolder(ref.folder);
    this.require(ref);
    if (!samePath(grant.canonical, folder)) throw new Error('本机文件夹指向已变化，请重新绑定');
    return folder;
  }

  async pick(keyId: string, folder: string) {
    const canonical = await canonicalFolder(folder);
    if (this.key() !== keyId) throw new Error('连接已切换，请重新选择');
    if (this.selected.size > 30) this.selected.clear();
    this.selected.set(folder, { keyId, folder, canonical });
  }

  async selection(keyId: string, folder: string): Promise<LocalSelection> {
    const selected = this.selected.get(folder);
    if (!selected || keyId !== selected.keyId || keyId !== this.key() || !samePath(selected.canonical, await canonicalFolder(folder))) {
      throw new Error('请通过本机对话框重新选择文件夹');
    }
    return selected;
  }

  replace(keyId: string, projects: Project[]) {
    if (keyId !== this.key()) return;
    this.paths.clear();
    for (const project of projects) {
      if (typeof project.localFolder === 'string' && !project.serverOnly && !project.standalone) this.paths.set(project.projectId, project.localFolder);
    }
  }

  forget(keyId: string, projectId: string) {
    if (keyId === this.key()) this.paths.delete(projectId);
  }

  bind(keyId: string, project: Project, selected: LocalSelection) {
    if (keyId !== this.key() || keyId !== selected.keyId || project.serverOnly || project.standalone || !project.localFolder || !samePath(project.localFolder, selected.folder)) {
      throw new Error('网关返回的绑定与所选目录不同，请检查项目设置');
    }
    this.paths.set(project.projectId, project.localFolder);
    this.selected.delete(selected.folder);
    this.save({ ...selected, projectId: project.projectId });
  }

  async approve(ref: WorkspaceRef) {
    this.require(ref);
    const canonical = await canonicalFolder(ref.folder);
    this.require(ref);
    this.save({ keyId: ref.keyId, projectId: ref.projectId, folder: ref.folder, canonical });
  }

  private save(grant: Grant) {
    this.grants = this.grants.filter((g) => g.keyId !== grant.keyId || g.projectId !== grant.projectId);
    this.grants.push(grant);
    // In-memory grants still work on a read-only profile, never fail the remote
    // create after the gateway has already committed it.
    try {
      const temp = this.filename + '.' + process.pid + '.tmp';
      writeFileSync(temp, JSON.stringify(this.grants), { mode: 0o600 });
      renameSync(temp, this.filename);
    } catch { /* Ask again the next time this application starts. */ }
  }
}

function safeName(part: string) {
  return part !== '' && part !== '.' && part !== '..' && !/^\.git$/i.test(part) &&
    !/[\\/\x00-\x1f:]/.test(part) && !/[. ]$/.test(part) && !/^(?:nul|con|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(part);
}

/** Git and the UI both use paths relative to the bound directory, with '/'. */
export function validateRelative(path: string) {
  if (typeof path !== 'string' || path.length > 8192 || isAbsolute(path) || !path.split('/').every(safeName)) {
    throw new Error('无效的项目相对路径');
  }
}

/** Reject every symlink/junction component, including the final file. */
export async function workspaceFile(root: string, path: string, missingAllowed = false) {
  validateRelative(path);
  const target = join(root, path);
  if (!isDescendant(root, target)) throw new Error('文件不在当前项目内');
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (missingAllowed && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!entry) return target;
    if (entry.isSymbolicLink()) throw new Error('出于安全考虑，工作区不跟随符号链接或目录联接');
  }
  if (!samePath(await realpath(target), target)) throw new Error('当前路径发生重定向');
  return target;
}

export async function listFiles(root: string, directory: string): Promise<FileListing> {
  const path = directory === '' ? root : await workspaceFile(root, directory);
  const files = (await readdir(path, { withFileTypes: true }))
    .filter((file) => !file.isSymbolicLink() && (file.isDirectory() || file.isFile()) && safeName(file.name))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  return {
    entries: files.slice(0, 2000).map((file) => ({
      path: directory ? directory + '/' + file.name : file.name,
      directory: file.isDirectory(),
    })),
    truncated: files.length > 2000,
  };
}

const skip = new Set(['.git', 'node_modules', '.next', 'dist', 'build', 'target', 'out', '.venv', '__pycache__', '.cache', '.idea']);
export async function findFiles(root: string) {
  const paths: string[] = [];
  const queue = [''];
  let truncated = false;
  for (let i = 0; i < queue.length; i++) {
    if (i >= 2000 || paths.length >= 30_000) { truncated = true; break; }
    const list = await listFiles(root, queue[i]!).catch(() => undefined);
    if (!list) { truncated = true; continue; }
    truncated ||= list.truncated;
    for (const entry of list.entries) {
      if (!entry.directory) paths.push(entry.path);
      else if (!skip.has(entry.path.split('/').at(-1)!)) queue.push(entry.path);
    }
  }
  return { paths: paths.slice(0, 30_000), truncated: truncated || paths.length > 30_000 };
}

const textLimit = 1024 * 1024;
const staleFile = '文件已被其他程序修改。请复制保留你的编辑，重新打开文件后再试。';

/** Bound every read, reject hard links outside the project and bind the
 * version to the selected file, its identity, timestamps and original bytes. */
async function readText(file: FileHandle, full: string, limit: number): Promise<{ preview: Preview; data?: Buffer }> {
  const info = await file.stat({ bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw new Error('仅能打开无硬链接的普通文件');
  const bytes = Number(info.size);
  if (bytes > limit) return { preview: { text: '', bytes, tooLarge: true } };
  const data = Buffer.alloc(bytes);
  let offset = 0;
  while (offset < bytes) {
    const { bytesRead } = await file.read(data, offset, bytes - offset, offset);
    if (bytesRead === 0) throw new Error(staleFile);
    offset += bytesRead;
  }
  const current = await lstat(full, { bigint: true });
  if (current.dev !== info.dev || current.ino !== info.ino || current.mtimeNs !== info.mtimeNs ||
      current.ctimeNs !== info.ctimeNs || current.size !== info.size || current.nlink !== 1n || !current.isFile() ||
      !samePath(await realpath(full), full)) throw new Error(staleFile);
  if (data.includes(0)) return { preview: { text: '', bytes, binary: true } };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return { preview: { text: '', bytes, binary: true } };
  }
  const bom = data[0] === 239 && data[1] === 187 && data[2] === 191;
  const crlf = text.includes('\r\n');
  // The editor normalizes line breaks internally. Mixed EOL files therefore
  // remain read-only so opening the editor cannot rewrite unrelated lines.
  if (/\r(?!\n)/.test(text) || (crlf && /(^|[^\r])\n/.test(text))) return { preview: { text, bytes, bom } };
  const version = createHash('sha256')
    .update([full, info.dev, info.ino, info.mtimeNs, info.ctimeNs].join('\0')).update(data).digest('hex');
  return { preview: { text, bytes, version, eol: crlf ? 'CRLF' : 'LF', bom }, data };
}

export async function previewFile(root: string, path: string, limit = textLimit): Promise<Preview> {
  const full = await workspaceFile(root, path);
  const file = await open(full, 'r');
  try {
    return (await readText(file, full, limit)).preview;
  } finally {
    await file.close();
  }
}

async function replaceData(file: FileHandle, data: Buffer) {
  let pos = 0;
  while (pos < data.length) {
    const { bytesWritten } = await file.write(data, pos, data.length - pos, pos);
    if (bytesWritten <= 0) throw new Error('写入失败');
    pos += bytesWritten;
  }
  await file.truncate(pos);
  await file.sync();
}

/** Do not create, follow or truncate a file before checking the version. Keep
 * the same descriptor for validation, writing and the fallback on I/O errors. */
export async function saveFile(root: string, path: string, text: string, expectedVersion: string): Promise<Preview> {
  if (typeof expectedVersion !== 'string' || !/^[0-9a-f]{64}$/.test(expectedVersion) || typeof text !== 'string' ||
      text.length > textLimit || text.includes('\0') || Buffer.from(text).toString('utf8') !== text) throw new Error('无法保存此文本');
  const full = await workspaceFile(root, path);
  const file = await open(full, 'r+');
  let written: Buffer;
  try {
    const { preview, data } = await readText(file, full, textLimit);
    if (!data || preview.version !== expectedVersion) throw new Error(staleFile);
    const eol = preview.eol === 'CRLF' ? '\r\n' : '\n';
    const next = Buffer.from((preview.bom ? '\ufeff' : '') + text.replace(/\r\n?|\n/g, eol), 'utf8');
    if (next.length > textLimit) throw new Error('保存的文本不能超过 1 MB');
    if (data.equals(next)) return preview;
    try {
      await replaceData(file, next);
      written = next;
    } catch (err) {
      // Avoid leaving a short write behind if the device runs out of space.
      await replaceData(file, data).catch(() => { throw new Error('写入中断，未能还原文件。请保留编辑器中的内容并检查磁盘。'); });
      throw err;
    }
  } finally {
    await file.close();
  }
  // A different process may have written the path after close. Never hand
  // the editor a revision for bytes it didn't save.
  const saved = await previewFile(root, path);
  if (!saved.version || !Buffer.from((saved.bom ? '\ufeff' : '') + saved.text, 'utf8').equals(written)) {
    throw new Error(staleFile);
  }
  return saved;
}

export function executable(paths: (string | undefined)[]) {
  return paths.find((path): path is string => !!path && isAbsolute(path) && existsSync(path));
}

import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { UpstreamError } from './cloudcli.js';
import { NotFound } from './ownership.js';

const LIMIT = 256 * 1024;
const MAX_ENTRIES = 500;
const hidden = /^(?:node_modules|__pycache__|venv|secrets?|credentials?|id_(?:rsa|dsa|ed25519|ecdsa)|auth\.json|kubeconfig)(?:[.-]|$)|\.(?:p12|pfx|jks|pem|key|crt|keystore|kdbx|sqlite3?|db)$/i;
const visible = (part: string) => part.length > 0 && part.length <= 220 && part.trim() === part &&
  !/^[.]|[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|[.]$/u.test(part) && !hidden.test(part);
const missing = () => new NotFound('项目文件');
const tooLarge = () => new UpstreamError(413, '仅支持 256 KiB 以内的文本文件', 'FILE_TOO_LARGE');
const binary = () => new UpstreamError(415, '仅支持 UTF-8 文本文件', 'BINARY_FILE');

/** 只允许网关为这把 Key 创建的物理目录。管理员从其他路径划入的项目仍可聊天。 */
export async function managedRoot(workRoot: string, keyId: string, project: string): Promise<string> {
  try {
    const base = resolve(workRoot);
    const parent = join(base, keyId);
    const root = resolve(project);
    if (!/^[a-f0-9]{16}$/.test(keyId) || dirname(root) !== parent ||
        !/^[a-zA-Z0-9-]{1,32}-[a-f0-9]{6}$/.test(basename(root))) throw missing();
    for (const dir of [base, parent, root]) {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(dir) !== dir) throw missing();
    }
    return root;
  } catch {
    throw missing();
  }
}

const linux = process.platform === 'linux';
const viaFd = (handle: FileHandle) => '/proc/self/fd/' + handle.fd;

/** 逐级打开，Linux 上通过已打开的父目录定位子项，禁止跟随软链接。只读、限制深度和总读取量。 */
export async function inspectFile(workRoot: string, keyId: string, project: string, relative: string) {
  const parts = relative ? relative.split('/') : [];
  if (parts.length > 24 || relative.length > 1600 || !parts.every(visible)) throw missing();
  const root = await managedRoot(workRoot, keyId, project);
  let parent: FileHandle | undefined;
  try {
    let full = resolve(workRoot);
    const segments = [keyId, basename(root), ...parts];
    if (linux) {
      parent = await open(full, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (await realpath(viaFd(parent)) !== full) throw missing();
    }
    for (const [i, name] of segments.entries()) {
      full = join(full, name);
      const file = linux ? join(viaFd(parent!), name) : full;
      const stat = await lstat(file);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) ||
          (i < segments.length - 1 && !stat.isDirectory())) throw missing();
      if (!linux && await realpath(full) !== full) throw missing();
      if (linux || stat.isFile()) {
        const flags = linux ? constants.O_NOFOLLOW | constants.O_NONBLOCK | (stat.isDirectory() ? constants.O_DIRECTORY : 0) : 0;
        const handle = await open(file, constants.O_RDONLY | flags);
        const prior: FileHandle | undefined = parent;
        parent = handle;
        await prior?.close();
        const now = await handle.stat();
        if (stat.dev !== now.dev || stat.ino !== now.ino || (linux && await realpath(viaFd(handle)) !== full)) throw missing();
        if (now.isFile()) {
          if (now.nlink !== 1) throw missing();
          if (now.size > LIMIT) throw tooLarge();
          const buffer = Buffer.allocUnsafe(LIMIT + 1);
          let len = 0;
          while (len <= LIMIT) {
            const { bytesRead } = await handle.read(buffer, len, buffer.length - len);
            if (bytesRead === 0) break;
            len += bytesRead;
          }
          if (len > LIMIT) throw tooLarge();
          const data = buffer.subarray(0, len);
          if (data.includes(0)) throw binary();
          try {
            return { type: 'file' as const, content: new TextDecoder('utf-8', { fatal: true }).decode(data) };
          } catch { throw binary(); }
        }
        if (!now.isDirectory()) throw missing();
      }
    }
    const entries: { name: string; directory: boolean }[] = [];
    let truncated = false;
    const dir = await opendir(linux ? viaFd(parent!) : full);
    let scanned = 0;
    for await (const entry of dir) {
      if (++scanned > 4000 || entries.length === MAX_ENTRIES) { truncated = true; break; }
      if (visible(entry.name) && !entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory())) {
        entries.push({ name: entry.name, directory: entry.isDirectory() });
      }
    }
    entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'zh'));
    return { type: 'directory' as const, entries, truncated };
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw missing();
  } finally { await parent?.close().catch(() => undefined); }
}

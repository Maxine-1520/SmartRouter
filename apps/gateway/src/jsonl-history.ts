import type { BigIntStats } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';

type Frame = Record<string, unknown>;
type Page = { messages: Frame[]; total: number; hasMore: boolean };

const MAX_FILES = 64;
const MAX_ANCHORS = 4096;
const CHUNK = 128 * 1024;
const SAMPLE = 128;

interface Index {
  file: BigIntStats;
  head: Buffer;
  tail: Buffer;
  stride: number;
  anchors: number[];
  // 只提交以 LF 结束的行。无 LF 的合法记录本页可见，增长后从该行开头重读。
  committed: number;
  count: number;
  total: number;
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function unchanged(a: BigIntStats, b: BigIntStats) {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** 网关自写 JSONL 的稀疏字节索引。按路径串行，关闭文件后仅保留定位信息和首尾样本。 */
export class JsonlHistory {
  private readonly indexes = new Map<string, Index>();
  private readonly pending = new Map<string, Promise<Page | undefined>>();

  constructor(private readonly onRead?: (bytes: number) => void) {}

  /** undefined 让调用者回退到旧分页；文件缺失则是正常的空会话。 */
  async page(path: string, limit: number, offset: number): Promise<Page | undefined> {
    if (process.env.SMARTROUTER_HISTORY_INDEX === '0' ||
        !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) return;
    const task = (this.pending.get(path) ?? Promise.resolve()).then(async () => {
      try {
        return await this.load(path, limit, offset);
      } catch (err) {
        this.indexes.delete(path);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { messages: [], total: 0, hasMore: false };
        return undefined;
      }
    });
    this.pending.set(path, task);
    try { return await task; }
    finally { if (this.pending.get(path) === task) this.pending.delete(path); }
  }

  private async read(file: FileHandle, at: number, length: number): Promise<Buffer> {
    const out = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await file.read(out, read, length - read, at + read);
      if (!bytesRead) throw new Error('history truncated');
      this.onRead?.(bytesRead);
      read += bytesRead;
    }
    return out;
  }

  /** 用字节定位、按整行解码，允许 UTF-8 字符与长行跨块。返回最后一个换行后的字节位置。 */
  private async scan(file: FileHandle, from: number, end: number, visit: (frame: Frame, at: number, complete: boolean) => void) {
    let start = from;
    const parts: Buffer[] = [];
    const line = (text: string, complete: boolean) => {
      let frame: Frame;
      try { frame = JSON.parse(text); }
      catch { return; }
      visit(frame, start, complete);
    };
    for (let pos = from; pos < end; pos += CHUNK) {
      const chunk = await this.read(file, pos, Math.min(CHUNK, end - pos));
      let i = 0;
      while (i < chunk.length) {
        const lf = chunk.indexOf(10, i);
        if (lf === -1) {
          parts.push(chunk.subarray(i));
          break;
        }
        if (parts.length) {
          parts.push(chunk.subarray(i, lf));
          line(Buffer.concat(parts).toString('utf8'), true);
          parts.length = 0;
        } else {
          line(chunk.toString('utf8', i, lf), true);
        }
        i = lf + 1;
        start = pos + i;
      }
    }
    if (parts.length) line(Buffer.concat(parts).toString('utf8'), false);
    return start;
  }

  private async reusable(file: FileHandle, index: Index, now: BigIntStats) {
    const prev = index.file;
    if (!sameFile(prev, now) || now.size < prev.size) return false;
    if (now.size === prev.size) return unchanged(prev, now);
    // 同一 inode 也可能先截断再增长，核对旧文件首尾，避免直接套用旧位置。
    const head = await this.read(file, 0, index.head.length);
    const tail = await this.read(file, Number(prev.size) - index.tail.length, index.tail.length);
    return head.equals(index.head) && tail.equals(index.tail);
  }

  private async load(path: string, limit: number, offset: number): Promise<Page> {
    const file = await open(path, 'r');
    try {
      const now = await file.stat({ bigint: true });
      const size = Number(now.size);
      let index = this.indexes.get(path);
      this.indexes.delete(path);
      if (!index || !await this.reusable(file, index, now)) {
        index = {
          file: now, head: Buffer.alloc(0), tail: Buffer.alloc(0),
          stride: 16, anchors: [], committed: 0, count: 0, total: 0,
        };
      }
      const page = await this.select(file, index, size, limit, offset);
      // 并发追加不影响当前快照。替换、缩短或原位修改时放弃快照，交给旧路径重读。
      const after = await stat(path, { bigint: true });
      if (!sameFile(now, after) || (after.size <= now.size && !unchanged(now, after))) throw new Error('history changed');
      index.file = now;
      this.indexes.set(path, index);
      if (this.indexes.size > MAX_FILES) this.indexes.delete(this.indexes.keys().next().value!);
      return page;
    } finally {
      await file.close();
    }
  }

  private async select(file: FileHandle, index: Index, size: number, limit: number, offset: number): Promise<Page> {
    // 冷读为精确统计合法记录只扫一遍，同时保留最新页。深分页不分配与 offset 成比例的内存。
    const recent: Frame[] = [];
    const first = index.count;
    if (size > Number(index.file.size) || (!index.head.length && size)) {
      index.total = first;
      index.committed = await this.scan(file, index.committed, size, (frame, at, complete) => {
        if (!offset && limit <= 500) recent[(index.total - first) % limit] = frame;
        index.total++;
        if (!complete) return;
        if (index.count % index.stride === 0) {
          index.anchors.push(at);
          if (index.anchors.length > MAX_ANCHORS) {
            index.stride *= 2;
            index.anchors = index.anchors.filter((_, i) => i % 2 === 0);
          }
        }
        index.count++;
      });
      const sample = Math.min(size, SAMPLE);
      if (index.head.length < sample) index.head = await this.read(file, 0, sample);
      index.tail = await this.read(file, size - sample, sample);
    }

    const total = index.total;
    const end = Math.max(0, total - offset);
    const start = Math.max(0, end - limit);
    const messages: Frame[] = [];
    if (recent.length && start >= first) {
      for (let i = start; i < end; i++) messages.push(recent[(i - first) % limit]!);
    } else if (start < end) {
      const block = Math.floor(start / index.stride);
      let i = block * index.stride;
      const from = index.anchors[block] ?? index.committed;
      const to = index.anchors[Math.ceil(end / index.stride)] ?? size;
      await this.scan(file, from, to, (frame) => {
        if (i >= start && i < end) messages.push(frame);
        i++;
      });
      if (messages.length !== end - start) throw new Error('invalid history offsets');
    }
    return { messages, total, hasMore: start > 0 };
  }
}

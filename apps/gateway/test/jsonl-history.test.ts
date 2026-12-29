import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGY_AUTO_COMPACT_TOKENS, AgyRuntime } from '../src/agy.js';
import { JsonlHistory } from '../src/jsonl-history.js';
import { NativeHistory } from '../src/native-history.js';
import { fakeAgy } from './fakeagy.js';

let work: string;
let path: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'cfgw-jsonl-'));
  path = join(work, 'messages.jsonl');
  vi.stubEnv('SMARTROUTER_HISTORY_INDEX', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(work, { recursive: true, force: true });
});

function rows(count: number, start = 0, width = 0) {
  return Array.from({ length: count }, (_, i) => JSON.stringify({ i: start + i, text: 'x'.repeat(width) }) + '\n').join('');
}

describe('indexed native and Antigravity history', () => {
  it('counts only parsed rows, reconsiders the final line and preserves chronological order', async () => {
    const h = new JsonlHistory();
    const empty = { messages: [], total: 0, hasMore: false };
    expect(await h.page(path, 2, 0)).toEqual(empty);
    writeFileSync(path, '');
    expect(await h.page(path, 2, 0)).toEqual(empty);
    writeFileSync(path, '\r\n{"i":1}\r\nbad\n{"i":2}\n{"i":');
    expect(await h.page(path, 2, 0)).toEqual({ messages: [{ i: 1 }, { i: 2 }], total: 2, hasMore: false });
    appendFileSync(path, '3}');
    expect(await h.page(path, 2, 0)).toEqual({ messages: [{ i: 2 }, { i: 3 }], total: 3, hasMore: true });
    expect(await h.page(path, 2, 1)).toEqual({ messages: [{ i: 1 }, { i: 2 }], total: 3, hasMore: false });
    appendFileSync(path, '\n{"i":4}\n \n{"i":5}');
    expect(await h.page(path, 3, 0)).toEqual({ messages: [{ i: 3 }, { i: 4 }, { i: 5 }], total: 5, hasMore: true });
    expect(await new JsonlHistory().page(path, 3, 50_000_000)).toEqual({ ...empty, total: 5 });
    rmSync(path);
    expect(await h.page(path, 3, 0)).toEqual(empty);
  });

  it('decodes a long line with a split UTF-8 character and a non-LF final row at a sparse boundary', async () => {
    const h = new JsonlHistory();
    const head = '{"text":"';
    const text = 'x'.repeat(128 * 1024 - head.length - 1) + '🚀中文' + 'y'.repeat(135_000);
    writeFileSync(path, JSON.stringify({ text }) + '\n' + rows(15) + '{"i":15}');
    expect((await h.page(path, 1, 16))?.messages).toEqual([{ text }]);
    expect(await h.page(path, 1, 0)).toEqual({ messages: [{ i: 15 }], total: 17, hasMore: true });
    appendFileSync(path, '\n' + rows(2, 16));
    expect((await h.page(path, 3, 0))?.messages.map((m) => m.i)).toEqual([15, 16, 17]);
  });

  it('invalidates after truncation, regrowth over a different tail, overwrite or replacement', async () => {
    const h = new JsonlHistory();
    writeFileSync(path, rows(100));
    expect((await h.page(path, 1, 0))?.total).toBe(100);
    writeFileSync(path, rows(50));
    expect((await h.page(path, 1, 0))?.total).toBe(50);
    writeFileSync(path, rows(20) + 'bad'.repeat(600) + '\n{"i":100}');
    expect(await h.page(path, 1, 0)).toEqual({ messages: [{ i: 100 }], total: 21, hasMore: true });
    const size = statSync(path).size;
    writeFileSync(path, '{"i":200}\n'.padEnd(size, ' '));
    expect(await h.page(path, 1, 0)).toEqual({ messages: [{ i: 200 }], total: 1, hasMore: false });
    writeFileSync(path + '.tmp', '{"i":300}\n{"i":301}\n'.padEnd(size, ' '));
    renameSync(path + '.tmp', path);
    expect(await h.page(path, 1, 0)).toEqual({ messages: [{ i: 301 }], total: 2, hasMore: true });
  });

  it('answers parallel reads from one initial scan and includes concurrent appends on subsequent snapshots', async () => {
    writeFileSync(path, rows(10_000, 0, 40));
    const size = statSync(path).size;
    let bytes = 0;
    const h = new JsonlHistory((length) => {
      if (!bytes) appendFileSync(path, rows(1, 10_000));
      bytes += length;
    });
    const pages = await Promise.all(Array.from({ length: 10 }, (_, i) => h.page(path, 5, i * 5)));
    expect(pages[0]?.total).toBe(10_000);
    expect(pages[0]?.messages.at(-1)?.i).toBe(9999);
    for (const [i, page] of pages.entries()) {
      if (!i) continue;
      expect(page?.total).toBe(10_001);
      expect(page?.messages.at(-1)?.i).toBe(10_000 - i * 5);
    }
    expect(bytes).toBeLessThan(size + 32_768);
  });

  it.each(['truncate', 'replace'])('abandons a snapshot on concurrent %s and recovers on the next read', async (mode) => {
    writeFileSync(path, rows(5000, 0, 50));
    let changed = false;
    const h = new JsonlHistory(() => {
      if (changed) return;
      if (mode === 'replace') {
        writeFileSync(path + '.tmp', rows(2, 100));
        // Windows 不允许直接覆盖打开的文件，先把旧文件改名。
        renameSync(path, path + '.old');
        renameSync(path + '.tmp', path);
      } else {
        writeFileSync(path, rows(2, 100));
      }
      changed = true;
    });
    expect(await h.page(path, 1, 0)).toBeUndefined();
    expect(changed).toBe(true);
    const page = await h.page(path, 1, 0);
    expect(page).toMatchObject({ messages: [{ i: 101 }], total: 2, hasMore: true });
  });

  it('bounds page reads after growing the sparse stride, including deep pages and append refresh', async () => {
    const count = 70_000;
    writeFileSync(path, rows(count, 0, 96));
    const size = statSync(path).size;
    let bytes = 0;
    const h = new JsonlHistory((length) => { bytes += length; });
    const measured: Record<string, number> = {};
    for (const [label, offset, total] of [
      ['cold', 0, count], ['warm', 0, count], ['deep', 69_955, count], ['append', 0, count + 1],
    ] as const) {
      if (label === 'append') appendFileSync(path, rows(1, count, 96));
      bytes = 0;
      const page = await h.page(path, 50, offset);
      measured[label] = bytes;
      const end = total - offset;
      const start = Math.max(0, end - 50);
      expect(page?.total).toBe(total);
      expect(page?.hasMore).toBe(start > 0);
      expect(page?.messages.map((m) => m.i)).toEqual(Array.from({ length: end - start }, (_, i) => start + i));
      expect(bytes).toBeLessThanOrEqual(label === 'cold' ? size + 256 : 16 * 1024);
    }
    console.info('JSONL bytes read', { count, size, ...measured });
  });

  it('evicts inactive paths and retains recently used offsets', async () => {
    let bytes = 0;
    const h = new JsonlHistory((length) => { bytes += length; });
    for (let i = 0; i < 65; i++) {
      if (i === 64) await h.page(path + 0, 1, 0);
      writeFileSync(path + i, rows(100));
      expect((await h.page(path + i, 1, 0))?.total).toBe(100);
    }
    bytes = 0;
    await h.page(path + 0, 1, 0);
    expect(bytes).toBeLessThan(512);
    bytes = 0;
    await h.page(path + 1, 1, 0);
    expect(bytes).toBeGreaterThanOrEqual(statSync(path + 1).size);
  });

  it('preserves native fork IDs, Antigravity usage and legacy pagination with the index off', async () => {
    const native = new NativeHistory(work);
    const src = native.create('key', work);
    for (let i = 0; i < 4; i++) native.record(src, { sessionId: src.id, content: String(i) });
    const fork = native.create('key', work, { source: src, threadId: 'thread' });
    fork.context = { used: 42, total: 100 };
    const agy = new AgyRuntime({ stateDir: work, launcher: fakeAgy().launcher, emit() {}, log() {} });
    try {
      const session = agy.create(work);
      agy.get(session.id)!.context = { used: 99, total: 1_000_000 };
      writeFileSync(join(work, 'agy', 'history', session.id + '.jsonl'), rows(4) + '{');
      const n = await native.history(fork, 2, 1);
      const a = await agy.history(session.id, 2, 1);
      expect(n).toMatchObject({
        messages: [{ sessionId: fork.id, content: '1' }, { sessionId: fork.id, content: '2' }],
        total: 4, hasMore: true, tokenUsage: fork.context,
      });
      expect(a).toMatchObject({
        messages: [{ i: 1 }, { i: 2 }], total: 4, hasMore: true,
        tokenUsage: { used: 99, total: AGY_AUTO_COMPACT_TOKENS },
      });
      expect((await agy.history(session.id, undefined, 0)).messages).toHaveLength(4);
      vi.stubEnv('SMARTROUTER_HISTORY_INDEX', '0');
      expect(await new JsonlHistory().page(path, 2, 1)).toBeUndefined();
      expect(await native.history(fork, 2, 1)).toEqual(n);
      expect(await agy.history(session.id, 2, 1)).toEqual(a);
    } finally {
      agy.close();
    }
  });
});

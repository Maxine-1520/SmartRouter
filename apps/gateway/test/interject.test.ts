import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudCli } from '../src/cloudcli.js';
import { Interjections } from '../src/interject.js';

describe('Codex interjection delivery boundaries', () => {
  let dir = '';
  const fixture = (data: () => Promise<unknown>) => {
    dir = mkdtempSync(join(tmpdir(), 'cfgw-interject-'));
    const fallback = vi.fn(() => true);
    const notify = vi.fn();
    const interjections = new Interjections({
      stateDir: dir, cloud: { data } as unknown as CloudCli, codexBin: false,
      notify, fallback, log: vi.fn(),
    });
    return { interjections, fallback, notify };
  };

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    if (dir) rmSync(dir, { force: true, recursive: true });
  });

  it('keeps client IDs for transcript reconciliation and preserves existing legacy entries', async () => {
    vi.useFakeTimers();
    const { interjections, notify } = fixture(async () => ({ sessionId: 'thread-1' }));
    await interjections.submit('a', 'session-1', '旧消息', 'legacy-random-id');
    const folder = join(interjections.inbox, 'thread-1');
    for (const name of readdirSync(folder)) rmSync(join(folder, name));
    await vi.advanceTimersByTimeAsync(1_000);
    const path = join(dir, 'interjections', 'session-1.json');
    const old = [{ id: '00000012345678-a1b2c3d4', text: '旧消息', deliveredAt: 100 }];
    writeFileSync(path, JSON.stringify(old));
    await interjections.submit('a', 'session-1', '新消息', 'opaque/id');
    await interjections.submit('a', 'session-1', '新消息', 'opaque/id');
    expect(readdirSync(folder)).toHaveLength(1);
    expect(readdirSync(folder)[0]).toMatch(/^\d+-[\da-f]+\.json$/);
    for (const name of readdirSync(folder)) rmSync(join(folder, name));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(interjections.delivered('session-1')).toEqual([...old, expect.objectContaining({ id: 'opaque/id', text: '新消息' })]);
    expect(notify).toHaveBeenLastCalledWith('a', expect.objectContaining({ kind:'cf_interject_delivered', clientMessageIds:['opaque/id'] }));
  });

  it('requests fallback on only one device per key and sends a receipt without content to the others', async () => {
    vi.useFakeTimers();
    const { interjections, fallback, notify } = fixture(async () => ({ sessionId:'thread-1' }));
    await interjections.submit('a', 'conversation', 'first', 'id-1');
    await interjections.submit('b', 'conversation', 'private', 'id-2');
    await interjections.submit('a', 'conversation', 'third', 'id-3');
    interjections.sessionFinished('conversation');
    interjections.sessionFinished('conversation');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(fallback).toHaveBeenCalledWith('a', { kind:'cf_interject_fallback', sessionId:'conversation', clientMessageIds:['id-1', 'id-3'], content:'first\n\nthird' });
    expect(fallback).toHaveBeenCalledWith('b', expect.objectContaining({ content:'private' }));
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith('a', { kind:'cf_interject_redirected', sessionId:'conversation', clientMessageIds:['id-1', 'id-3'] });
  });

  it('does not recreate a revoked key’s inbox when the native thread ID resolves late', async () => {
    vi.useFakeTimers();
    let resolve!: (id: unknown) => void;
    const deferred = new Promise((done) => (resolve = done));
    const { interjections, fallback } = fixture(() => deferred);
    const submitted = interjections.submit('key-a', 'session-1', '已撤销', 'msg-1');
    interjections.dropForKey('key-a');
    resolve({ sessionId: 'thread-1' });
    await submitted;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(interjections.pendingSessions()).toEqual([]);
    expect(existsSync(join(interjections.inbox, 'thread-1'))).toBe(false);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('does not recall messages from a new turn while waiting for a previous stop hook', async () => {
    vi.useFakeTimers();
    const { interjections, fallback } = fixture(async () => ({ sessionId: 'thread-1' }));
    await interjections.submit('key-a', 'session-1', '上一轮', 'msg-1');
    interjections.sessionFinished('session-1');
    await vi.advanceTimersByTimeAsync(200);
    await interjections.submit('key-a', 'session-1', '下一轮', 'msg-2');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith('key-a', expect.objectContaining({ content: '上一轮', clientMessageIds: ['msg-1'] }));
    expect(readdirSync(join(interjections.inbox, 'thread-1'))).toHaveLength(1);
    interjections.sessionFinished('session-1', true);
    expect(readdirSync(join(interjections.inbox, 'thread-1'))).toHaveLength(0);
  });

  it('preserves order in the same millisecond and during concurrent lookups', async () => {
    vi.useFakeTimers();
    const data = vi.fn(async () => ({ sessionId: 'thread-1' }));
    const { interjections } = fixture(data);
    const texts = ['甲', '乙', '丙'];
    await Promise.all(texts.map((text, i) => interjections.submit('a', 'session-1', text, 'id-' + i)));
    const dir = join(interjections.inbox, 'thread-1');
    expect(data).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir).sort().map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')).text)).toEqual(texts);
  });

  it('preserves an oversized legacy message and its successors for one fallback, even if the last message fits', async () => {
    vi.useFakeTimers();
    const { interjections, fallback } = fixture(async () => ({ sessionId:'thread-1' }));
    const long = '预设段落。'.repeat(1_800);
    await interjections.submit('a', 'session-1', long, 'too-long');
    await interjections.submit('a', 'session-1', 'next', 'next');
    expect(existsSync(join(interjections.inbox, 'thread-1'))).toBe(false);
    interjections.sessionFinished('session-1');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fallback).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({
      clientMessageIds: ['too-long', 'next'], content: long + '\n\nnext',
    }));
  });

  it('applies the UTF-8 hook limit to the escaped array, including quotes and separators', async () => {
    vi.useFakeTimers();
    const { interjections, fallback } = fixture(async () => ({ sessionId: 'thread-1' }));
    const fit = '<'.repeat(1_332) + '中x';
    await interjections.submit('a', 'session-1', fit, 'fits');
    await interjections.submit('a', 'session-1', fit + 'x', 'exceeds');
    const dir = join(interjections.inbox, 'thread-1');
    expect(readdirSync(dir)).toHaveLength(1);
    for (const name of readdirSync(dir)) rmSync(join(dir, name));
    interjections.sessionFinished('session-1');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fallback).toHaveBeenCalledWith('a', expect.objectContaining({ clientMessageIds: ['exceeds'], content: fit + 'x' }));
  });

  it('never writes into the next turn when a thread lookup completes after the turn ended', async () => {
    vi.useFakeTimers();
    let resolve!: (id: unknown) => void;
    const { interjections, fallback } = fixture(() => new Promise((done) => { resolve = done; }));
    const submitted = interjections.submit('a', 'session-1', 'late', 'late-id');
    interjections.sessionFinished('session-1');
    resolve({ sessionId: 'thread-1' });
    await submitted;
    expect(existsSync(join(interjections.inbox, 'thread-1'))).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fallback).toHaveBeenCalledWith('a', expect.objectContaining({ clientMessageIds: ['late-id'], content: 'late' }));
  });

  it('records an acknowledged native steer once and reports its client ID without a legacy hook', () => {
    const { interjections, notify, fallback } = fixture(async () => { throw new Error('no lookup'); });
    const raw = '长文本'.repeat(3_000);
    for (let i = 0; i < 2; i++) interjections.recordNative('a', 's', 'native-id', raw);
    expect(interjections.delivered('s')).toEqual([expect.objectContaining({ id:'native-id', text:raw })]);
    expect(notify).toHaveBeenCalledWith('a', { kind:'cf_interject_delivered', sessionId:'s', clientMessageIds:['native-id'] });
    expect(interjections.pendingSessions()).toEqual([]);
    expect(fallback).not.toHaveBeenCalled();
  });
});

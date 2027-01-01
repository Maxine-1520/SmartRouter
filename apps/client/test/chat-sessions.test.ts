import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionCache } from '../src/shared/chat-sessions';
import type { Frame, HistoryPage, RunningSession } from '../src/shared/types';

const page = (...messages: Frame[]): HistoryPage => ({ messages, hasMore: false, total: messages.length });
const text = (id: string, content = id) => ({ kind: 'text', role: 'assistant', id, content });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function pending<T>() {
  let resolve!: (value: T) => void;
  const result = new Promise<T>(r => { resolve = r; });
  return { result, resolve };
}

function fixture(limits?: ConstructorParameters<typeof SessionCache>[3]) {
  const api = {
    history: vi.fn(async (_id: string, _page?: unknown) => page()),
    interjections: vi.fn(async () => []),
    running: vi.fn(async (): Promise<RunningSession[]> => []),
  };
  const chat = { watch: vi.fn(), unwatch: vi.fn() };
  const notice = vi.fn(), changed = vi.fn();
  const cache = new SessionCache({ api, chat }, notice, changed, limits);
  cache.setOnline(true);
  return { cache, chat, api, notice, changed };
}

describe('完成后的历史索引延迟', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  async function opened(...history: Frame[]) {
    const f = fixture();
    f.api.history.mockResolvedValue(page(...history));
    const a = f.cache.get('p', 'A');
    const close = f.cache.open(a);
    await vi.advanceTimersByTimeAsync(0);
    return { ...f, a, close };
  }

  it('刚结束时先返回空页，切换窗口后旧网关补出不同 ID 的正式答复，只展示一次', async () => {
    const { a, api, cache, close } = await opened();
    a.frame(text('live', '答复'));
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.snapshot().chat).toMatchObject({ items: [{ id: 'live' }], running: false, streaming: '' });
    close();
    cache.open(cache.get('p', 'B'))();
    await vi.advanceTimersByTimeAsync(0);
    api.history.mockResolvedValue(page(text('saved', '答复')));
    cache.open(a);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.snapshot().chat.items).toMatchObject([{ id: 'saved', text: '答复' }]);
    expect(api.history.mock.calls.map(([id]) => id)).toEqual(['A', 'A', 'B', 'A']);
  });

  it('旧尾页暂不覆盖本轮，索引通知到达后立即采用新历史并停止重试', async () => {
    const old = text('old');
    const { a, api } = await opened(old);
    a.frame(text('live'));
    a.frame({ kind: 'complete', exitCode: 0 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.snapshot().chat.items.map(i => i.id)).toEqual(['old', 'live']);
    api.history.mockResolvedValue(page(old, text('saved')));
    a.frame({ kind: 'session_upserted' });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.snapshot().chat.items.map(i => i.id)).toEqual(['old', 'saved']);
    const calls = api.history.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.history).toHaveBeenCalledTimes(calls);
  });

  it('没有索引通知时覆盖一轮旧版轮询延迟，重试用完后服从空历史', async () => {
    const { a, api } = await opened();
    a.frame(text('live'));
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(6500);
    expect(a.snapshot().chat.items).toMatchObject([{ id: 'live' }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.history).toHaveBeenCalledTimes(6); // 初始、结束、四次退避
    expect(a.snapshot().chat.items).toEqual([]);
  });

  it.each([{ aborted: true }, { exitCode: 1 }])('中止或失败不保留临时答复 %j', async flags => {
    const { a, api } = await opened();
    a.frame(text('live'));
    a.frame({ kind: 'complete', ...flags });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.snapshot().chat.items).toEqual([]);
    expect(api.history).toHaveBeenCalledTimes(2);
  });

  it('没有正式答复时清除残留的流式文字，不为已有历史发起重试', async () => {
    const { a, api } = await opened(text('old'));
    api.history.mockResolvedValue(page());
    a.frame({ kind: 'stream_delta', content: '未定稿' });
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.snapshot().chat).toMatchObject({ items: [], streaming: '' });
    expect(api.history).toHaveBeenCalledTimes(2);
  });

  it('显式重置或换线程的新历史直接取代未落盘答复', async () => {
    const { a, api } = await opened(text('old'));
    a.frame(text('live'));
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(0);
    api.history.mockResolvedValue(page());
    a.frame({ kind: 'history_truncated', resetStream: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.snapshot().chat.items).toEqual([]);
    a.frame(text('other-live'));
    api.history.mockResolvedValue(page(text('different-thread')));
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.snapshot().chat.items).toMatchObject([{ id: 'different-thread' }]);
    expect(api.history).toHaveBeenCalledTimes(4);
  });

  it('重登后撤权，延迟返回的旧页无法恢复答复或再次发起请求', async () => {
    const { a, api, cache, chat } = await opened();
    const slow = pending<HistoryPage>();
    a.frame(text('live'));
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(0);
    api.history.mockReturnValueOnce(slow.result);
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.history).toHaveBeenCalledTimes(3);
    cache.setOnline(false);
    api.history.mockRejectedValueOnce({ status: 403 });
    cache.setOnline(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.disposed).toBe(true);
    slow.resolve(page(text('stale')));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.snapshot().chat.items).toEqual([]);
    expect(api.history).toHaveBeenCalledTimes(4);
    expect(chat.unwatch).toHaveBeenCalledWith('A');
  });

  it('等待索引时向前翻页，当前答复保留到正式记录出现', async () => {
    const { a, api } = await opened();
    const old = text('old');
    api.history.mockResolvedValue({ messages: [old], total: 2, hasMore: true });
    await a.reload();
    a.frame(text('live'));
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(0);
    api.history.mockResolvedValueOnce({ messages: [text('earliest')], total: 2, hasMore: false });
    await a.older(() => {});
    expect(a.snapshot().chat.items.map(i => i.id)).toEqual(['earliest', 'old', 'live']);
    api.history.mockResolvedValue({ messages: [old, text('saved')], total: 3, hasMore: true });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.snapshot().chat.items.map(i => i.id)).toEqual(['earliest', 'old', 'saved']);
    expect(a.snapshot().older.hasMore).toBe(false);
  });

  it.each(['cf_canceled', 'cf_dispatched'])('等待期间收到 %s 后丢弃旧轮次的在途响应', async kind => {
    const { a, api } = await opened();
    const late = pending<HistoryPage>();
    a.frame(text('live'));
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(0);
    api.history.mockReturnValueOnce(late.result);
    await vi.advanceTimersByTimeAsync(1000);
    a.frame({ kind });
    if (kind === 'cf_dispatched') a.frame({ kind: 'stream_delta', content: '下一轮' });
    late.resolve(page(text('outdated')));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.snapshot().chat.items.map(i => i.id)).not.toContain('outdated');
    expect(a.snapshot().chat.streaming).toBe(kind === 'cf_dispatched' ? '下一轮' : '');
    expect(api.history).toHaveBeenCalledTimes(3);
  });

  it('会话被关闭并移出缓存后，旧定时器不能再次读取它', async () => {
    const { a, api, cache, close } = await opened();
    a.frame(text('live'));
    a.frame({ kind: 'complete' });
    await vi.advanceTimersByTimeAsync(0);
    close();
    cache.remove(s => s === a);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(a.disposed).toBe(true);
    expect(a.snapshot().chat.items).toEqual([]);
    expect(api.history).toHaveBeenCalledTimes(2);
  });
});

describe('跨视图会话状态', () => {
  it('100 + 后台 20，A → B → C → A 的晚到空页不覆盖输出、工具和审批', async () => {
    const { cache, chat, api } = fixture();
    api.running.mockResolvedValue(['A', 'B', 'C'].map(sessionId => ({ sessionId, projectId: 'p', tasks: [], background: false })));
    await cache.running();
    const a = cache.get('p', 'A');
    const delayed = pending<HistoryPage>();
    api.history.mockReturnValueOnce(delayed.result);
    const close = cache.open(a);
    a.setDraft('稍后再发');
    a.reading = { stick: false, top: 370, id: 'x', offset: -3 };
    const emit = (frame: Frame) => cache.frame({ sessionId: 'A', ...frame });
    emit({ kind: 'tool_use', id: 'x', toolId: 't' });
    for (let i = 0; i < 100; i++) emit({ kind: 'stream_delta', content: 'a' });
    close();
    cache.open(cache.get('p', 'B'))();
    cache.open(cache.get('p', 'C'))();
    emit({ kind: 'permission_request', requestId: 'p1' });
    emit({ kind: 'permission_request', requestId: 'p1' });
    for (let i = 0; i < 20; i++) emit({ kind: 'stream_delta', content: 'b' });
    emit({ kind: 'tool_result', toolId: 't', content: '成功' });
    delayed.resolve(page());
    await tick();
    cache.open(cache.get('p', 'A'));
    const s = a.snapshot();
    expect(s.chat.streaming).toBe('a'.repeat(100) + 'b'.repeat(20));
    expect(s.chat.items).toMatchObject([{ id: 'x', result: { content: '成功' } }]);
    expect(s.chat.permissions).toHaveLength(1);
    expect(s.draft).toBe('稍后再发');
    expect(a.reading.offset).toBe(-3);
    expect(chat.watch.mock.calls).toEqual([['A'], ['B'], ['C']]);
    expect(chat.unwatch).not.toHaveBeenCalled();
    expect(api.history.mock.calls.map(c => c[0])).toEqual(['A', 'B', 'C']);
    emit({ kind: 'history_truncated', resetStream: true });
    expect(a.snapshot().chat).toMatchObject({ streaming: '', permissions: [] });
  });

  it('用户消息正式 ID 接替乐观 ID，后台完成时从最新历史对齐，旧响应不能覆盖', async () => {
    const { cache, api, changed } = fixture();
    const a = cache.get('p', 'A');
    const late = pending<HistoryPage>();
    api.history.mockReturnValueOnce(late.result);
    const close = cache.open(a);
    a.dispatch({ type: 'user', id: 'temp', text: 'Hi' });
    const sent = { kind: 'text', id: 'real', content: 'Hi', role: 'user' };
    a.frame(sent);
    expect(a.snapshot().chat.items).toMatchObject([{ id: 'real', pending: false }]);
    a.frame({ kind: 'stream_delta', content: 'abc' });
    api.history.mockResolvedValueOnce(page(sent, text('answer')));
    close();
    a.frame({ kind: 'complete' });
    await tick();
    late.resolve(page(text('stale')));
    await tick();
    expect(a.snapshot().chat.items.map(i => i.id)).toEqual(['real', 'answer']);
    expect(a.snapshot().chat).toMatchObject({ streaming: '', running: false });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('重连先淘汰旧请求，后台已结束时补历史，取消的排队草稿只放回一次', async () => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    const late = pending<HistoryPage>();
    api.history.mockReturnValueOnce(late.result);
    const close = cache.open(a);
    a.frame({ kind: 'stream_delta', content: 'abc' });
    close();
    cache.setOnline(false);
    late.resolve(page(text('过期')));
    cache.setOnline(true);
    api.history.mockResolvedValueOnce(page(text('ok')));
    a.frame({ kind: 'chat_subscribed', isProcessing: false });
    await tick();
    expect(a.snapshot().chat).toMatchObject({ streaming: '', items: [{ id: 'ok' }] });
    a.setDraft('草稿');
    a.remember('q', '被取消');
    a.frame({ kind: 'cf_queued', clientMessageId: 'q', content: '被取消' });
    for (let n = 0; n < 2; n++) a.frame({ kind: 'cf_canceled', clientMessageId: 'q', restore: true, content: '被取消' });
    expect(a.snapshot().draft).toBe('被取消\n\n草稿');
    expect(a.snapshot().chat.items).toHaveLength(1);
  });

  it('不同归属不共用缓存，删除后旧页、旧 IPC 和旧运行清单均不能复活', async () => {
    const { cache, api, chat } = fixture();
    const stale = pending<RunningSession[]>();
    api.running.mockReturnValueOnce(stale.result);
    const running = cache.running();
    const old = cache.get('p', 'A');
    cache.open(old);
    old.setDraft('绝密');
    const other = cache.get('p2', 'A');
    expect(old.disposed).toBe(true);
    expect(other.snapshot().draft).toBe('');
    cache.remove(() => true);
    stale.resolve([{ sessionId: 'A', projectId: 'p', tasks: [], background: false }]);
    await running;
    old.setDraft('晚到');
    expect(old.snapshot().draft).toBe('');
    expect(chat.watch).toHaveBeenCalledTimes(1);
    expect(chat.unwatch).toHaveBeenCalledTimes(1);
  });

  it.each([{ bytes: 1, records: 100, idle: 8 }, { bytes: 10000, records: 0, idle: 8 }, { bytes: 10000, records: 100, idle: 0 }])(
    '限制空闲历史，不回收运行态和草稿 %j', async limits => {
      const { cache, chat, api } = fixture(limits);
      api.history.mockResolvedValue(page(text('hello')));
      const a = cache.get('p', 'A'), b = cache.get('p', 'B');
      const close = cache.open(a);
      a.setDraft('保留');
      a.reading = { stick: false, top: 35 };
      await tick();
      close();
      const leave = cache.open(b);
      b.frame({ kind: 'stream_delta', content: '运行' });
      await tick();
      leave();
      expect(chat.unwatch.mock.calls).toEqual([['A']]);
      expect(a.snapshot()).toMatchObject({ draft: '保留', rawLength: 0 });
      expect(a.reading.top).toBe(35);
      expect(b.snapshot()).toMatchObject({ rawLength: 1, chat: { streaming: '运行' } });
      cache.open(a);
      await tick();
      expect(a.snapshot().rawLength).toBe(1);
    });

  it.each(['ij-cid', 'legacy-random-id'])('已落盘的插话替换临时记录 %s', async id => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    cache.open(a);
    await tick();
    a.frame({ kind: 'cf_dispatched' });
    a.dispatch({ type: 'user', text: '补充', id: 'cid', interject: true });
    a.frame({ kind: 'cf_interject_delivered', clientMessageIds: ['cid'] });
    api.history.mockResolvedValue(page({ role: 'user', kind: 'text', id, content: '补充' }));
    a.frame({ kind: 'complete' });
    a.frame({ kind: 'session_upserted' });
    await tick();
    expect(a.snapshot().chat.items).toMatchObject([{ id, text: '补充' }]);
    expect(api.history).toHaveBeenCalledTimes(2);
  });

  it('先收到工具结果，迟到的历史页再补上工具调用', async () => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    api.history.mockResolvedValueOnce(page({ kind: 'tool_use', id: 't1', toolId: 'call' }));
    cache.open(a);
    a.frame({ kind: 'tool_result', id: 'r1', toolId: 'call', toolResult: { content: 'done' } });
    await tick();
    expect(a.snapshot().chat.items).toMatchObject([{ id: 't1', result: { content: 'done' } }]);
  });

  it('同一 Key 离线期间移交项目，复核完整项目列表，只删除无权继续访问的会话', async () => {
    const { cache, api, chat } = fixture();
    const a = cache.get('p', 'A'), b = cache.get('q', 'B');
    cache.open(a)();
    cache.open(b);
    a.setDraft('A');
    b.setDraft('B');
    cache.setOnline(false);
    cache.setOnline(true);
    expect(cache.authorize(new Set(['q']))).toBe(true);
    api.running.mockResolvedValue([{ sessionId: 'A', projectId: 'p', tasks: [], background: false }]);
    await cache.running();
    expect(a.disposed).toBe(true);
    expect(a.snapshot().draft).toBe('');
    expect(b.snapshot().draft).toBe('B');
    expect(chat.unwatch.mock.calls).toEqual([['A']]);
    expect(chat.watch.mock.calls).toEqual([['A'], ['B']]);
  });

  it('同文旧消息不能吞掉请求期间新排队的消息', async () => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    api.history.mockResolvedValueOnce(page({ id: 'old', kind: 'text', role: 'user', content: 'yes' }));
    cache.open(a);
    a.dispatch({ type: 'user', text: 'yes', id: 'next' });
    a.frame({ kind: 'cf_queued', position: 2, clientMessageId: 'next', content: 'yes' });
    await tick();
    expect(a.snapshot().chat.items).toMatchObject([{ id: 'old' }, { id: 'next', pending: true }]);
  });

  it('晚到的权限拒绝关闭会话，瞬时网络错误保留草稿', async () => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    const closed = vi.fn();
    cache.onDenied = closed;
    cache.open(a);
    a.setDraft('私人内容');
    api.history.mockRejectedValueOnce(new Error('网络超时'));
    await a.reload();
    expect(a.snapshot().draft).toBe('私人内容');
    api.history.mockRejectedValueOnce({ status: 403 });
    await a.reload();
    expect(a.disposed).toBe(true);
    expect(a.snapshot().draft).toBe('');
    expect(closed).toHaveBeenCalledWith('A');
  });

  it('旧上游思考重放和已落盘思考只展示一份', async () => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    cache.open(a);
    const emit = () => {
      for (const content of ['0', '1']) a.frame({ kind: 'thinking', id: 'idea', content });
    };
    emit();
    a.frame({ kind: 'history_truncated', resetStream: true });
    emit();
    expect(a.snapshot().chat.items).toMatchObject([{ id: 'idea', text: '01' }]);
    api.history.mockResolvedValueOnce(page({ kind: 'thinking', id: 'idea', content: '01' }));
    await a.reload();
    emit();
    expect(a.snapshot().chat.items).toMatchObject([{ id: 'idea', text: '01' }]);
  });

  it('从未打开的后台会话也计入内存预算', async () => {
    const { cache, api, chat } = fixture({ bytes: 1, records: 1, idle: 20 });
    api.running.mockResolvedValueOnce([{ sessionId: 'A', projectId: 'p', tasks: [], background: false }]);
    await cache.running();
    const a = cache.get('p', 'A');
    for (let n = 0; n < 15; n++) a.frame(text(String(n), 'a'.repeat(1024)));
    a.frame({ kind: 'complete' });
    await cache.running();
    expect(chat.unwatch).toHaveBeenCalledWith('A');
    expect(a.snapshot().chat.items).toEqual([]);
  });

  it('尾读只报下界时按 hasMore 翻页，切回和刷新都保留已加载边界', async () => {
    const { cache, api } = fixture();
    const rows = Array.from({ length: 290 }, (_, i) => text(String(i)));
    api.history.mockImplementation(async (_id, request) => {
      const { offset, limit } = request as { offset: number; limit: number };
      const end = rows.length - offset;
      const start = Math.max(0, end - limit);
      return { messages: rows.slice(start, end), total: rows.length - start, hasMore: start > 0 };
    });
    const a = cache.get('p', 'A');
    const close = cache.open(a);
    await tick();
    expect(a.snapshot()).toMatchObject({ rawLength: 80, older: { total: 80, hasMore: true } });
    const more = () => a.older(() => {});
    await more(); // 首屏只展示 60 条，先展开已加载的 20 条。
    await more();
    expect(a.snapshot()).toMatchObject({ rawLength: 160, older: { hasMore: true } });
    close();
    cache.open(a);
    await a.reload();
    expect(a.snapshot()).toMatchObject({ rawLength: 160, older: { total: 160, hasMore: true } });
    await more();
    await more();
    expect(a.snapshot().chat.items.map(i => i.id)).toEqual(rows.map(row => row.id));
    expect(a.snapshot().older.hasMore).toBe(false);
    await a.reload();
    await more();
    expect(a.snapshot()).toMatchObject({ rawLength: 290, older: { total: 290, hasMore: false } });
    expect(api.history.mock.calls.map(([, request]) => request)).toEqual(
      [0, 80, 0, 160, 240, 0].map(offset => ({ offset, limit: 80 })));
  });

  it.each(['empty', 'duplicate'])('更早一页没有新增记录时停止请求，即使上游仍声称有更多（%s）', async mode => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    const message = text('one');
    api.history.mockResolvedValueOnce({ messages: [message], total: 1, hasMore: true })
      .mockResolvedValue({ messages: mode === 'empty' ? [] : [message], total: 1, hasMore: true });
    await a.reload();
    for (let i = 0; i < 3; i++) await a.older(() => {});
    expect(api.history).toHaveBeenCalledTimes(2);
    expect(a.snapshot()).toMatchObject({ rawLength: 1, loadingOlder: false, older: { hasMore: false } });
  });

  it('首屏为空时忽略异常的 hasMore，翻页晚于新一代重读时丢弃旧结果', async () => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    api.history.mockResolvedValueOnce({ messages: [], total: 0, hasMore: true });
    await a.reload();
    await a.older(() => {});
    expect(api.history).toHaveBeenCalledTimes(1);
    const slow = pending<HistoryPage>();
    api.history.mockResolvedValueOnce({ messages: [text('first')], total: 1, hasMore: true })
      .mockReturnValueOnce(slow.result).mockResolvedValueOnce(page(text('fresh')));
    await a.reload();
    const keep = vi.fn();
    const late = a.older(keep);
    expect(api.history).toHaveBeenLastCalledWith('A', { offset: 1, limit: 80 });
    await a.reload();
    slow.resolve({ messages: [text('stale')], total: 2, hasMore: true });
    await late;
    expect(keep).not.toHaveBeenCalled();
    expect(a.snapshot()).toMatchObject({
      rawLength: 1, loadingOlder: false, older: { hasMore: false }, chat: { items: [{ id: 'fresh' }] },
    });
  });

  it.each([5, 50, 60, 80])('已有 %i 条，新增超过 80 条时向前补到已读页，保留阅读锚点', async initial => {
    const { cache, api } = fixture();
    const a = cache.get('p', 'A');
    const rows = Array.from({ length: 270 }, (_, i) => text(String(i)));
    api.history.mockResolvedValueOnce(page(...rows.slice(0, initial)));
    cache.open(a);
    await tick();
    a.reading = { id: String(initial - 4), offset: 28, top: 700, stick: false };
    for (const end of [270, 190, 110, 30]) {
      api.history.mockResolvedValueOnce({ messages: rows.slice(Math.max(0, end - 80), end), total: 270, hasMore: end > 80 });
    }
    await a.reload();
    expect(a.snapshot().rawLength).toBe(270);
    expect(a.snapshot().chat.items.map(i => i.id)).toEqual(rows.map(i => i.id));
    expect(a.snapshot().chat.items.slice(-a.snapshot().visible).some(i => i.id === a.reading.id)).toBe(true);
    expect(a.snapshot().older.hasMore).toBe(false);
  });

  it('发送返回时不清掉后来键入的草稿，协议错误只恢复原发送方', async () => {
    const { cache } = fixture();
    const a = cache.get('p', 'A'), b = cache.get('p', 'B');
    const close = cache.open(a);
    a.setDraft('新内容');
    a.sent('已提交');
    a.remember('id', '已提交');
    close();
    cache.open(b);
    cache.frame({ kind: 'protocol_error', clientMessageId: 'id', code: 'OFFLINE' });
    expect(a.snapshot().draft).toBe('已提交\n\n新内容');
    expect(b.snapshot().draft).toBe('');
  });
});

it('groups pending confirmations, tracks only delivered replies and drops revoked projects', () => {
  const { cache } = fixture();
  const a = cache.get('p','a'), b = cache.get('q','b');
  for (const requestId of ['1','2']) a.frame({kind:'permission_request',requestId});
  a.frame({kind:'permission_resolved',requestId:'1'});
  expect(cache.inbox.snapshot()).toEqual([{sessionId:'a',projectId:'p',pending:true,unread:false}]);
  b.frame(text('canceled'));
  b.frame({kind:'complete',aborted:true});
  expect(cache.inbox.snapshot()).toHaveLength(1);
  a.frame({kind:'permission_cancelled',requestId:'2'});
  b.frame(text('reply'));
  b.frame({kind:'complete'});
  expect(cache.inbox.snapshot()).toEqual([{sessionId:'b',projectId:'q',pending:false,unread:true}]);
  cache.authorize(new Set(['p']));
  expect(cache.inbox.snapshot()).toEqual([]);
});

it.each([true,false])('专注模式按网关的原始偏移量翻页，并兼容旧版本（轮次支持 %s）', async supported => {
  const {cache,api} = fixture();
  const a = cache.get('p','A');
  a.setFocus(true);
  const latest:HistoryPage = {
    messages:[{kind:'text',role:'user',id:'q',content:'提问'},
      ...(supported ? [{kind:'process',processId:'proc',id:'folded',count:1000}] : []),text('final')],
    total:1003,hasMore:true,...(supported ? {turnOffset:1002} : {})
  };
  api.history.mockResolvedValueOnce(latest).mockResolvedValueOnce(page(text('older')));
  await a.reload();
  await a.older(()=>{},true);
  expect(api.history).toHaveBeenLastCalledWith('A',{turns:true,limit:80,offset:supported?1002:2});
  expect(a.snapshot().chat.items.map(i=>i.id)).toEqual(supported?['older','q','folded','final']:['older','q','final']);
  a.setFocus(false);
  await a.reload();
  expect(api.history).toHaveBeenLastCalledWith('A',{limit:80,offset:0});
});

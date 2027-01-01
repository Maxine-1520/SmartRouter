import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnState, Frame, Project } from '../src/shared/types';
import { applyPins, upsertSession } from '../src/renderer/src/projects';

type Handlers = { open(): void; message(text: string): void; closed(code: number, reason: string): void; failure(message: string): void };
const sockets = vi.hoisted(() => [] as Array<{ h: Handlers; closed: boolean; sent: Frame[] }>);
vi.mock('../../mobile/web/src/native', () => ({
  request: vi.fn(),
  openSocket: (_t: unknown, _p: string, h: Handlers) => {
    const s = { h, closed: false, sent: [] as Frame[] };
    sockets.push(s);
    return { send: (text: string) => s.sent.push(JSON.parse(text)), close: () => void (s.closed = true) };
  },
}));
// 手机端代码用到浏览器类型，不在这里的类型检查范围内：运行时再载入
const phone = new URL('../../mobile/web/src/gateway.ts', import.meta.url).href;
interface PhoneGateway {
  start(): void; stop(): void; nudge(resume?: boolean): void;
  interject(session: string, text: string, revision?: number): string;
  watch(id: string): void; unwatch(id: string): void;
  state(): ConnState; onFrame(fn: (frame: Frame) => void): () => void;
}
const { MobileGateway } = (await import(phone)) as { MobileGateway: new (ticket: unknown) => PhoneGateway };

it('pin snapshots preserve sessions, restore assignment order and ignore stale events', () => {
  const start = ['C','B','A'].map((id,i) => ({ projectId:id, displayName:id, path:id, projectOrder:2-i, sessions:[{id}] }));
  const pinned = applyPins(start, { pinRevision:2, pinnedProjectIds:['A','B'] });
  expect(pinned.map(p=>p.projectId)).toEqual(['A','B','C']);
  expect(pinned[0]?.sessions).toBe(start[2]?.sessions);
  expect(applyPins(pinned, { pinRevision:1, pinnedProjectIds:[] })).toBe(pinned);
  expect(applyPins(pinned, { pinRevision:3, pinnedProjectIds:[] }).map(p=>p.projectId)).toEqual(['C','B','A']);
});

describe('phone connection', () => {
  beforeEach(() => {
    sockets.length = 0;
    vi.useFakeTimers();
    vi.stubGlobal('document', { visibilityState: 'visible' });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('resumes watched runs after sleep, ignores the old socket and safely falls back on old gateways', () => {
    const c = new MobileGateway({ id: 'k', origin: 'https://x', secret: 's' });
    const received: Frame[] = [];
    c.onFrame(f => received.push(f));
    const open = (streamResume = true, keyId = 'k') => {
      const socket = sockets.at(-1)!;
      socket.h.open();
      if (keyId !== 'k') socket.h.message(JSON.stringify({ kind: 'stream_delta', sessionId: 'A', seq: 2 }));
      socket.h.message(JSON.stringify({ kind: 'cf_hello', keyId, streamResume }));
      return socket;
    };
    const wake = (streamResume = true, keyId = 'k') => {
      sockets.at(-1)!.h.closed(1006, '休眠');
      c.nudge(true);
      return open(streamResume, keyId);
    };
    const delta = (seq: number) => sockets.at(-1)!.h.message(JSON.stringify({
      kind: 'stream_delta', sessionId: 'A', runId: 'one', seq, content: String(seq),
    }));
    try {
      c.watch('A');
      c.start();
      const first = open();
      expect(c.state().origin).toBe('https://x');
      c.watch('B');
      c.watch('A');
      expect(first.sent).toHaveLength(2);
      for (let seq = 1; seq <= 100; seq++) delta(seq);
      const next = wake();
      first.h.message(JSON.stringify({ kind: 'complete', sessionId: 'A', runId: 'one', seq: 101 }));
      expect(next.sent).toEqual([{ type: 'chat.subscribe', sessions: [
        { sessionId: 'A', runId: 'one', lastSeq: 100 }, { sessionId: 'B', lastSeq: 0 },
      ] }]);
      for (let seq = 101; seq <= 120; seq++) delta(seq);
      expect(received).toHaveLength(120);
      const old = wake(false);
      expect(old.sent[0]?.sessions).toEqual([{ sessionId: 'A', lastSeq: 0 }, { sessionId: 'B', lastSeq: 0 }]);
      c.unwatch('B');
      expect(old.sent).toHaveLength(1);
      old.h.message(JSON.stringify({ kind: 'chat_subscribed', sessionId: 'A', isProcessing: true }));
      expect(received.slice(-2)).toMatchObject([{ kind: 'history_truncated', resetStream: true }, { kind: 'chat_subscribed' }]);
      const restored = wake();
      expect(restored.sent[0]?.sessions).toEqual([{ sessionId: 'A', lastSeq: 0 }]);
      delta(1);
      expect(received.at(-1)).toMatchObject({ kind: 'stream_delta', seq: 1 });
      expect(wake(true, 'other').sent).toEqual([]);
      expect(received.at(-1)).toMatchObject({ kind: 'stream_delta', seq: 1 });
      expect(c.state().status).toBe('disconnected');
    } finally { c.stop(); }
  });

  it('retains the folder revision across an offline interjection, reconnect and fallback', () => {
    const c = new MobileGateway({ id: 'k', origin: 'https://x', secret: 's' });
    try {
      c.start();
      c.watch('sample');
      const id = c.interject('sample', '补充', 5);
      const socket = sockets.at(-1)!;
      socket.h.open();
      socket.h.message(JSON.stringify({ kind: 'cf_hello', keyId: 'k' }));
      expect(socket.sent.at(-1)).toMatchObject({ type: 'cf.interject', clientMessageId: id, options: { folderRevision: 5 } });
      socket.h.message(JSON.stringify({ kind: 'cf_interject_queued', clientMessageId: id, sessionId: 'sample' }));
      socket.h.message(JSON.stringify({ kind: 'cf_interject_fallback', sessionId: 'sample', content: '补充', options: { folderRevision: 5 } }));
      expect(socket.sent.at(-1)).toMatchObject({ type: 'chat.send', options: { folderRevision: 5 } });
    } finally { c.stop(); }
  });

  it('never keeps two connections when the network comes back and the app returns to the foreground', () => {
    const c = new MobileGateway({ id: 'k', origin: 'https://x', secret: 's' });
    c.start();
    sockets[0]!.h.closed(1006, '断了');
    c.nudge();
    expect(sockets).toHaveLength(2);
    c.nudge(); // 正在连：不再另开
    expect(sockets).toHaveLength(2);
    c.nudge(true); // 回到前台：重新连，旧的那条关掉
    vi.advanceTimersByTime(60_000);
    expect(sockets.length).toBeGreaterThan(2);
    expect(sockets.slice(1).filter((s) => !s.closed)).toHaveLength(1);
    c.stop();
  });
});

describe('project list', () => {
  const list = [{ projectId: 'p', path: '/p', displayName: 'P', sessions: [{ id: 'a', summary: 'A' }, { id: 'b', summary: 'B' }] }] as Project[];

  it('updates the title and moves an active conversation to the front only when something changed', () => {
    expect(upsertSession(list, 'b', 'B2', true)[0]!.sessions).toEqual([{ id: 'b', summary: 'B2' }, { id: 'a', summary: 'A' }]);
    expect(upsertSession(list, 'b', '', false)).toBe(list);
    expect(upsertSession(list, 'a', 'A', true)).toBe(list);
    expect(upsertSession(list, 'zzz', 'x', true)).toBe(list);
  });
});

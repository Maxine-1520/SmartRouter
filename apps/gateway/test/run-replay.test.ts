import { describe, expect, it } from 'vitest';
import { RunReplay } from '../src/run-replay.js';

describe('per-run replay', () => {
  it('resumes 100 + 20 by session and run and never trusts a cursor from an earlier run', () => {
    const first = new RunReplay('A');
    const fill = (run: RunReplay) => Array.from({ length: 120 }, (_, i) => run.push({ kind: 'stream_delta', content: String(i) }));
    const values = fill(first);
    const runId = String(values[0]!.runId);
    expect(values.every(f => f.sessionId === 'A' && f.runId === runId)).toBe(true);
    const replay = first.subscribe(100, runId);
    expect(replay[0]).toMatchObject({ kind: 'chat_subscribed', isProcessing: true, runId });
    expect(replay.slice(1)).toEqual(values.slice(100));
    expect(first.subscribe(100)).toEqual(replay); // 老客户端
    const next = new RunReplay('A');
    const second = fill(next);
    expect(second[0]!.runId).not.toBe(runId);
    expect(next.subscribe(100, runId).slice(1)).toEqual(second);
    expect(next.push({ kind: 'complete' })).toMatchObject({ runId: second[0]!.runId, seq: 121 });
    expect(RunReplay.idle('A')).toEqual([{ kind: 'chat_subscribed', sessionId: 'A', isProcessing: false, pendingPermissions: [] }]);
  });

  it('reports a discarded prefix before the current approval snapshot and handles future cursors', () => {
    const run = new RunReplay('A', 2);
    const first = run.push({ kind: 'stream_delta', content: '1' });
    const runId = String(first.runId);
    const second = run.push({ kind: 'stream_delta', content: '2' });
    const third = run.push({ kind: 'stream_delta', content: '3' });
    const requests = [{ requestId: 'ask' }];
    const replay = run.subscribe(0, runId, requests);
    expect(replay).toEqual([
      { kind: 'history_truncated', sessionId: 'A', runId, dropped: 1 },
      { kind: 'chat_subscribed', sessionId: 'A', runId, isProcessing: true, pendingPermissions: requests },
      second, third,
    ]);
    expect(run.subscribe(1, runId, requests)).toEqual(replay.slice(1));
    expect(run.subscribe(100, runId, requests)).toEqual(replay);
    expect(run.subscribe(3, 'previous', requests)).toEqual(replay);
  });

  it('counts UTF-8 bytes and can rebase after even an entire replay buffer is discarded', () => {
    const run = new RunReplay('B', 10, 256);
    const frame = run.push({ kind: 'text', content: '中'.repeat(100) });
    expect(run.subscribe(0)).toMatchObject([{ kind: 'history_truncated', dropped: 1 }, { kind: 'chat_subscribed' }]);
    const next = run.push({ kind: 'stream_delta', content: '2' });
    expect(run.subscribe(1, String(frame.runId)).slice(1)).toEqual([next]);
  });
});

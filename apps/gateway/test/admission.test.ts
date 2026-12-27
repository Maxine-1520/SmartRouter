import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Admission, type Job } from '../src/admission.js';
import { GatewayState, digestOf } from '../src/state.js';

const limits = { total: 4, perKey: 1, codexTotal: 4, codexPerKey: 1, queue: 12 };
const one = (queue: number) => ({ total: 1, perKey: 1, codexTotal: 1, codexPerKey: 1, queue });
function job(keyId: string, sessionId: string, log: string[]): Job {
  return { keyId, sessionId, enqueuedAt: Date.now(), dispatch: () => log.push(sessionId) };
}

describe('Admission', () => {
  it('enforces per-key and total limits with FIFO fairness', () => {
    const a = new Admission(() => limits);
    const log: string[] = [];
    expect(a.admit(job('A', 'a1', log)).status).toBe('started');
    expect(a.admit(job('A', 'a2', log))).toEqual({ status: 'queued', position: 1 });
    // A 已到单 Key 上限，排在后面的 B 不受影响，可以立刻运行
    expect(a.admit(job('B', 'b1', log)).status).toBe('started');
    expect(log).toEqual(['a1', 'b1']);
    a.release('a1');
    expect(log).toEqual(['a1', 'b1', 'a2']);
  });

  it('caps the whole server at total', () => {
    const a = new Admission(() => limits);
    const log: string[] = [];
    for (const k of ['A', 'B', 'C', 'D', 'E']) a.admit(job(k, k + '1', log));
    expect(log).toEqual(['A1', 'B1', 'C1', 'D1']);
    expect(a.snapshot()).toMatchObject({ active: 4, queued: 1 });
    a.release('C1');
    expect(log.at(-1)).toBe('E1');
  });

  it('rejects when the queue is full and dedups queued sessions', () => {
    const a = new Admission(() => one(1));
    const log: string[] = [];
    a.admit(job('A', 's1', log));
    expect(a.admit(job('B', 's2', log)).status).toBe('queued');
    expect(a.admit(job('B', 's2', log)).status).toBe('rejected');
    expect(a.admit(job('C', 's3', log)).status).toBe('rejected');
  });

  it('reconciles leaked slots against the running list', async () => {
    const a = new Admission(() => one(5));
    const log: string[] = [];
    a.admit(job('A', 's1', log));
    a.admit(job('B', 's2', log));
    a.reconcile(new Set(), 0); // CloudCLI 说没有运行中的会话（漏掉了 complete）
    expect(log).toEqual(['s1', 's2']);
  });

  it('updates the Codex queue as soon as an administrator raises its limits', () => {
    let cap = one(3);
    const a = new Admission(() => cap);
    const log: string[] = [];
    a.admit(job('A', 'a1', log));
    a.admit(job('A', 'a2', log));
    a.admit(job('B', 'b1', log));
    expect(a.snapshot().byProvider).toEqual({ codex: { active: 1, queued: 2 } });
    cap = { ...cap, total: 2, codexTotal: 2 };
    a.limitsChanged();
    expect(log).toEqual(['a1', 'b1']);
    a.release('a1');
    expect(log).toEqual(['a1', 'b1', 'a2']);
  });

  it('cancels queued jobs', () => {
    const a = new Admission(() => one(5));
    const log: string[] = [];
    a.admit(job('A', 's1', log));
    a.admit(job('B', 's2', log));
    expect(a.cancelQueued('s2')).toBe(true);
    a.release('s1');
    expect(log).toEqual(['s1']);
  });
});

describe('GatewayState', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'cfgw-'));
  it('issues idempotently by digest and persists', () => {
    const d = dir();
    const s = new GatewayState(d);
    const digest = digestOf('x'.repeat(43));
    const first = s.issue(digest, 'laptop');
    expect(s.issue(digest, 'other').id).toBe(first.id);
    expect(new GatewayState(d).keys()).toHaveLength(1);
  });
  it('gives Codex the old combined limits after an upgrade and saves partial changes', () => {
    const d = dir();
    writeFileSync(join(d, 'state.json'), JSON.stringify({ version: 1, keys: [], limits: { total: 6, perKey: 2, queue: 9 } }));
    const s = new GatewayState(d);
    expect(s.limits).toEqual({ total: 6, perKey: 2, codexTotal: 6, codexPerKey: 2, queue: 9 });
    s.setLimits({ codexTotal: 3 });
    expect(new GatewayState(d).limits).toEqual({ total: 3, perKey: 2, codexTotal: 3, codexPerKey: 2, queue: 9 });
    expect(() => s.setLimits({ codexPerKey: 0 })).toThrow();
  });
  it('keeps a project owned by one key only and requires revoke before delete', () => {
    const s = new GatewayState(dir());
    const a = s.issue(digestOf('a'.repeat(43)));
    const b = s.issue(digestOf('b'.repeat(43)));
    s.assignProject(a.id, '/p/one');
    expect(() => s.assignProject(b.id, '/p/one')).toThrow();
    expect(() => s.remove(a.id)).toThrow();
    s.update(a.id, { revoked: true });
    expect(s.byDigest(a.digest)).toBeUndefined();
    s.remove(a.id);
    expect(s.ownerOfProject('/p/one')).toBeUndefined();
  });
  it('preserves existing authorization and Codex-specific limits across an upgrade', () => {
    const d = dir();
    const previous = new GatewayState(d);
    const keys = ['a', 'b', 'c', 'd'].map((text) => previous.issue(digestOf(text)));
    const accounts = keys.map((k, i) => ({
      ...k, projects: ['/owned/' + i], providers: [undefined, [], ['unsupported'], ['unsupported', 'codex']][i],
    }));
    writeFileSync(join(d, 'state.json'), JSON.stringify({ version: 1, keys: accounts, limits: { total: 20, perKey: 10, codexTotal: 4, codexPerKey: 1, queue: 9 } }));
    const state = new GatewayState(d);
    expect(state.keys().map((k) => k.providers)).toEqual([['codex'], [], [], ['codex']]);
    expect(state.limits).toEqual({ total: 4, perKey: 1, codexTotal: 4, codexPerKey: 1, queue: 9 });
    expect(state.keys().map((k) => k.projects)).toEqual(accounts.map((k) => k.projects));
    expect(() => state.update(keys[2]!.id, { providers: ['unsupported'] })).toThrow();
    expect(state.update(keys[2]!.id, { providers: ['codex'] }).providers).toEqual(['codex']);
    expect(new GatewayState(d).keys().map((k) => k.providers)).toEqual([['codex'], [], ['codex'], ['codex']]);
  });
});

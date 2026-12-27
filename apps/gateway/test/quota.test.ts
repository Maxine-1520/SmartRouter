import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { QuotaProbe, readCodexQuota, type CodexQuotaView, type QuotaView } from '../src/quota.js';

describe('quota probe', () => {
  it('coalesces manual reads and retains stale data only across transient failures', async () => {
    const results: CodexQuotaView[] = [
      { state: 'available', primaryUsed: 22, secondaryUsed: 44, at: 1 },
      { state: 'unavailable', reason: '超时', at: 2 },
      { state: 'unavailable', signedOut: true, reason: '未登录', at: 3 },
    ];
    const codex = vi.fn(async () => results.shift());
    const seen: QuotaView[] = [];
    const probe = new QuotaProbe({ codex, onUpdate: (view) => seen.push(view) });
    expect(probe.peek()).toBeUndefined();
    expect(codex).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      const [one, two] = await Promise.all([probe.refresh(), probe.refresh()]);
      expect(one).toBe(two);
      expect(one.codex).toMatchObject({ primaryUsed: 22, secondaryUsed: 44 });
      expect(await probe.refresh()).toBe(one);
      expect(codex).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(20_001);
      expect(await probe.refresh()).toMatchObject({ state: 'available', stale: true, primaryUsed: 22, reason: '超时' });
      vi.advanceTimersByTime(20_001);
      expect(await probe.refresh()).toMatchObject({ state: 'unavailable', signedOut: true, reason: '未登录' });
      expect(probe.peek()?.primaryUsed).toBeUndefined();
      vi.advanceTimersByTime(20_001);
      expect(await probe.refresh()).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('没有安装') });
      expect(codex).toHaveBeenCalledTimes(4);
      expect(seen).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads Codex rate limits through the app-server and explains why they are missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfgw-codexq-'));
    const fake = (onRead: string, account: string) => {
      const file = join(dir, `fake-${Math.random().toString(16).slice(2)}.cjs`);
      writeFileSync(
        file,
        `const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: {} });
  if (m.method === 'account/rateLimits/read') return send({ id: m.id, ${onRead} });
  if (m.method === 'account/read') return send({ id: m.id, result: ${account} });
});`,
      );
      return [process.execPath, file];
    };
    const ok = await readCodexQuota(fake(`result: { rateLimits: { planType: 'pro', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: null } } }`, '{}'), dir, true);
    expect(ok).toMatchObject({ state: 'available', primaryUsed: 12, primaryWindowMins: 300, primaryResetsAt: 1800000000_000, secondaryUsed: 3, secondaryWindowMins: 10080, plan: 'pro' });
    expect(ok.secondaryResetsAt).toBeUndefined();
    const authError = `error: { code: -32600, message: 'codex account authentication required to read rate limits' }`;
    expect(await readCodexQuota(fake(authError, '{ account: null, requiresOpenaiAuth: true }'), dir, true)).toMatchObject({ reason: expect.stringMatching(/还没登录/), signedOut: true });
    expect(await readCodexQuota(fake(authError, "{ account: { type: 'apiKey' } }"), dir, true)).toMatchObject({ reason: expect.stringMatching(/API Key/), signedOut: true });
    // 没有响应：超时后给出原因，不会卡住刷新
    const silent = await readCodexQuota([process.execPath, '-e', 'setInterval(() => {}, 1000)'], dir, true, 500);
    expect(silent).toMatchObject({ state: 'unavailable' });
    expect(silent.reason).toMatch(/没有响应/);
  }, 15_000);
});

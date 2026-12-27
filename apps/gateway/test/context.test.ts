import { describe, expect, it, vi } from 'vitest';
import { Gateway } from '../src/server.js';
import { codexOptions } from '../src/chat.js';
import { codexContextError } from '../../../packages/core/src/codexContext.js';

describe('Codex context window shown to clients', () => {
  const page = { messages: [{ provider: 'codex', kind: 'text' }], tokenUsage: { used: 800_000, total: 300_000 } };
  it('uses the latest context, preserving the upstream window when unknown', async () => {
    const data = vi.fn().mockResolvedValue({ sessionId: 'thread' });
    const context = vi.fn().mockReturnValueOnce({ used: 42, total: 0 }).mockReturnValueOnce({ used: 62, total: 400_000 });
    const gateway = { cloud: { data }, codexUsage: { context }, codexThreads: new Map(), latestContext: Gateway.prototype.latestContext } as unknown as Gateway;
    const read = Gateway.prototype.codexContext.bind(gateway, 'app-session');
    expect(await read(page)).toMatchObject({ tokenUsage: { used: 42, total: 300_000 } });
    expect(await read(page)).toMatchObject({ tokenUsage: { used: 62, total: 400_000 } });
    expect(context).toHaveBeenCalledWith('thread');
    expect(data).toHaveBeenCalledTimes(1);
    expect(await read(page)).toEqual(page);
    expect(await read({ messages: [] })).toEqual({ messages: [] });
    context.mockReturnValueOnce({ used: 234_278, total: 258_400 });
    expect(await read({ messages: page.messages })).toMatchObject({ tokenUsage: { used: 234_278, total: 258_400 } });
  });
});

describe('explicit per-model Codex overrides', () => {
  const model = 'example';
  it('does not synthesize defaults and never forwards a raw configuration', () => {
    expect(codexOptions({ model, config: { model_context_window: 400_000 }, model_context_window: 900_000 })).toEqual({ model });
    for (const value of [{ modelContextWindow: 1 }, { modelAutoCompactTokenLimit: 50 }, { modelContextWindow: 121, modelAutoCompactTokenLimit: 108 }]) {
      expect(codexOptions({ model, ...value })).toEqual({ model, ...value });
    }
  });
  it('rejects ambiguous model ids, unsafe integers, coercion and limits above the 90% cap', () => {
    for (const value of [0, -1, 0.5, null, '5', true, NaN, Infinity, 2 ** 53, [], {}]) {
      expect(codexContextError({ model, modelContextWindow: value })).toBeTruthy();
      expect(() => codexOptions({ model, modelAutoCompactTokenLimit: value })).toThrow();
    }
    for (const id of [null, undefined, 1, '', ' ', ' x', 'x'.repeat(257)]) {
      expect(codexContextError({ model: id, modelContextWindow: 100 })).toBeTruthy();
    }
    expect(codexContextError({ model, modelContextWindow: 121, modelAutoCompactTokenLimit: 109 })).toBeTruthy();
    expect(codexContextError({ model, modelContextWindow: Number.MAX_SAFE_INTEGER, modelAutoCompactTokenLimit: 8_106_479_329_266_892 })).toBeTruthy();
  });
});

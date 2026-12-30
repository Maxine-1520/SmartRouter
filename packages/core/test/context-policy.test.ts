import { describe, expect, it } from 'vitest';
import { effectiveContext, emptyContextPolicy, resolveContext, validateContextPolicy, type ContextPolicy } from '../src/context-policy.js';

const a = '0123456789abcdef', b = '1111111111111111';
const config = (): ContextPolicy => ({
  enabled: true, revision: 42,
  server: [
    { engine: 'native', model: '*', maxWindow: 256_000, defaultWindow: 128_000 },
    { engine: 'native', model: 'One', modelLimit: 400_000 },
  ],
  keys: {
    [a]: [
      { engine: 'native', model: '*', maxWindow: 160_000, allowWindow: true, allowCompact: true },
      { engine: 'native', model: 'two', allowCompact: false },
    ],
    [b]: [{ engine: 'native', model: '*', allowCompact: true }],
  },
});
const resolved = (p = config(), key = a, model = 'one') => effectiveContext(validateContextPolicy(p), key, 'native', model);
describe('上下文策略 · 同一套规则供网关、管理和工作台解释', () => {
  it('模型、服务器与 Key 取最小值，授权按字段继承，恢复默认不需要权限', () => {
    const e = resolved();
    expect(e).toMatchObject({ managed: true, maxWindow: 160_000, modelLimit: 400_000, windowSource: '服务器 · 通用', canWindow: true, canCompact: true });
    expect(resolveContext(e, {})).toEqual({ modelContextWindow: 128_000 });
    const ok = { modelContextWindow: 160_000, modelAutoCompactTokenLimit: 144_000 };
    expect(resolveContext(e, { ...ok, contextRevision: 42 })).toEqual(ok);
    expect(() => resolveContext(e, { ...ok, modelContextWindow: 160_001 })).toThrow('160000');
    expect(() => resolveContext(e, { ...ok, modelAutoCompactTokenLimit: 144_001 })).toThrow('90%');
    expect(() => resolveContext(e, { ...ok, contextRevision: 41 })).toThrow('更新');
    expect(() => resolveContext(e, { contextRevision: null })).toThrow('更新');
    expect(() => resolveContext(resolved(config(), a, 'Two'), ok)).toThrow('未授权');
    const readOnly = resolved(config(), b);
    expect(() => resolveContext(readOnly, { modelContextWindow: 128000 })).toThrow('未授权');
    expect(resolveContext(readOnly, { modelAutoCompactTokenLimit: 115200 })).toEqual({ modelContextWindow: 128000, modelAutoCompactTokenLimit: 115200 });
    expect(resolved(config(), '2222222222222222')).toMatchObject({ canWindow: false, canCompact: false });
  });
  it('兼容无配置与停用。可信的模型能力只参与校验，不能当作用户值', () => {
    for (const p of [emptyContextPolicy(), { ...config(), enabled: false }]) {
      const e = effectiveContext(p, a, 'native', 'One', 100);
      expect(e).toMatchObject({ canWindow: true, canCompact: true, managed: false });
      expect(resolveContext(e, {})).toEqual({});
      expect(() => resolveContext(e, { modelContextWindow: 101 })).toThrow('100');
      expect(() => resolveContext(e, { modelAutoCompactTokenLimit: 91 })).toThrow('90%');
      expect(() => resolveContext(effectiveContext(p, a, 'native'), { modelContextWindow: 1 })).toThrow('选择');
      expect(effectiveContext(p, a, 'agy').canCompact).toBe(false);
    }
  });
  it('不能以换模型、隐式选择、令牌类型或客户端虚报上限放宽限制', () => {
    const p = config();
    p.server.shift();
    expect(resolveContext(resolved(p), {})).toEqual({ modelContextWindow: 160000 });
    expect(effectiveContext(p, a, 'native', 'one', 100000).defaultWindow).toEqual(100000);
    for (const m of ['', 'one:not-this', '1', '*', 'one ']) expect(() => resolveContext(resolved(p, a, m), {})).toThrow('选择');
    for (const n of [0, -1, 1.1, '1', NaN, Infinity, null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => resolveContext(resolved(), { modelContextWindow: n })).toThrow('整数');
      expect(() => resolveContext(resolved(), { modelAutoCompactTokenLimit: n })).toThrow('整数');
    }
    expect(() => resolveContext(effectiveContext(config(), a, 'native', 'one', 100_000), {})).toThrow('100000');
  });
  it('拒绝重复、不合法字段、无效 ID 与跨层默认值冲突', () => {
    const p = config(), r = p.server[1]!;
    for (const invalid of [
      { revision: -1 }, { revision: '2' }, { enabled: 1 }, { typo: [] },
      { keys: { other: [r] } }, { keys: { [a]: [r] } },
      { keys: { [a]: [{ engine: 'native', model: 'one', allowWindow: 1 }] } },
      { server: [{ ...r, allowWindow: true }] }, { server: [r, { ...r, model: 'ONE' }] },
      { server: [{ ...r, model: '*' }] }, { server: [{ ...r, engine: 'engine' }] },
      { server: [{ ...r, defaultCompact: 0 }] }, { server: [{ ...r, defaultWindow: 160_001 }] },
      { server: [{ ...r, defaultCompact: 144_001 }] },
      { server: [{ ...r, maxWindow: 1, defaultWindow: 2 }] },
    ]) expect(() => validateContextPolicy({ ...p, ...invalid })).toThrow();
  });
  it('缺省值逐字段优先，不能以自定义窗口挤掉必需的压缩阈值', () => {
    const p = config();
    p.keys[a]![0]!.defaultCompact = 90000;
    p.keys[a]![1]!.defaultWindow = 100000;
    const e = resolved(p, a, 'two');
    expect(e).toMatchObject({ windowSource: 'Key · 模型', compactSource: 'Key · 通用' });
    expect(() => resolveContext(e, { modelContextWindow: 99999 })).toThrow('90%');
  });
  it('只接受已核验的 Claude 自动压缩窗口，旧版非法配置可读、禁止派发', () => {
    const p = config();
    const supported = { claudeCompact: true } as const;
    const rule = { engine: 'claude' as const, model: '*', defaultCompact: 180000 };
    p.server.push(rule);
    p.keys[a]!.push({ engine: 'claude', model: '*', allowWindow: true, allowCompact: true });
    const selected = (id = a, name = 'sonnet[1m]') => effectiveContext(p, id, 'claude', name, undefined, supported);
    expect(selected()).toMatchObject({ canWindow: false, windowSupported: false, canCompact: true, compactSupported: true });
    expect(resolveContext(selected(), {})).toEqual({ modelAutoCompactTokenLimit: 180000 });
    expect(resolveContext(selected(), { modelAutoCompactTokenLimit: 100000 })).toEqual({ modelAutoCompactTokenLimit: 100000 });
    expect(() => resolveContext(selected(), { modelContextWindow: 180000 })).toThrow('不支持');
    expect(() => resolveContext(selected(b), { modelAutoCompactTokenLimit: 180000 })).toThrow('未授权');
    expect(() => resolveContext(selected(a, ''), {})).toThrow('选择');
    expect(() => resolveContext(selected(), { modelAutoCompactTokenLimit: 99999 })).toThrow('100,000');
    expect(effectiveContext(p, a, 'claude', 'sonnet', undefined, { codexContext: true }).reason).toContain('不支持');
    expect(effectiveContext({ ...p, enabled: false }, a, 'claude', 'sonnet', undefined, supported).canCompact).toBe(false);
    rule.defaultCompact = 99999;
    expect(() => validateContextPolicy(p)).toThrow('100,000');
    expect(validateContextPolicy(p, 'stored').server.at(-1)?.defaultCompact).toBe(99999);
    expect(() => resolveContext(selected(), {})).toThrow('100,000');
  });
  it('兼容引擎无法执行的强制参数拒绝，Antigravity 只授予压缩权限', () => {
    for (const engine of ['claude', 'codex', 'agy'] as const) {
      const p = config();
      p.server.push({ engine, model: '*', maxWindow: 1 });
      expect(() => resolveContext(effectiveContext(p, a, engine), {})).toThrow('不支持该限制');
      p.server.pop();
      p.server.push({ engine, model: '*', defaultCompact: engine === 'claude' ? 100000 : 88000 });
      p.keys[a]!.push({ engine, model: '*', allowCompact: true, allowWindow: true });
      const e = effectiveContext(validateContextPolicy(p), a, engine, 'one');
      expect(effectiveContext(p, a, engine).reason).toBeTruthy();
      if (engine === 'agy') {
        expect(resolveContext(e, {})).toEqual({ modelAutoCompactTokenLimit: 88000 });
        expect(resolveContext(e, { modelAutoCompactTokenLimit: 80000 })).toEqual({ modelAutoCompactTokenLimit: 80000 });
        expect(() => resolveContext(e, { modelContextWindow: 1 })).toThrow('不支持');
      } else expect(() => resolveContext(e, {})).toThrow('不支持');
    }
  });
});

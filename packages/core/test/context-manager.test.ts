import { describe, it, expect, vi } from 'vitest';
import { emptyContextPolicy, type ContextPolicy } from '../src/context-policy.js';
import { contextRequest } from '../../../apps/manager/src/main/context.js';
import { compilePolicy, editPolicy, policyImpact, previewContext, updateLayer } from '../../../apps/manager/src/renderer/src/contextDraft.js';

const a = 'aaaaaaaaaaaaaaaa', b = 'bbbbbbbbbbbbbbbb';
const version = '0.52.0';
const sample = (): ContextPolicy => ({
  revision: 7, enabled: true,
  server: [
    { engine: 'native', model: '*', maxWindow: 256000, defaultWindow: 128000 },
    { engine: 'native', model: 'Model-1', modelLimit: 400000 },
  ],
  keys: { [a]: [
    { engine: 'native', model: '*', maxWindow: 160000, allowWindow: true },
    { engine: 'native', model: 'model-1', allowCompact: false },
  ] },
});

describe('管理端上下文策略通道', () => {
  it('旧网关和缺失、无效的版本均不发送请求', async () => {
    const send = vi.fn();
    for (const v of [undefined, '0.51.99', '0.52', '0.52.x', '0.52.0-beta', '9007199254740992.0.0']) {
      await expect(contextRequest(v, { op: 'context.get' }, send)).rejects.toThrow('0.52.0');
      await expect(contextRequest(v, { op: 'context.update', policy: sample() }, send)).rejects.toThrow('0.52.0');
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('读取可重试，且验证返回值', async () => {
    const send = vi.fn(async () => sample());
    await expect(contextRequest('1.0.0', { op: 'context.get' }, send)).resolves.toEqual(sample());
    expect(send).toHaveBeenCalledWith({ op: 'context.get' }, true);
    await expect(contextRequest(version, { op: 'context.get' }, async () => ({ success: true }))).rejects.toThrow();
  });

  it('旧兼容 Codex 冲突组合可以查看和修订，不能原样再次下发', async () => {
    const old: ContextPolicy = { ...emptyContextPolicy(), revision: 3, server: [
      { engine:'codex', model:'*', defaultWindow:100000, defaultCompact:95000 },
    ] };
    const send = vi.fn(async () => old);
    const read = await contextRequest(version, { op: 'context.get' }, send);
    const draft = editPolicy(read);
    expect(compilePolicy(draft, 'stored')).toEqual(old);
    expect(() => compilePolicy(draft)).toThrow(/90%/);
    await expect(contextRequest(version, { op: 'context.update', policy: read }, send)).rejects.toThrow(/90%/);
    expect(send).toHaveBeenCalledTimes(1);
    draft.server[0]!.defaultCompact = '90000';
    expect(compilePolicy(draft).server[0]?.defaultCompact).toBe(90000);
    for (const invalid of [{ ...old, server: [{ ...old.server[0], engine: 'native' }] },
        { ...old, server: [{ ...old.server[0], maxWindow: 99999 }] }]) {
      await expect(contextRequest(version, { op: 'context.get' }, async () => invalid)).rejects.toThrow();
    }
  });

  it('只发送原版本，写入不可自动重试，并要求网关确认内容和下一版本', async () => {
    const policy = sample(), op = 'context.update';
    const updated = { ...sample(), revision: 8 };
    const send = vi.fn(async () => updated);
    await expect(contextRequest(version, { op, policy }, send)).resolves.toEqual(updated);
    expect(send).toHaveBeenCalledWith({ op, policy }, false);
    expect(policy).toEqual(sample());
    for (const response of [sample(), { ...updated, revision: 9 }, { ...updated, keys: {} }, { ...updated, enabled: false }]) {
      await expect(contextRequest(version, { op, policy }, async () => response)).rejects.toThrow('核对');
    }
    const conflict = vi.fn(async () => { throw Error('版本冲突'); });
    await expect(contextRequest(version, { op, policy }, conflict)).rejects.toThrow('版本冲突');
    expect(conflict).toHaveBeenCalledTimes(1);
    expect(policy).toEqual(sample());
  });

  it('主进程独立拒绝非法授权、未知字段、错误版本，阻止发送', async () => {
    const send = vi.fn();
    for (const partial of [{ keys: { bad: [] } }, { revision: Number.MAX_SAFE_INTEGER }, { enabled: 'true' },
      { server: [{ engine: 'native', model: '*', allowWindow: true }] }, { extra: 'invalid' }]) {
      await expect(contextRequest(version, { op: 'context.update', policy: { ...sample(), ...partial } as ContextPolicy }, send)).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });
});

describe('管理端上下文编辑与预览', () => {
  it('按模型展示服务器、Key、模型三层上限，授权分别计算', () => {
    const policy = compilePolicy(editPolicy(sample()));
    expect(policy).toEqual(sample());
    const result = previewContext(policy, a, 'native', 'MODEL-1');
    expect(result).toMatchObject({ maxWindow: 160000, defaultWindow: 128000, windowSource: '服务器 · 通用',
      compactSource: 'CLI 默认', compactMax: 115200, canWindow: true, canCompact: false,
      windowAuthority: 'Key · 通用', compactAuthority: 'Key · 模型' });
    expect(result.caps).toEqual([{ source: '模型', value: 400000 }, { source: '服务器通用', value: 256000 }, { source: 'Key通用', value: 160000 }]);
    expect(previewContext(policy, b, 'native', 'model-1')).toMatchObject({ maxWindow: 256000, canWindow: false, canCompact: false,
      windowAuthority: '未单独授权', compactAuthority: '未单独授权' });
  });

  it('具体模型可覆盖通用授权，清空行恢复继承，保留其他 Key', () => {
    const original = editPolicy(sample());
    const draft = updateLayer(original, b, [
      { engine: 'native', model: '*', allowCompact: true },
      { engine: 'native', model: ' model-1 ', defaultWindow: '160000', allowWindow: true, allowCompact: false },
    ]);
    const policy = compilePolicy(draft);
    expect(previewContext(policy, b, 'native', 'model-1')).toMatchObject({ defaultWindow: 160000, compactMax: 144000,
      windowSource: 'Key · 模型', canCompact: false, canWindow: true });
    expect(previewContext(policy, b, 'native', 'model-2')).toMatchObject({ canCompact: true, canWindow: false });
    expect(compilePolicy(updateLayer(draft, b, []))).toEqual(sample());
    expect(compilePolicy(original)).toEqual(sample());
  });

  it('拒绝数值截断、舍入、重复、上限冲突与模型配置在错误层', () => {
    const draft = editPolicy(sample());
    for (const value of ['0', '-1', '+4', '1e4', '100.01', '1,000', '9007199254740992', '8 9']) {
      expect(() => compilePolicy(updateLayer(draft, b, [{ engine: 'native', model: '*', defaultWindow: value }]))).toThrow(/默认窗口必须/);
    }
    expect(() => compilePolicy(updateLayer(draft, b, [{ engine: 'native', model: 'model-1', modelLimit: '10000' }]))).toThrow(/已知模型/);
    expect(() => compilePolicy(updateLayer(draft, undefined, [{ engine: 'native', model: '*', modelLimit: '10000' }]))).toThrow(/已知模型/);
    expect(() => compilePolicy(updateLayer(draft, b, [{ engine: 'native', model: '*', maxWindow: '1000' }]))).toThrow(/默认窗口超过/);
    expect(() => compilePolicy(updateLayer(draft, b, [{ engine: 'native', model: '*', defaultCompact: '115201' }]))).toThrow(/90%/);
    expect(() => compilePolicy(updateLayer(draft, undefined, [...draft.server, { engine: 'native', model: 'MODEL-1' }]))).toThrow(/重复/);
    expect(() => compilePolicy(updateLayer(draft, b, [{ engine: 'native', model: ' ' }]))).toThrow(/模型 ID/);
  });

  it('空白继承，关闭保留策略且恢复兼容行为，上限换算不向上舍入', () => {
    const draft = editPolicy(emptyContextPolicy());
    const value = Number.MAX_SAFE_INTEGER - 2;
    const policy = compilePolicy(updateLayer(draft, undefined, [{ engine: 'native', model: '*', defaultCompact: '  ', maxWindow: String(value) }]));
    expect(policy.server[0]).not.toHaveProperty('defaultCompact');
    expect(previewContext(policy, a, 'native', 'model-1')).toMatchObject({
      windowSource: '策略上限', compactMax: Number(BigInt(value) * 9n / 10n),
    });
    expect(previewContext({ ...policy, enabled: false }, a, 'native', 'model-1')).toMatchObject({
      managed: false, caps: [], canCompact: true, canWindow: true, windowAuthority: '兼容设置',
    });
  });

  it('只有已核验的独立服务按 CloudCLI Codex 授权预览，默认只读', () => {
    const policy = compilePolicy({ ...emptyContextPolicy(), server: [
      { engine: 'codex', model: '*', maxWindow: '150000', defaultWindow: '128000', defaultCompact: '90000' },
    ], keys: { [a]: [{ engine:'codex', model:'*', allowWindow:true }] } });
    expect(previewContext(policy, a, 'codex', 'one').reason).toContain('不支持');
    expect(previewContext(policy, a, 'codex', 'one', {codexContext:true})).toMatchObject({
      windowSupported:true, compactSupported:true, canWindow:true, canCompact:false, compactMax:115200,
    });
    expect(previewContext(policy, b, 'codex', 'one', {codexContext:true})).toMatchObject({ canWindow:false, canCompact:false });
    expect(previewContext(emptyContextPolicy(), a, 'codex', 'one', {codexContext:true})).toMatchObject({ managed:false, canWindow:false, canCompact:false });
  });

  it('覆盖未选中的 Key 和引擎，警示不支持强制的字段与限定模型范围', () => {
    const policy = compilePolicy({
      ...emptyContextPolicy(),
      server: [{ engine: 'claude', model: 'claude-test', defaultCompact: '100000' }, { engine: 'agy', model: '*', defaultCompact: '10000' }],
      keys: { [b]: [{ engine: 'codex', model: '*', maxWindow: '1234' }, { engine: 'agy', model: 'agy-test', defaultWindow: '55555' }] },
    });
    const { blocked, restricted } = policyImpact(policy);
    expect(blocked.sort()).toEqual(['Antigravity', 'Claude Code', 'CloudCLI Codex']);
    expect(restricted.sort()).toEqual(['Antigravity', 'Claude Code']);
    expect(previewContext(policy, b, 'agy', 'agy-test').reason).toContain('不支持');
    expect(previewContext(policy, a, 'agy', 'agy-test').reason).toBeUndefined();
    expect(previewContext(policy, b, 'agy', 'other').reason).toContain('模型');
    expect(policyImpact({ ...policy, enabled: false })).toEqual({ blocked: [], restricted: [] });
  });
});

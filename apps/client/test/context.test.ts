import { describe, expect, it } from 'vitest';
import { checkEffective, cleanOverrides, legacyContext, preferenceKey } from '../src/shared/context';
import { interruptedOnReconnect, fallbackOptions } from '../src/shared/key-policy';

describe('工作台上下文偏好', () => {
  const effective = { ...legacyContext('native', 'm', true), revision: 23, managed: true, maxWindow: 160000, defaultWindow: 128000 };
  it('按网关、Key、引擎和模型分开。旧能力只开放原生参数', () => {
    const name = preferenceKey('one', 'a', 'native', 'b');
    for (const other of [preferenceKey('two', 'a', 'native', 'b'), preferenceKey('one', 'b', 'native', 'b'),
      preferenceKey('one', 'a', 'codex', 'b'), preferenceKey('one', 'a', 'native', 'c')]) expect(name).not.toEqual(other);
    expect(legacyContext('agy', 'm', true).canCompact).toBe(false);
    expect(legacyContext('native', 'm', false).canWindow).toBe(false);
    expect(legacyContext('native', 'm', true).canWindow).toBe(true);
  });
  it('忽略过期响应、返回错误模型或无效的范围', () => {
    expect(checkEffective(effective, 'native', 'm', 23)).toBe(effective);
    for (const patch of [{ model: 'x' }, { engine: 'codex' as const }, { revision: 22 }, { maxWindow: -1 }, { canWindow: 1 as unknown as boolean }]) {
      expect(() => checkEffective({ ...effective, ...patch }, 'native', 'm', 23)).toThrow('不符');
    }
  });
  it('兼容 Codex 要求网关确认适配和策略授权，按实际窗口清理压缩阈值', () => {
    const cloud = { ...effective, engine: 'codex' as const };
    expect(checkEffective(cloud, 'codex', 'm', 23)).toBe(cloud);
    for (const patch of [{ managed: false }, { windowSupported: false }, { compactSupported: false }]) {
      expect(() => checkEffective({ ...cloud, ...patch }, 'codex', 'm', 23)).toThrow('不符');
    }
    expect(cleanOverrides(cloud, JSON.stringify({ modelContextWindow: 100000, modelAutoCompactTokenLimit: 90001 })))
      .toEqual({ changed: true, value: { modelContextWindow: 100000 } });
  });
  it('Claude 只接受受管的自动压缩窗口，撤权或低于最小值时清除偏好', () => {
    const e = { ...legacyContext('claude', 'sonnet', true), revision: 27, managed: true,
      compactSupported: true, canCompact: true, defaultCompact: 150000 };
    expect(checkEffective(e, 'claude', 'sonnet', 27)).toBe(e);
    for (const patch of [{ windowSupported: true }, { managed: false }, { compactSupported: false }, { canWindow: true }]) {
      expect(() => checkEffective({ ...e, ...patch }, 'claude', 'sonnet', 27)).toThrow('不符');
    }
    const saved = JSON.stringify({ modelAutoCompactTokenLimit: 100000 });
    expect(cleanOverrides(e, saved).changed).toBe(false);
    expect(cleanOverrides({ ...e, canCompact: false }, saved)).toEqual({ changed: true, value: {} });
    expect(cleanOverrides(e, JSON.stringify({ modelAutoCompactTokenLimit: 99999 }))).toEqual({ changed: true, value: {} });
  });
  it('只清理失效字段，继承值和更高权限的其他键不会被写回', () => {
    const saved = JSON.stringify({ modelContextWindow: 150000, modelAutoCompactTokenLimit: 100000, contextRevision: 9, nativeFullAccess: true });
    expect(cleanOverrides(effective, saved)).toEqual({ changed: false, value: { modelContextWindow: 150000, modelAutoCompactTokenLimit: 100000 } });
    expect(cleanOverrides({ ...effective, canWindow: false }, saved)).toEqual({ changed: true, value: { modelAutoCompactTokenLimit: 100000 } });
    expect(cleanOverrides({ ...effective, canCompact: false }, saved)).toEqual({ changed: true, value: { modelContextWindow: 150000 } });
    expect(cleanOverrides({ ...effective, maxWindow: 140000, defaultWindow: 100000 }, saved)).toEqual({ changed: true, value: {} });
    expect(cleanOverrides(effective, 'broken')).toEqual({ changed: true, value: {} });
  });
  it('断线后版本变化或网关降级均不自动补发。代发保留版本和用户参数，丢弃高权限字段', () => {
    const options = { model: 'm', contextRevision: 4, folderRevision: 2, modelAutoCompactTokenLimit: 23 };
    const frame = { clientMessageId: 'x', options };
    expect(interruptedOnReconnect(frame, 4)).toBeUndefined();
    for (const revision of [undefined, 5]) expect(interruptedOnReconnect(frame, revision)).toMatchObject({ clientMessageId: 'x', kind: 'protocol_error' });
    expect(fallbackOptions({ ...options, nativeFullAccess: true, sudo: true })).toEqual(options);
  });
});

import { describe, expect, it } from 'vitest';
import { canUseNativeFull, interruptedOnReconnect, ConnectionPolicy, executionChanged, validKeyPolicy } from '../src/shared/key-policy';
import { compatibleAction, codexAccess, codexPanelFor, goalConfirmation, goalDrafts } from '../src/shared/codex';

describe('Codex 会话入口', () => {
  it('校验每次握手的 Key 和完整策略，新版连接拒绝降级', () => {
    const gate = new ConnectionPolicy();
    const legacy = { kind: 'cf_hello', keyId: 'one' };
    const policy = { files: true, host: false, native: true, nativeOnly: true, codexWorkspaceOnly: true };
    expect(gate.accept(legacy, 'one')).toBe(true);
    expect(gate.accept(legacy, 'one', true)).toBe(false);
    expect(gate.accept({ ...legacy, policy }, 'other')).toBe(false);
    expect(gate.accept({ ...legacy, policy }, 'one')).toBe(true);
    expect(gate.accept(legacy, 'one')).toBe(false);
    expect(gate.accept({ kind: 'cf_policy', policy: { files: true } }, 'one')).toBe(false);
    for (const patch of [{ files: '1' }, { host: true }, { native: false }, { codexWorkspaceOnly: false }]) {
      expect(validKeyPolicy({ ...policy, ...patch })).toBe(false);
    }
    expect(validKeyPolicy({ ...policy, restrictReads: true })).toBe(true);
    expect(validKeyPolicy({ ...policy, restrictReads: true, nativeOnly: false })).toBe(false);
    expect(validKeyPolicy({ ...policy, restrictReads: 'yes' })).toBe(false);
    expect(executionChanged({ ...policy, restrictReads: true }, policy)).toBe(true);
    expect(executionChanged({ ...policy, files: false }, policy)).toBe(false);
    expect(gate.current).toEqual(policy);
  });
  it('原生权限按 Key 显式开启，禁止与强制沙箱共存，断线不重发全权限消息', () => {
    const p = {files:false, host:false, native:true, nativeOnly:true, codexWorkspaceOnly:false, nativeFullAccess:true};
    expect(canUseNativeFull(p)).toBe(true);
    expect(canUseNativeFull({...p, nativeOnly:false, host:true})).toBe(true);
    expect(canUseNativeFull({...p, nativeFullAccess:undefined, nativeOnly:false})).toBe(false);
    for (const patch of [{native:false}, {nativeFullAccess:'true'}, {restrictReads:true}, {codexWorkspaceOnly:true}, {host:true}]) {
      expect(validKeyPolicy({...p, ...patch})).toBe(false);
    }
    expect(executionChanged({...p, nativeOnly:false}, {...p, nativeOnly:false, nativeFullAccess:false})).toBe(true);
    expect(interruptedOnReconnect({options:{nativeFullAccess:true},clientMessageId:'fa'})).toMatchObject({code:'ACCESS_CHANGED',clientMessageId:'fa'});
    expect(interruptedOnReconnect({options:{permissionMode:'bypassPermissions'}})).toBeUndefined();
  });
  it('只对完整的 Codex 查询和分叉命令打开本地界面', () => {
    expect(codexPanelFor('codex', ' /goal  ')).toBe('goal');
    expect(codexPanelFor('codex', '/goal status')).toBe('goal');
    expect(codexPanelFor('codex', '/fork')).toBe('fork');
    expect(codexPanelFor('codex', '/status')).toBe('status');
    for (const value of ['/goal 创建目标', '/goal\n修复缺陷', '/goal pause', '/fork/test', '/fork 解释', '例子 /status', '/tmp/sample']) {
      expect(codexPanelFor('codex', value)).toBeUndefined();
    }
    expect(codexPanelFor('claude', '/goal')).toBeUndefined();
    expect(codexPanelFor('agy', '/fork')).toBeUndefined();
  });

  it('只对完整的兼容目标操作弹出确认面板，保留正文和目标描述', () => {
    for (const action of ['pause', 'resume', 'clear']) {
      expect(compatibleAction(' /goal ' + action + ' ')).toBe(action);
    }
    for (const text of ['/goal status', '/goal clear cache', '/goal 暂停', '讲解 /goal pause', '/goal paused']) {
      expect(compatibleAction(text)).toBeUndefined();
    }
  });

  it('按目标状态选择按钮，耗尽预算时不建议恢复', () => {
    expect(goalDrafts()).toEqual([{ label: '设置目标', command: '/goal --budget 30000 ' }]);
    expect(goalDrafts('budgetLimited').map((a) => a.command)).toEqual(['/goal clear']);
    expect(goalDrafts('paused')[0]?.command).toBe('/goal resume');
    expect(goalConfirmation('/goal clear')).toContain('清除');
    expect(goalConfirmation('/goal 写作')).toContain('没有指定');
    expect(goalConfirmation('/goal --budget 5000 复核')).toBeUndefined();
    expect(goalConfirmation('/goal pause')).toBeUndefined();
    expect(goalConfirmation('/goal status')).toBeUndefined();
  });

  it('恢复工作区写入，保留旧客户端的原有权限', () => {
    expect(codexAccess('acceptEdits')).toBe('acceptEdits');
    expect(codexAccess('bypassPermissions')).toBe('bypassPermissions');
    expect(codexAccess('plan')).toBe('acceptEdits');
    expect(codexAccess('default')).toBe('acceptEdits');
  });
});

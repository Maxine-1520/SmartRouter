import { describe, expect, it } from 'vitest';
import { codexAccess, codexPanelFor, goalConfirmation, goalDrafts } from '../src/shared/codex';

describe('Codex 会话入口', () => {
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

  it('不会直接执行目标按钮，耗尽预算时不建议恢复', () => {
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

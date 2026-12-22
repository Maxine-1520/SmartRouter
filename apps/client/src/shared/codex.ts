import type { CodexGoalStatus, Provider, SendOptions } from './types';

export type CodexPanel = 'status' | 'goal' | 'fork';

/** 只识别完整命令。带目标的 /goal、代码和绝对路径继续作为普通文本处理。 */
export function codexPanelFor(provider: Provider, text: string): CodexPanel | undefined {
  if (provider !== 'codex') return;
  switch (text.trim()) {
    case '/status': return 'status';
    case '/goal':
    case '/goal status': return 'goal';
    case '/fork': return 'fork';
  }
}

/** 各端只把控制指令填入草稿，由用户核对并发送。 */
export function goalDrafts(status?: CodexGoalStatus) {
  const actions: Array<{ label: string; command: string }> = [];
  if (status === 'active') actions.push({ label: '暂停', command: '/goal pause' });
  if (status === 'active' || status === 'paused' || status === 'blocked') {
    actions.push({ label: '继续', command: '/goal resume' });
  }
  if (status) actions.push({ label: '清除', command: '/goal clear' });
  else actions.push({ label: '设置目标', command: '/goal --budget 30000 ' });
  return actions;
}

export function goalConfirmation(text: string): string | undefined {
  const params = /^\/goal\s+([\s\S]+)$/.exec(text.trim())?.[1];
  if (!params || params === 'status' || params === 'pause') return;
  if (params === 'clear') return '清除此线程的当前目标和用量计数？';
  if (params === 'resume') return '继续已保存的目标？Codex 可能自动运行多轮，沿用原有预算。';
  if (/^--budget(?:\s|$)/.test(params)) return;
  return '没有指定 token 预算，Codex 可能自动运行多轮。可以先取消，再用 /goal --budget 30000 目标。';
}

export type CodexAccess = 'acceptEdits' | 'bypassPermissions';

/** 原版只支持完全放行。仅恢复已知选项，不把 Claude 的审批/计划模式显示成 Codex 的交互审批。 */
export function codexAccess(value: SendOptions['permissionMode']): CodexAccess {
  return value === 'bypassPermissions' ? 'bypassPermissions' : 'acceptEdits';
}

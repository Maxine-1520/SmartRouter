import type { Provider, SendOptions } from './types';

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

export type CodexAccess = 'acceptEdits' | 'bypassPermissions';

/** 原版只支持完全放行。仅恢复已知选项，不把 Claude 的审批/计划模式显示成 Codex 的交互审批。 */
export function codexAccess(value: SendOptions['permissionMode']): CodexAccess {
  return value === 'bypassPermissions' ? 'bypassPermissions' : 'acceptEdits';
}

import type { CodexGoalStatus, Provider, SendOptions, GoalAction } from './types';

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

/** 两种会话共用可选操作。原生会话填入指令，兼容会话经确认后调用网关。 */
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

export function compatibleAction(text: string): GoalAction | undefined {
  return /^\/goal\s+(pause|resume|clear)$/.exec(text.trim())?.[1] as GoalAction | undefined;
}

export const continuation = '请继续完成当前已保存的 Goal。';
export function compatibleConfirm(action: GoalAction) {
  if (action === 'resume') return '恢复已保存的目标，并把继续请求放入草稿。确认权限并发送草稿后才会开始下一轮。';
  if (action === 'clear') return '清除当前目标和该目标的用量计数？不会删除历史对话。';
  return '暂停当前已保存的目标？';
}

export function goalConfirmation(text: string): string | undefined {
  const params = /^\/goal\s+([\s\S]+)$/.exec(text.trim())?.[1];
  if (!params || params === 'status' || params === 'pause') return;
  if (params === 'clear') return '清除此线程的当前目标和用量计数？';
  if (params === 'resume') return '继续已保存的目标？Codex 可能自动运行多轮，沿用原有预算。';
  if (/^--budget(?:\s|$)/.test(params)) return;
  return '没有指定 token 预算，Codex 可能自动运行多轮。可以先取消，再用 /goal --budget 30000 目标。';
}

export const nativeFullWarning = '允许原生 Codex 以 VPS 工作账户的权限执行命令、联网和修改项目外文件，不逐项审批，可能接触其他项目及凭证。仅在信任的环境中使用。只影响当前打开的对话后续发送的任务及 Goal 续跑。计划和审阅仍只读。';

export function nativeAccessLabel(frame: Record<string, unknown>) {
  if (frame.access === 'dangerFullAccess') return '完全放行';
  return (frame.restrictReads ? '限制读取 · ' : '') + (frame.access === 'readOnly' ? '只读' :
    frame.access === 'workspaceWrite' ? (frame.approval === 'never' ? '工作区 · 禁止提权' : '工作区 · 按需审批') : '权限未确认');
}

export type CodexAccess = 'acceptEdits' | 'bypassPermissions';

/** 原版只支持完全放行。仅恢复已知选项，不把 Claude 的审批/计划模式显示成 Codex 的交互审批。 */
export function codexAccess(value: SendOptions['permissionMode']): CodexAccess {
  return value === 'bypassPermissions' ? 'bypassPermissions' : 'acceptEdits';
}

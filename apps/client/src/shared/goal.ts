export const goalStates = ['active','paused','blocked','usageLimited','budgetLimited','complete'] as const;
export type GoalStatus = typeof goalStates[number];
export interface NewGoal { objective: string; tokenBudget?: number | null }
export interface GoalUpdate { objective?: string; status?: 'active'|'paused'; tokenBudget?: number|null }
export interface ThreadGoal extends NewGoal {
  status: GoalStatus;
  tokensUsed: number;
  timeUsedSeconds: number;
  updatedAt?: number;
  createdAt?: number;
}

export const goalLimit = 4000;
export function validateObjective(value: string) {
  if (!value.trim()) return '请写下希望 Codex 完成的目标';
  if (Array.from(value.trim()).length > goalLimit) return '目标最多 4,000 个字符，请精简后重试';
}

/** Restrict mutations to the three user-facing fields. The server owns thread and key resolution. */
export function goalPatch(raw: unknown): GoalUpdate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('目标设置无效');
  const value = raw as Record<string, unknown>;
  const patch: GoalUpdate = {};
  if (value.objective !== undefined) {
    if (typeof value.objective !== 'string') throw new Error('目标内容无效');
    const error = validateObjective(value.objective);
    if (error) throw new Error(error);
    patch.objective = value.objective.trim();
  }
  if (value.status !== undefined) {
    if (value.status !== 'active' && value.status !== 'paused') throw new Error('只能继续或暂停目标');
    patch.status = value.status;
  }
  if (value.tokenBudget !== undefined) {
    const n = value.tokenBudget;
    if (n !== null && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1)) throw new Error('目标预算需填写正整数');
    patch.tokenBudget = n;
  }
  if (!Object.keys(patch).length) throw new Error('请指定要更改的目标设置');
  return patch;
}

export function parseGoalResponse(raw: unknown): ThreadGoal | null {
  const goal = (raw as {goal?:ThreadGoal|null}|null)?.goal;
  if (goal === null) return null;
  if (!goal || !goalStates.includes(goal.status) || typeof goal.objective !== 'string' || !goal.objective.trim()) {
    throw new Error('无法读取服务器上的目标，请更新 SmartRouter 网关');
  }
  const safe = (v?: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
  return {
    objective:goal.objective, status:goal.status, tokenBudget:safe(goal.tokenBudget ?? 0) || null,
    tokensUsed:safe(goal.tokensUsed), timeUsedSeconds:safe(goal.timeUsedSeconds),
    createdAt:safe(goal.createdAt) || undefined, updatedAt:safe(goal.updatedAt) || undefined,
  };
}

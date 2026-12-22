import type { NativeChannel, NativeFrame as Frame } from './codex-channel.js';

export class NativeInputError extends Error {}

export function parseCommand(raw: string) {
  const text = raw.trim();
  if (text === '/compact') return { kind: 'compact' } as const;
  const review = /^\/review(?:\s+([\s\S]+))?$/.exec(text);
  if (review) return { kind: 'review', instructions: review[1] } as const;
  const plan = /^\/plan(?:\s+([\s\S]+))?$/.exec(text);
  if (plan) {
    if (!plan[1]) throw new NativeInputError('请在 /plan 后填写要规划的任务。');
    return { kind: 'plan', text: plan[1] } as const;
  }
  const goal = /^\/goal(?:\s+([\s\S]+))?$/.exec(text);
  if (goal) {
    const value = goal[1]?.trim();
    if (!value || value === 'status') return { kind: 'status' } as const;
    if (value === 'pause' || value === 'resume' || value === 'clear') return { kind: value } as const;
    const match = /^(?:--budget\s+([1-9]\d*)\s+)?([\s\S]+)$/.exec(value);
    const objective = match?.[2]?.trim();
    const tokenBudget = match?.[1] ? Number(match[1]) : undefined;
    if (!objective || objective.startsWith('--') || [...objective].length > 4000 ||
        (tokenBudget !== undefined && !Number.isSafeInteger(tokenBudget))) {
      throw new NativeInputError('用法为 /goal [--budget 正整数] 目标，目标最多 4000 个字符。');
    }
    return { kind: 'goal', objective, tokenBudget } as const;
  }
  return { kind: 'turn', text: raw } as const;
}

export type NativeCommand = ReturnType<typeof parseCommand>;

export async function goalCommand(rpc: NativeChannel, threadId: string, command: NativeCommand): Promise<{ message?: string; text?: string }> {
  const params = { threadId, origin: 'user' };
  if (command.kind === 'clear') {
    const { cleared } = await rpc.request('thread/goal/clear', params);
    return { message: cleared ? '目标已清除。' : '没有需要清除的目标。' };
  }
  if (command.kind === 'goal') {
    const { objective, tokenBudget } = command;
    const reply = await rpc.request('thread/goal/set', { ...params, objective, tokenBudget: tokenBudget ?? null, status: 'active' });
    const g = reply.goal as Frame;
    if (g?.threadId !== threadId || g.objective !== objective || g.status !== 'active' ||
        (tokenBudget !== undefined && g.tokenBudget !== tokenBudget)) {
      if (g?.threadId === threadId && g.status === 'active') {
        await rpc.request('thread/goal/set', { ...params, status: 'paused' }).catch(() => undefined);
      }
      throw new NativeInputError('目标或预算与请求不符，未发起新轮次。请用 /goal 核对保存状态。');
    }
    return { text: objective };
  }
  const g = (await rpc.request('thread/goal/get', { threadId })).goal as Frame;
  if (!g || g.threadId !== threadId || typeof g.objective !== 'string') return { message: '当前线程没有目标。' };
  if (command.kind === 'status') return { message: 'Goal · ' + g.status + '\n\n' + g.objective };
  if (g.status === 'budgetLimited' || g.status === 'usageLimited') {
    return { message: g.status === 'budgetLimited' ? '目标已达到预算限制。如需继续，请确认预算后设置新目标。' : '目标已达到用量限制。' };
  }
  if (g.status === 'complete') return { message: '目标已完成。如需继续，请设置新目标。' };
  const status = command.kind === 'pause' ? 'paused' : 'active';
  const reply = (await rpc.request('thread/goal/set', { ...params, status })).goal as Frame;
  if (reply?.threadId !== threadId || reply.status !== status || (status === 'active' &&
      (reply.objective !== g.objective || reply.tokenBudget !== g.tokenBudget))) {
    if (reply?.threadId === threadId && reply.status === 'active') {
      await rpc.request('thread/goal/set', { ...params, status: 'paused' }).catch(() => undefined);
    }
    throw new NativeInputError('目标、状态或预算未确认，请重新查询。');
  }
  return status === 'paused' ? { message: '目标已暂停。' } : { text: '请继续完成当前已保存的 Goal。\n\n' + g.objective };
}

export function modelInput(text: string, options: Frame) {
  const files = (items: unknown) => Array.isArray(items) ? items as Array<{ path: string }> : [];
  const paths = [...files(options.files), ...files(options.attachments)].map((f) => f.path);
  if (paths.length) text += '\n\n已上传的附件（仅作输入，请勿删除）\n' + paths.join('\n');
  const input: Frame[] = text ? [{ type: 'text', text, text_elements: [] }] : [];
  for (const item of files(options.images)) input.push({ type: 'localImage', path: item.path });
  if (!input.length) throw new NativeInputError('请输入消息。');
  return input;
}

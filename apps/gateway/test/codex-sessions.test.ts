import { describe, expect, it, vi } from 'vitest';
import { readGoal } from '../src/codex-sessions.js';

const meta = { thread: { id: 'test', cwd: '/project' } };
const goal = { threadId: 'test', objective: '审查代码', status: 'active', tokenBudget: null, timeUsedSeconds: 0, tokensUsed: 0 };

describe('只读 Goal RPC', () => {
  it('已保存的线程允许没有目标，整个过程不唤醒线程、不发对话', async () => {
    const call = vi.fn().mockResolvedValueOnce(meta).mockResolvedValueOnce({ goal: null });
    expect(await readGoal(call, 'test', '/project')).toBeNull();
    expect(call.mock.calls).toEqual([['thread/read', { threadId: 'test', includeTurns: false }], ['thread/goal/get', { threadId: 'test' }]]);
  });
  it('线程或工作目录不匹配时不读取目标', async () => {
    for (const thread of [{ id: 'other', cwd: '/project' }, { id: 'test', cwd: '/project2' }]) {
      const call = vi.fn().mockResolvedValueOnce({ thread });
      await expect(readGoal(call, 'test', '/project')).rejects.toMatchObject({ status: 404 });
      expect(call).toHaveBeenCalledTimes(1);
    }
  });
  it('拒绝字段缺失、无效计数器或其他线程的结果', async () => {
    for (const value of [undefined, { ...goal, threadId: 'other' }, { ...goal, tokensUsed: -1 }, { ...goal, tokenBudget: '100' }, { ...goal, status: 'unknown' }]) {
      const call = vi.fn().mockResolvedValueOnce(meta).mockResolvedValueOnce({ goal: value });
      await expect(readGoal(call, 'test', '/project')).rejects.toThrow('响应格式异常');
    }
  });
});

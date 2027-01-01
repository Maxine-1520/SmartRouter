import { describe, expect, it, vi } from 'vitest';
import { CloudTitles, NEW_CHAT, shortTitle } from '../src/session-title.js';

describe('session titles', () => {
  it('only uses a short, readable part of visible text', () => {
    expect(shortTitle('## 请帮我检查一下 **项目列表**。还有其他要求')).toBe('检查 项目列表');
    expect(shortTitle('Please improve the project list. Also add icons.')).toBe('improve the project list');
    expect(shortTitle('请' + '长'.repeat(30))).toBe('长'.repeat(20) + '…');
    expect(shortTitle('~~~sh\nprivate code\n~~~\n- 自动更新标题')).toBe('自动更新标题');
    expect(shortTitle('看一下 https://example.org/token API_KEY=secret')).toBe('看');
    expect(shortTitle('Bearer abcdefabcdefabcdef')).toBeUndefined();
    expect(shortTitle('sk-sampleKey')).toBeUndefined();
    expect(shortTitle('密码是aSecretValue')).toBeUndefined();
    expect(shortTitle('/compact')).toBeUndefined();
    expect(shortTitle('请查看附件。', { files:[{}] })).toBe('文件分析');
    expect(shortTitle('', { images:[{}] })).toBe('图片分析');
  });

  it('a manual rename arriving during the automatic write wins', async () => {
    const key = {id:'k', projects:['p'], pendingTitles:{s:'p'} as Record<string,string>};
    const state = {byDigest: () => key, pendingTitle: () => { delete key.pendingTitles.s; }};
    let release!: () => void;
    const delay = new Promise<void>(resolve => { release = resolve; });
    const names: string[] = [];
    const cloud = { data: async (method: string, _url: string, body: {summary:string}) => {
      if (method === 'GET') return { sessionId:'s', summary:NEW_CHAT, project:{path:'p'} };
      names.push(body.summary);
      await delay;
    }};
    const titles = new CloudTitles(state as never, cloud as never, {assertSession: vi.fn()} as never, vi.fn());
    const auto = titles.set(key as never, 's', '自动', true);
    await vi.waitFor(() => expect(names).toEqual(['自动']));
    const manual = titles.set(key as never, 's', '人工');
    release();
    await Promise.all([manual, auto]);
    await titles.set(key as never, 's', '重复', true);
    expect(names).toEqual(['自动','人工']);
  });
});

import { describe, expect, it } from 'vitest';
import { id, pathFor, projectView, quoteSelection } from '../src/common';

describe('SmartRouter 侧栏', () => {
  it('面板只得到项目显示名、编号与 Codex 对话，分页包含其他类型的偏移', () => {
    const p = projectView({
      pinned:true, pinRevision:2, projectOrder:1,
      projectId: 'p-123', displayName: '论文', path: '/server/project', localFolder: 'C:/private',
      sessions: [{ id: 'abc', provider: 'claude' }, { id: 'cx-example', provider: 'codex', summary: '分析' }],
      sessionMeta: { hasMore: true, total: 42 },
    });
    expect(p.sessions.map((s) => s.id)).toEqual(['cx-example']);
    expect(p).toMatchObject({pinned:true, pinRevision:2, projectOrder:1});
    expect(p.offset).toBe(2);
    expect(p.hasMore).toBe(true);
    expect(p).not.toHaveProperty('path');
    expect(p).not.toHaveProperty('localFolder');
  });
  it('路径参数单独编码，禁止目录跳转和自定义路由', () => {
    expect(pathFor('p', '实验/a #1.txt')).toBe('/v1/projects/p/files?path=' + encodeURIComponent('实验/a #1.txt'));
    for (const bad of ['.', 'a/../b', '.env', '/root', 'a\\b']) expect(() => pathFor('p', bad)).toThrow();
    expect(() => id('p/new')).toThrow();
  });
  it('引用选区只保留文件名与行号，保留代码中的围栏', () => {
    const text = quoteSelection('S:\\private\\thesis.tex', 3, 6, 'T\n```\nend');
    expect(text).toContain('thesis.tex · L3–6');
    expect(text).toContain('\n````\n');
    expect(text).not.toContain('private');
    expect(() => quoteSelection('id_ed25519', 1, 1, 'x')).toThrow();
    expect(() => quoteSelection('a', 1, 1, 'x'.repeat(24001))).toThrow();
  });
});

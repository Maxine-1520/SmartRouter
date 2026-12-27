import { expect, it } from 'vitest';
import { promptTitle, withThreadTitles, resolveSelection, standaloneDraft, addPage, mergeRefresh, navigate, recentThreads, relativeTime, sessionTitle, toggle, type RouteHistory } from '../src/renderer/src/shell/model';
import type { Project } from '../src/shared/types';
const session = (id: string) => ({ id, provider: 'codex', lastActivity: '2026-04-0' + id + 'T01:02:00Z' });
const project: Project = {
  projectId: 'app', path: '/app', displayName: '应用',
  sessions: [session('3'), session('2')], sessionMeta: { hasMore: true, total: 3, nextOffset: 2 },
};

it('keeps navigation history bounded and drops archived conversations', () => {
  let state: RouteHistory = { entries: [{ page: 'chat' }], at: 0 };
  for (let i = 0; i < 100; i++) state = navigate(state, { type:'open', to: { page: 'chat', sessionId: String(i) } });
  expect(state.entries).toHaveLength(80);
  state = navigate(state, { type:'step', delta:-1 });
  state = navigate(state, { type:'open', to:{ page: 'library' } });
  expect(state.entries.some((s) => s.sessionId === '99')).toBe(false);
  state = navigate(state, { type:'forget', sessionId:'98' });
  expect(state.entries[state.at]?.page).toBe('library');
  expect(state.entries.some((s) => s.sessionId === '98')).toBe(false);
});

it('does not lose older pages or repeat mixed-provider rows after refresh', () => {
  const more = addPage(project, { sessions: [session('2'), session('1'), session('1')], nextOffset: 3 });
  const fresh = { ...project, sessions: [session('4'), session('3')], sessionMeta: { total: 4, nextOffset: 2, hasMore: true } };
  const merged = mergeRefresh([more], [fresh])[0]!;
  expect(merged.sessionMeta).toMatchObject({ nextOffset: 4, hasMore: false });
  expect(recentThreads([merged]).map((t) => t.session.id)).toEqual(['4', '3', '2', '1']);
  expect(addPage(project, { sessions: [], hasMore: true, nextOffset: 5 }).sessionMeta.hasMore).toBe(true);
  expect(addPage(project, { sessions: [], hasMore: true, nextOffset: 2 }).sessionMeta.hasMore).toBe(false);
});

it('sanitizes titles, pins and timestamps', () => {
  expect(sessionTitle({ id:'x', title:'   ', summary: ' a\n b ' })).toBe('a b');
  expect(toggle(toggle([], 'id'), 'id')).toEqual([]);
  expect(relativeTime('not-a-date')).toBe('');
});

it('uses a fresh standalone placeholder on launch and resolves actual threads only on navigation', () => {
  const old = { ...standaloneDraft, projectId:'individual' };
  expect(resolveSelection([old,project],undefined,'individual',true)).toBe(standaloneDraft);
  expect(resolveSelection([old,project],'individual','',true)).toBe(old);
  expect(resolveSelection([old,project],undefined,'',true)).toBe(project);
  expect(resolveSelection([old],undefined,'',true)).toBe(standaloneDraft);
  expect(resolveSelection([],standaloneDraft.projectId,'',false)).toBeUndefined();
});

it('prefers a real title over upstream placeholders and falls back only for the matching thread', () => {
  const sessions = [
    { id:'x', title:'Untitled Session', summary:'new chat' },
    { id:'y', title:'Untitled Session', summary:'用户命名' },
    { id:'z', title:'Custom name', summary:'another' },
  ];
  const projects = [{ projectId:'demo', path:'/tmp', displayName:'Demo', sessions }];
  const titled = withThreadTitles(projects, new Map([['x','文件树导航'],['y','不应覆盖'],['z','不应覆盖']]));
  expect(titled[0]!.sessions!.map(sessionTitle)).toEqual(['文件树导航','用户命名','Custom name']);
  expect(sessions.map(sessionTitle)).toEqual(['新对话','用户命名','Custom name']);
  expect(withThreadTitles(projects,new Map())).toBe(projects);
  expect(promptTitle('【计划模式】请等待\n\n## 调整 [说明](file:///a) 的字号\n附加说明')).toBe('调整 说明 的字号');
  expect(promptTitle('token=secret password:abc')).toBe('••• •••');
  expect(Array.from(promptTitle('😀'.repeat(60)))).toHaveLength(48);
});

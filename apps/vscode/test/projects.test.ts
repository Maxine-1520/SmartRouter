import { expect, it, vi } from 'vitest';
import type { GatewayClient } from '../../client/src/main/gateway';
import { Projects } from '../src/projects';

vi.mock('vscode', () => ({
  EventEmitter: class { event = vi.fn(); fire = vi.fn(); dispose = vi.fn(); },
  TreeItem: class { constructor(readonly label: string) {} },
  ThemeIcon: class { constructor(readonly id: string) {} },
  TreeItemCollapsibleState: { None:0, Collapsed:1 },
}));

it('reorders existing project nodes without losing a loaded session page or accepting a stale notification', async () => {
  const http = vi.fn().mockResolvedValueOnce({ projects: ['new', 'old'].map((projectId,i) => ({
    projectId, displayName:projectId, pinned:false, projectOrder:1-i, pinRevision:0, sessionMeta:{hasMore:true},
  })) }).mockResolvedValueOnce({ sessions:[{ id:'hidden-chat', provider:'codex', summary:'较早的会话' }] });
  const client = { http } as unknown as GatewayClient;
  const tree = new Projects(() => client, () => false);
  const [,older] = await tree.roots();
  const more = (await tree.getChildren(older)).find(e => e.kind === 'more')!;
  await tree.more(more);
  tree.updatePins({ pinRevision:2, pinnedProjectIds:['old'] });
  tree.updatePins({ pinRevision:1, pinnedProjectIds:['new'] });
  expect((await tree.roots())[0]).toBe(older);
  expect(older!.contextValue).toBe('projectPinned');
  expect((await tree.getChildren(older))[0]!.label).toBe('较早的会话');
  tree.updatePins({ pinRevision:3, pinnedProjectIds:[] });
  expect((await tree.roots()).map(n => n.id)).toEqual(['new','old']);
  expect(older!.contextValue).toBe('projectNormal');
  expect(http).toHaveBeenCalledTimes(2);
  tree.dispose();
});

it('keeps the original menu context for a gateway without pinning', async () => {
  const client = { http: async () => ({ projects:[{ projectId:'legacy', displayName:'旧项目' }] }) } as unknown as GatewayClient;
  const tree = new Projects(() => client, () => false);
  expect((await tree.roots())[0]!.contextValue).toBe('project');
  tree.dispose();
});

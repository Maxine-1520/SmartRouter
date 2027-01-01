import type { Project, ProjectPins } from '@shared/types';

/** 只重排当前可见的项目，保留会话对象和分页。通知/写回应答/项目列表可能乱序。 */
export function applyPins(list: Project[], pins?: ProjectPins): Project[] {
  if (!pins || !list.length || pins.pinRevision <= (list[0]?.pinRevision ?? -1)) return list;
  const order = new Map(pins.pinnedProjectIds.map((id,i) => [id,i]));
  const normal = new Map(pins.orderedProjectIds?.map((id,i) => [id,-i]));
  const rank = (p: Project) => order.get(p.projectId) ?? order.size;
  return list.map(p => ({ ...p, projectOrder: normal.get(p.projectId) ?? p.projectOrder, pinned: order.has(p.projectId), pinRevision: pins.pinRevision }))
    .sort((a,b) => rank(a) - rank(b) || (b.projectOrder ?? 0) - (a.projectOrder ?? 0));
}

/** 某个对话有了新动静：更新标题，front 时挪到所在项目的最前面（和服务器按最近活动排序一致）。没有变化时返回原来的列表。 */
export function upsertSession(projects: Project[], sessionId: string, summary: string | undefined, front: boolean): Project[] {
  const at = projects.findIndex((p) => p.sessions?.some((s) => s.id === sessionId));
  if (at < 0) return projects;
  const sessions = projects[at]!.sessions!;
  const index = sessions.findIndex((s) => s.id === sessionId);
  const old = sessions[index]!;
  const renamed = Boolean(summary) && summary !== old.summary;
  const move = front && index > 0;
  if (!renamed && !move) return projects;
  const next = renamed ? { ...old, summary } : old;
  const list = move ? [next, ...sessions.filter((s) => s.id !== sessionId)] : sessions.map((s) => (s.id === sessionId ? next : s));
  return projects.map((p, i) => (i === at ? { ...p, sessions: list } : p));
}

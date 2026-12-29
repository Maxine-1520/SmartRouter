import type { ConnState, FolderBinding, Project, RunningSession, ScheduledMessage } from './types';
import type { FollowUpQueue } from './follow-ups';

type Bound = Pick<Project, 'projectId' | 'folderRevision' | 'localFolder'>;

export function folderSnapshot(conn: ConnState, project: Bound): FolderBinding | undefined {
  if (!conn.keyId || !Number.isSafeInteger(project.folderRevision) || project.folderRevision! < 0) return;
  return {
    keyId: conn.keyId, origin: conn.origin, projectId: project.projectId,
    folderRevision: project.folderRevision!, localFolder: project.localFolder ?? null,
  };
}

export function bindingMatches(expected: FolderBinding, conn: ConnState, next: Bound) {
  return conn.keyId === expected.keyId && conn.origin === expected.origin && next.projectId === expected.projectId &&
    next.folderRevision === expected.folderRevision && (next.localFolder ?? null) === (expected.localFolder ?? null);
}

/** 旧版网关只能展示绑定。主进程和网关仍需分别复核身份、任务及版本。 */
export function folderUnavailable(conn: ConnState, project: Project, mobile: boolean) {
  if (mobile) return '请在 Windows 客户端编辑本机文件夹。';
  if (!conn.keyId || conn.status !== 'connected') return '网关未连接，恢复连接后才能编辑绑定。';
  if (conn.policy?.host === false) return '管理员未授权这把 Key 使用本机回连。';
  if (!folderSnapshot(conn, project)) return '当前网关不支持带版本的目录编辑，请先升级网关。';
}

export function projectQueues(projectId: string, store: Map<string, FollowUpQueue>) {
  return [...store.entries()].flatMap(([key, queue]) => {
    const [project, id, folder, revision] = JSON.parse(key) as [string, string, string | null, number | null];
    if (project !== projectId || id.startsWith('cx-') || !queue.items.length) return [];
    return [{ id, folder, revision, queue }];
  });
}

/** 在界面提前列出已知任务。较早会话可能不在第一页，保存时以网关检查完整归属的结果为准。 */
export function folderTasks(project: Project, running: RunningSession[], scheduled: ScheduledMessage[]) {
  const sessions = new Map(project.sessions?.map(s => [s.id, s.title || s.summary || s.id]));
  const matches = (task: { sessionId: string; projectId?: string }) =>
    !task.sessionId.startsWith('cx-') && (task.projectId ? project.projectId === task.projectId : sessions.has(task.sessionId));
  const title = (id: string) => sessions.get(id) ?? id;
  return [
    ...running.filter(matches).map(r => title(r.sessionId) + (r.queued ? ' · 正在排队' : r.background ? ' · 后台任务' : ' · 正在运行')),
    ...scheduled.filter(s => (s.status === 'pending' || s.status === 'sending') && matches(s)).map(s => title(s.sessionId) + ' · 定时发送 ' + new Date(s.scheduledFor).toLocaleString()),
  ];
}

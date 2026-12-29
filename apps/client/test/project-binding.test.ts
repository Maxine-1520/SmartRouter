import { describe, expect, it } from 'vitest';
import { bindingMatches, folderSnapshot, folderTasks, folderUnavailable, projectQueues } from '../src/shared/project-binding';
import { FollowUpQueue } from '../src/shared/follow-ups';
import type { ConnState, Project } from '../src/shared/types';
import { fileScope, FileDrafts, discardDetachedEdit, mountDrafts, pendingFileEdits } from '../src/renderer/src/workspace/fileDrafts';

const conn: ConnState = { status: 'connected', keyId: 'K', origin: 'https://test.invalid', attempts: 0, outbox: 0,
  policy: { host: true, native: true, files: true, codexWorkspaceOnly: false } };
const project: Project = {
  projectId: 'p', path: '/p', displayName: 'Project', folderRevision: 0,
  sessions: [{ id: 'a', summary: 'A' }, { id: 'cx-native', summary: '原生' }],
};

describe('编辑 Windows 项目绑定', () => {
  it('绑定引用同时核对网关、Key、项目、版本及旧目录，包括解绑再绑定到同名目录', () => {
    const snapshot = folderSnapshot(conn, project)!;
    expect(bindingMatches(snapshot, conn, { ...project, localFolder: null })).toBe(true);
    for (const change of [{ keyId: 'K2' }, { origin: 'https://other.invalid' }]) {
      expect(bindingMatches(snapshot, { ...conn, ...change }, project)).toBe(false);
    }
    for (const change of [{ projectId: 'q' }, { localFolder: 'S:\\folder' }, { folderRevision: 2 }]) {
      expect(bindingMatches(snapshot, conn, { ...project, ...change })).toBe(false);
    }
  });

  it('旧网关、手机、撤权、离线提供不同的禁用原因', () => {
    expect(folderUnavailable(conn, project, false)).toBeUndefined();
    expect(folderUnavailable(conn, { ...project, folderRevision: undefined }, false)).toContain('升级网关');
    expect(folderUnavailable(conn, project, true)).toContain('Windows');
    expect(folderUnavailable({ ...conn, policy: { ...conn.policy!, host: false } }, project, false)).toContain('未授权');
    expect(folderUnavailable({ ...conn, status: 'reconnecting' }, project, false)).toContain('未连接');
  });

  it('只列出本项目中可用本机目录的运行、排队、待发计划和后续消息', () => {
    const tasks = ['a', 'cx-native', 'older', 'unrelated'].map(sessionId => ({
      sessionId, background: false, queued: sessionId === 'older', tasks: [],
      projectId: sessionId === 'older' ? 'p' : sessionId === 'unrelated' ? 'q' : undefined,
    }));
    const scheduled = tasks.map((r, i) => ({ ...r, id: String(i), status: r.sessionId === 'a' ? 'sent' : 'pending',
      content: '秘密', scheduledFor: '2027-01-02T01:44:55.000Z' }));
    expect(folderTasks(project, tasks, scheduled)).toEqual(['A · 正在运行', 'older · 正在排队', expect.stringContaining('older · 定时发送')]);
    const queues = new Map(tasks.map(t => {
      const q = new FollowUpQueue();
      q.add('未派发', true);
      return [JSON.stringify([t.projectId ?? 'p', t.sessionId, 'S:\\old', 1]), q];
    }));
    expect(projectQueues('p', queues).map(q => q.id)).toEqual(['a', 'older']);
  });

  it('原目录编辑保留在旧版本下，不能流入另一网关或再次绑定的同名文件夹', () => {
    const store = new FileDrafts();
    const off = mountDrafts(store);
    try {
      const ref = { keyId: 'K', projectId: 'p', folder: 'S:\\first', folderRevision: 1, origin: conn.origin };
      const file = store.start(ref, 'notes.txt', { text: 'a', version: 'v1', bytes: 1, binary: false, tooLarge: false });
      file.dirty = true;
      expect(pendingFileEdits('p')).toContain(file);
      expect(store.list(fileScope({ ...ref, folderRevision: 3 }))).toEqual([]);
      expect(store.list(fileScope({ ...ref, origin: 'https://other.invalid' }))).toEqual([]);
      file.saving = true;
      expect(discardDetachedEdit(file)).toBe(false);
      file.saving = false;
      expect(discardDetachedEdit(file)).toBe(true);
      expect(pendingFileEdits('p')).toEqual([]);
    } finally { off(); }
  });
});

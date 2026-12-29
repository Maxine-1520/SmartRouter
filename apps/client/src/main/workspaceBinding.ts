import { constants } from 'node:fs';
import { access, opendir } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dialog, ipcMain, shell, type BrowserWindow } from 'electron';
import type { FolderBinding, Project } from '../shared/types';
import type { GatewayClient } from './gateway';
import { directorySnapshot, sameDirectory, samePath, type DirectorySnapshot } from './workspaceFiles';
import type { WorkspaceController } from './workspaceIpc';

type Client = Pick<GatewayClient, 'ticket' | 'state' | 'http'>;
const stale = '项目或文件夹绑定已改变，请刷新后重新确认';

async function inspectDirectory(folder: string, write: boolean) {
  const snapshot = await directorySnapshot(folder);
  const { canonical } = snapshot;
  try {
    await access(canonical, constants.R_OK | (write ? constants.W_OK : 0));
    // Windows 的 access 不检查所有 ACL。实际打开目录，避免枚举大型文件树。
    const directory = await opendir(canonical);
    await directory.close();
    return snapshot;
  } catch {
    throw new Error(write ? '无法读写该目录，请检查文件夹权限' : '无法访问该目录，请检查文件夹权限');
  }
}

async function recheck(folder: string, confirmed: DirectorySnapshot, write: boolean) {
  const checked = await inspectDirectory(folder, write);
  if (!sameDirectory(checked, confirmed)) {
    throw new Error('文件夹指向已变化，请重新选择和确认');
  }
}

/** 项目设置与聊天快捷入口共用同一条受版本保护的 IPC 路径。 */
export function registerFolderIpc(
  workspace: WorkspaceController, window: () => BrowserWindow | undefined,
  current: () => Client | undefined, invalidate: () => void,
) {
  function handle<A extends unknown[], R>(name: string, run: (win: BrowserWindow, ...args: A) => R) {
    ipcMain.handle('api:' + name, (event, ...args) => {
      const win = window();
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('无效的请求来源');
      return run(win, ...args as A);
    });
  }

  function connect(win: BrowserWindow, expected: FolderBinding, writing: boolean) {
    if (!expected || typeof expected.projectId !== 'string' || !expected.projectId || /^\.{1,2}$/.test(expected.projectId) ||
        !Number.isSafeInteger(expected.folderRevision) || expected.folderRevision < 0) {
      throw new Error('缺少项目绑定版本，请升级网关并刷新项目');
    }
    const client = current();
    const frame = win.webContents.mainFrame;
    if (!client) throw new Error('尚未连接服务器');
    const check = (checkOutbox = writing) => {
      if (window() !== win || win.isDestroyed() || win.webContents.mainFrame !== frame || current() !== client ||
          expected.keyId !== client.ticket.id || expected.origin !== client.ticket.origin) throw new Error('网关、Key 或窗口已切换，请重新确认');
      const state = client.state();
      if (state.status !== 'connected') throw new Error('服务器已离线，请连接后再试');
      if (state.policy?.host !== true) throw new Error('当前 Key 未授权本机回连，不能操作本机文件夹');
      if (checkOutbox && state.outbox) throw new Error('发件箱还有 ' + state.outbox + ' 条未确认消息，请等派发完成后再修改文件夹');
    };
    check();
    const refresh = async () => {
      check();
      const { projects } = await client.http<{ projects: Project[] }>('GET', '/v1/projects');
      check();
      const project = projects.find(p => p.projectId === expected.projectId);
      if (!project) {
        workspace.forget(expected.keyId, expected.projectId);
        throw new Error('项目已移除或不属于当前 Key');
      }
      if (project.folderRevision === undefined) throw new Error('当前网关不支持校验文件夹版本，请升级网关');
      if (!workspace.remember(expected.keyId, project) || project.serverOnly || project.standalone) throw new Error(stale);
      if (project.folderRevision !== expected.folderRevision || (project.localFolder ?? null) !== (expected.localFolder ?? null)) throw new Error(stale);
      return project;
    };
    return { client, check, refresh };
  }

  handle('computerName', () => hostname());
  handle('changeFolder', async (win, expected: FolderBinding, folder: string | null) => {
    const { client, check, refresh } = connect(win, expected, true);
    if (folder !== null && typeof folder !== 'string') throw new Error('请选择本机文件夹或粘贴绝对路径');
    const { keyId, origin, projectId, folderRevision, localFolder } = expected;
    return workspace.changeBinding(keyId, projectId, async checkWorkspace => {
      const project = await refresh();
      if (folder === null && !localFolder) throw new Error('此项目尚未绑定本机文件夹');
      const original = folder === null ? null : folder.trim().replace(/^"(.+)"$/, '$1');
      const selected = original === null ? null : await inspectDirectory(original, true);
      checkWorkspace();
      check();
      const result = await dialog.showMessageBox(win, {
        type: 'question', title: '项目设置',
        message: selected ? '确认绑定并授权此本机文件夹？' : '确认解除此项目的本机文件夹绑定？',
        detail: [
          '项目：' + project.displayName, '当前目录：' + (localFolder || '未绑定'),
          ...(selected ? ['选择的路径：' + original, '实际目录：' + selected.canonical,
            '', '将绑定实际目录，并允许 SmartRouter 在此查看和编辑文件、执行 Git 操作及使用终端。仅信任你确认的项目。']
            : ['', '解除绑定不会删除本机文件、移动服务器目录或修改会话。']),
        ].join('\n'),
        buttons: [selected ? '绑定并授权' : '解除绑定', '取消'], cancelId: 1, defaultId: 1,
      });
      if (result.response !== 0) return null;
      checkWorkspace();
      if ((await refresh()).path !== project.path) throw new Error(stale);
      if (selected && original !== null) await recheck(original, selected, true);
      checkWorkspace();
      check();
      const url = '/v1/projects/' + encodeURIComponent(projectId) + '/folder';
      // 运行中任务、排队和定时消息由网关在写入时检查，避免本机快照与派发之间的竞态。
      const { project: updated } = await client.http<{ project: Project }>(selected ? 'PUT' : 'DELETE', url,
        selected ? { folder: selected.canonical, expectedRevision: folderRevision } : { expectedRevision: folderRevision });
      checkWorkspace();
      check(false);
      invalidate();
      if (!updated || updated.projectId !== projectId || updated.path !== project.path || updated.serverOnly || updated.standalone ||
          !Number.isSafeInteger(updated.folderRevision) || updated.folderRevision !== folderRevision + 1 ||
          (selected ? !updated.localFolder || !samePath(updated.localFolder, selected.canonical) : updated.localFolder != null)) {
        throw new Error('网关返回的绑定与本次确认不一致，请刷新项目');
      }
      if (!workspace.remember(keyId, updated)) throw new Error(stale);
      if (selected) {
        try {
          await recheck(selected.canonical, selected, true);
        } catch {
          throw new Error('服务器已更新文件夹绑定，但本机目录或访问权限已变化，未授予本机操作权限。请刷新项目并重新确认。');
        }
        checkWorkspace();
        check(false);
        workspace.bind(keyId, updated, { keyId, origin, folder: selected.canonical, ...selected });
      }
      return updated;
    });
  });

  handle('openFolder', async (win, expected: FolderBinding) => {
    const { check, refresh } = connect(win, expected, false);
    const { keyId, projectId, origin, folderRevision, localFolder } = expected;
    if (!localFolder) throw new Error('此项目尚未绑定本机文件夹');
    const ref = { keyId, projectId, origin, folderRevision, folder: localFolder };
    return workspace.useBinding(projectId, async () => {
      const project = await refresh();
      const selected = await inspectDirectory(localFolder, false);
      if (workspace.trusted(ref)) {
        if (!samePath(await workspace.resolve(ref), selected.canonical)) throw new Error(stale);
      } else {
        // 其他设备写入的绑定没有本机授权。单次打开不会授予文件、Git 或终端访问权。
        check();
        const result = await dialog.showMessageBox(win, {
          type: 'question', title: '项目设置', message: '在文件资源管理器中打开当前绑定目录？',
          detail: [project.displayName, '绑定路径：' + localFolder, '实际目录：' + selected.canonical].join('\n'),
          buttons: ['打开', '取消'], defaultId: 1, cancelId: 1,
        });
        if (result.response !== 0) return;
        if ((await refresh()).path !== project.path) throw new Error(stale);
      }
      await recheck(localFolder, selected, false);
      check();
      if (!workspace.has(ref)) throw new Error(stale);
      const error = await shell.openPath(selected.canonical);
      if (error) throw new Error(error);
    });
  });
}

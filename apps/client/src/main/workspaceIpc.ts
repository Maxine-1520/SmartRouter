import { ProjectAccessStore } from './projectAccess';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import type { Project } from '../shared/types';
import type { CompareTarget, PublishKind, Editor, FileLayer, GitAction, TerminalShell, WorkspaceInfo, WorkspaceRef } from '../shared/workspace';
import { executable, findFiles, listFiles, previewFile, saveFile, workspaceFile, WorkspaceRoots } from './workspaceFiles';
import { GitActions, NonRepository, repository, review } from './workspaceGit';
import { compare, historicalPatch, history } from './workspaceHistory';
import { destination, publish, remotes } from './workspacePublish';
import { LocalTerminals } from './workspaceTerminal';

function editorPath(editor: Editor) {
  if (editor !== 'vscode' && editor !== 'cursor') throw new Error('编辑器不可用');
  const folder = editor === 'vscode' ? 'Microsoft VS Code' : 'Cursor';
  const filename = editor === 'vscode' ? 'Code.exe' : 'Cursor.exe';
  return executable([
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', folder, filename),
    process.env.ProgramFiles && join(process.env.ProgramFiles, folder, filename),
    process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], folder, filename),
  ]);
}

function editors(): Editor[] {
  return (['vscode', 'cursor', 'explorer'] as Editor[]).filter((editor) => editor === 'explorer' || !!editorPath(editor));
}

async function open(root: string, editor: Editor, relative?: string) {
  const path = relative === undefined ? root : await workspaceFile(root, relative);
  if (editor === 'explorer') {
    if (relative !== undefined) shell.showItemInFolder(path);
    else {
      const error = await shell.openPath(root);
      if (error) throw new Error(error);
    }
    return;
  }
  const file = editorPath(editor);
  if (!file) throw new Error('没有找到此编辑器，请检查安装路径');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, [path], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

/** All arguments originating in the renderer are untrusted. The selected Key,
 * current gateway binding and the native picker grant must all agree. */
export class WorkspaceController extends WorkspaceRoots {
  readonly projectAccess: ProjectAccessStore;
  private accessBindings = new Map<string,string>();
  private readonly git = new GitActions();
  private readonly terminals: LocalTerminals;

  constructor(
    dataFolder: string,
    private readonly window: () => BrowserWindow | undefined,
    key: () => string | undefined,
    appPath = app.getAppPath(),
  ) {
    super(dataFolder, key);
    this.projectAccess = new ProjectAccessStore(dataFolder,ref => this.has(ref));
    this.terminals = new LocalTerminals(appPath, (event) => {
      const target = this.window()?.webContents;
      if (target && !target.isDestroyed()) target.send('workspace:terminal', event);
    });
  }

  closeTerminals() {
    this.terminals.closeUnless();
  }

  reset() {
    this.projectAccess.invalidate();
    this.accessBindings.clear();
    this.closeTerminals();
    this.git.clear();
    this.clear();
  }

  override replace(keyId: string, projects: Project[]) {
    const old = this.accessBindings;
    super.replace(keyId, projects);
    const next = new Map(projects.flatMap(p => p.localFolder && this.has({ keyId, projectId:p.projectId, folder:p.localFolder })
      ? [[p.projectId,p.localFolder] as const] : []));
    if (Array.from(old).some(([id,folder]) => next.get(id) !== folder)) this.projectAccess.invalidate();
    this.accessBindings = next;
    this.projectAccess.reconcile(keyId);
    this.terminals.closeUnless((ref) => this.has(ref));
  }

  override forget(keyId: string, projectId: string) {
    super.forget(keyId, projectId);
    this.projectAccess.forget(keyId,projectId);
    this.terminals.closeUnless((ref) => this.has(ref));
  }

  private async inspect(ref: WorkspaceRef): Promise<WorkspaceInfo> {
    if (!this.trusted(ref)) return { trusted: false, editors: [] };
    const root = await this.resolve(ref);
    try {
      return { trusted: true, editors: editors(), repo: await repository(root) };
    } catch (error) {
      return { trusted: true, editors: editors(), gitError: (error as Error).message, canInit: error instanceof NonRepository };
    }
  }

  private async trust(ref: WorkspaceRef) {
    if (this.trusted(ref)) return true;
    const result = await dialog.showMessageBox(this.window()!, {
      type: 'question', title: '本机工作区', message: '允许在此文件夹中使用本机功能？',
      detail: ref.folder + '\n\n只在你信任这个项目时允许。SmartRouter 将能在此处查看和编辑文件、执行 Git 操作并启动本机终端。',
      buttons: ['允许', '取消'], cancelId: 1, defaultId: 1,
    });
    if (result.response !== 0) return false;
    await this.approve(ref);
    return true;
  }

  private async action(ref: WorkspaceRef, action: GitAction) {
    if (!action || typeof action.kind !== 'string') throw new Error('Git 操作无效');
    let target: string | undefined;
    await this.resolve(ref);
    if (action.kind === 'discard' || action.kind === 'init' || action.kind === 'undoDiscard') {
      const discard = action.kind === 'discard';
      const undo = action.kind === 'undoDiscard';
      const result = await dialog.showMessageBox(this.window()!, {
        type: discard ? 'warning' : 'question', title: 'Git',
        message: discard ? '放弃这个文件的所有未暂存修改？' : undo ? '恢复放弃操作前的文件状态？' : '在此目录创建 Git 仓库？',
        detail: discard ? action.path + '\n\n这会还原到暂存区中的版本，包含你和 Codex 的未暂存修改。已暂存的内容将保留。' : ref.folder,
        buttons: [discard ? '放弃修改' : undo ? '恢复' : '创建仓库', '取消'], cancelId: 1, defaultId: 1,
      });
      if (result.response !== 0) return null;
    }
    if (action.kind === 'worktree') {
      const result = await dialog.showOpenDialog(this.window()!, {
        title: '为新工作树选择项目外的空文件夹', properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      target = result.filePaths[0];
    }
    const result = await this.git.apply(await this.resolve(ref), action, target);
    if (result.folder) await this.pick(ref.keyId, result.folder);
    return result;
  }

  register() {
    const valid = (event: IpcMainEvent | IpcMainInvokeEvent) =>
      event.sender === this.window()?.webContents && event.senderFrame === event.sender.mainFrame;
    const handle = <A extends unknown[], R>(channel: string, fn: (ref: WorkspaceRef, ...args: A) => R) =>
      ipcMain.handle('workspace:' + channel, (event, ref, ...args) => {
        if (!valid(event)) throw new Error('无效的请求来源');
        return fn(ref as WorkspaceRef, ...args as A);
      });
    const on = <A extends unknown[]>(channel: string, fn: (...args: A) => void) =>
      ipcMain.on('workspace:' + channel, (event, ...args) => { if (valid(event)) fn(...args as A); });
    handle('inspect', (ref) => this.inspect(ref));
    handle('trust', (ref) => this.trust(ref));
    handle('patch', async (ref, path: string, layer: FileLayer) => review(await this.resolve(ref), path, layer));
    handle('history', async (ref, head: string, offset: number) => history(await this.resolve(ref), head, offset));
    handle('compare', async (ref, target: CompareTarget) => compare(await this.resolve(ref), target));
    handle('historicalPatch', async (ref, target: CompareTarget, version: string, path: string) =>
      historicalPatch(await this.resolve(ref), target, version, path));
    handle('remotes', async (ref) => remotes(await this.resolve(ref)));
    handle('destination', async (ref, remote: string) => destination(await this.resolve(ref), remote));
    handle('publish', async (ref, kind: PublishKind, remote: string, version: string) => {
      const root = await this.resolve(ref);
      return this.git.write(root, () => publish(root, kind, remote, version, {
        confirm: async (operation, target) => {
          const isPush = operation === 'push';
          const result = await dialog.showMessageBox(this.window()!, {
            type: 'question', title: 'Git',
            message: isPush ? '将已提交的更改推送到远端？' : '在浏览器中打开 GitHub 拉取请求页面？',
            detail: target.description + '\n\n' + (isPush
              ? target.head.slice(0, 10) + ' → ' + target.remote + '/' + target.branch + '\n\n只推送当前分支的提交。未提交的内容不会发送，推送后其他协作者可能看到这些提交。'
              : target.branch + ' → ' + target.githubBase + '\n\n将在 GitHub 上显示分支对比，创建请求还需你在网页上确认。'),
            buttons: [isPush ? '推送' : '在浏览器中打开', '取消'], defaultId: 1, cancelId: 1,
          });
          return result.response === 0 && await this.resolve(ref) === root;
        },
        open: async (url) => { await this.resolve(ref); await shell.openExternal(url); },
      }));
    });
    handle('action', (ref, action: GitAction) => this.action(ref, action));
    handle('open', async (ref, editor: Editor, path?: string) => open(await this.resolve(ref), editor, path));
    handle('list', async (ref, directory: string) => listFiles(await this.resolve(ref), directory));
    handle('find', async (ref) => findFiles(await this.resolve(ref)));
    handle('preview', async (ref, path: string) => previewFile(await this.resolve(ref), path));
    handle('save', async (ref, path: string, text: string, version: string) => {
      const root = await this.resolve(ref);
      return this.git.write(root, () => saveFile(root, path, text, version));
    });
    handle('start', async (ref, shell: TerminalShell, cols: number, rows: number) =>
      this.terminals.start(await this.resolve(ref), ref, shell, cols, rows));
    on('input', (id: string, text: string) => this.terminals.input(id, text));
    on('ack', (id: string, count: number) => this.terminals.ack(id, count));
    on('resize', (id: string, cols: number, rows: number) => this.terminals.resize(id, cols, rows));
    on('close', (id: string) => this.terminals.close(id));
  }
}

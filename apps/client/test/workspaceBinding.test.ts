import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, parse } from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayClient } from '../src/main/gateway';
import type { FolderBinding, Project } from '../src/shared/types';
import type { Preview } from '../src/shared/workspace';
import { registerFolderIpc } from '../src/main/workspaceBinding';
import { WorkspaceController } from '../src/main/workspaceIpc';
import { LocalTerminals } from '../src/main/workspaceTerminal';
import { GitActions } from '../src/main/workspaceGit';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  confirm: vi.fn(async (_win: unknown, _options: { detail: string }) => ({ response: 0 })),
  open: vi.fn(async (_target: string) => ''),
  denied: '',
}));
vi.mock('electron', () => ({
  app: { getAppPath: () => process.cwd() },
  ipcMain: { handle: (key: string, fn: Handler) => mocks.handlers.set(key, fn), on: vi.fn() },
  dialog: { showMessageBox: mocks.confirm },
  shell: { openPath: mocks.open },
}));
// inspect 只验证授权时序，测试不探测已安装编辑器，也不在用户仓库执行 Git。
vi.mock('../src/main/workspaceFiles', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/workspaceFiles')>(), executable: () => undefined,
}));
vi.mock('../src/main/workspaceGit', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/workspaceGit')>(), repository: async () => undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return { ...real, access: (path: string, mode: number) => {
    if (path === mocks.denied) throw new Error('EACCES');
    return real.access(path, mode);
  } };
});

let home: string, a: string, b: string;
const webContents = { mainFrame: {} };
const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
const invoke = async (key: string, ...args: unknown[]) =>
  mocks.handlers.get(key)!({ sender: webContents, senderFrame: webContents.mainFrame }, ...args);

beforeEach(() => {
  home = mkdtempSync(join(process.cwd(), '.cf-binding-'));
  a = join(home, '原始项目');
  b = join(home, '新的 项目 B');
  for (const folder of [a, b]) {
    mkdirSync(folder);
    writeFileSync(join(folder, 'file.txt'), '原始内容');
  }
  mocks.denied = '';
  mocks.handlers.clear();
  mocks.confirm.mockClear();
  mocks.open.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function setup(bound = true) {
  const ticket = { id: 'key', origin: 'https://127.0.0.1:443' };
  const state = { status: 'connected', policy: { host: true }, outbox: 0 };
  const project: Project = { projectId: 'p', path: '/work/p', displayName: '测试', localFolder: bound ? a : null, folderRevision: bound ? 1 : 0 };
  const create = () => new WorkspaceController(home, () => win, () => ticket.id, process.cwd(), () => ticket.origin);
  const workspace = create();
  workspace.register();
  const expected = (): FolderBinding => ({
    keyId: ticket.id, origin: ticket.origin, projectId: project.projectId,
    folderRevision: project.folderRevision!, localFolder: project.localFolder,
  });
  const ref = () => ({ ...expected(), folder: project.localFolder! });
  const initial = { ...project };
  workspace.replace(ticket.id, [project]);
  if (bound) await workspace.approve(ref());
  const http = vi.fn(async (method: string, url: string, body?: { folder?: string; expectedRevision: number }) => {
    if (method === 'GET' && url === '/v1/projects') return { projects: [{ ...project }] };
    if (!['PUT', 'DELETE'].includes(method) || url !== '/v1/projects/p/folder') throw new Error('unexpected route');
    if (body?.expectedRevision !== project.folderRevision) throw new Error('stale');
    project.localFolder = body?.folder ?? null;
    project.folderRevision = project.folderRevision! + 1;
    // 本连接也会收到实时广播，可以早于写入应答。此时未完成的旧列表也可能才返回。
    workspace.folderChanged(ticket.id, project.projectId, project.folderRevision);
    workspace.replace(ticket.id, [initial]);
    return { project: { ...project } };
  });
  const client = { ticket, state: () => state, http } as unknown as GatewayClient;
  const invalidate = vi.fn();
  registerFolderIpc(workspace, () => win, () => client, invalidate);
  const change = (folder: string | null) => invoke('api:changeFolder', expected(), folder);
  const writes = () => http.mock.calls.filter(([method]) => method !== 'GET');
  return { create, project, workspace, state, ticket, ref, expected, http, invalidate, change, writes };
}

describe('project folder IPC with local confirmation', () => {
  it('moves A to a confirmed Chinese path, invalidates old handles, unbinds and rebinds A across restarts', async () => {
    const { create, workspace, ref, expected, project, change, writes, invalidate } = await setup();
    const old = ref();
    const version = (await invoke('workspace:preview', old, 'file.txt') as Preview).version;
    const clear = vi.spyOn(GitActions.prototype, 'clear');
    const alias = join(home, '目录联接');
    symlinkSync(b, alias, 'junction');
    await expect(change('"' + alias + '"')).resolves.toMatchObject({ localFolder: b, folderRevision: 2 });
    expect(mocks.confirm.mock.calls[0]![1].detail).toContain(alias);
    expect(mocks.confirm.mock.calls[0]![1].detail).toContain(b);
    expect(writes()).toEqual([['PUT', '/v1/projects/p/folder', { folder: realpathSync(b), expectedRevision: 1 }]]);
    expect(clear).toHaveBeenCalledWith(a);
    workspace.folderChanged('key', 'p', 2); // 晚到的同版本广播不撤销刚确认的授权
    await expect(workspace.resolve(ref())).resolves.toBe(b);
    await expect(invoke('workspace:save', old, 'file.txt', '错误', version)).rejects.toThrow(/绑定/);
    await invoke('api:openFolder', expected());
    expect(mocks.open).toHaveBeenCalledWith(b);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    const restarted = create();
    restarted.replace('key', [project]);
    await expect(restarted.resolve(ref())).resolves.toBe(b);

    const bound = { ...project }, bRef = ref();
    await expect(change(null)).resolves.toMatchObject({ localFolder: null, folderRevision: 3 });
    expect(writes()[1]).toEqual(['DELETE', '/v1/projects/p/folder', { expectedRevision: 2 }]);
    await expect(invoke('api:openFolder', expected())).rejects.toThrow(/尚未绑定/);
    const cleared = create();
    cleared.replace('key', [bound]);
    await expect(cleared.resolve(bRef)).rejects.toThrow(/确认/);
    await expect(change(a)).resolves.toMatchObject({ localFolder: a, folderRevision: 4 });
    await expect(workspace.resolve(ref())).resolves.toBe(a);
    await expect(invoke('workspace:save', old, 'file.txt', '过期版本', version)).rejects.toThrow(/绑定/);
    for (const folder of [a, b]) expect(readFileSync(join(folder, 'file.txt'), 'utf8')).toBe('原始内容');
    expect(invalidate).toHaveBeenCalledTimes(3);
    expect(await invoke('api:computerName')).toBe(hostname());
  });

  it('waits for the confirmed grant if the first binding is visible before its PUT reply', async () => {
    const { workspace, project, ref, change, writes } = await setup(false);
    const changed = workspace.folderChanged.bind(workspace);
    let inspection: Promise<unknown> | undefined;
    vi.spyOn(workspace, 'folderChanged').mockImplementation((keyId, projectId, revision) => {
      changed(keyId, projectId, revision);
      workspace.replace(keyId, [project]);
      inspection = invoke('workspace:inspect', ref());
    });
    await change(b);
    expect(writes()[0]).toEqual(['PUT', '/v1/projects/p/folder', { folder: b, expectedRevision: 0 }]);
    await expect(inspection).resolves.toMatchObject({ trusted: true });
  });

  it('does not authorize a replacement at the same path while PUT is in flight', async () => {
    const { workspace, change, http, project, ref } = await setup();
    const original = http.getMockImplementation()!;
    http.mockImplementation(async (method, url, body) => {
      const response = await original(method, url, body);
      if (method === 'PUT') {
        renameSync(b, b + '-old');
        mkdirSync(b);
        writeFileSync(join(b, 'file.txt'), 'replacement');
      }
      return response;
    });
    await expect(change(b)).rejects.toThrow(/服务器已更新.*重新确认/);
    expect(project.localFolder).toBe(b);
    expect(workspace.trusted(ref())).toBe(false);
    await expect(invoke('workspace:preview', ref(), 'file.txt')).rejects.toThrow(/确认/);
  });

  it('binds picker grants and persisted trust to the actual directory, even after restart', async () => {
    const { workspace, create, project, ref } = await setup();
    await workspace.pick('key', a);
    const restarted = create();
    restarted.replace('key', [project]);
    renameSync(a, a + '-old');
    mkdirSync(a);
    writeFileSync(join(a, 'file.txt'), 'replacement');
    await expect(workspace.selection('key', a)).rejects.toThrow(/重新选择/);
    await expect(invoke('workspace:preview', ref(), 'file.txt')).rejects.toThrow(/变化/);
    await expect(restarted.resolve(ref())).rejects.toThrow(/变化/);
    expect(workspace.trusted(ref())).toBe(false);
    const fresh = create();
    fresh.replace('key', [project]);
    expect(fresh.trusted(ref())).toBe(false);
    await expect(invoke('workspace:trust', ref())).resolves.toBe(true);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    await expect(invoke('workspace:preview', ref(), 'file.txt')).resolves.toMatchObject({ text: 'replacement' });
  });

  it('asks for local trust again when upgrading from grants that have only a path', async () => {
    const { create, project, ref } = await setup();
    writeFileSync(join(home, 'workspace-roots.json'), JSON.stringify([{ ...ref(), canonical: a }]));
    const restarted = create();
    restarted.replace('key', [project]);
    expect(restarted.trusted(ref())).toBe(false);
  });

  it('checks the active grant again immediately before writing a reviewed file', async () => {
    const { workspace, ref } = await setup();
    const { version } = await invoke('workspace:preview', ref(), 'file.txt') as Preview;
    const trusted = workspace.trusted.bind(workspace);
    vi.spyOn(workspace, 'trusted').mockImplementationOnce(r => {
      workspace.folderChanged('key', 'p', 2);
      return trusted(r);
    });
    await expect(invoke('workspace:save', ref(), 'file.txt', '过期编辑', version)).rejects.toThrow(/绑定/);
    expect(readFileSync(join(a, 'file.txt'), 'utf8')).toBe('原始内容');
  });

  it('keeps existing authorization on cancel, unavailable directories and a refusal by the gateway', async () => {
    const { change, http, project, workspace, ref, writes } = await setup();
    for (const bad of ['', 'relative', parse(a).root, '\\\\server\\share', join(home, 'missing'), join(a, 'file.txt')]) {
      await expect(change(bad)).rejects.toThrow();
    }
    mocks.denied = b;
    await expect(change(b)).rejects.toThrow(/权限/);
    mocks.denied = '';
    expect(mocks.confirm).not.toHaveBeenCalled();
    mocks.confirm.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 1 });
    await expect(change(b)).resolves.toBeNull();
    await expect(change(null)).resolves.toBeNull();
    expect(writes()).toEqual([]);
    http.mockResolvedValueOnce({ projects: [project] }).mockResolvedValueOnce({ projects: [project] })
      .mockRejectedValueOnce(new Error('请先取消定时消息'));
    await expect(change(b)).rejects.toThrow(/定时消息/);
    await expect(workspace.resolve(ref())).resolves.toBe(a);
  });

  it('checks the main frame, gateway and old path before opening and never trusts server-supplied paths silently', async () => {
    const { workspace, expected, ref, ticket, project } = await setup();
    const handler = mocks.handlers.get('api:changeFolder')!;
    expect(() => handler({ sender: webContents, senderFrame: {} }, expected(), b)).toThrow(/来源/);
    expect(mocks.handlers.has('api:setFolder')).toBe(false);
    await expect(invoke('api:openFolder', { ...expected(), localFolder: b })).rejects.toThrow(/刷新/);
    const old = expected();
    ticket.origin = 'https://127.0.0.2';
    await expect(invoke('api:openFolder', old)).rejects.toThrow(/切换/);
    workspace.reset();
    workspace.replace('key', [project]);
    expect(workspace.trusted(ref())).toBe(false);
    mocks.confirm.mockResolvedValueOnce({ response: 1 });
    await invoke('api:openFolder', expected());
    expect(mocks.open).not.toHaveBeenCalled();
    await invoke('api:openFolder', expected());
    expect(mocks.open).toHaveBeenCalledWith(a);
    expect(workspace.trusted(ref())).toBe(false);
  });

  it.each(['key', 'origin', 'role', 'outbox', 'offline', 'revision', 'folder', 'projectPath', 'reset', 'unsupported', 'link'])(
    'rejects a change when %s changes during confirmation', async reason => {
      const { ticket, state, project, workspace, change, writes } = await setup();
      const link = join(home, 'link');
      symlinkSync(b, link, 'junction');
      mocks.confirm.mockImplementationOnce(async () => {
        if (reason === 'key') ticket.id = 'other';
        if (reason === 'origin') ticket.origin = 'https://127.0.0.2';
        if (reason === 'role') state.policy.host = false;
        if (reason === 'offline') state.status = 'reconnecting';
        if (reason === 'outbox') state.outbox = 1;
        if (reason === 'revision') project.folderRevision = 2;
        if (reason === 'folder') project.localFolder = b;
        if (reason === 'projectPath') project.path = '/work/other';
        if (reason === 'reset') workspace.reset();
        if (reason === 'unsupported') delete project.folderRevision;
        if (reason === 'link') { unlinkSync(link); symlinkSync(a, link, 'junction'); }
        return { response: 0 };
      });
      await expect(change(link)).rejects.toThrow();
      expect(writes()).toEqual([]);
    },
  );

  it('never lets a terminal, save or concurrent folder change pass the other operation', async () => {
    const { workspace, change, ref, writes } = await setup();
    const active = vi.spyOn(LocalTerminals.prototype, 'count').mockReturnValueOnce(1);
    await expect(change(b)).rejects.toThrow(/终端/);
    expect(active).toHaveBeenCalledWith('key', 'p');
    const { version } = await invoke('workspace:preview', ref(), 'file.txt') as Preview;
    const save = invoke('workspace:save', ref(), 'file.txt', '已保存', version);
    await expect(change(b)).rejects.toThrow(/正在保存/);
    await save;
    expect(readFileSync(join(a, 'file.txt'), 'utf8')).toBe('已保存');
    mocks.confirm.mockImplementationOnce(async () => {
      await expect(change(null)).rejects.toThrow(/正在修改/);
      await expect(invoke('workspace:save', ref(), 'file.txt', '错误', version)).rejects.toThrow(/正在修改/);
      await expect(invoke('workspace:start', ref(), 'cmd', 50, 30)).rejects.toThrow(/正在修改/);
      return { response: 1 };
    });
    await expect(change(b)).resolves.toBeNull();
    expect(writes()).toEqual([]);
    expect(workspace.trusted(ref())).toBe(true);
  });
});

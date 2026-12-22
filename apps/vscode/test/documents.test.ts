import type * as vscode from 'vscode';
import { expect, it, vi } from 'vitest';
import type { GatewayClient } from '../../client/src/main/gateway';
import { RemoteDocuments } from '../src/documents';
import { Entry, ownerOf } from '../src/projects';

const mock = vi.hoisted(() => ({ opened: [] as vscode.Uri[], changed: [] as vscode.Uri[], diff: vi.fn() }));
vi.mock('vscode', () => ({
  TreeItem: class {}, ThemeIcon: class {}, TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
  EventEmitter: class { event = () => {}; fire(uri: vscode.Uri) { mock.changed.push(uri); } dispose() {} },
  Uri: {
    from: ({ scheme, path }: { scheme: string; path: string }) => ({ scheme, path, toString: () => scheme + ':' + path }),
    parse: (url: string) => ({ toString: () => url }),
  },
  workspace: {
    onDidCloseTextDocument: () => ({ dispose() {} }),
    openTextDocument: async (uri: vscode.Uri) => { mock.opened.push(uri); return { uri }; },
  },
  window: {
    showTextDocument: vi.fn(), showOpenDialog: async () => [{ scheme: 'file', path: 'S:/private/current.tex' }],
  },
  commands: { executeCommand: mock.diff },
}));

it('文件只由当前 Key 经随机文档地址读取，撤权后清空并丢弃在途响应', async () => {
  const http = vi.fn().mockResolvedValue({ type: 'file', content: 'original' });
  const client = { http, ticket: { secret: 'test-secret' } } as unknown as GatewayClient;
  const entry = new Entry('file', client, { projectId: 'p1', name: 'test', sessions: [], offset: 0, hasMore: false },
    'chapter.tex', 'draft/chapter.tex');
  expect(ownerOf(entry)).toBe(client);
  expect(entry).not.toHaveProperty('owner');
  const docs = new RemoteDocuments((item) => ownerOf(item) === client);
  const token = { isCancellationRequested: false } as vscode.CancellationToken;
  try {
    await docs.open(entry, true);
    const uri = mock.opened[0]!;
    expect(uri.toString()).not.toMatch(/test-secret|private|draft/);
    expect(mock.diff).toHaveBeenCalledWith('vscode.diff', uri, expect.objectContaining({ scheme: 'file' }), expect.any(String));
    expect(await docs.provideTextDocumentContent(uri, token)).toBe('original');
    expect(http).toHaveBeenCalledWith('GET', '/v1/projects/p1/files?path=draft%2Fchapter.tex');
    await docs.showDiff('--- before');
    const patch = mock.opened[1]!;
    expect(await docs.provideTextDocumentContent(patch, token)).toBe('--- before');
    const pending = docs.provideTextDocumentContent(uri, token);
    docs.clear();
    expect(mock.changed.map(String)).toContain(String(uri));
    expect(await pending).toBe('');
    expect(await docs.provideTextDocumentContent(patch, token)).toContain('断开');
    expect(await docs.provideTextDocumentContent(uri, token)).toContain('断开');
    expect(http).toHaveBeenCalledTimes(2);
  } finally { docs.dispose(); }
});

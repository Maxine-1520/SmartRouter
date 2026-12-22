import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import type { GatewayClient } from '../../client/src/main/gateway';
import { ChatPanel } from '../src/panel';

const web = vi.hoisted(() => ({
  sent: [] as any[], html: '', cspSource: 'https://test.invalid', asWebviewUri: (uri: string) => uri,
  receive: (_m: any) => {},
  onDidReceiveMessage(fn: (m: any) => void) { this.receive = fn; return { dispose() {} }; },
  postMessage(m: any) { this.sent.push(m); },
}));
vi.mock('vscode', () => ({
  Uri: { joinPath: (_base: string, name: string) => name },
  ViewColumn: { Beside: 2 },
  window: {
    createWebviewPanel: () => ({
      webview: web, reveal() {}, dispose() {},
      onDidDispose: () => ({ dispose() {} }), onDidChangeViewState: () => ({ dispose() {} }),
    }),
    showWarningMessage: () => Promise.resolve('confirm'),
  },
}));

it('webview never receives secrets or arbitrary HTTP access, sends selected settings and restores a failed draft', async () => {
  const client = Object.assign(new EventEmitter(), {
    ticket: { secret: 'private-token' }, state: () => ({ status: 'connected' }),
    watch: vi.fn(), unwatch: vi.fn(), send: vi.fn(() => 'mid1'), interject: vi.fn(() => 'mid2'),
    http: vi.fn(async (_method, route: string) => route.includes('/models') ? { models: { OPTIONS: [
      { value: 'model-a', label: 'A', effort: { values: [{ value: 'high' }] } },
    ] } } : { messages: [], hasMore: false }),
  });
  const changes = vi.fn(async (_diff: string) => {});
  const panel = new ChatPanel('extension' as unknown as vscode.Uri, client as unknown as GatewayClient,
    'cx-example', '项目', '测试', vi.fn(), vi.fn(), vi.fn(), vi.fn(), changes);
  try {
    web.receive({ kind: 'ready' });
    await vi.waitFor(() => expect(web.sent.some((x) => x.kind === 'chat')).toBe(true));
    expect(web.html).toContain("connect-src 'none'");
    expect(web.html).not.toContain('private-token');
    client.emit('frame', { kind: 'cf_codex_diff', sessionId: 'cx-example', diff: 'private-diff' });
    web.receive({ kind: 'changes' });
    expect(changes).toHaveBeenCalledWith('private-diff');
    client.emit('frame', { kind: 'cf_policy', policy: { files: false } });
    web.receive({ kind: 'changes' });
    expect(changes).toHaveBeenCalledTimes(1);
    panel.insert('选区 · 代码');
    expect(web.sent).toContainEqual({ kind: 'insert', text: '选区 · 代码' });
    web.receive({ kind: 'send', text: '/status' });
    expect(web.sent).toContainEqual({ kind: 'sent', original: '/status' });
    expect(client.send).not.toHaveBeenCalled();
    web.receive({ kind: 'http', url: '/v1/other' });
    expect(client.http).toHaveBeenCalledTimes(2);
    web.receive({ kind: 'send', text: '复核', model: 'model-a', effort: 'high', permissionMode: 'bypassPermissions', session: 'other' });
    expect(client.send).toHaveBeenCalledWith('cx-example', '复核', { model: 'model-a', effort: 'high', permissionMode: 'acceptEdits' });
    client.emit('frame', { kind: 'protocol_error', sessionId: 'cx-example', error: '发送失败', clientMessageId: 'mid1' });
    expect(web.sent).toContainEqual({ kind: 'insert', text: '复核' });
    client.emit('frame', { kind: 'cf_dispatched', sessionId: 'cx-example' });
    web.receive({ kind: 'send', text: '状态过期', steer: false });
    expect(client.send).toHaveBeenCalledTimes(1);
    web.receive({ kind: 'send', text: '补充', steer: true });
    expect(client.interject).toHaveBeenCalledWith('cx-example', '补充');
    client.emit('frame', { kind: 'stream_delta', sessionId: 'unrelated', content: 'private-data' });
    expect(JSON.stringify(web.sent)).not.toMatch(/private-token|private-data|private-diff/);
  } finally { panel.dispose(); }
  expect(client.unwatch).toHaveBeenCalledWith('cx-example');
  expect(client.listenerCount('frame')).toBe(0);
});

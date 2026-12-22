import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { ownerOf, type Entry } from './projects';
import { type Inspection, pathFor } from './common';

/** 文档 URI 只包含本次会话生成的随机标识与文件名，外部构造的 URI 无法触发网络请求。 */
export class RemoteDocuments implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = 'smartrouter';
  private readonly entries = new Map<string, Entry>();
  private readonly patches = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private readonly cleanup = vscode.workspace.onDidCloseTextDocument((doc) => {
    this.entries.delete(doc.uri.toString());
    this.patches.delete(doc.uri.toString());
  });

  constructor(private readonly allowed: (entry: Entry) => boolean) {}

  async provideTextDocumentContent(uri: vscode.Uri, token: vscode.CancellationToken) {
    const patch = this.patches.get(uri.toString());
    if (patch !== undefined) return patch;
    const entry = this.entries.get(uri.toString());
    if (!entry || !this.allowed(entry)) return '此文件已断开。请通过 SmartRouter 侧栏重新打开。';
    try {
      const result = await ownerOf(entry).http<Inspection>('GET', pathFor(entry.project.projectId, entry.value));
      if (!this.allowed(entry) || token.isCancellationRequested || entry !== this.entries.get(uri.toString())) return '';
      if (result.type !== 'file') return '文件已变更，请刷新目录。';
      return result.content;
    } catch { throw new Error('无法获取文件。请检查 Key 权限、目录归属与文件大小（仅限 256 KiB 内 UTF-8 文本）。'); }
  }

  async open(entry: Entry, compare: boolean) {
    if (entry.kind !== 'file' || !this.allowed(entry)) return;
    const local = compare ? (await vscode.window.showOpenDialog({
      title: '选择要与 VPS 版本对照的本机文件（不上传）', canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
    }))?.[0] : undefined;
    if (compare && (!local || local.scheme !== 'file')) return;
    if (!this.allowed(entry)) return;
    const uri = vscode.Uri.from({ scheme: RemoteDocuments.scheme, path: '/' + randomUUID() + '/' + entry.value.split('/').pop() });
    this.entries.set(uri.toString(), entry);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      if (!this.allowed(entry)) return;
      if (local) await vscode.commands.executeCommand('vscode.diff', uri, local, 'VPS ↔ 本机 · ' + entry.value);
      else await vscode.window.showTextDocument(document, { preview: true });
    } catch (err) {
      this.entries.delete(uri.toString());
      throw err;
    }
  }

  async showDiff(diff: string) {
    const uri = vscode.Uri.from({ scheme: RemoteDocuments.scheme, path: '/' + randomUUID() + '/Codex.diff' });
    this.patches.set(uri.toString(), diff);
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      if (this.patches.has(uri.toString())) await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
      this.patches.delete(uri.toString());
      throw err;
    }
  }

  refresh() { for (const uri of this.entries.keys()) this.changed.fire(vscode.Uri.parse(uri)); }
  clear() {
    const old = [...this.entries.keys(), ...this.patches.keys()];
    this.patches.clear();
    this.entries.clear();
    for (const uri of old) this.changed.fire(vscode.Uri.parse(uri));
  }
  dispose() { this.clear(); this.cleanup.dispose(); this.changed.dispose(); }
}

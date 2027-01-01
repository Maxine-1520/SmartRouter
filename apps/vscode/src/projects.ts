import * as vscode from 'vscode';
import type { GatewayClient } from '../../client/src/main/gateway';
import type { Project, ProjectPins, SessionSummary } from '../../client/src/shared/types';
import { id, pathFor, projectView, safeLabel, type Inspection, type PublicProject } from './common';

export type Kind = 'project' | 'chat' | 'file' | 'directory' | 'more' | 'info';
// 树节点会作为命令参数传递，凭证和网络对象不应成为可读取的节点属性。
const connections = new WeakMap<Entry, GatewayClient>();
export function ownerOf(entry: Entry) {
  const client = connections.get(entry);
  if (!client) throw new Error('请刷新项目。');
  return client;
}

export class Entry extends vscode.TreeItem {
  constructor(readonly kind: Kind, owner: GatewayClient, readonly project: PublicProject,
    name: string, readonly value = '', readonly parentNode?: Entry) {
    super(safeLabel(name), kind === 'project' || kind === 'directory' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    connections.set(this, owner);
    this.contextValue = kind;
    this.iconPath = new vscode.ThemeIcon({
      project: 'repo', chat: 'comment-discussion', file: 'file-text', directory: 'folder', more: 'history', info: 'info',
    }[kind]);
    if (kind === 'project') {
      this.id = project.projectId;
      this.showPin();
    }
    const action = kind === 'chat' ? 'chat' : kind === 'file' ? 'inspect' : kind === 'more' ? 'more' : undefined;
    if (action) this.command = { command: 'smartrouter.' + action, arguments: [this], title: String(this.label) };
    if (kind === 'chat') this.description = value.startsWith('cx-') ? '原生 · VPS' : 'Codex · CloudCLI';
  }

  showPin() {
    const pinned = this.project.pinned;
    this.contextValue = pinned == null ? 'project' : pinned ? 'projectPinned' : 'projectNormal';
    this.iconPath = new vscode.ThemeIcon(pinned ? 'pin' : 'repo');
  }
}

export class Projects implements vscode.TreeDataProvider<Entry>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Entry | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private cache?: Entry[];
  private version = 0;

  constructor(private readonly current: () => GatewayClient | undefined, private readonly files: () => boolean) {}

  refresh() { this.version++; this.cache = undefined; this.changed.fire(undefined); }
  dispose() { this.changed.dispose(); }
  getTreeItem(node: Entry) { return node; }

  async roots() {
    const client = this.current();
    if (!client) return [];
    if (!this.cache) {
      const version = this.version;
      const data = await client.http<{ projects: Project[] }>('GET', '/v1/projects');
      if (client !== this.current() || version !== this.version) return [];
      this.cache = data.projects.map((raw) => new Entry('project', client, projectView(raw), raw.displayName));
    }
    return this.cache;
  }

  updatePins(pins: ProjectPins) {
    if (!this.cache?.length) return this.refresh();
    if (pins.pinRevision <= (this.cache[0]?.project.pinRevision ?? -1)) return;
    const order = new Map(pins.pinnedProjectIds.map((id,i) => [id,i]));
    const normal = new Map(pins.orderedProjectIds?.map((id,i) => [id,-i]));
    const rank = (node: Entry) => order.get(node.project.projectId) ?? order.size;
    for (const node of this.cache) {
      node.project.projectOrder = normal.get(node.project.projectId) ?? node.project.projectOrder;
      node.project.pinned = order.has(node.project.projectId);
      node.project.pinRevision = pins.pinRevision;
      node.showPin();
    }
    this.cache.sort((a,b) => rank(a) - rank(b) || (b.project.projectOrder ?? 0) - (a.project.projectOrder ?? 0));
    this.changed.fire(undefined);
  }

  async more(node: Entry) {
    const owner = ownerOf(node);
    const { project } = node;
    const offset = project.offset;
    const data = await owner.http<{ sessions?: SessionSummary[]; hasMore?: boolean }>('GET',
      '/v1/projects/' + id(project.projectId) + '/sessions?limit=50&offset=' + offset);
    if (this.current() !== owner || offset !== project.offset) return;
    const sessions = data.sessions ?? [];
    for (const s of sessions) {
      if (s.provider === 'codex' && !project.sessions.some((v) => v.id === id(s.id))) project.sessions.push(s);
    }
    project.offset += sessions.length;
    project.hasMore = !!data.hasMore && sessions.length > 0;
    this.changed.fire(node.parentNode);
  }

  async getChildren(node?: Entry): Promise<Entry[]> {
    if (!node) return this.roots();
    const owner = ownerOf(node);
    if (owner !== this.current()) return [];
    const { project } = node;
    if (node.kind === 'project') {
      const entries: Entry[] = [];
      if (this.files()) entries.push(new Entry('directory', owner, project, 'VPS 文件 · 只读', '', node));
      for (const s of project.sessions) entries.push(new Entry('chat', owner, project, s.title || s.summary || '新对话', id(s.id), node));
      if (project.hasMore) entries.push(new Entry('more', owner, project, '加载更早的对话', '', node));
      if (!project.sessions.length && !project.hasMore) entries.push(new Entry('info', owner, project, '点项目右侧 + 新建 Codex 对话'));
      return entries;
    }
    if (node.kind !== 'directory' || !this.files()) return [];
    try {
      const data = await owner.http<Inspection>('GET', pathFor(project.projectId, node.value));
      if (this.current() !== owner || !this.files() || data.type !== 'directory') return [];
      const result = data.entries.filter((entry) => !/[\\/]/.test(entry.name)).map((entry) =>
        new Entry(entry.directory ? 'directory' : 'file', owner, project, entry.name, [node.value, entry.name].filter(Boolean).join('/'), node));
      if (data.truncated) result.push(new Entry('info', owner, project, '目录已截断，请在项目中整理文件'));
      if (!result.length) result.push(new Entry('info', owner, project, '此目录暂无可显示文件'));
      return result;
    } catch {
      return [new Entry('info', owner, project, '目录不可用，请检查授权或项目归属')];
    }
  }
}

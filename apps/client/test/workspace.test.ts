import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayClient } from '../src/main/gateway';
import { WorkspaceRoots, findFiles, listFiles, previewFile, saveFile, validateRelative, workspaceFile } from '../src/main/workspaceFiles';
import { GitActions, repository, review } from '../src/main/workspaceGit';
import { CodexSessions } from '../src/main/workspaceSessions';

let fixture: string;
let root: string;
const tracked = '中文 文件 [a].txt';
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trimEnd();
const write = (file: string, text: string | Buffer) => writeFileSync(join(root, file), text);
const read = (file: string) => readFileSync(join(root, file), 'utf8');
function initialize(unborn = false) {
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Workspace Test');
  git('config', 'user.email', 'workspace@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'core.autocrlf', 'false');
  if (unborn) return;
  write(tracked, 'original\n');
  write('plain', 'xyz\n');
  git('add', '--', '.');
  git('commit', '-qm', 'test baseline');
}

beforeEach(() => {
  fixture = mkdtempSync(join(process.cwd(), '.cf-workspace-'));
  root = join(fixture, '测试 repo');
  mkdirSync(root);
});
afterEach(() => rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('desktop folder grants and file browsing', () => {
  it('requires local authorization scoped to key, project and selected path, including after restart', async () => {
    let key = 'k';
    const roots = new WorkspaceRoots(fixture, () => key);
    const ref = { keyId: key, projectId: 'p', folder: root };
    const project = { projectId: 'p', path: '/vps', displayName: 'test', localFolder: root };
    roots.replace(key, [project]);
    await expect(roots.resolve(ref)).rejects.toThrow(/确认/);
    await expect(roots.selection(key, root)).rejects.toThrow(/重新选择/);
    await roots.pick(key, root);
    const selected = await roots.selection(key, root);
    expect(() => roots.bind(key, { ...project, localFolder: fixture }, selected)).toThrow(/绑定/);
    expect(() => roots.bind(key, { ...project, serverOnly: true }, selected)).toThrow(/绑定/);
    expect(() => roots.bind(key, { ...project, standalone: true }, selected)).toThrow(/绑定/);
    roots.bind(key, project, selected);
    expect(await roots.resolve(ref)).toBe(root);
    const second = new WorkspaceRoots(fixture, () => key);
    second.replace(key, [project]);
    expect(await second.resolve(ref)).toBe(root);
    key = 'k2';
    await expect(roots.resolve(ref)).rejects.toThrow();
    roots.replace(key, [project]);
    await expect(roots.resolve({ ...ref, keyId: key })).rejects.toThrow(/确认/);
    roots.replace(key, [{ ...project, serverOnly: true }]);
    await expect(roots.approve({ ...ref, keyId: key })).rejects.toThrow();
  });

  it('rejects traversal, hidden Git metadata, devices, absolute paths and junctions', async () => {
    for (const name of ['..', './file', 'x/../y', '../target', '../.git/config', '.GIT/HEAD', '/etc/hosts', 'C:/user', 'user:stream', '\\\\share', 'nul.txt', 'COM3', 'folder./file']) {
      expect(() => validateRelative(name)).toThrow();
    }
    const other = join(fixture, 'elsewhere');
    mkdirSync(other);
    writeFileSync(join(other, 'outside'), 'outside');
    symlinkSync(other, join(root, 'link'), 'junction');
    await expect(workspaceFile(root, 'link/outside')).rejects.toThrow(/链接|联接/);
    expect((await listFiles(root, '')).entries).toEqual([]);
    const roots = new WorkspaceRoots(fixture, () => 'k');
    const ref = { keyId: 'k', projectId: 'p', folder: join(root, 'link') };
    roots.replace('k', [{ projectId: 'p', path: '/', displayName: 'link', localFolder: ref.folder }]);
    await roots.approve(ref);
    unlinkSync(ref.folder);
    symlinkSync(fixture, ref.folder, 'junction');
    await expect(roots.resolve(ref)).rejects.toThrow(/指向/);
  });

  it('saves only a reviewed UTF-8 file, preserves BOM and CRLF and rejects stale writes', async () => {
    write('source', '\ufeffhello\r\nworld!\r\n');
    const original = await previewFile(root, 'source');
    expect(original).toMatchObject({ text: 'hello\r\nworld!\r\n', bom: true, eol: 'CRLF' });
    const updated = await saveFile(root, 'source', '你\n好\n', original.version!);
    expect(read('source')).toBe('\ufeff你\r\n好\r\n');
    expect(updated.version).not.toBe(original.version);
    await expect(saveFile(root, 'source', 'outdated', original.version!)).rejects.toThrow(/修改/);
    await saveFile(root, 'source', '', updated.version!);
    expect(read('source')).toBe('\ufeff');
    write('plain', 'editable');
    const { version } = await previewFile(root, 'plain');
    write('plain', 'external');
    await expect(saveFile(root, 'plain', 'my changes', version!)).rejects.toThrow(/修改/);
    expect(read('plain')).toBe('external');
    unlinkSync(join(root, 'plain'));
    await expect(saveFile(root, 'plain', 'my changes', version!)).rejects.toThrow();
    expect(existsSync(join(root, 'plain'))).toBe(false);
  });

  it('refuses edits to links, binary, mixed line endings, unsupported text and oversize files', async () => {
    write('plain', 'foo');
    const { version } = await previewFile(root, 'plain');
    write('broken', Buffer.from([128, 0, 255]));
    write('mixed', 'hello\r\nworld\n');
    expect((await previewFile(root, 'mixed')).version).toBeUndefined();
    for (const path of ['broken', 'mixed', '../other', '.git/config']) {
      await expect(saveFile(root, path, 'truncated', version!)).rejects.toThrow();
    }
    for (const text of ['\0', '\ud800', '好'.repeat(400000)]) {
      await expect(saveFile(root, 'plain', text, version!)).rejects.toThrow();
    }
    linkSync(join(root, 'plain'), join(fixture, 'also-plain'));
    await expect(saveFile(root, 'plain', 'replaced', version!)).rejects.toThrow(/链接/);
    expect(read('plain')).toBe('foo');
  });

  it('limits preview bytes and filters dependency trees for quick open', async () => {
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'node_modules'));
    write('node_modules/dep', 'ignore');
    write('src/test.ts', '你好');
    write('image', Buffer.from([128, 0, 20]));
    expect((await findFiles(root)).paths.sort()).toEqual(['image', 'src/test.ts']);
    expect(await previewFile(root, 'image')).toMatchObject({ binary: true });
    expect(await previewFile(root, 'src/test.ts')).toMatchObject({ text: '你好', bytes: 6 });
    expect(await previewFile(root, 'src/test.ts', 5)).toMatchObject({ tooLarge: true });
  });
});

describe('Git against a disposable repository', () => {
  it('reviews staged, unstaged, untracked, binary and deleted files with literal pathspecs', async () => {
    initialize();
    write(tracked, 'staged\n');
    git('--literal-pathspecs', 'add', '--', tracked);
    write(tracked, 'staged\nworking\n');
    write('-新 文件', '1\n2');
    write('image', Buffer.from([0, 254]));
    unlinkSync(join(root, 'plain'));
    const state = await repository(root);
    expect(state.branch).toBe('main');
    expect(state.head).toMatch(/^[0-9a-f]{40,64}$/);
    expect(state.branches).toEqual(['main']);
    expect(state.files.find((file) => file.path === tracked)).toMatchObject({
      staged: { added: 1, removed: 1 }, working: { added: 1, removed: 0 },
    });
    expect(state.files.find((file) => file.path === 'plain')?.working).toEqual({ added: 0, removed: 1 });
    expect(state.files.find((file) => file.path === '-新 文件')?.working?.added).toBe(2);
    expect((await review(root, tracked, 'staged')).patch).toContain('-original');
    expect((await review(root, tracked, 'working')).patch).toContain('+working');
    expect((await review(root, '-新 文件', 'working')).patch).toContain('+2');
    expect((await review(root, 'image', 'working')).binary).toBe(true);
    await expect(review(root, '../private', 'working')).rejects.toThrow();
    mkdirSync(join(root, 'inner'));
    await expect(repository(join(root, 'inner'))).rejects.toThrow(/仓库根目录/);
  }, 120_000);

  it('restores only a reviewed tracked change, keeps staged edits and refuses to overwrite a later edit', async () => {
    initialize();
    const actions = new GitActions();
    write(tracked, 'staged\n');
    await actions.apply(root, { kind: 'stage', paths: [tracked] });
    write(tracked, 'one\r\n');
    const patch = await review(root, tracked, 'working');
    write(tracked, 'two\r\n');
    await expect(actions.apply(root, { kind: 'discard', path: tracked, version: patch.version })).rejects.toThrow(/变化/);
    expect(read(tracked)).toBe('two\r\n');
    const discard = async () => actions.apply(root, { kind: 'discard', path: tracked, version: (await review(root, tracked, 'working')).version });
    const result = await discard();
    expect(read(tracked)).toBe('staged\n');
    await actions.apply(root, { kind: 'undoDiscard', token: result.undo! });
    expect(read(tracked)).toBe('two\r\n');
    const again = await discard();
    write(tracked, 'manual edit\n');
    await expect(actions.apply(root, { kind: 'undoDiscard', token: again.undo! })).rejects.toThrow(/未覆盖/);
    expect(read(tracked)).toBe('manual edit\n');
    write('untracked', 'my work');
    const newFile = await review(root, 'untracked', 'working');
    await expect(actions.apply(root, { kind: 'discard', path: 'untracked', version: newFile.version })).rejects.toThrow();
    expect(read('untracked')).toBe('my work');
    expect(git('show', ':' + tracked)).toBe('staged');
    unlinkSync(join(root, 'plain'));
    const removed = await actions.apply(root, { kind: 'discard', path: 'plain', version: (await review(root, 'plain', 'working')).version });
    expect(read('plain')).toBe('xyz\n');
    await actions.apply(root, { kind: 'undoDiscard', token: removed.undo! });
    expect(existsSync(join(root, 'plain'))).toBe(false);
  }, 120_000);

  it('checks the exact staged revision before commit and preserves untracked and unstaged work', async () => {
    initialize(true);
    const actions = new GitActions();
    write('docs', 'version one');
    await actions.apply(root, { kind: 'stage', paths: ['docs'] });
    const first = await repository(root);
    expect(first.head).toBe('');
    await actions.apply(root, { kind: 'unstage', paths: ['docs'] });
    expect(read('docs')).toBe('version one');
    write('docs', 'version two');
    await actions.apply(root, { kind: 'stage', paths: ['docs'] });
    await expect(actions.apply(root, { kind: 'commit', message: 'initial', stageVersion: first.stageVersion })).rejects.toThrow(/暂存区/);
    const { stageVersion } = await repository(root);
    write('docs', 'version three');
    write('other', 'user');
    await actions.apply(root, { kind: 'commit', message: 'initial', stageVersion });
    expect(git('show', 'HEAD:docs')).toBe('version two');
    expect(read('docs')).toBe('version three');
    expect(read('other')).toBe('user');
    expect(git('ls-files')).toBe('docs');
  }, 120_000);

  it('creates and switches branches, rejecting dirty switches and nested worktrees', async () => {
    initialize();
    const actions = new GitActions();
    const { head } = await repository(root);
    await expect(actions.apply(root, { kind: 'createBranch', branch: '-f', head })).rejects.toThrow();
    await actions.apply(root, { kind: 'createBranch', branch: 'feature/demo', head });
    expect(git('branch', '--show-current')).toBe('feature/demo');
    write('local', 'dirty');
    await expect(actions.apply(root, { kind: 'switch', branch: 'main', head })).rejects.toThrow(/当前修改/);
    unlinkSync(join(root, 'local'));
    await actions.apply(root, { kind: 'switch', branch: 'main', head });
    expect(git('branch', '--show-current')).toBe('main');
    mkdirSync(join(root, 'nested'));
    const action = { kind: 'worktree', branch: 'independent', head } as const;
    await expect(actions.apply(root, action, join(root, 'nested'))).rejects.toThrow(/空文件夹/);
    const target = join(fixture, 'new worktree');
    mkdirSync(target);
    expect((await actions.apply(root, action, target)).folder).toBe(target);
    expect((await repository(target)).branch).toBe('independent');
    expect(git('branch', '--show-current')).toBe('main');
  }, 120_000);
});

describe('Codex-only session gateway', () => {
  it('skips legacy pages without corrupting offsets and caches the provider check per connection', async () => {
    const http = vi.fn(async (_method: string, path: string) => {
      if (path.endsWith('offset=0')) return { sessions: [{ id: 'old' }], hasMore: true };
      if (path.endsWith('offset=1')) return { sessions: [{ id: 'a', provider: 'codex' }, { id: 'other', provider: 'another' }], hasMore: false };
      return { provider: 'codex' };
    });
    const index = new CodexSessions({ http: http as GatewayClient['http'], watch: vi.fn(), unwatch: vi.fn() });
    expect(await index.page('project')).toEqual({ sessions: [{ id: 'a', provider: 'codex' }], hasMore: false, nextOffset: 3 });
    const filtered = await index.filter(['old', 'a', 'other', 'remote', 'remote'].map((sessionId) => ({ sessionId })));
    expect(filtered.map((x) => x.sessionId)).toEqual(['a', 'remote', 'remote']);
    expect(http).toHaveBeenCalledTimes(3);
    await expect(index.require('old')).rejects.toThrow(/仅支持/);
    await expect(index.require('../project')).rejects.toThrow();
  });

  it('creates Codex sessions with a short, Unicode-safe initial title', async () => {
    const http = vi.fn(async () => ({ sessionId: 'next', provider: 'codex' }));
    const index = new CodexSessions({ http: http as GatewayClient['http'], watch: vi.fn(), unwatch: vi.fn() });
    await index.create('project', '🐙'.repeat(55));
    expect(http).toHaveBeenCalledWith('POST', '/v1/sessions', { projectId: 'project', provider: 'codex', initialMessage: '🐙'.repeat(45) });
    expect(index.known('next')).toBe(true);
  });
});

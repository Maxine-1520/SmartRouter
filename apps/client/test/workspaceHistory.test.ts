import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compare, history, historicalPatch } from '../src/main/workspaceHistory';
import { destination, publish, remotes } from '../src/main/workspacePublish';

let root: string;
let first: string;
const git = (...args: string[]) => execFileSync('git', args, {
  cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const write = (file: string, content: string) => writeFileSync(join(root, file), content);
const ui = () => ({ confirm: vi.fn(async () => true), open: vi.fn(async (_url: string) => {}) });

beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), '.cf-history-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Workspace Test');
  git('config', 'user.email', 'workspace@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'core.autocrlf', 'false');
  // Even an implementation bug must not turn a URL parsing test into a network request.
  git('config', 'protocol.allow', 'never');
  git('config', 'protocol.file.allow', 'always');
  write('.gitignore', '/origin.git/\n');
  write('demo.md', 'Initial\n');
  git('add', '--', '.gitignore', 'demo.md');
  git('commit', '-qm', '初始提交');
  first = git('rev-parse', 'HEAD');
}, 120_000);

afterEach(async () => (await import('node:fs/promises')).rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }));

describe('read-only Git comparisons', () => {
  it('loads commits and compares committed snapshots without including a working copy change', async () => {
    git('switch', '-qc', 'feature/demo');
    write('demo.md', 'Updated\n');
    write('new [1].md', 'One\nTwo\n');
    git('add', '--', '.');
    git('commit', '-qm', 'Second');
    write('demo.md', 'Not committed\n');
    const head = git('rev-parse', 'HEAD');
    const log = await history(root, head, 0);
    expect(log.refs).toContain('refs/heads/main');
    expect(log.commits.map((item) => item.title)).toEqual(['Second', '初始提交']);
    expect(log.commits[0]).toMatchObject({ author: 'Workspace Test', id: head });
    expect((await history(root, head, 1)).commits[0]?.id).toBe(first);
    await expect(history(root, first, 0)).rejects.toThrow(/刷新/);
    const target = { kind: 'branch', ref: 'refs/heads/main' } as const;
    const details = await compare(root, target);
    expect(details).toMatchObject({ from: first, to: head });
    expect(details.files).toMatchObject([
      { path: 'demo.md', tree: 'M', working: { added: 1, removed: 1 } },
      { path: 'new [1].md', tree: 'A', working: { added: 2, removed: 0 } },
    ]);
    const patch = await historicalPatch(root, target, details.version, 'demo.md');
    expect(patch.patch).toContain('+Updated');
    expect(patch.patch).not.toContain('Not committed');
    const initial = { kind: 'commit', id: first } as const;
    const rootDiff = await compare(root, initial);
    expect(rootDiff.from).toBe('');
    expect(rootDiff.files.find((item) => item.path === 'demo.md')?.tree).toBe('A');
    expect((await historicalPatch(root, initial, rootDiff.version, 'demo.md')).patch).toContain('+Initial');
    await expect(compare(root, { kind: 'commit', id: 'HEAD~1' })).rejects.toThrow();
    await expect(compare(root, { kind: 'branch', ref: '--help' })).rejects.toThrow();
    await expect(historicalPatch(root, initial, rootDiff.version, '../secrets')).rejects.toThrow();
    git('commit', '-qam', 'Third');
    await expect(historicalPatch(root, target, details.version, 'demo.md')).rejects.toThrow(/重新对比/);
  }, 180_000);
});

describe('confirmed Git publishing with no external services', () => {
  it('pushes only the selected branch, respects cancellation, detects changed destinations and rejects non-fast-forward updates', async () => {
    mkdirSync(join(root, 'origin.git'));
    git('init', '-q', '--bare', '-b', 'main', 'origin.git');
    git('remote', 'add', 'origin', './origin.git');
    git('tag', 'not-pushed');
    expect(await remotes(root)).toEqual(['origin']);
    const preview = await destination(root, 'origin');
    expect(preview).toMatchObject({ branch: 'main', tracked: false, head: first });
    const decline = ui();
    decline.confirm.mockResolvedValue(false);
    expect(await publish(root, 'push', 'origin', preview.version, decline)).toBeNull();
    expect(git('-C', 'origin.git', 'for-each-ref')).toBe('');
    const changed = ui();
    changed.confirm.mockImplementation(async () => {
      git('remote', 'set-url', 'origin', 'origin.git');
      return true;
    });
    await expect(publish(root, 'push', 'origin', preview.version, changed)).rejects.toThrow(/改变/);
    git('remote', 'set-url', 'origin', './origin.git');
    const interaction = ui();
    expect((await publish(root, 'push', 'origin', preview.version, interaction))?.message).toContain('origin/main');
    expect(interaction.confirm).toHaveBeenCalledTimes(1);
    expect(interaction.open).not.toHaveBeenCalled();
    expect(git('-C', 'origin.git', 'rev-parse', 'main')).toBe(first);
    expect(git('-C', 'origin.git', 'tag')).toBe('');
    const ahead = git('-C', 'origin.git', '-c', 'user.name=Workspace Test', '-c', 'user.email=workspace@example.invalid',
      'commit-tree', 'main^{tree}', '-p', first, '-m', 'Other developer');
    git('-C', 'origin.git', 'update-ref', 'refs/heads/main', ahead);
    write('demo.md', 'Local commit');
    git('commit', '-qam', 'Local');
    const next = await destination(root, 'origin');
    await expect(publish(root, 'push', 'origin', next.version, interaction)).rejects.toThrow();
    expect(git('-C', 'origin.git', 'rev-parse', 'main')).toBe(ahead);
  }, 240_000);

  it('builds an allowlisted GitHub compare URL from local refs only, without submitting a request', async () => {
    git('remote', 'add', 'origin', 'git@github.com:example/project.git');
    git('switch', '-qc', 'feature/hello');
    git('update-ref', 'refs/remotes/origin/main', first);
    expect((await destination(root, 'origin')).githubBase).toBeUndefined();
    git('update-ref', 'refs/remotes/origin/feature/hello', first);
    const target = await destination(root, 'origin');
    expect(target.githubBase).toBe('main');
    const interaction = ui();
    await publish(root, 'pullRequest', 'origin', target.version, interaction);
    expect(interaction.confirm).toHaveBeenCalledTimes(1);
    expect(interaction.open).toHaveBeenCalledWith('https://github.com/example/project/compare/main...feature%2Fhello?expand=1');
    git('remote', 'set-url', 'origin', 'https://github.com.invalid/example/project.git');
    expect((await destination(root, 'origin')).githubBase).toBeUndefined();
    git('remote', 'set-url', 'origin', 'https://user:placeholder@localhost.invalid/example/project.git');
    await expect(destination(root, 'origin')).rejects.toThrow(/不含凭据/);
    await expect(destination(root, '-u')).rejects.toThrow();
    git('remote', 'set-url', 'origin', '../outside.git');
    await expect(destination(root, 'origin')).rejects.toThrow();
  }, 180_000);
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileLayer } from '../src/shared/workspace';
import { GitActions, review } from '../src/main/workspaceGit';
import { prepareHunks, indexPatch } from '../src/main/workspaceHunks';

let root: string;
const name = 'example.ts';
const original = Array.from({ length: 36 }, (_, i) => 'line ' + (i + 1) + '\n').join('');
const first = (text: string) => text.replace('line 2\n', 'line 2\n新增 😀 \n\ttab\n');
const second = (text: string) => text.replace('line 18\n', '');
const third = (text: string) => text.replace('line 35\n', 'final\n');
const modified = third(second(first(original)));
const git = (...args: string[]) => execFileSync('git', args, {
  cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});
const write = (text: string | Buffer, file = name) => writeFileSync(join(root, file), text);
const index = (file = name) => git('cat-file', 'blob', ':' + file);
const working = () => readFileSync(join(root, name), 'utf8');
const current = (layer: FileLayer = 'working') => review(root, name, layer);

beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), '.cf-hunk-'));
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  write(original);
  write('original\n', 'other.txt');
  write(original, '特殊 文件 [1].txt');
  git('add', '--', '.');
  git('-c', 'user.name=Workspace Test', '-c', 'user.email=workspace@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'initial');
}, 90_000);

afterEach(async () => (await import('node:fs/promises')).rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }));

describe('explicit per-hunk staging and unstaging on an isolated index', () => {
  it('applies a deletion after an insertion, then selectively unstages only the first hunk, leaving working bytes untouched', async () => {
    const actions = new GitActions();
    write('other staged\n', 'other.txt');
    git('add', '--', 'other.txt');
    write(modified);
    const initial = await current();
    expect(initial.hunkCount).toBe(3);
    expect(initial).not.toHaveProperty('plan');
    await actions.apply(root, { kind: 'stageHunk', path: name, version: initial.version, hunk: 1 });
    expect(index()).toBe(second(original));
    expect(working()).toBe(modified);
    expect(index('other.txt')).toBe('other staged\n');
    const remaining = await current();
    expect(remaining.hunkCount).toBe(2);
    await actions.apply(root, { kind: 'stageHunk', path: name, version: remaining.version, hunk: 0 });
    expect(index()).toBe(first(second(original)));
    expect(working()).toBe(modified);
    const staged = await current('staged');
    expect(staged.hunkCount).toBe(2);
    await actions.apply(root, { kind: 'unstageHunk', path: name, version: staged.version, hunk: 0 });
    expect(index()).toBe(second(original));
    expect(working()).toBe(modified);
    const last = await current('staged');
    expect(last.hunkCount).toBe(1);
    await actions.apply(root, { kind: 'unstageHunk', path: name, version: last.version, hunk: 0 });
    expect(index()).toBe(original);
    expect(index('other.txt')).toBe('other staged\n');
    expect(working()).toBe(modified);
  }, 240_000);

  it('refuses a changed worktree, changed index, wrong layer, forged numbers and old versions', async () => {
    const actions = new GitActions();
    write(modified);
    const { version } = await current();
    const action = { kind: 'stageHunk', path: name, version, hunk: 0 } as const;
    for (const hunk of [-1, 0.1, 3]) await expect(actions.apply(root, { ...action, hunk })).rejects.toThrow(/无效/);
    write(modified + 'later change\n');
    await expect(actions.apply(root, action)).rejects.toThrow(/变化/);
    expect(index()).toBe(original);
    write(first(original));
    git('add', '--', name);
    write(modified);
    await expect(actions.apply(root, action)).rejects.toThrow(/变化/);
    const work = await current();
    await expect(actions.apply(root, { ...action, kind: 'unstageHunk', version: work.version })).rejects.toThrow(/变化/);
    const staged = await current('staged');
    write(modified + 'new edit\n');
    await expect(actions.apply(root, { ...action, kind: 'unstageHunk', version: staged.version })).rejects.toThrow(/变化/);
    expect(index()).toBe(first(original));
    expect(working()).toBe(modified + 'new edit\n');
  }, 240_000);

  it.each([false, true])('preserves Chinese filenames, spaces and Windows CRLF with autocrlf=%s', async (normalize) => {
    const actions = new GitActions();
    const path = '特殊 文件 [1].txt';
    const crlf = (value: string) => value.replaceAll('\n','\r\n');
    const stored = (value: string) => normalize ? value : crlf(value);
    git('config', 'core.autocrlf', String(normalize));
    write(crlf(original), path);
    git('add', '--', path);
    if (!normalize) {
      git('-c','user.name=Workspace Test','-c','user.email=workspace@example.invalid','-c','commit.gpgSign=false','commit','-qm','native CRLF');
    }
    write(crlf(modified), path);
    const before = readFileSync(join(root,path));
    const patch = await review(root, path, 'working');
    expect(patch.hunkCount).toBe(3);
    await actions.apply(root, {kind:'stageHunk',path,version:patch.version,hunk:1});
    expect(index(path)).toBe(stored(second(original)));
    expect(readFileSync(join(root,path))).toEqual(before);
    const staged = await review(root,path,'staged');
    expect(staged.hunkCount).toBe(1);
    await actions.apply(root, {kind:'unstageHunk',path,version:staged.version,hunk:0});
    expect(index(path)).toBe(stored(original));
    expect(readFileSync(join(root,path))).toEqual(before);
    expect(index()).toBe(original);
  }, 240_000);

  it('falls back to whole files for changed or mixed EOLs, binary, no-EOL, untracked additions and renames', async () => {
    const actions = new GitActions();
    for (const next of [modified.replaceAll('\n', '\r\n'), modified.replace('\n', '\r\n'), Buffer.from([0, 1, 255]), modified.trimEnd()]) {
      write(next);
      const view = await current();
      expect(view.hunkCount).toBeUndefined();
      await expect(actions.apply(root, { kind: 'stageHunk', path: name, version: view.version, hunk: 0 })).rejects.toThrow();
      expect(index()).toBe(original);
    }
    write(modified, '特殊 文件 [1].txt');
    expect((await review(root, '特殊 文件 [1].txt', 'working')).hunkCount).toBe(3);
    write('new\n', 'new.txt');
    expect((await review(root, 'new.txt', 'working')).hunkCount).toBeUndefined();
    write(original);
    git('mv', name, 'renamed.ts');
    expect((await review(root, 'renamed.ts', 'staged')).hunkCount).toBeUndefined();
    expect((await review(root, name, 'staged')).hunkCount).toBeUndefined();
  }, 240_000);

  it('rejects modified diff headers, offsets or content and cannot relocate a patch onto an altered index', async () => {
    write(modified);
    const { patch } = await current();
    const plan = (diff: string) => prepareHunks(name, 'working', diff, Buffer.from(modified), async () => '');
    for (const invalid of [patch.replace('a/example.ts', 'a/other.txt'), patch.replace('@@ -1', '@@ -2'),
      patch.replace('新增', '伪造'), patch.replace('-line 18', '-some line'), patch + 'diff --git a/y b/y\n']) {
      expect(await plan(invalid)).toBeUndefined();
    }
    const verified = await plan(patch);
    const input = indexPatch(verified!, 1);
    write(original + 'outside original context\n');
    git('add', '--', name);
    expect(() => execFileSync('git', ['apply', '--cached', '--whitespace=nowarn', '-'], {
      cwd: root, windowsHide: true, input, stdio: ['pipe', 'pipe', 'pipe'],
    })).toThrow();
    expect(index()).toBe(original + 'outside original context\n');
    expect(working()).toBe(index());
  }, 160_000);
});

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, open, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { Change, Delta, FileLayer, GitAction, GitResult, Patch, Repository } from '../shared/workspace';
import { indexPatch, maxHunkFile, prepareHunks, type HunkPlan } from './workspaceHunks';
import { canonicalFolder, executable, isDescendant, previewFile, samePath, validateRelative, workspaceFile } from './workspaceFiles';

export const maxFiles = 2000;
export const maxPatch = 1024 * 1024;
export const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
export const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];

let cachedGit: string | undefined;
function gitBinary() {
  if (cachedGit) return cachedGit;
  const windows = process.platform === 'win32';
  const binary = executable((process.env.PATH ?? '')
    .split(delimiter).map((directory) => directory.replace(/^"|"$/g, ''))
    .filter((directory) => isAbsolute(directory))
    .map((directory) => join(directory, windows ? 'git.exe' : 'git')));
  if (!binary) throw new Error('未找到 Git，请安装 Git for Windows 并重启 SmartRouter');
  cachedGit = binary;
  return binary;
}

export class OutputLimit extends Error {}

/** No command shell and no expandable pathspecs, even for a file named "-p" or "[abc]". */
export async function git(root: string, args: string[], maxBuffer = 8 * 1024 * 1024, timeout = 45_000, input?: string): Promise<string> {
  const binary = gitBinary();
  // Environment variables inherited from tools / hooks can redirect Git away
  // from the selected project, including to another repository's index.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  Object.assign(env, { LC_ALL: 'C', LANG: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
  if (args.includes('push')) Object.assign(env, { GCM_INTERACTIVE: 'never' });
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [
      '--no-pager', '--literal-pathspecs', '-c', 'core.quotePath=false', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false', ...args,
    ], { cwd: root, env, windowsHide: true, encoding: 'utf8', maxBuffer, timeout }, (error, stdout, stderr) => {
      // Windows may report exit code zero after a timeout terminates the
      // process. Do not accept a missing status or claim a mutation succeeded.
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new OutputLimit('Git 输出过长，请在终端中查看'));
      if (child.killed || error?.killed) return reject(new Error('Git 操作超时，请检查仓库和本机 Git 配置'));
      if (!error) return resolve(stdout);
      const message = stderr.trim().replace(/^fatal:\s*/i, '').slice(0, 1200);
      reject(new Error(message || 'Git 操作未能完成'));
    });
    // Git may close its input on a failed precondition before the write ends.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

export class NonRepository extends Error {
  constructor() { super('当前文件夹还没有 Git 仓库'); }
}

export async function verifyRoot(root: string) {
  const meta = await lstat(join(root, '.git')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (meta?.isSymbolicLink()) throw new Error('无法操作链接到其他位置的 .git 目录');
  let top: string;
  try {
    top = (await git(root, ['rev-parse', '--show-toplevel'])).trimEnd();
    if (!top) top = (await git(root, ['rev-parse', '--show-toplevel'])).trimEnd();
    if (!isAbsolute(top)) throw new Error('Git 暂时未能返回完整的仓库路径，请刷新后重试');
  } catch (error) {
    if (!meta && /not a git repository/i.test(String(error))) throw new NonRepository();
    throw error;
  }
  if (!meta || !samePath(await realpath(top), root)) throw new Error('请直接绑定 Git 仓库根目录，避免影响此目录以外的文件');
}

export function numstat(raw: string) {
  const stats = new Map<string, Delta>();
  for (const line of raw.split('\0')) {
    if (!line) continue;
    const [plus, minus, ...parts] = line.split('\t');
    const path = parts.join('\t');
    stats.set(path, plus === '-' || minus === '-' ? { added: 0, removed: 0, binary: true } : { added: Number(plus), removed: Number(minus) });
  }
  return stats;
}

const emptyDelta = () => ({ added: 0, removed: 0 });
const unknown = () => ({ ...emptyDelta(), unknown: true });
const lineCount = (text: string) => text.length ? text.split('\n').length - Number(text.endsWith('\n')) : 0;

function decodeStatus(raw: string, staged = '', working = ''): Repository {
  if (!raw.startsWith('# branch.oid ')) throw new Error('Git 仓库状态不完整，请刷新后重试');
  const indexStats = numstat(staged);
  const treeStats = numstat(working);
  const state: Repository = {
    branch: '', head: '', branches: [], ahead: 0, behind: 0, files: [], stageVersion: '', truncated: false,
  };
  const stage = createHash('sha256');
  for (const line of raw.split('\0')) {
    if (line.startsWith('# ')) {
      const [_, key, value, extra] = line.split(' ');
      if (key === 'branch.oid' && value !== '(initial)') state.head = value ?? '';
      if (key === 'branch.head' && value !== '(detached)') state.branch = value ?? '';
      if (key === 'branch.upstream') state.upstream = value;
      if (key === 'branch.ab') {
        state.ahead = Number(value) || 0;
        state.behind = Math.abs(Number(extra)) || 0;
      }
      continue;
    }
    if (!line || line.startsWith('! ')) continue;
    const untracked = line[0] === '?';
    const parts = line.split(' ');
    const conflict = line[0] === 'u';
    const path = untracked ? line.slice(2) : parts.slice(conflict ? 10 : 8).join(' ');
    if (!path || (!untracked && !conflict && line[0] !== '1')) throw new Error('Git 返回了无法识别的文件状态');
    const index = untracked ? '.' : parts[1]![0]!;
    const tree = untracked ? '?' : parts[1]![1]!;
    const file: Change = { path, index, tree, conflict };
    if (index !== '.') {
      file.staged = indexStats.get(path) ?? emptyDelta();
      stage.update(JSON.stringify([index, parts[4], parts[7], path]));
    }
    if (tree !== '.') file.working = treeStats.get(path) ?? (untracked ? unknown() : emptyDelta());
    if (state.files.length < maxFiles) state.files.push(file);
    else state.truncated = true;
  }
  stage.update(JSON.stringify([state.branch, state.head]));
  state.stageVersion = stage.digest('hex');
  return state;
}

const statusArgs = ['status', '--porcelain=v2', '--branch', '-z', '--no-renames', '--untracked-files=all', '--', '.'];
const markers = ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer'];

async function currentOperation(root: string): Promise<string | undefined> {
  let dir = join(root, '.git');
  if (!(await lstat(dir)).isDirectory()) dir = (await git(root, ['rev-parse', '--absolute-git-dir'])).trimEnd();
  if (!isAbsolute(dir)) throw new Error('Git 路径无效，请刷新后重试');
  return markers.find((marker) => existsSync(join(dir, marker)));
}

export async function status(root: string) {
  const [raw, operation] = await Promise.all([git(root, statusArgs), currentOperation(root)]);
  return { ...decodeStatus(raw), operation };
}

export async function repository(root: string): Promise<Repository> {
  await verifyRoot(root);
  const [raw, staged, working, branches, operation] = await Promise.all([
    git(root, statusArgs),
    git(root, ['diff', '--cached', '--numstat', '-z', ...diffOptions, '--', '.']),
    git(root, ['diff', '--numstat', '-z', ...diffOptions, '--', '.']),
    git(root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads/']),
    currentOperation(root),
  ]);
  const data = decodeStatus(raw, staged, working);
  data.branches = branches.split(/\r?\n/).filter(Boolean);
  data.operation = operation;
  // Give useful line counts for new files, but don't read a whole asset tree.
  const additions = data.files.filter((file) => file.tree === '?').slice(0, 64);
  for (let i = 0; i < additions.length; i += 8) {
    await Promise.all(additions.slice(i, i + 8).map(async (file) => {
      const preview = await previewFile(root, file.path, 128 * 1024).catch(() => undefined);
      if (!preview || preview.tooLarge) return;
      file.working = preview.binary ? { ...emptyDelta(), binary: true } : { added: lineCount(preview.text), removed: 0 };
    }));
  }
  return data;
}

function getChange(repo: Repository, path: string, layer: FileLayer) {
  const file = repo.files.find((item) => item.path === path && item[layer]);
  if (!file) throw new Error('文件状态已变化，请刷新后重试');
  return file;
}

async function snapshot(file: string, missing = false): Promise<Buffer | undefined> {
  const fd = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
    if (missing && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!fd) return undefined;
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > maxPatch || info.nlink !== 1) throw new Error('无法安全还原该文件');
    const result = Buffer.alloc(info.size);
    for (let cursor = 0; cursor < info.size;) {
      const { bytesRead } = await fd.read(result, cursor, info.size - cursor, cursor);
      if (!bytesRead) throw new Error('文件已变化，请重新审查');
      cursor += bytesRead;
    }
    return result;
  } finally {
    await fd.close();
  }
}

async function diff(root: string, path: string, layer: FileLayer): Promise<Patch & { plan?: HunkPlan }> {
  const full = await workspaceFile(root, path, true);
  const repo = await status(root);
  const entry = getChange(repo, path, layer);
  const blank = { patch: '', version: '' };
  if (layer === 'working' && entry.tree === '?') {
    const view = await previewFile(root, path, maxPatch / 2);
    if (view.tooLarge) return { ...blank, tooLarge: true };
    if (view.binary) return { ...blank, binary: true };
    const lines = view.text.replace(/\r\n/g, '\n').split('\n');
    if (lines.at(-1) === '') lines.pop();
    const patch = lines.length ? `@@ -0,0 +1,${lines.length} @@\n` + lines.map((line) => '+' + line).join('\n') + '\n' : '';
    return { patch, version: sha(patch) };
  }
  const args = ['diff', ...(layer === 'staged' ? ['--cached'] : []), ...diffOptions,
    '--full-index', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', '--', path];
  let patch: string;
  try {
    patch = await git(root, args, maxPatch);
  } catch (error) {
    if (error instanceof OutputLimit) return { ...blank, tooLarge: true };
    throw error;
  }
  const binary = /^Binary files .* differ$/m.test(patch);
  const info = await lstat(full).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  // Revert only ordinary files with a representable diff. Keep the exact
  // on-disk bytes in the fingerprint (including BOM and CRLF).
  const canDiscard = !!patch && !binary && layer === 'working' && !repo.operation && !entry.conflict &&
    ((entry.tree === 'M' && info?.isFile() && info.size <= maxPatch && info.nlink === 1) || (entry.tree === 'D' && !info));
  const ordinary = !!patch && !binary && !repo.operation && !entry.conflict && !repo.truncated &&
    info?.isFile() && info.nlink === 1 && info.size <= maxHunkFile &&
    (layer === 'working' ? entry.tree === 'M' && ['.', 'M'].includes(entry.index)
      : entry.index === 'M' && ['.', 'M'].includes(entry.tree));
  const raw = (canDiscard && info) || ordinary ? await snapshot(full) : undefined;
  const plan = ordinary && raw ? await prepareHunks(path, layer, patch, raw, (id) => git(root, ['cat-file', 'blob', id], maxHunkFile)) : undefined;
  const version = sha(JSON.stringify([path, layer, repo.stageVersion, patch, raw ? sha(raw) : '']));
  return { patch, binary, version, canDiscard, hunkCount: plan?.blocks.length, plan };
}

export async function review(root: string, path: string, layer: FileLayer) {
  if (layer !== 'staged' && layer !== 'working') throw new Error('无法识别的审查范围');
  await verifyRoot(root);
  const { plan: _internal, ...view } = await diff(root, path, layer);
  return view;
}

interface Backup {
  root: string;
  path: string;
  original?: Buffer;
  restored: string;
  stageVersion: string;
  expires: number;
}

async function validBranch(root: string, name: string) {
  if (typeof name !== 'string' || !name.trim() || name.startsWith('-') || name.includes('@{') || name.length > 180 || name === 'HEAD') throw new Error('请输入有效的 Git 分支名');
  await git(root, ['check-ref-format', '--branch', name]).catch(() => { throw new Error('请输入有效的 Git 分支名'); });
}

/** One mutation per repository. A discard can be reversed for 10 minutes. */
export class GitActions {
  private readonly busy = new Set<string>();
  private readonly backups = new Map<string, Backup>();

  clear(root?: string) {
    if (!root) this.backups.clear();
    else for (const [token, backup] of this.backups) if (samePath(root, backup.root)) this.backups.delete(token);
  }

  async apply(root: string, action: GitAction, target?: string): Promise<GitResult> {
    for (const [token, backup] of this.backups) if (backup.expires < Date.now()) this.backups.delete(token);
    return this.write(root, () => this.run(root, action, target));
  }

  /** Serialise local text saves with Git mutations such as branch checkout. */
  async write<T>(root: string, operation: () => Promise<T>): Promise<T> {
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    if (this.busy.has(key)) throw new Error('工作区有其他操作正在进行，请稍后重试');
    this.busy.add(key);
    try {
      return await operation();
    } finally {
      this.busy.delete(key);
    }
  }

  private async run(root: string, action: GitAction, target?: string): Promise<GitResult> {
    try {
      await verifyRoot(root);
    } catch (error) {
      if (!(error instanceof NonRepository) || action.kind !== 'init') throw error;
      await git(root, ['init']);
      return { message: '已创建 Git 仓库' };
    }
    if (action.kind === 'init') throw new Error('这个文件夹已有 Git 仓库');

    if (action.kind === 'stageHunk' || action.kind === 'unstageHunk') {
      const working = action.kind === 'stageHunk';
      const current = await diff(root, action.path, working ? 'working' : 'staged');
      if (!current.plan || current.version !== action.version) throw new Error('差异已变化或不支持分块操作，请刷新后重新审查');
      const input = indexPatch(current.plan, action.hunk);
      const args = ['-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '--whitespace=nowarn'];
      const apply = (check: boolean) => git(root, [...args, ...(check ? ['--check'] : []), '-'], maxPatch, 45_000, input)
        .catch(() => { throw new Error('暂存区已变化或 Git 无法安全应用此块，请刷新后重新审查'); });
      await apply(true);
      const latest = await snapshot(await workspaceFile(root, action.path));
      if (!latest?.equals(current.plan.worktree)) throw new Error('文件已变化，请刷新后重新审查');
      await apply(false);
      return { message: working ? '已暂存此块' : '已取消暂存此块' };
    }

    if (action.kind === 'discard') {
      const file = await workspaceFile(root, action.path, true);
      const original = await snapshot(file, true);
      const current = await diff(root, action.path, 'working');
      if (!current.canDiscard || current.version !== action.version) throw new Error('文件已变化或无法安全还原，请重新审查');
      const version = await status(root);
      const preview = await git(root, ['cat-file', '-s', ':' + action.path]).catch(() => '');
      if (!preview || Number(preview) > maxPatch) throw new Error('文件过大，无法安全还原');
      const latest = await snapshot(file, true);
      if ((latest && !original) || (!latest && original) || (original && latest && !original.equals(latest))) {
        throw new Error('文件已有新修改，未覆盖这些内容');
      }
      await git(root, ['restore', '--worktree', '--', action.path]);
      const undo = randomUUID();
      if (this.backups.size >= 16) this.backups.delete(this.backups.keys().next().value!);
      this.backups.set(undo, { root, path: action.path, original, restored: sha((await snapshot(file))!), stageVersion: version.stageVersion, expires: Date.now() + 600_000 });
      return { message: '已放弃此文件的未暂存修改', undo };
    }

    if (action.kind === 'undoDiscard') {
      const backup = this.backups.get(action.token);
      if (!backup || !samePath(backup.root, root) || backup.expires < Date.now()) throw new Error('这次操作已无法撤回');
      const file = await workspaceFile(root, backup.path);
      const now = await status(root);
      if (now.stageVersion !== backup.stageVersion || sha((await snapshot(file))!) !== backup.restored) throw new Error('文件已有新修改，未覆盖这些内容');
      if (backup.original) await writeFile(file, backup.original);
      else await unlink(file);
      this.backups.delete(action.token);
      return { message: '已恢复放弃前的修改' };
    }

    const repo = await status(root);
    if (action.kind === 'stage' || action.kind === 'unstage') {
      if (!Array.isArray(action.paths) || action.paths.length === 0 || action.paths.length > maxFiles) throw new Error('请选择要操作的文件');
      const paths = [...new Set(action.paths)];
      if (paths.join(' ').length > 24000) throw new Error('文件路径总长度过长，请分批操作');
      for (const path of paths) {
        validateRelative(path);
        const file = getChange(repo, path, action.kind === 'stage' ? 'working' : 'staged');
        if (file.conflict) throw new Error('请先在编辑器中处理文件冲突');
        await workspaceFile(root, path, true);
      }
      if (action.kind === 'stage') await git(root, ['add', '--all', '--', ...paths]);
      else if (repo.head) await git(root, ['restore', '--staged', '--', ...paths]);
      else await git(root, ['rm', '--cached', '--', ...paths]);
      return { message: action.kind === 'stage' ? '已暂存' : '已取消暂存' };
    }

    if (repo.operation || repo.files.some((file) => file.conflict)) throw new Error('仓库有未完成的 Git 操作，请先处理');
    if (action.kind === 'commit') {
      if (!repo.files.some((file) => file.staged)) throw new Error('请先暂存要提交的文件');
      if (repo.truncated || repo.stageVersion !== action.stageVersion) throw new Error('暂存区已变化，请重新审查');
      if (typeof action.message !== 'string' || !action.message.trim() || action.message.length > 4096 || action.message.includes('\0')) throw new Error('请填写提交说明');
      await git(root, ['commit', '-m', action.message.trim()], 1024 * 1024, 90_000);
      return { message: '已提交暂存的修改' };
    }

    if (action.kind === 'switch' || action.kind === 'createBranch' || action.kind === 'worktree') {
      if (repo.head !== action.head || !repo.head) throw new Error('请先完成首次提交或刷新仓库');
      const branch = action.branch;
      await validBranch(root, branch);
      if (action.kind === 'worktree') {
        if (!target) throw new Error('请选择独立工作树路径');
        const directory = await canonicalFolder(target);
        if (samePath(root, directory) || isDescendant(root, directory) || (await readdir(directory)).length) throw new Error('请选择当前项目之外的空文件夹');
        await git(root, ['worktree', 'add', '-b', branch, '--', directory, 'HEAD'], 1024 * 1024, 120_000);
        return { message: '已创建独立工作树', folder: directory };
      }
      if (action.kind === 'switch') {
        if (repo.files.length) throw new Error('请先提交或自行保存当前修改，再切换分支');
        await git(root, ['switch', '--no-guess', '--', branch]);
      } else await git(root, ['switch', '-c', branch]);
      return { message: '已切换到 ' + branch };
    }
    throw new Error('不支持的 Git 操作');
  }
}

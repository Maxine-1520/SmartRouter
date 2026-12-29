import type { Change, CompareTarget, Comparison, GitCommit, GitHistory, Patch } from '../shared/workspace';
import { validateRelative } from './workspaceFiles';
import { diffOptions, git, maxFiles, maxPatch, numstat, OutputLimit, sha, verifyRoot } from './workspaceGit';

const validId = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const pageSize = 40;

async function head(root: string) {
  const current = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
  if (!validId(current)) throw new Error('请先完成首次提交');
  return current;
}

async function branches(root: string) {
  const refs = await git(root, ['for-each-ref', '--format=%(refname)', '--sort=-committerdate', 'refs/heads/', 'refs/remotes/']);
  return refs.split(/\r?\n/).filter((ref) => /^refs\/(?:heads|remotes)\//.test(ref) && !ref.endsWith('/HEAD'));
}

export async function history(root: string, expectedHead: string, offset: number): Promise<GitHistory> {
  await verifyRoot(root);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) throw new Error('提交记录位置无效');
  const current = await head(root);
  if (expectedHead !== current) throw new Error('当前分支已更新，请刷新后重试');
  const [raw, refs] = await Promise.all([
    git(root, ['log', '-z', '--no-show-signature', '--format=%H%x00%an%x00%at%x00%s', '--max-count=' + (pageSize + 1), '--skip=' + offset, current, '--']),
    offset ? [] : branches(root),
  ]);
  const parts = raw.split('\0');
  const commits: GitCommit[] = [];
  for (let i = 0; i + 3 < parts.length; i += 4) {
    const id = parts[i];
    if (!validId(id)) throw new Error('Git 提交记录不完整，请刷新后重试');
    commits.push({ id, author: parts[i + 1]!.slice(0, 240), time: Number(parts[i + 2]) * 1000, title: parts[i + 3]!.slice(0, 2048) });
  }
  return { commits: commits.slice(0, pageSize), more: commits.length > pageSize, refs };
}

interface Range { from: string; to: string; version: string }

/** Only compare commits reachable from HEAD or a branch shown in the local
 * repository. Never accept free-form Git revision expressions from IPC. */
async function range(root: string, target: CompareTarget): Promise<Range> {
  await verifyRoot(root);
  const current = await head(root);
  let from: string;
  let to: string;
  if (target?.kind === 'commit' && validId(target.id)) {
    to = target.id;
    if (to !== current) await git(root, ['merge-base', '--is-ancestor', to, current]).catch(() => {
      throw new Error('当前分支不包含这个提交，请刷新后重试');
    });
    const parents = (await git(root, ['rev-list', '--parents', '--max-count=1', to, '--'])).trim().split(' ');
    if (parents[0] !== to) throw new Error('找不到此提交');
    from = parents[1] ?? '';
  } else if (target?.kind === 'branch' && typeof target.ref === 'string' && (await branches(root)).includes(target.ref)) {
    to = current;
    from = (await git(root, ['merge-base', target.ref, current]).catch(() => {
      throw new Error('这两个分支没有可比较的共同提交');
    })).trim();
    if (!validId(from)) throw new Error('找不到用于对比的提交');
  } else throw new Error('请选择提交或分支');
  if (from && !validId(from)) throw new Error('找不到用于对比的父提交');
  return { from, to, version: sha(from + '\0' + to) };
}

function argumentsFor(revisions: Range, flags: string[], path?: string) {
  const start = revisions.from ? ['diff'] : ['diff-tree', '--root', '-r', '--no-commit-id'];
  return [...start, ...flags, ...diffOptions, ...(revisions.from ? [revisions.from] : []), revisions.to, '--', ...(path ? [path] : [])];
}

export async function compare(root: string, target: CompareTarget): Promise<Comparison> {
  const revisions = await range(root, target);
  const [raw, names] = await Promise.all([
    git(root, argumentsFor(revisions, ['--numstat', '-z'])),
    git(root, argumentsFor(revisions, ['--name-status', '-z'])),
  ]);
  const deltas = numstat(raw);
  const parts = names.split('\0');
  const files: Change[] = [];
  let truncated = false;
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (files.length >= maxFiles) { truncated = true; break; }
    const path = parts[i + 1]!;
    files.push({
      path, index: '.', tree: parts[i]!, conflict: false,
      working: deltas.get(path) ?? { added: 0, removed: 0, unknown: true },
    });
  }
  return { ...revisions, files, truncated };
}

export async function historicalPatch(root: string, target: CompareTarget, version: string, path: string): Promise<Patch> {
  validateRelative(path);
  const revisions = await range(root, target);
  if (revisions.version !== version) throw new Error('分支已有新提交，请刷新后重新对比');
  try {
    const patch = await git(root, argumentsFor(revisions, ['-p'], path), maxPatch);
    return { patch, version, binary: /^Binary files .* differ$/m.test(patch) };
  } catch (err) {
    if (err instanceof OutputLimit) return { patch: '', version, tooLarge: true };
    throw err;
  }
}

import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Destination, GitResult, PublishKind } from '../shared/workspace';
import { isDescendant, workspaceFile } from './workspaceFiles';
import { git, sha, status, verifyRoot } from './workspaceGit';

const remoteName = /^[a-z0-9_][a-z0-9_.-]{0,119}$/i;
const unsupported = '仅支持一个不含凭据的 HTTPS 或 SSH 地址，或项目内的本地仓库。请在终端检查远端配置。';
const stale = '分支、提交或远端地址已改变，请重新查看推送目标';
const safeRef = (name: string) => !!name && !/[\x00-\x20\x7f\u202a-\u202e\u2066-\u2069]/.test(name);

async function names(root: string) {
  const output = await git(root, ['remote']).catch(() => { throw new Error('无法读取 Git 远端列表'); });
  return output.split(/\r?\n/).filter((name) => remoteName.test(name) && !name.includes('..'));
}

export async function remotes(root: string) {
  await verifyRoot(root);
  return names(root);
}

/** Never expose userinfo, tokens, query strings, custom transports, or Git
 * command errors containing a raw URL to the renderer or diagnostic logs. */
async function address(root: string, remote: string) {
  const raw = await git(root, ['remote', 'get-url', '--push', '--all', remote]).catch(() => { throw new Error(unsupported); });
  const url = raw.replace(/\r?\n$/, '');
  if (!url || url.length > 2048 || !safeRef(url) || /[?#]/.test(url)) throw new Error(unsupported);
  const scp = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+)$/.exec(url);
  if (isAbsolute(url) || !url.includes(':')) {
    const full = resolve(root, url);
    if (!isDescendant(root, full)) throw new Error(unsupported);
    const path = relative(root, full).split(sep).join('/');
    await workspaceFile(root, path);
    return { description: '本机 · ' + path, fingerprint: sha(url), github: undefined };
  }
  let host: string;
  let path: string;
  let github = false;
  if (/^(https|ssh):\/\//i.test(url)) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error(unsupported); }
    if (parsed.password || (parsed.protocol === 'https:' && parsed.username) || parsed.search || parsed.hash ||
        !/^[a-z0-9._-]*$/i.test(parsed.username) || !/^[a-z0-9._/-]+$/i.test(parsed.pathname) ||
        parsed.pathname.includes('//') || url.includes('\\') || /\/\.{1,2}(\/|$)/.test(url)) throw new Error(unsupported);
    host = parsed.host;
    path = parsed.pathname.slice(1);
    github = host.toLowerCase() === 'github.com' || parsed.protocol === 'ssh:' && host.toLowerCase() === 'github.com:22';
  } else if (scp && !scp[2]!.startsWith('/') && !scp[2]!.includes('//')) {
    host = scp[1]!;
    path = scp[2]!;
    github = host.toLowerCase() === 'github.com';
  } else throw new Error(unsupported);
  if (!host || !path || path.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error(unsupported);
  const project = path.replace(/\.git$/i, '');
  return {
    description: host + '/' + path,
    fingerprint: sha(url),
    github: github && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(project) && !/\/\.{1,2}$/.test(project) ? project : undefined,
  };
}

interface Plan { target: Destination; link?: string }
async function plan(root: string, remote: string): Promise<Plan> {
  await verifyRoot(root);
  if (typeof remote !== 'string' || !remoteName.test(remote) || !(await names(root)).includes(remote)) throw new Error('请选择已配置的远端');
  const [repo, endpoint, refs] = await Promise.all([
    status(root),
    address(root, remote),
    git(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/remotes/' + remote + '/']),
  ]);
  const { branch, head } = repo;
  if (!head || !safeRef(branch) || repo.operation || repo.files.some((item) => item.conflict)) throw new Error('推送需要已提交且没有未完成 Git 操作的本地分支');
  const prefix = 'refs/remotes/' + remote + '/';
  const tracking = new Map<string, string>();
  let base: string | undefined;
  for (const line of refs.split(/\r?\n/)) {
    const [ref, id, symbolic] = line.split('\0');
    if (ref?.startsWith(prefix) && id) tracking.set(ref.slice(prefix.length), id);
    if (ref === prefix + 'HEAD' && symbolic?.startsWith(prefix)) base = symbolic.slice(prefix.length);
  }
  if (!base) base = ['main', 'master'].find((name) => tracking.has(name));
  const tracked = tracking.get(branch) === head;
  const githubBase = endpoint.github && base && base !== branch && safeRef(base) && tracked ? base : undefined;
  const version = sha(JSON.stringify([remote, endpoint.fingerprint, branch, head, tracking.get(branch), githubBase]));
  const target = { remote, description: endpoint.description, branch, head, version, tracked, githubBase };
  const link = githubBase && endpoint.github
    ? 'https://github.com/' + endpoint.github + '/compare/' + encodeURIComponent(githubBase) + '...' + encodeURIComponent(branch) + '?expand=1'
    : undefined;
  return { target, link };
}

export async function destination(root: string, remote: string) {
  return (await plan(root, remote)).target;
}

interface Confirm {
  confirm(kind: PublishKind, target: Destination): Promise<boolean>;
  open(url: string): Promise<void>;
}

/** Check the exact destination again *after* the native confirmation. Push
 * only the confirmed commit, to a same-name branch, never tags or a mirror.
 * No upstream, credential, hook, or SSH configuration is changed. */
export async function publish(root: string, kind: PublishKind, remote: string, version: string, ui: Confirm): Promise<GitResult | null> {
  if (kind !== 'push' && kind !== 'pullRequest') throw new Error('操作无效');
  const initial = await plan(root, remote);
  if (initial.target.version !== version) throw new Error(stale);
  if (kind === 'pullRequest' && !initial.link) throw new Error('请先推送 GitHub 上的功能分支，并确认默认分支');
  if (!await ui.confirm(kind, initial.target)) return null;
  const { target, link } = await plan(root, remote);
  if (target.version !== version) throw new Error(stale);
  if (kind === 'pullRequest') {
    if (!link || link !== initial.link) throw new Error(stale);
    await ui.open(link);
    return { message: '已打开 GitHub 对比页，请在浏览器中确认是否创建拉取请求' };
  }
  try {
    await git(root, [
      '-c', 'remote.' + remote + '.mirror=false', '-c', 'push.followTags=false', '-c', 'credential.interactive=false',
      'push', '--porcelain', '--recurse-submodules=no', '--', remote, target.head + ':refs/heads/' + target.branch,
    ], 1024 * 1024, 120_000);
  } catch (error) {
    const detail = String(error);
    if (/non-fast-forward|failed to push|rejected|fetch first/i.test(detail)) throw new Error('远端已拒绝推送。请先在终端检查远端分支和本地历史。');
    if (/authenticat|credentials|permission denied|could not read username/i.test(detail)) throw new Error('Git 身份验证失败，请在终端检查已有凭据或 SSH 配置');
    throw new Error('未能确认推送结果。请在终端检查 Git 远端、网络及分支状态。');
  }
  return { message: '已推送到 ' + remote + '/' + target.branch };
}

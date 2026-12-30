import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { UpstreamError } from './cloudcli.js';
import type { CodexCall } from './codex-rpc.js';
import { NotFound } from './ownership.js';
import { policyOf, type KeyRecord } from './state.js';
import type { UserEnvironment } from './user-environment.js';

export type SkillScope = 'repo' | 'user' | 'admin';
export interface SkillMetadata {
  path: string;
  name: string;
  description: string;
  enabled: boolean;
  scope: SkillScope | 'system';
  shortDescription?: string;
  interface?: { displayName?: string; shortDescription?: string; defaultPrompt?: string };
  pluginId?: string | null;
}
export interface SkillEntry {
  row: SkillMetadata;
  /** 未授权的条目也要保留，以便在 CLI 中禁用。 */
  source?: SkillScope | 'system';
  version?: string;
  permitted: boolean;
}

export const unavailable = () => new UpstreamError(502, 'Codex 暂时无法核实技能，请检查服务器版本和运行状态', 'SKILLS_UNAVAILABLE');
export const invalidDirectory = () => new UpstreamError(400, '技能目录不可用，不能使用符号链接', 'INVALID_SKILL_DIR');
export const denied = () => new UpstreamError(403, '此 Key 无权管理该来源的技能，或项目技能尚待审核', 'SKILL_FORBIDDEN');

export function granted(key: KeyRecord, project: string, scope: SkillScope) {
  const policy = policyOf(key);
  if (policy.restrictReads || key.userId && !policy.nativeOnly && scope !== 'repo') return false;
  if (scope === 'repo') return !!policy.projectSkills && !key.skillReview?.includes(project);
  return !!key.userId && (scope === 'user' ? policy.personalSkills : policy.publicSkills) === true;
}

function inside(root: string, path: string): boolean {
  const tail = relative(root, path);
  return !!tail && !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

export function directory(path: string) {
  try {
    if (!isAbsolute(path) || relative(resolve(path), realpathSync.native(path)) || !lstatSync(path).isDirectory()) throw invalidDirectory();
  } catch { throw invalidDirectory(); }
}

function existingDirectory(path: string) {
  try { lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw invalidDirectory();
  }
  directory(path);
  return true;
}

const version = (s: BigIntStats) => [s.dev, s.ino, s.size, s.nlink, s.ctimeNs, s.mtimeNs, s.birthtimeNs].join('/');

export function skillVersion(path: string): string | undefined {
  try {
    if (!isAbsolute(path) || basename(path) !== 'SKILL.md' || relative(resolve(path), realpathSync.native(path))) return;
    const stat = lstatSync(path, { bigint: true });
    if (stat.isFile() && stat.nlink === 1n) return version(stat);
  } catch { /* 文件已被移走，或不在可信目录中。 */ }
}

/** 仅接受本轮 CLI 已列出、且文件身份未变的路径。 */
export function readSkill(path: string, expected: string) {
  if (skillVersion(path) !== expected) throw new NotFound('技能');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || version(stat) !== expected || skillVersion(path) !== expected) throw new NotFound('技能');
    if (stat.size > 512n * 1024n) throw new UpstreamError(413, '技能文件超过 512 KiB', 'SKILL_TOO_LARGE');
    const buffer = Buffer.allocUnsafe(Number(stat.size));
    let at = 0;
    while (at < buffer.length) {
      const n = readSync(fd, buffer, at, buffer.length - at, at);
      if (!n) throw new NotFound('技能');
      at += n;
    }
    if (version(fstatSync(fd, { bigint: true })) !== expected || skillVersion(path) !== expected) throw new NotFound('技能');
    return buffer.toString('utf8');
  } finally { closeSync(fd); }
}

export function checkEnvironment(key: KeyRecord, env?: UserEnvironment) {
  if (!key.userId && !env) return;
  if (!env || key.userId !== env.userId || !/^[a-f0-9]{16}$/.test(env.userId) ||
      (!policyOf(key).nativeOnly && !env.isolated) || !policyOf(key).native || env.env.CODEX_HOME !== env.codexHome ||
      env.env.HOME !== env.home || env.env.USERPROFILE !== env.home) throw denied();
  directory(env.home);
  directory(env.codexHome);
  const config = join(env.codexHome, 'config.toml');
  try {
    const stat = lstatSync(config, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || relative(config, realpathSync.native(config))) throw invalidDirectory();
    return version(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw invalidDirectory();
  }
}

function roots(key: KeyRecord, cwd: string, env?: UserEnvironment) {
  const extraRoots: string[] = [];
  if (!env) return extraRoots;
  if (granted(key, cwd, 'user')) {
    const agents = join(env.home, '.agents');
    const personal = join(agents, 'skills');
    if (existingDirectory(agents) && existingDirectory(personal)) extraRoots.push(personal);
  }
  if (granted(key, cwd, 'admin') && existingDirectory(env.publicRoot)) extraRoots.push(env.publicRoot);
  return extraRoots;
}

/** extraRoots/set 没有返回实际生效的根，需交叉检查根内存在的直接子项。 */
function verifyExtraRoots(extraRoots: string[], records: Map<string, SkillEntry>) {
  for (const root of extraRoots) {
    directory(root);
    const dir = opendirSync(root);
    try {
      let count = 0;
      for (let item = dir.readSync(); item; item = dir.readSync()) {
        if (++count > 2048) throw unavailable();
        if (!item.isDirectory() || item.name.startsWith('.')) continue;
        const path = join(root, item.name, 'SKILL.md');
        if (skillVersion(path) && !records.get(path)?.source) throw unavailable();
      }
    } finally { dir.closeSync(); }
  }
}

/** extraRoots 在 CLI 0.179 中统一标作 user；来源以已验证的根和路径为准。 */
function sourceOf(row: SkillMetadata, cwd: string, env?: UserEnvironment): SkillEntry['source'] {
  if (row.pluginId) return;
  if (row.scope === 'repo' && ['.agents', '.codex'].some((dir) => inside(join(cwd, dir, 'skills'), row.path))) return 'repo';
  if (!env && row.scope === 'system' && /[\\/]skills[\\/]\.system[\\/]/.test(row.path)) return 'system';
  if (!env) return;
  if (row.scope === 'system' && inside(join(env.codexHome, 'skills', '.system'), row.path)) return 'system';
  if (row.scope === 'user' && inside(join(env.home, '.agents', 'skills'), row.path)) return 'user';
  if ((row.scope === 'admin' || row.scope === 'user') && inside(env.publicRoot, row.path)) return 'admin';
}

/** 与 UI、启动预检、实际线程使用同一份发现逻辑。无权条目绝不从返回给 CLI 的禁用集合中丢弃。 */
export async function discoverSkills(call: CodexCall, key: KeyRecord, cwd: string, env?: UserEnvironment): Promise<SkillEntry[]> {
  checkEnvironment(key, env);
  directory(cwd);
  const review = !!key.skillReview?.includes(cwd);
  const restricted = !!policyOf(key).restrictReads;
  const strict = !!env || review || restricted;
  const extraRoots = roots(key, cwd, env);
  if (strict) {
    const response = await call('skills/extraRoots/set', { extraRoots });
    if (!response || typeof response !== 'object' || Array.isArray(response)) throw unavailable();
  }
  const result = await call('skills/list', { cwds: [cwd], forceReload: true }) as {
    data?: { cwd: string; skills: SkillMetadata[]; errors?: unknown[] }[];
  };
  const matches = result?.data?.filter((row) => typeof row.cwd === 'string' && !relative(cwd, row.cwd));
  const entry = matches?.[0];
  if (matches?.length !== 1 || !Array.isArray(entry?.skills) || strict && entry.errors?.length) throw unavailable();
  const records = new Map<string, SkillEntry>();
  for (const row of entry.skills) {
    if (!row || typeof row.path !== 'string' || !isAbsolute(row.path) || row.path.includes('\0') ||
        typeof row.name !== 'string' || !row.name || typeof row.description !== 'string' || typeof row.enabled !== 'boolean') {
      if (strict) throw unavailable();
      continue;
    }
    let source = sourceOf(row, cwd, env);
    if (source && source !== 'system' && !granted(key, cwd, source)) source = undefined;
    const identity = source && skillVersion(row.path);
    if (!identity) source = undefined;
    // 旧环境待审时仅阻断项目来源。受限读取只保留内置系统技能，不因 Key 尚未迁移而放宽。
    const permitted = env || restricted ? !!source : !(review && (row.scope === 'repo' || inside(cwd, row.path)));
    const previous = records.get(row.path);
    if (previous && (previous.source !== source || previous.row.name !== row.name || previous.row.enabled !== row.enabled)) throw unavailable();
    records.set(row.path, { row, source, version: identity, permitted });
  }
  verifyExtraRoots(extraRoots, records);
  return [...records.values()];
}

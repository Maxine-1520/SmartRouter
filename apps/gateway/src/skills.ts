import { createHmac } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { UpstreamError } from './cloudcli.js';
import { codexLauncher, withCodexAppServer, type CodexCall } from './codex-rpc.js';
import { NotFound, type CloudProject } from './ownership.js';
import { providerDenied, type GatewayState, type KeyRecord } from './state.js';

interface Metadata {
  path: string;
  name: string;
  description: string;
  enabled: boolean;
  scope: 'repo' | 'user' | 'system' | 'admin';
  shortDescription?: string;
  interface?: { displayName?: string; shortDescription?: string; defaultPrompt?: string };
}

const tooLarge = () => new UpstreamError(413, '技能文件超过 512 KiB', 'SKILL_TOO_LARGE');
const unavailable = () => new UpstreamError(502, 'Codex 暂时无法读取技能，请检查服务器版本和运行状态', 'SKILLS_UNAVAILABLE');
const invalidDirectory = () => new UpstreamError(400, '技能目录不可用，不能使用符号链接', 'INVALID_SKILL_DIR');

function inside(root: string, path: string): boolean {
  const tail = relative(root, path);
  return !!tail && !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

/** 不接受来自客户端的路径。即使 Codex 发现了链接到项目外的文件，也不返回其内容。 */
function regularSkill(path: string): boolean {
  try {
    if (!isAbsolute(path) || basename(path) !== 'SKILL.md' || relative(resolve(path), realpathSync.native(path))) return false;
    const stat = lstatSync(path);
    return stat.isFile() && stat.nlink === 1;
  } catch {
    return false;
  }
}

function readSkill(path: string) {
  if (!regularSkill(path)) throw new NotFound('技能');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !regularSkill(path)) throw new NotFound('技能');
    if (stat.size > 512 * 1024) throw tooLarge();
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function directory(path: string) {
  if (!isAbsolute(path) || relative(resolve(path), realpathSync.native(path)) || !lstatSync(path).isDirectory()) throw invalidDirectory();
}

function skillSpec(body: Record<string, unknown>) {
  const { name, description, instructions } = body;
  if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new UpstreamError(400, '技能名称限 1–64 个小写字母或数字，单词之间可用短横线', 'INVALID_SKILL_NAME');
  }
  if (typeof description !== 'string' || !description.trim() || description.length > 1024 || /[\u0000-\u001f]/.test(description)) {
    throw new UpstreamError(400, '技能描述须为 1–1024 个字符的单行文本', 'INVALID_SKILL_DESCRIPTION');
  }
  if (typeof instructions !== 'string' || !instructions.trim() || instructions.length > 128000 || instructions.includes('\0')) {
    throw new UpstreamError(400, '技能说明须为 1–128000 个字符', 'INVALID_SKILL_INSTRUCTIONS');
  }
  const content = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${instructions.trim()}\n`;
  return { name, content };
}

function newSkill(project: CloudProject, { name, content }: ReturnType<typeof skillSpec>) {
  let parent = project.path;
  directory(parent);
  for (const part of ['.agents', 'skills', name]) {
    parent = join(parent, part);
    try {
      mkdirSync(parent, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (part === name) throw new UpstreamError(409, '此项目已存在同名技能目录', 'SKILL_EXISTS');
    }
    directory(parent);
  }
  const path = join(parent, 'SKILL.md');
  writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
  return path;
}

/** Codex 自行发现技能、解析元数据和维护配置；网关只处理 Key 的可见范围与项目内新建。 */
export class CodexSkills {
  private readonly home: string;
  private writePending = false;

  constructor(private readonly state: GatewayState, private readonly codexHome?: string, private readonly bin?: string | false) {
    this.home = resolve(codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'));
  }

  private assertAccess(key: KeyRecord, project?: CloudProject) {
    const active = this.state.byDigest(key.digest);
    if (!active || active.id !== key.id || providerDenied(active)) throw new UpstreamError(403, '此 Key 无权使用 Codex', 'PROVIDER_DENIED');
    if (project && !active.projects.includes(project.path)) throw new NotFound('项目');
  }

  private allowed(skill: Metadata, project?: CloudProject) {
    const path = skill.path;
    if (typeof path !== 'string' || !isAbsolute(path) || basename(path) !== 'SKILL.md') return false;
    if (skill.scope === 'repo') {
      return project && ['.agents', '.codex'].some((dir) => inside(join(project.path, dir, 'skills'), path));
    }
    if (skill.scope === 'admin') return !this.codexHome && inside('/etc/codex/skills', path);
    if (skill.scope !== 'system' && skill.scope !== 'user') return false;
    if (inside(join(this.home, 'skills'), path)) return true;
    if (!this.codexHome && inside(join(homedir(), '.agents', 'skills'), path)) return true;
    return inside(join(this.home, 'plugins', 'cache'), path) && path.split(sep).includes('skills');
  }

  private async list(call: CodexCall, key: KeyRecord, project?: CloudProject) {
    const cwd = project?.path ?? this.home;
    const result = await call('skills/list', { cwds: [cwd], forceReload: true }) as { data?: { cwd: string; skills: Metadata[] }[] };
    this.assertAccess(key, project);
    const entry = result?.data?.find((row) => typeof row.cwd === 'string' && !relative(cwd, row.cwd));
    if (!Array.isArray(entry?.skills)) throw unavailable();
    const shared = this.state.keys().some((k) => k.id !== key.id && !k.revokedAt);
    return entry.skills.flatMap((row) => {
      if (!row || typeof row.name !== 'string' || typeof row.description !== 'string' || typeof row.enabled !== 'boolean') return [];
      if (!this.allowed(row, project) || !regularSkill(row.path)) return [];
      const id = createHmac('sha256', key.digest).update(JSON.stringify([project?.projectId, row.path])).digest('hex');
      const skill = {
        id, name: row.name, description: row.description, scope: row.scope, enabled: row.enabled,
        canToggle: row.scope === 'repo' || (row.scope === 'user' && !shared),
        displayName: row.interface?.displayName,
        shortDescription: row.interface?.shortDescription ?? row.shortDescription,
        defaultPrompt: row.interface?.defaultPrompt,
      };
      return [{ skill, path: row.path }];
    });
  }

  async request(key: KeyRecord, project: CloudProject | undefined, id: string | undefined, method: 'GET' | 'PUT' | 'POST', body: Record<string, unknown>) {
    this.assertAccess(key, project);
    const launcher = codexLauncher(this.bin);
    if (!launcher) throw new UpstreamError(503, '服务器尚未安装 Codex', 'SKILLS_UNAVAILABLE');
    if ((method === 'PUT' && !id) || (method === 'POST' && id)) throw new NotFound('接口');
    if (method === 'POST' && !project) throw new UpstreamError(400, '请先选择项目', 'PROJECT_REQUIRED');
    if (method === 'PUT' && typeof body.enabled !== 'boolean') throw new UpstreamError(400, '启用状态无效', 'INVALID_SKILL_STATE');
    const spec = method === 'POST' ? skillSpec(body) : undefined;
    // skills/config/write 写入共享的 Codex 配置，不能让两个 app-server 同时覆盖。
    if (method !== 'GET') {
      if (this.writePending) throw new UpstreamError(409, '另一项技能更改正在保存，请稍后重试', 'SKILLS_BUSY');
      this.writePending = true;
    }
    try {
      return await withCodexAppServer(launcher, this.home, !!this.codexHome, async (call) => {
        const list = () => this.list(call, key, project);
        const entries = await list();
        if (spec && project) {
          if (entries.some((e) => e.skill.name === spec.name)) throw new UpstreamError(409, '已存在同名技能', 'SKILL_EXISTS');
          const path = newSkill(project, spec);
          const created = (await list()).find((entry) => entry.path === path);
          if (!created) throw new UpstreamError(502, 'SKILL.md 已保存，但 Codex 尚未识别，请检查项目配置后刷新', 'SKILL_NOT_DISCOVERED');
          return { skill: created.skill };
        }
        if (!id) return { skills: entries.map((entry) => entry.skill) };
        const item = entries.find((entry) => entry.skill.id === id);
        if (!item) throw new NotFound('技能');
        const { skill, path } = item;
        if (method === 'GET') return { skill, content: readSkill(path) };
        if (!skill.canToggle) throw new UpstreamError(403, '无法更改系统或其他用户共享的技能', 'SKILL_READ_ONLY');
        const updated = await call('skills/config/write', { path, enabled: body.enabled }) as { effectiveEnabled?: boolean };
        this.assertAccess(key, project);
        if (typeof updated?.effectiveEnabled !== 'boolean') throw unavailable();
        return { skill: { ...skill, enabled: updated.effectiveEnabled } };
      });
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      // 不向客户端泄露其他项目路径、Codex 配置或上游诊断信息。
      throw unavailable();
    } finally {
      if (method !== 'GET') this.writePending = false;
    }
  }
}

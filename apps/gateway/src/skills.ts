import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { UpstreamError } from './cloudcli.js';
import { codexLauncher, withCodexAppServer, type CodexCall } from './codex-rpc.js';
import { NotFound, type CloudProject } from './ownership.js';
import {
  checkEnvironment, denied, directory, discoverSkills, granted, readSkill, skillVersion, unavailable, type SkillScope,
} from './skill-catalog.js';
import { providerDenied, type GatewayState, type KeyRecord } from './state.js';
import type { UserEnvironment } from './user-environment.js';

export { prepareNativeSkills, skillLaunchArgs } from './skill-runtime.js';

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

function newSkill(root: string, { name, content }: ReturnType<typeof skillSpec>) {
  let parent = root;
  directory(parent);
  for (const part of ['.agents', 'skills', name]) {
    parent = join(parent, part);
    try {
      mkdirSync(parent, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (part === name) throw new UpstreamError(409, '此来源已存在同名技能目录', 'SKILL_EXISTS');
    }
    directory(parent);
  }
  const path = join(parent, 'SKILL.md');
  writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
  return path;
}

/** 列表、源码、创建和启停都使用与原生线程相同的用户目录与发现规则。 */
export class CodexSkills {
  private readonly home: string;
  private readonly writes = new Set<string>();

  constructor(
    private readonly state: GatewayState, private readonly codexHome?: string, private readonly bin?: string | false,
    private readonly environment?: (key: KeyRecord) => UserEnvironment | undefined,
  ) {
    this.home = resolve(codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'));
  }

  private assertAccess(key: KeyRecord, project: CloudProject, scope?: SkillScope) {
    const active = this.state.byDigest(key.digest);
    if (!active || active.id !== key.id || active.userId !== key.userId || providerDenied(active, 'codex')) throw denied();
    if (!active.projects.includes(project.path)) throw new NotFound('项目');
    const choices: SkillScope[] = scope ? [scope] : ['user', 'admin', 'repo'];
    if (!choices.some((s) => granted(active, project.path, s))) throw denied();
    return active;
  }

  private async list(call: CodexCall, key: KeyRecord, project: CloudProject, env?: UserEnvironment) {
    const entries = await discoverSkills(call, key, project.path, env);
    if (this.assertAccess(key, project) !== key) throw denied();
    const counts = new Map<string, number>();
    for (const { source, row } of entries) {
      if (source && row.enabled) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
    }
    return entries.flatMap(({ row, source, version }) => {
      if (!source || source === 'system' || !version || !granted(key, project.path, source)) return [];
      const id = createHmac('sha256', key.digest).update(JSON.stringify([project.projectId, row.path])).digest('hex');
      const skill = {
        id, name: row.name, description: row.description, scope: source, enabled: row.enabled,
        canToggle: source !== 'admin',
        ...(row.enabled && (counts.get(row.name) ?? 0) > 1 && { conflict: true }),
        displayName: row.interface?.displayName,
        shortDescription: row.interface?.shortDescription ?? row.shortDescription,
        defaultPrompt: row.interface?.defaultPrompt,
      };
      return [{ skill, path: row.path, version }];
    });
  }

  async request(key: KeyRecord, project: CloudProject | undefined, id: string | undefined,
    method: 'GET' | 'PUT' | 'POST', body: Record<string, unknown>) {
    if (!project) throw new NotFound('项目');
    const active = this.assertAccess(key, project);
    const env = this.environment?.(active);
    checkEnvironment(active, env);
    const home = env?.codexHome ?? this.home;
    const launcher = codexLauncher(this.bin);
    if (!launcher) throw new UpstreamError(503, '服务器尚未安装 Codex', 'SKILLS_UNAVAILABLE');
    if ((method === 'PUT' && !id) || (method === 'POST' && id)) throw new NotFound('接口');
    if (method === 'PUT' && (typeof body.enabled !== 'boolean' || Object.keys(body).length !== 1)) {
      throw new UpstreamError(400, '启用状态无效', 'INVALID_SKILL_STATE');
    }
    const scope = body.scope === undefined ? 'repo' : body.scope;
    if (scope !== 'repo' && scope !== 'user') throw denied();
    if (method === 'POST') this.assertAccess(active, project, scope);
    const spec = method === 'POST' ? skillSpec(body) : undefined;
    // 同一用户的多把 Key 共用启停配置，串行保护该用户的写入，不互相影响其他用户。
    if (method !== 'GET') {
      if (this.writes.has(home)) throw new UpstreamError(409, '另一项技能更改正在保存，请稍后重试', 'SKILLS_BUSY');
      this.writes.add(home);
    }
    try {
      return await withCodexAppServer(launcher, home, !!env || !!this.codexHome, async (call) => {
        const list = () => this.list(call, active, project, env);
        const entries = await list();
        if (spec) {
          this.assertAccess(active, project, scope);
          if (entries.some((e) => e.skill.scope === scope && e.skill.name === spec.name)) {
            throw new UpstreamError(409, '该来源已存在同名技能', 'SKILL_EXISTS');
          }
          const path = newSkill(scope === 'repo' ? project.path : env!.home, spec);
          const created = (await list()).find((entry) => entry.path === path && entry.skill.scope === scope);
          if (!created) throw new UpstreamError(502, 'SKILL.md 已保存，但 Codex 尚未识别，请检查配置后刷新', 'SKILL_NOT_DISCOVERED');
          return { skill: created.skill };
        }
        if (!id) return { skills: entries.map((entry) => entry.skill) };
        const item = entries.find((entry) => entry.skill.id === id);
        if (!item) throw new NotFound('技能');
        const { skill, path, version } = item;
        this.assertAccess(active, project, skill.scope);
        if (method === 'GET') return { skill, content: readSkill(path, version) };
        if (!skill.canToggle) throw new UpstreamError(403, '公共技能仅可由管理员更改', 'SKILL_READ_ONLY');
        if (skillVersion(path) !== version) throw new NotFound('技能');
        const updated = await call('skills/config/write', { path, enabled: body.enabled }) as { effectiveEnabled?: boolean };
        if (this.assertAccess(active, project, skill.scope) !== active || skillVersion(path) !== version) throw denied();
        if (typeof updated?.effectiveEnabled !== 'boolean') throw unavailable();
        if (env) {
          const latest = (await list()).find((entry) => entry.skill.id === id);
          if (!latest || latest.skill.enabled !== updated.effectiveEnabled) throw unavailable();
          return { skill: latest.skill };
        }
        return { skill: { ...skill, enabled: updated.effectiveEnabled } };
      }, 20_000, !!env, env?.env);
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      throw unavailable();
    } finally {
      if (method !== 'GET') this.writes.delete(home);
    }
  }
}

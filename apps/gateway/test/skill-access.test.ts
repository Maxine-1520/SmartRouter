import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodexCall } from '../src/codex-rpc.js';
import * as rpc from '../src/codex-rpc.js';
import { discoverSkills, readSkill, skillVersion, type SkillMetadata } from '../src/skill-catalog.js';
import { prepareNativeSkills, skillLaunchArgs } from '../src/skills.js';
import type { KeyRecord } from '../src/state.js';
import { userEnvironment } from '../src/user-environment.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const lab = mkdtempSync(join(tmpdir(), 'sr-skill-policy-'));
  roots.push(lab);
  const cwd = join(lab, 'project'), home = join(lab, 'home'), publicRoot = join(lab, 'public');
  for (const dir of [cwd, home, publicRoot]) mkdirSync(dir);
  const env = userEnvironment(home, 'a'.repeat(16), publicRoot);
  const key: KeyRecord = {
    id: 'b'.repeat(16), digest: 'b'.repeat(64), projects: [cwd], userId: env.userId,
    createdAt: 1, revokedAt: null, lastUsedAt: null, note: '', providers: ['codex'],
    policy: { codexWorkspaceOnly: true, host: false, files: false, native: true, nativeOnly: true,
      projectSkills: true, personalSkills: true, publicSkills: true },
  };
  const rows: SkillMetadata[] = [];
  const extra: string[][] = [];
  const make = (root: string, name: string, scope: SkillMetadata['scope'], text = 'MARK') => {
    const directory = join(root, name);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'SKILL.md');
    writeFileSync(path, text);
    const row = { name, scope, path, description: name, enabled: true };
    rows.push(row);
    return row;
  };
  const repo = join(cwd, '.agents', 'skills');
  const user = join(home, '.agents', 'skills');
  const system = join(env.codexHome, 'skills', '.system');
  const call: CodexCall = async (method, params) => {
    if (method === 'skills/extraRoots/set') { extra.push((params as { extraRoots: string[] }).extraRoots); return {}; }
    if (method === 'skills/list') return { data: [{ cwd, skills: structuredClone(rows), errors: [] }] };
    if (method === 'config/read') return { config: { skills: { config: [{ name: 'pre-existing', enabled: false }] } } };
    throw Error('未知测试方法');
  };
  return { cwd, env, key, call, extra, make, rows, repo, user, system, publicRoot, lab };
}

describe('Skill 来源与启动保护', () => {
  it('显式引用严格选择来源，插话重新检查状态，拒绝名称歧义和重复输入', async () => {
    const { key, call, cwd, env, make, repo, user, publicRoot, extra } = setup();
    const a = make(repo, 'shared', 'repo'), b = make(user, 'shared', 'user'), c = make(publicRoot, 'shared', 'user');
    await expect(prepareNativeSkills(call, key, cwd, env, '使用 $shared')).rejects.toThrow(/同名/);
    const plan = await prepareNativeSkills(call, key, cwd, env, '$shared@user 和 $shared@repo，再次 $shared@user');
    expect(plan.input.map((s) => s.path)).toEqual([b.path, a.path]);
    expect(extra.at(-1)).toEqual([user, publicRoot]);
    expect((await plan.steer('试用 $shared@admin')).map((s) => s.path)).toEqual([c.path]);
    await expect(plan.steer('$shared')).rejects.toThrow(/同名/);
    await expect(plan.steer('$shared@other')).rejects.toThrow(/来源/);
    expect(await plan.steer('一般变量 $HOME 和金额 $123')).toEqual([]);
    b.enabled = false;
    await expect(plan.steer('$shared@user')).rejects.toThrow(/更改/);
    await expect(prepareNativeSkills(call, key, cwd, env, '$shared@user')).rejects.toThrow(/未启用/);
  });

  it('真实进程未采纳禁用补丁或 CLI 接口不支持时拒绝派发，保留原有配置', async () => {
    const { key, call, cwd, env, make, system, lab, extra } = setup();
    const trusted = make(system, 'builtin', 'system');
    const rogue = make(join(lab, 'outside'), 'rogue', 'user');
    const forged = make(join(lab, 'foreign'), 'fake', 'system');
    const old = make(system, 'old-off', 'system');
    old.enabled = false;
    key.policy = { ...key.policy!, restrictReads: true, projectSkills: false, personalSkills: false, publicSkills: false };
    const spawn = vi.spyOn(rpc, 'withCodexAppServer').mockImplementation(async (_bin, _home, _set, work) => work(call));
    const args = await skillLaunchArgs(['codex'], key, cwd, env);
    expect(spawn).toHaveBeenCalledWith(['codex'], env.codexHome, true, expect.any(Function), 20_000, true, env.env);
    expect(extra.at(-1)).toEqual([]);
    for (const name of ['pre-existing', 'old-off', 'rogue', 'fake']) expect(args.at(-1)).toContain(name);
    expect(args.at(-1)).not.toContain(trusted.name);
    await expect(prepareNativeSkills(call, key, cwd, env, 'hello')).rejects.toThrow(/核实/);
    rogue.enabled = forged.enabled = false;
    const plan = await prepareNativeSkills(call, key, cwd, env, 'hello');
    expect(plan.config).toMatchObject({ skills: { config: expect.arrayContaining([
      { name: 'pre-existing', enabled: false }, { path: rogue.path, enabled: false },
      { path: forged.path, enabled: false }, { path: old.path, enabled: false },
    ]) } });
    await plan.verify();
    for (const unsupported of ['skills/extraRoots/set', 'skills/list', 'config/read']) {
      const missing: CodexCall = async (method, params) => method === unsupported ? undefined : call(method, params);
      await expect(prepareNativeSkills(missing, key, cwd, env, 'hello')).rejects.toThrow(/核实/);
    }
    await expect(skillLaunchArgs(['codex', 'x'.repeat(120_000)], key, cwd, env)).rejects.toThrow(/启动参数上限/);
  });

  it('禁止跨用户借用目录，链接、硬链接和读取前的文件替换均失效', async () => {
    const { key, call, cwd, env, make, repo, user, rows } = setup();
    const item = make(repo, 'paper', 'repo', 'first');
    const old = skillVersion(item.path)!;
    const plan = await prepareNativeSkills(call, key, cwd, env, '$paper');
    expect(readSkill(item.path, old)).toBe('first');
    writeFileSync(item.path, 'second');
    expect(() => readSkill(item.path, old)).toThrow();
    await expect(plan.verify()).rejects.toThrow(/更改/);
    symlinkSync(join(repo, 'paper'), join(user, 'junction'), 'junction');
    rows.push({ ...item, scope: 'user', path: join(user, 'junction', 'SKILL.md') });
    mkdirSync(join(user, 'hard'));
    linkSync(item.path, join(user, 'hard', 'SKILL.md'));
    rows.push({ ...item, scope: 'user', path: join(user, 'hard', 'SKILL.md') });
    expect((await discoverSkills(call, key, cwd, env)).every((entry) => !entry.source)).toBe(true);
    await expect(prepareNativeSkills(call, key, cwd, env, '$paper')).rejects.toThrow(/核实/);
    await expect(prepareNativeSkills(call, key, cwd, { ...env, userId: 'c'.repeat(16) }, '')).rejects.toThrow(/核实/);
    await expect(prepareNativeSkills(call, key, cwd, undefined, '')).rejects.toThrow(/核实/);
  });

  it('额外目录漏报、配置替换及配置硬链接都失败关闭', async () => {
    const { key, call, cwd, env, make, user, rows, lab } = setup();
    make(user, 'mine', 'user');
    const plan = await prepareNativeSkills(call, key, cwd, env, '$mine@user');
    const path = join(env.codexHome, 'config.toml');
    writeFileSync(path, '[[skills.config]]\nname="mine"\nenabled=false\n');
    await expect(plan.verify()).rejects.toThrow(/更改/);
    rows.length = 0;
    await expect(prepareNativeSkills(call, key, cwd, env, '一般对话')).rejects.toThrow(/核实/);
    linkSync(path, join(lab, 'link.toml'));
    await expect(discoverSkills(call, key, cwd, env)).rejects.toMatchObject({ code: 'INVALID_SKILL_DIR' });
  });

  it('旧 Key 限制读取只允许系统来源，不可见技能与不存在的技能表现一致', async () => {
    const { key, call, cwd, make, repo, user, system } = setup();
    delete key.userId;
    key.policy = { nativeOnly: true, native: true, host: false, files: false, codexWorkspaceOnly: true, restrictReads: true };
    const personal = make(user, 'private', 'user');
    const project = make(repo, 'scoped', 'repo');
    make(system, 'builtin', 'system');
    await expect(prepareNativeSkills(call, key, cwd, undefined, '$private')).rejects.toThrow(/核实/);
    personal.enabled = project.enabled = false;
    const secure = await prepareNativeSkills(call, key, cwd, undefined, '$private');
    expect(secure.input).toEqual([]);
    expect(await secure.steer('$private')).toEqual(await secure.steer('$unknown'));
    expect(await secure.steer('$scoped')).toEqual([]);
    await expect(secure.steer('$private@user')).rejects.toThrow(/未获授权/);
    await expect(secure.steer('$unknown@user')).rejects.toThrow(/未获授权/);
    await secure.verify();
  });

  it('目录审核、撤权和环境变动不能绕过执行前复核，旧 Key 常规执行保持兼容', async () => {
    const { key, call, cwd, env, make, repo } = setup();
    const item = make(repo, 'task', 'repo');
    const plan = await prepareNativeSkills(call, key, cwd, env, '$task');
    key.policy!.publicSkills = false;
    await expect(plan.verify()).rejects.toThrow(/更改/);
    delete key.userId;
    delete key.policy!.personalSkills;
    expect(await skillLaunchArgs(['codex'], key, cwd, undefined)).toEqual(['codex']);
    expect((await prepareNativeSkills(call, key, cwd, undefined, '$task')).config).toEqual({});
    key.skillReview = [cwd];
    await expect(prepareNativeSkills(call, key, cwd, undefined, '')).rejects.toThrow(/核实/);
    item.enabled = false;
    const reviewed = await prepareNativeSkills(call, key, cwd, undefined, '');
    await expect(reviewed.steer('$task@repo')).rejects.toThrow(/未启用/);
    key.revokedAt = Date.now();
    await expect(reviewed.verify()).rejects.toThrow(/核实/);
  });
});

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { withCodexAppServer, type CodexCall } from './codex-rpc.js';
import { NativeInputError } from './native-commands.js';
import { checkEnvironment, discoverSkills, type SkillEntry } from './skill-catalog.js';
import { policyOf, providerDenied, type KeyRecord } from './state.js';
import type { UserEnvironment } from './user-environment.js';

type Selector = { path: string; enabled: false } | { name: string; enabled: false };
type SkillInput = { type: 'skill'; name: string; path: string };
const unavailable = () => new NativeInputError('Codex 无法核实本次技能权限，已停止执行。请核对 CLI 版本、用户配置和技能来源。');
const changed = () => new NativeInputError('本轮技能来源、内容或权限已更改，请重新发送。');
const managed = (key: KeyRecord, cwd: string) => !!key.userId || !!policyOf(key).restrictReads || !!key.skillReview?.includes(cwd);

function access(key: KeyRecord, cwd: string, env?: UserEnvironment) {
  const configVersion = checkEnvironment(key, env);
  const p = policyOf(key);
  if (key.revokedAt || !key.projects.includes(cwd) || !p.native || providerDenied(key, 'codex')) throw unavailable();
  return JSON.stringify([key.userId, key.skillReview?.includes(cwd), p.projectSkills, p.personalSkills, p.publicSkills, p.restrictReads, configVersion]);
}

/** 保留原配置的名称选择器以及当前目录之外的禁用记录。-c 覆盖数组时不能恢复原本已停用的条目。 */
async function disabled(call: CodexCall, cwd: string, entries: SkillEntry[]) {
  const result = await call('config/read', { cwd }) as { config?: { skills?: { config?: unknown[] } | null } };
  if (!result?.config || !Object.hasOwn(result.config, 'skills')) throw unavailable();
  const configured = result.config.skills?.config ?? [];
  if (!Array.isArray(configured)) throw unavailable();
  const denied = new Map<string, Selector>();
  for (const item of configured) {
    if (!item || typeof item !== 'object' || !('enabled' in item) || typeof item.enabled !== 'boolean') throw unavailable();
    if (item.enabled) continue;
    if ('path' in item && typeof item.path === 'string' && isAbsolute(item.path)) {
      denied.set(item.path, { path: item.path, enabled: false });
    } else if ('name' in item && typeof item.name === 'string' && item.name) {
      denied.set('name:' + item.name, { name: item.name, enabled: false });
    } else throw unavailable();
  }
  for (const entry of entries) {
    const { path, enabled } = entry.row;
    if (!enabled || !entry.permitted) denied.set(path, { path, enabled: false });
  }
  return [...denied.values()];
}

async function checked<T>(work: () => Promise<T>) {
  try { return await work(); }
  catch (error) {
    if (error instanceof NativeInputError) throw error;
    throw unavailable();
  }
}

/**
 * 使用同一用户目录预检，再把禁用项作为本次进程的配置覆盖传给真实线程。
 * skills/list 不反映 thread/start.config，因此只在启动参数中设定才能在模型调用前做独立复核。
 * 不写入共享配置，不影响同一用户的其他 Key。
 */
export async function skillLaunchArgs(
  launcher: string[], key: KeyRecord, cwd: string, env?: UserEnvironment, codexHome?: string,
): Promise<string[]> {
  if (!managed(key, cwd) && !env) return launcher;
  return checked(async () => {
    const before = access(key, cwd, env);
    const home = env?.codexHome ?? resolve(codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'));
    const selectors = await withCodexAppServer(launcher, home, !!env || !!codexHome, async (call) =>
      disabled(call, cwd, await discoverSkills(call, key, cwd, env)), 20_000, true, env?.env);
    if (before !== access(key, cwd, env)) throw changed();
    const toml = selectors.map((selector) => {
      const [field, value] = 'path' in selector ? ['path', selector.path] : ['name', selector.name];
      if (/[\x00-\x1f\x7f\ud800-\udfff]/u.test(value!)) throw unavailable();
      return '{' + field + '=' + JSON.stringify(value) + ',enabled=false}';
    });
    const args = [...launcher, '-c', 'skills.config=[' + toml.join(',') + ']'];
    // Windows 的命令行上限含转义、启动器和末尾 app-server 参数；Linux 也限制单个 argv 长度。
    if (process.platform === 'win32' ? JSON.stringify(args).length > 30_000 : Buffer.byteLength(JSON.stringify(args)) > 112 * 1024) {
      throw new NativeInputError('技能禁用清单超出系统启动参数上限。请管理员清理多余的技能来源后重试。');
    }
    return args;
  });
}

function selected(display: string, entries: SkillEntry[]): SkillInput[] {
  const inputs = new Map<string, SkillInput>();
  for (const match of display.matchAll(/(?:^|[^\w$\\])\$([a-z0-9]+(?:-[a-z0-9]+)*)(?:@([\w-]+))?(?![\w-])/gu)) {
    const [, name, qualifier] = match;
    // 不可见条目与不存在的技能相同处理，以免手写引用成为探测其他用户技能的渠道。
    const known = entries.filter(({ row, permitted }) => permitted && row.name === name);
    // 一般文本里的变量和金额不作技能处理。带来源的引用必须能解析。
    if (!known.length && !qualifier) continue;
    const candidates = known.filter((entry) => entry.row.enabled &&
      (!qualifier || qualifier === entry.source));
    if (candidates.length > 1) throw new NativeInputError('存在同名技能，请明确使用 $' + name + '@user、@admin 或 @repo。');
    if (!candidates.length) throw new NativeInputError('指定的技能未启用、未获授权或来源不可用。');
    const { row, source } = candidates[0]!;
    if (source && source !== 'system') inputs.set(row.path, { type: 'skill', name: row.name, path: row.path });
  }
  return [...inputs.values()];
}

function signature(entries: SkillEntry[]) {
  return JSON.stringify(entries.map(({ row, source, version }) =>
    JSON.stringify([row.path, row.name, row.enabled, row.scope, source, version])).sort());
}

export async function prepareNativeSkills(call: CodexCall, key: KeyRecord, cwd: string, env: UserEnvironment | undefined, display: string) {
  if (!managed(key, cwd) && !env) {
    return { config: {} as Record<string, unknown>, input: [] as SkillInput[], verify: async () => {},
      steer: async (_display: string): Promise<SkillInput[]> => [] };
  }
  return checked(async () => {
    const before = access(key, cwd, env);
    const scan = async () => {
      const entries = await discoverSkills(call, key, cwd, env);
      if (entries.some((item) => item.row.enabled && !item.permitted)) throw unavailable();
      if (before !== access(key, cwd, env)) throw changed();
      return entries;
    };
    const entries = await scan();
    const config = { skills: { config: await disabled(call, cwd, entries) } };
    const input = selected(display, entries);
    const snapshot = signature(entries);
    const verify = () => checked(async () => {
      if (signature(await scan()) !== snapshot) throw changed();
    });
    const steer = async (text: string) => {
      await verify();
      return selected(text, entries);
    };
    return { config, input, verify, steer };
  });
}

import { randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parsePublicSkill, type PublicSkill, type PublicSkills } from '../../../packages/core/src/users.js';
import { UpstreamError } from './cloudcli.js';
import { atomicWrite, digestOf, type GatewayState, type KeyRecord } from './state.js';

export interface UserEnvironment {
  userId: string;
  isolated?: true;
  home: string;
  codexHome: string;
  publicRoot: string;
  env: NodeJS.ProcessEnv;
}

function ensureDirectory(parent: string, ...parts: string[]) {
  let path = resolve(parent);
  for (const part of parts) {
    path = join(path, part);
    if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || relative(path, realpathSync.native(path))) {
      throw Error('用户目录须为独立的真实目录');
    }
  }
  return path;
}

const maxCatalog = 2 * 1024 * 1024;
const render = (s: PublicSkill) => '---\nname: ' + JSON.stringify(s.name) + '\ndescription: ' +
  JSON.stringify(s.description) + '\n---\n\n' + s.instructions + '\n';

/** 管理通道写入只读快照，原子切换清单。普通用户不提交来源目录，也不能更改公共技能配置。 */
export class PublicCatalog {
  private current: PublicSkills;
  private readonly dir: string;
  private readonly path: string;
  constructor(stateDir: string) {
    this.dir = join(stateDir, 'public-skills');
    this.path = join(this.dir, 'catalog.json');
    this.current = { revision: 0, skills: [] };
    if (existsSync(this.path)) {
      ensureDirectory(stateDir, 'public-skills');
      const stat = lstatSync(this.path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxCatalog) throw Error('公共技能清单无效');
      const value = JSON.parse(readFileSync(this.path, 'utf8')) as PublicSkills;
      if (!Number.isSafeInteger(value.revision) || value.revision < 1 || !Array.isArray(value.skills)) throw Error('公共技能清单无效');
      this.current = { revision: value.revision, skills: value.skills.map(parsePublicSkill) };
    }
  }

  list() { return structuredClone(this.current); }

  publish(request: Record<string, unknown>) {
    if (request.revision !== this.current.revision) throw Error('公共技能已变化，请刷新后重新核对');
    if ((request.skill === undefined) === (request.remove === undefined)) throw Error('请选择一项公共技能操作');
    const next = this.list();
    if (request.skill !== undefined) {
      const skill = parsePublicSkill(request.skill);
      next.skills = [...next.skills.filter(s => s.name !== skill.name), skill];
    } else {
      if (!next.skills.some(s => s.name === request.remove)) throw Error('该公共技能不存在');
      next.skills = next.skills.filter(s => s.name !== request.remove);
    }
    next.revision++;
    const data = JSON.stringify(next);
    if (Buffer.byteLength(data) > maxCatalog || next.skills.length > 128) throw Error('公共技能最多 128 项，清单上限 2 MiB');
    this.snapshot(next);
    atomicWrite(this.path, data);
    this.current = next;
    return this.list();
  }

  root() { return this.snapshot(this.current); }

  /** 独立服务只从当前控制连接读取已授权的公共内容，不向上游回传本地文件。 */
  mirror(catalog: PublicSkills) {
    const value = { revision: catalog.revision, skills: catalog.skills.map(parsePublicSkill) };
    this.snapshot(value);
    this.current = value;
  }

  private snapshot(catalog: PublicSkills): string {
    const dir = ensureDirectory(join(this.dir, '..'), 'public-skills');
    const release = digestOf(JSON.stringify(catalog));
    const root = join(dir, release);
    if (!existsSync(root)) {
      const staging = join(dir, '.new-' + randomUUID());
      mkdirSync(staging, { mode: 0o700 });
      try {
        for (const skill of catalog.skills) {
          const path = join(staging, skill.name);
          mkdirSync(path, { mode: 0o755 });
          writeFileSync(join(path, 'SKILL.md'), render(skill), { flag: 'wx', mode: 0o444 });
        }
        renameSync(staging, root);
      } catch (e) {
        rmSync(staging, { recursive: true, force: true });
        throw e;
      }
    }
    const mismatch = () => Error('公共技能快照已变化，请管理员核查');
    if (relative(root, realpathSync.native(root)) || !lstatSync(root).isDirectory() || readdirSync(root).length !== catalog.skills.length) throw mismatch();
    for (const skill of catalog.skills) {
      const path = join(root, skill.name), file = join(path, 'SKILL.md');
      if (!lstatSync(path).isDirectory() || readdirSync(path).length !== 1) throw mismatch();
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024 || readFileSync(file, 'utf8') !== render(skill)) throw mismatch();
    }
    return root;
  }
}

/** 只继承启动运行时所需的环境变量，不复制网关或管理员的模型、SSH、登录配置。 */
export function userEnvironment(home: string, userId: string, publicRoot: string): UserEnvironment {
  const codexHome = ensureDirectory(home, '.codex');
  const tmp = ensureDirectory(home, 'tmp');
  ensureDirectory(home, '.agents', 'skills');
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'COMSPEC', 'LANG', 'LC_ALL', 'TZ', 'TERM']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    XDG_CONFIG_HOME: ensureDirectory(home, '.config'), XDG_CACHE_HOME: ensureDirectory(home, '.cache'),
    XDG_DATA_HOME: ensureDirectory(home, '.local', 'share'), XDG_STATE_HOME: ensureDirectory(home, '.local', 'state'),
    LOCALAPPDATA: ensureDirectory(home, 'AppData', 'Local'), APPDATA: ensureDirectory(home, 'AppData', 'Roaming'),
  });
  return { userId, home, codexHome, publicRoot, env };
}

export class UserEnvironments {
  readonly catalog: PublicCatalog;
  constructor(private readonly state: GatewayState, private readonly stateDir: string, private readonly worker?: { userId: string; home: string }) {
    this.catalog = new PublicCatalog(stateDir);
  }

  /** 未迁移的 Key 沿用原环境；已分配的 Key 永不退回原环境。 */
  forKey(key: KeyRecord): UserEnvironment | undefined {
    if (!key.userId) return;
    const current = this.state.byDigest(key.digest);
    if (!current || current.id !== key.id || current.userId !== key.userId) {
      throw new UpstreamError(403, '用户或凭据已失效', 'USER_DISABLED');
    }
    const user = this.state.user(key.userId);
    if (user.account && user.id !== this.worker?.userId) throw new UpstreamError(503, 'Linux 执行服务尚未就绪，请管理员核对映射', 'USER_UNAVAILABLE');
    try {
      const home = this.worker?.home ?? ensureDirectory(this.stateDir, 'users', user.id, 'home');
      const env = userEnvironment(home, user.id, this.catalog.root());
      if (this.worker) env.isolated = true;
      return env;
    } catch {
      throw new UpstreamError(503, '无法核对用户目录或公共技能，请管理员检查', 'USER_UNAVAILABLE');
    }
  }
}

import { join, relative, resolve, sep } from 'node:path';
import type { Gateway } from './server.js';
import { executionRoot } from './execution-profile.js';
import { managedProjectPath } from './ownership.js';
import { userId } from './gateway-users.js';

const pools = ['claude','codex','agy'] as const;
type Runtime = ReturnType<Gateway['perKeyRuntime']>;
type Project = { projectId: string; displayName: string; path: string; sessions: number; owner: string | null; executionKeyId?: string };

/** 运行与排队由中央名额决定。只合并本用户 Key 的后台任务数。 */
export async function withBackground(gateway: Gateway, runtime: Runtime) {
  const { pool, state } = gateway;
  if (!pool) return runtime;
  const none = () => ({ active:0, queued:0, background:0 });
  await Promise.all(state.directory.users.map(async u => {
    if (!u.account || pool.status(u).state !== 'online') return;
    try {
      const data = await pool.read(u,'background') as Runtime;
      for (const [id, value] of Object.entries(data)) {
        if (!userId(id) || state.byId(id).userId !== u.id || !state.user(u.id).enabled) continue;
        const counts = pools.map(provider => value?.byProvider?.[provider]?.background);
        if (!counts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000)) continue;
        const row = runtime[id] ??= { ...none(), byProvider: {claude:none(),codex:none(),agy:none()} };
        row.background = 0;
        for (const p of pools) {
          row.byProvider[p].background = value.byProvider[p].background;
          row.background += row.byProvider[p].background;
        }
      }
    } catch { /* 离线状态由用户目录显示，中央名额仍是即时值。 */ }
  }));
  return runtime;
}

export async function executionProjects(gateway: Gateway) {
  const { pool, state } = gateway;
  if (!pool) return [];
  const batches = await Promise.allSettled(state.directory.users.map(async user => {
    if (!user.account || pool.status(user).state !== 'online') return [];
    const base = join(executionRoot(user.id),'projects');
    const list = await pool.read(user,'projects');
    if (!Array.isArray(list) || list.length > 10_000 || !state.user(user.id).enabled) return [];
    const keys = new Set(state.keys().filter(k => k.userId === user.id).map(k => k.id));
    const verified: Project[] = [];
    for (const p of list as Project[]) {
      if (!p || typeof p.path !== 'string' || resolve(p.path) !== p.path ||
          typeof p.displayName !== 'string' || p.displayName.length > 256 || /[\x00-\x1f]/.test(p.displayName) ||
          typeof p.projectId !== 'string' || !/^[\w-]{1,2048}$/.test(p.projectId) ||
          !Number.isSafeInteger(p.sessions) || p.sessions < 0 || p.sessions > 10_000_000) continue;
      const id = relative(base,p.path).split(sep)[0]!;
      if (!keys.has(id) || !managedProjectPath(base,id,p.path)) continue;
      const owner = state.ownerOfProject(p.path)?.id ?? null;
      if (owner && owner !== id) continue;
      verified.push({ path:p.path, projectId:p.projectId, displayName:p.displayName, sessions:p.sessions, owner, executionKeyId:id });
    }
    return verified;
  }));
  return batches.flatMap(batch => batch.status === 'fulfilled' ? batch.value : []);
}

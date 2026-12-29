import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexLauncher, withCodexAppServer, type CodexCall } from './codex-rpc.js';

const rows = (x: unknown) => Array.isArray(x) ? x.filter(v => v && typeof v === 'object') as Record<string, unknown>[] : [];

export async function nativeModels(call: CodexCall) {
  const page = await call('model/list', { limit: 100, includeHidden: false }) as Record<string, unknown>;
  return rows(page.data).flatMap(m => {
    const value = m.model ?? m.id;
    if (typeof value !== 'string' || !/^[a-z0-9._/-]{1,150}$/i.test(value) || m.hidden) return [];
    const levels = new Set(rows(m.supportedReasoningEfforts).map(e => e.reasoningEffort)
      .filter((v): v is string => typeof v === 'string' && /^[a-z0-9_-]{1,40}$/i.test(v)));
    const base = m.defaultReasoningEffort;
    const fallback = typeof base === 'string' && levels.has(base) && base !== 'persistent' ? base : undefined;
    return [{ value, label: typeof m.displayName === 'string' ? m.displayName : value,
      effort: { default: fallback, values: [...levels].map(value => ({ value })) }, preferred: m.isDefault === true }];
  }).sort((a, b) => Number(b.preferred) - Number(a.preferred));
}

/** 一台网关共用一个 Codex 安装。并发打开对话时只启动一个短时查询进程。 */
export class NativeModelList {
  private cache?: { expires: number; pending: ReturnType<typeof nativeModels> };
  list(bin?: string | false, home?: string) {
    if (this.cache && this.cache.expires > Date.now()) return this.cache.pending;
    const launcher = codexLauncher(bin);
    if (!launcher) return Promise.resolve([]);
    const pending = withCodexAppServer(launcher, home ?? join(homedir(), '.codex'), !!home, nativeModels, 8000, true)
      .catch(() => []);
    this.cache = { expires: Date.now() + 60_000, pending };
    return pending;
  }
}

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexLauncher, withCodexAppServer } from './codex-rpc.js';
import type { GatewayConfig } from './server.js';

type Config = Pick<GatewayConfig, 'codexHome' | 'codexBin'>;
type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const visible = (row: Row) =>
  (row.hidden === undefined || row.hidden === false) && (row.disabled === undefined || row.disabled === false) &&
  (row.enabled === undefined || row.enabled === true) && (row.available === undefined || row.available === true);
const valid = (value: unknown): value is string => typeof value === 'string' && /^[^\s\x00-\x1f\x7f]{1,256}$/.test(value);

function stamp(file: string) {
  try {
    const s = statSync(file, { bigint: true });
    return [s.ino, s.ctimeNs, s.mtimeNs, s.size].join(':');
  } catch {
    return '';
  }
}

/** Discovery is advisory. The runtime must recheck availability at turn/start. */
export class CodexTiers {
  private cached?: { revision: string; until: number; models: ReadonlySet<string> };
  private pending?: Promise<ReadonlySet<string>>;

  constructor(private readonly config: Config) {}

  private revision() {
    // Only metadata is needed to invalidate cached results on account/config changes.
    const home = this.config.codexHome ?? join(homedir(), '.codex');
    const bin = codexLauncher(this.config.codexBin)?.at(-1);
    return [home, stamp(join(home, 'auth.json')), stamp(join(home, 'config.toml')), bin, bin && stamp(bin)].join('\n');
  }

  async priority(): Promise<ReadonlySet<string>> {
    const revision = this.revision();
    if (this.cached?.revision === revision && this.cached.until > Date.now()) return new Set(this.cached.models);
    if (!this.pending) {
      this.pending = this.lookup().catch(() => new Set<string>()).then(models => {
        if (revision !== this.revision()) return new Set<string>();
        this.cached = { revision, until: Date.now() + (models.size ? 30_000 : 5_000), models };
        return models;
      }).finally(() => { this.pending = undefined; });
    }
    return new Set(await this.pending);
  }

  private async lookup() {
    const launcher = codexLauncher(this.config.codexBin);
    const home = this.config.codexHome;
    if (!launcher) return new Set<string>();
    return withCodexAppServer(launcher, home ?? join(homedir(), '.codex'), !!home, async call => {
      // model/list can advertise Fast even on a logged-out machine or when explicitly disabled.
      const auth = await call('account/read', { refreshToken: false });
      if (!object(auth) || !object(auth.account) || (auth.account.type !== 'chatgpt' && auth.account.type !== 'apiKey')) return new Set<string>();
      const config = await call('config/read', { includeLayers: false });
      if (!object(config) || !object(config.config)) return new Set<string>();
      const flags = config.config.features;
      if (flags != null && (!object(flags) || (flags.fast_mode !== undefined && flags.fast_mode !== true))) return new Set<string>();
      const seen = new Set<string>();
      const models = new Set<string>();
      const denied = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 8; page++) {
        const response = await call('model/list', { includeHidden: false, limit: 100, ...(cursor && { cursor }) });
        if (!object(response) || !Array.isArray(response.data)) return new Set<string>();
        for (const row of response.data) {
          if (!object(row)) continue;
          const priority = visible(row) && Array.isArray(row.serviceTiers) &&
            row.serviceTiers.some(tier => object(tier) && tier.id === 'priority' && visible(tier));
          for (const name of [row.model, row.id].filter(valid)) {
            if (!priority) denied.add(name);
            if (priority && !denied.has(name)) models.add(name);
            else models.delete(name);
          }
        }
        const next = response.nextCursor;
        if (next == null || next === '') return models;
        if (typeof next !== 'string' || next.length > 2048 || seen.has(next)) break;
        cursor = next;
        seen.add(cursor);
      }
      return new Set<string>();
    }, 3_000, {
      maxOutputBytes: 2 * 1024 * 1024,
      onInitialized: info => {
        if (!object(info) || typeof info.userAgent !== 'string' || !/^smartrouter-gateway\/0\.180\.0(?: |$)/.test(info.userAgent)) {
          throw new Error('Codex 版本不支持单轮速度设置');
        }
      },
    });
  }
}

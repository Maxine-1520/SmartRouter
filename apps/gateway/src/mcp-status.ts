import { homedir } from 'node:os';
import { join } from 'node:path';
import { UpstreamError, type CloudCli, type CodexStatus } from './cloudcli.js';
import { codexLauncher, withCodexAppServer } from './codex-rpc.js';
import { providerDenied, type GatewayState, type KeyRecord } from './state.js';

type Config = { codexHome?: string; codexBin?: string | false; mcpServersByKey?: Record<string, string[]> };
type Server = { name: string; authStatus: string; tools: string[]; toolCount: number };
type Report = { servers: Server[]; truncated?: true };
type Scope = '*' | string[];
const AUTH = new Set(['unknown', 'unsupported', 'notLoggedIn', 'bearerToken', 'oAuth']);
const MAX_SERVERS = 16;
const MAX_TOOLS = 64;

function safeName(raw: unknown): raw is string {
  return typeof raw === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(raw) &&
    !/^(?:sk-|github_pat_|gh[oprsu]_|xox[baprs]-|AKIA|bearer[_-]|[a-f0-9]{32,}$)/i.test(raw);
}

// The worker account is shared. With more than one key, discover each authorized
// server by exact name. Filtering an unscoped reply alone would start other servers.
function scopeFor(state: GatewayState, config: Config, key: KeyRecord): Scope | undefined {
  const current = state.byDigest(key.digest);
  if (!current || current.id !== key.id || providerDenied(current)) return;
  const policy = config.mcpServersByKey;
  if (policy === undefined) return state.keys().length === 1 ? '*' : undefined;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || !Object.hasOwn(policy, key.id)) return;
  const names = policy[key.id];
  if (!Array.isArray(names) || !names.length || !names.every(safeName)) return;
  return [...new Set(names)];
}

function supported(status: CodexStatus | null) {
  // Older versions may ignore serverName and connect to every configured server.
  return status?.installed === true && status.authenticated === true && status.installedVersion === '0.180.0';
}

const denied = () => new UpstreamError(403, '当前 Key 未获授权查看 MCP 状态', 'MCP_STATUS_DENIED');
const unavailable = () => new UpstreamError(409, '当前服务器暂不支持查询 MCP 状态', 'MCP_STATUS_UNAVAILABLE');

export class CodexMcpStatus {
  private active?: { keyId: string; control: AbortController };
  constructor(private state: GatewayState, private cloud: CloudCli, private config: Config) {}

  available(key: KeyRecord, status: CodexStatus | null) {
    return !!(supported(status) && codexLauncher(this.config.codexBin) && scopeFor(this.state, this.config, key));
  }

  cancel(keyId?: string) {
    if (this.active && (!keyId || this.active.keyId === keyId)) this.active.control.abort();
  }

  async read(key: KeyRecord, control: AbortController): Promise<Report> {
    const scope = scopeFor(this.state, this.config, key);
    if (!scope) throw denied();
    if (this.active) throw new UpstreamError(429, '正在查询 MCP 状态，请稍后重试', 'MCP_STATUS_BUSY');
    const { signal } = control;
    const check = () => {
      if (JSON.stringify(scopeFor(this.state, this.config, key)) !== JSON.stringify(scope)) throw denied();
      signal.throwIfAborted();
    };
    this.active = { keyId: key.id, control };
    const timer = setTimeout(() => control.abort(), 15_000);
    try {
      check();
      const launcher = codexLauncher(this.config.codexBin);
      if (!launcher) throw unavailable();
      const aborted = new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
      if (!supported(await Promise.race([this.cloud.codexStatus(), aborted]))) throw unavailable();
      check();
      const home = this.config.codexHome;
      const result = await withCodexAppServer(launcher, home ?? join(homedir(), '.codex'), !!home, async call => {
        const report: Report = { servers: [] };
        const servers = scope === '*' ? [undefined] : scope.slice(0, MAX_SERVERS);
        if (scope !== '*' && scope.length > MAX_SERVERS) report.truncated = true;
        for (const serverName of servers) {
          check();
          const page = await call('mcpServerStatus/list', {
            detail: 'toolsAndAuthOnly', limit: serverName ? 1 : MAX_SERVERS, ...(serverName && { serverName }),
          }) as { data?: Array<{ name?: unknown; authStatus?: unknown; tools?: unknown }>; nextCursor?: unknown };
          check();
          if (!Array.isArray(page?.data)) throw unavailable();
          if (page.nextCursor) report.truncated = true;
          for (const entry of page.data) {
            const name = entry?.name;
            if (serverName && name !== serverName) continue;
            if (!safeName(name) || report.servers.length >= MAX_SERVERS) {
              report.truncated = true;
              continue;
            }
            if (report.servers.some(s => s.name === name)) continue;
            const authStatus = typeof entry.authStatus === 'string' && AUTH.has(entry.authStatus) ? entry.authStatus : 'unknown';
            const keys = entry.tools && typeof entry.tools === 'object' && !Array.isArray(entry.tools) ? Object.keys(entry.tools) : [];
            const tools = keys.filter(safeName).sort().slice(0, MAX_TOOLS);
            if (keys.length !== tools.length) report.truncated = true;
            report.servers.push({ name, authStatus, tools, toolCount: keys.length });
          }
        }
        return report;
      }, 15_000, { signal, waitForClose: true, maxOutputBytes: 2 * 1024 * 1024 });
      check();
      return result;
    } catch (err) {
      if (!scopeFor(this.state, this.config, key)) throw denied();
      if (signal.aborted) throw new UpstreamError(504, 'MCP 查询已取消或超时', 'MCP_STATUS_TIMEOUT');
      if (err instanceof UpstreamError) throw err;
      // Never include raw MCP errors, connection details or credentials in a reply.
      throw new UpstreamError(502, '无法读取 MCP 状态，请检查服务器连接', 'MCP_STATUS_FAILED');
    } finally {
      clearTimeout(timer);
      this.active = undefined;
    }
  }
}

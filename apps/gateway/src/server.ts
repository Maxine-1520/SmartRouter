import { readFileSync, unlinkSync, chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve as resolvePath } from 'node:path';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { Admission } from './admission.js';
import { CodexTiers } from './tiers.js';
import { ChatHub, deferredCodexOptions } from './chat.js';
import { hostGuidance, serverGuidance } from './hostssh.js';
import { Interjections } from './interject.js';
import { StopGuard } from './stopguard.js';
import { CloudCli, UpstreamError, supportsCodexContext, supportsCodexGoals, supportsNativeTurns } from './cloudcli.js';
import { CodexGoals } from './goals.js';
import { CodexCompactions } from './compact.js';
import { HostSsh } from './hostssh.js';
import { Tunnels } from './tunnel.js';
import { CodexUsageIndex, summarize, type UsageRecord } from './usage.js';
import { QuotaProbe, readCodexQuota, type QuotaView } from './quota.js';
import { codexLauncher } from './codex-rpc.js';
import { Ownership, NotFound, type CloudProject } from './ownership.js';
import { CodexSkills } from './skills.js';
import { CodexMcpStatus } from './mcp-status.js';
import { GatewayState, USD_CNY, digestOf, providerDenied, providersOf, validFolder, type KeyRecord } from './state.js';

import { adminSocketPath, Certificates, RETRY_MS, type TlsStatus } from './cert.js';
import type { AcmeOptions, IssuedCert } from './acme.js';
import { WEB_ASSETS } from './webassets.generated.js';
import { gunzipSync, gzip } from 'node:zlib';
import { GATEWAY_VERSION } from './version.js';
import { UploadStore } from './uploads.js';
import { HISTORY_IMAGE_PREFIX, HistoryImages, imageDigest, parseImageDataUrl } from './historyimages.js';

export { GATEWAY_VERSION };

export interface GatewayConfig {
  listen: { host: string; port: number };
  stateDir: string;
  workRoot: string;
  cloudcli: { baseUrl: string; username: string; password: string };
  /** 客户端访问网关用的公网地址，例如 https://203.0.113.10；签发 Key 时写入凭证，证书也按其中的 IP 申请 */
  publicOrigin?: string;
  /**
   * 证书来源：acme（默认）＝ 向 Let's Encrypt 为公网 IP 申请并自动续期，需要 80 端口应答验证；
   * static ＝ 直接用状态目录里的 cert.pem / key.pem（仅测试）。
   */
  tls?: 'acme' | 'static';
  /** 80 端口：Let's Encrypt 验证 + 其余请求跳转到 https。默认 80 */
  httpPort?: number;
  /** ACME 目录地址（默认 Let's Encrypt 正式环境） */
  acmeDirectory?: string;
  /** 仅测试：替代向 Let's Encrypt 申请证书的过程 */
  acmeObtain?: (opts: AcmeOptions) => Promise<IssuedCert>;
  /** 本机远程控制的 SSH 配置目录，默认 ~/.ssh/claudefans-hosts */
  sshDir?: string;
  /** 客户端全部掉线多久后停止该 Key 的任务（毫秒），默认 45 秒 */
  offlineStopMs?: number;
  /** Codex 的配置目录（登记插话钩子），默认 ~/.codex */
  codexHome?: string;
  /** Codex 对话记录目录（用量统计），默认 <codexHome>/sessions */
  codexSessionsDir?: string;
  /** Codex 程序（登记钩子时用来确认信任）：可执行文件或 codex.js；默认用 CloudCLI 自带的，false 表示不登记 */
  codexBin?: string | false;
  /** 管理员按 Key ID 指定允许查询状态的 MCP 服务器名。 */
  mcpServersByKey?: Record<string, string[]>;
  /** 停止兜底各步骤的时间点（毫秒），测试时缩短 */
  stopSteps?: number[];
  /** 停止单个后台任务后的复查时间（测试时缩短） */
  taskStopSteps?: number[];
  /** CloudCLI 存放附件的目录（到期清理只删这里的文件），默认 ~/.cloudcli/assets */
  assetsDir?: string;
  /** iPhone 网页版的文件（测试时注入；默认用打包时嵌入的） */
  webAssets?: Record<string, { type: string; gz: string }>;
}

interface CreatedSession {
  sessionId: string;
  provider: string;
  projectPath: string;
  sessionName?: string;
}

interface ArchivedSession {
  sessionId: string;
  provider: string;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  lastActivity: string | null;
  isProjectArchived: boolean;
}

function requireCodex(key: KeyRecord): void {
  if (key.revokedAt) throw new UpstreamError(401, 'Key 无效或已撤销', 'KEY_INVALID');
  const denied = providerDenied(key);
  if (denied) throw new UpstreamError(403, denied, 'PROVIDER_DENIED');
}

function onlyCodex(provider: unknown): void {
  if (provider !== undefined && provider !== 'codex') throw new UpstreamError(400, '仅支持 Codex', 'INVALID_PROVIDER');
}

/** 新建/分支必须由上游回报同一项目的 Codex 应用会话，避免旧版服务默认到其他引擎。 */
function confirmSession(own: Ownership, created: CreatedSession, path: string): CreatedSession {
  if (created?.provider !== 'codex' || created.projectPath !== path) {
    throw new UpstreamError(502, 'CloudCLI 未返回此项目的 Codex 会话，请检查服务器版本', 'INVALID_SESSION');
  }
  own.rememberSession(created.sessionId, path);
  own.invalidate();
  return created;
}

const CAPABILITIES = { fork: true, archiveRestore: true, serverOnly: true, standalone: true, skills: true, edit: true, codexQuota: true };

/**
 * JSON 响应。较大的（对话记录一页常有几百 KB）在客户端接受 gzip 时压缩，经跨境线路传输时快得多；
 * 压缩在线程池里做，不卡住网关。旧版电脑客户端不带 accept-encoding，照旧收到原文。
 */
const json = (res: ServerResponse, status: number, body: unknown) => {
  const text = Buffer.from(JSON.stringify(body));
  const headers: Record<string, string | number> = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', vary: 'accept-encoding' };
  if (text.length < 2048 || !/\bgzip\b/.test(String(res.req?.headers['accept-encoding'] ?? ''))) {
    res.writeHead(status, { ...headers, 'content-length': text.length });
    return void res.end(text);
  }
  gzip(text, { level: 5 }, (error, packed) => {
    if (res.headersSent || res.destroyed) return;
    if (error) {
      res.writeHead(status, { ...headers, 'content-length': text.length });
      return void res.end(text);
    }
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip', 'content-length': packed.length });
    res.end(packed);
  });
};

/** 对话记录里工具调用的参数和输出，界面最多显示前 4000 字（util.ts 的 shortJson）：超出的部分不必传给客户端 */
const CLIP = 3_970;
/** 这几个工具的参数由界面完整显示（问答、待办清单、计划），不截 */
const SHOWN_IN_FULL = new Set(['AskUserQuestion', 'TodoWrite', 'ExitPlanMode']);
function clipStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > CLIP ? `${value.slice(0, CLIP)}\n…（共 ${value.length} 字，已截断）` : value;
  if (depth > 8 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => clipStrings(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipStrings(v, depth + 1)]));
}
/** 一页对话记录：截短工具的大段输出（命令输出、读到的文件、截图的 Base64……），只发界面会显示的部分 */
export function slimHistory(page: unknown, image?: ImageRef): unknown {
  const messages = (page as { messages?: unknown })?.messages;
  if (!Array.isArray(messages)) return page;
  return {
    ...(page as object),
    messages: messages.map((m: Record<string, unknown>) => {
      if (m && typeof m === 'object' && image && Array.isArray(m.images)) return { ...m, images: m.images.map((a: unknown) => imageByPath(a, image)) };
      if (!m || typeof m !== 'object' || (m.kind !== 'tool_use' && m.kind !== 'tool_result')) return m;
      const out = { ...m };
      if (out.toolResult !== undefined) out.toolResult = clipStrings(out.toolResult);
      if (m.kind === 'tool_result' && out.content !== undefined) out.content = clipStrings(out.content);
      if (out.toolInput !== undefined && !SHOWN_IN_FULL.has(String(m.toolName))) out.toolInput = clipStrings(out.toolInput);
      return out;
    }),
  };
}
/** 把对话记录里的一张 Base64 图片换成路径（找不到合适的路径返回 undefined） */
export type ImageRef = (type: string, base64: string) => { path: string; name?: string } | undefined;
/** 用户消息里的图片：Base64 换成路径（客户端按路径取一次并缓存），其余原样 */
function imageByPath(a: unknown, image: ImageRef): unknown {
  const data = (a as { data?: unknown } | null)?.data;
  if (typeof data !== 'string') return a;
  const parsed = parseImageDataUrl(data);
  const ref = parsed && image(parsed.type, parsed.base64);
  if (!ref) return a;
  const { data: _drop, ...rest } = a as Record<string, unknown>;
  return { name: ref.name ?? '图片', ...rest, path: ref.path };
}
/** 搜索结果里第一处命中的上下文片段（最多 160 字）。 */
const firstSnippet = (session: { matches?: unknown }): string | undefined => {
  const m = Array.isArray(session.matches) ? (session.matches[0] as { snippet?: unknown } | undefined) : undefined;
  return typeof m?.snippet === 'string' ? m.snippet.slice(0, 160) : undefined;
};
interface ScheduledMessage {
  id: string;
  sessionId: string;
  content: string;
  options?: Record<string, unknown>;
  scheduledFor: string;
  status: string;
  failureReason?: string | null;
  createdAt?: string;
}

/** 给客户端看的定时消息：去掉网关附加的本机远程控制说明。 */
const stripScheduled = (m: ScheduledMessage) => ({
  id: m.id,
  sessionId: m.sessionId,
  content: ((String(m.content ?? '').split('\n\n本机是 ')[0] ?? '').split('\n\n这台服务器（VPS）')[0] ?? '').split('\n\n用户正在手机上对话')[0] ?? '',
  // 旧版定时任务已由 CloudCLI 独立持久化。只提示风险，不泄漏选项、修改或重复提交旧任务。
  fullAccess: m.options?.permissionMode === 'bypassPermissions' || undefined,
  scheduledFor: m.scheduledFor,
  status: m.status,
  failureReason: m.failureReason ?? null,
  createdAt: m.createdAt,
});
/** 还没人手动查过额度时给客户端的回复 */
const NO_QUOTA_VALUE = { state: 'unavailable', reason: '尚未查询 Codex 额度，请手动刷新', at: 0 } as const;
const NO_QUOTA: QuotaView = { ...NO_QUOTA_VALUE, codex: NO_QUOTA_VALUE };
const fail = (res: ServerResponse, status: number, code: string, message: string) => json(res, status, { error: { code, message } });
/** 可作缩略图返回的图片类型（与上传时按图片处理的类型一致） */
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

async function readBody(req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new UpstreamError(413, '请求体过大', 'BODY_TOO_LARGE');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    /* fallthrough */
  }
  throw new UpstreamError(400, '请求体须为 JSON 对象', 'INVALID_JSON');
}

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? '';
  let token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  // 浏览器（iPhone 网页版）的 WebSocket 不能加请求头：Key 放在子协议里，形如 "smartrouter, key.<秘密>"
  if (!token) {
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    token = offered.find((p) => p.startsWith('key.'))?.slice(4) ?? '';
  }
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

/**
 * 没带 Key 的探测一律得到普通网站式的 404：不暴露接口、错误代码或产品名称。
 * （带了格式正确但无效的 Key 仍回 401，客户端据此提示"Key 无效或已撤销"。）
 */
const NOT_FOUND_HTML = '<!doctype html><html><head><title>404 Not Found</title></head><body><h1>Not Found</h1><p>The requested URL was not found on this server.</p></body></html>';
function notFound(res: ServerResponse) {
  res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(NOT_FOUND_HTML), 'cache-control': 'no-store' });
  res.end(NOT_FOUND_HTML);
}
const hasBearer = (req: IncomingMessage) => /^Bearer\s/.test(req.headers.authorization ?? '') || /(^|,)\s*key\./.test(String(req.headers['sec-websocket-protocol'] ?? ''));

/** 网页版的安全响应头：只允许本站脚本、只连回本站。 */
function webHeaders(host: string, type: string): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': type,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };
  if (type.startsWith('text/html')) {
    headers['content-security-policy'] =
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' wss://${host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  }
  return headers;
}

export class Gateway {
  readonly state: GatewayState;
  readonly cloud: CloudCli;
  readonly tiers: CodexTiers;
  readonly ownership: Ownership;
  readonly admission: Admission;
  readonly hub: ChatHub;
  readonly hostSsh: HostSsh;
  readonly tunnels: Tunnels;
  readonly skills: CodexSkills;
  private readonly mcpStatus: CodexMcpStatus;
  readonly goals: CodexGoals;
  readonly compactions: CodexCompactions;
  private readonly scheduling = new Map<string, number>();
  private readonly startingStandalone = new Set<string>();
  readonly codexUsage: CodexUsageIndex;
  /** 额度：只在管理端手动刷新时查询，查到新数值就推送给所有在线客户端 */
  readonly quota: QuotaProbe;
  /** 编辑并重发会重建底层 thread，需要同时清掉对应缓存。 */
  private readonly codexThreads = new Map<string, string>();
  readonly uploads: UploadStore;
  private readonly historyImages: HistoryImages;
  readonly interjections: Interjections;
  readonly stopGuard: StopGuard;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;
  private renewTimer: NodeJS.Timeout | undefined;
  private admin: NetServer | undefined;
  /** 实际监听端口（配置为 0 时由系统分配） */
  port = 0;
  /** 80 端口实际监听的端口（测试时为系统分配） */
  httpPort = 0;
  private server: ReturnType<typeof createHttpsServer> | undefined;
  private plainServer: ReturnType<typeof createHttpServer> | undefined;
  /** Let's Encrypt 证书（tls 为 static 时没有） */
  readonly certs: Certificates | undefined;

  /**
   * Codex 会话的上下文圆环：CloudCLI 把整段对话累计的 token 数当成"已用上下文"（长对话会显示成几千 %），
   * 换成对话记录里最近一次请求的实际占用。找不到记录文件时原样返回。
   */
  async codexContext(sessionId: string, page: unknown): Promise<unknown> {
    const p = page as { messages?: Array<{ provider?: unknown }>; tokenUsage?: Record<string, unknown> } | undefined;
    if (!Array.isArray(p?.messages) || !p.messages.some((m) => m?.provider === 'codex')) return page;
    const ctx = await this.latestContext(sessionId);
    if (!ctx || (!p.tokenUsage && !ctx.total)) return page;
    return { ...p, tokenUsage: { ...p.tokenUsage, used: ctx.used, ...(ctx.total > 0 ? { total: ctx.total } : {}) } };
  }

  /** 历史页和实时通知均以原生线程上报的最近一次实际用量为准。 */
  async latestContext(sessionId: string) {
    try {
      let threadId = this.codexThreads.get(sessionId);
      if (!threadId) {
        const id = (await this.cloud.data<{ sessionId?: string }>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`))?.sessionId;
        if (typeof id !== 'string' || !id) return;
        if (this.codexThreads.size > 5000) this.codexThreads.clear();
        this.codexThreads.set(sessionId, (threadId = id));
      }
      return this.codexUsage.context(threadId);
    } catch {
      return undefined;
    }
  }

  constructor(readonly config: GatewayConfig) {
    this.state = new GatewayState(config.stateDir);
    this.quota = new QuotaProbe({
      onUpdate: (view) => this.hub?.broadcast({ kind: 'cf_quota', quota: view }),
      codex: async () => {
        const launcher = codexLauncher(config.codexBin);
        return launcher ? readCodexQuota(launcher, config.codexHome ?? join(homedir(), '.codex'), config.codexHome !== undefined) : undefined;
      },
    });
    this.skills = new CodexSkills(this.state, config.codexHome, config.codexBin);
    if ((config.tls ?? 'acme') === 'acme') {
      if (!config.publicOrigin) throw new Error('配置缺少 publicOrigin，无法申请证书');
      this.certs = new Certificates(config.stateDir, new URL(config.publicOrigin).hostname, { directory: config.acmeDirectory, log, obtain: config.acmeObtain });
    }
    this.uploads = new UploadStore(config.stateDir, config.assetsDir ? [config.assetsDir] : undefined);
    this.historyImages = new HistoryImages(join(config.stateDir, 'history-images'));
    this.cloud = new CloudCli(config.cloudcli);
    this.tiers = new CodexTiers(config);
    this.mcpStatus = new CodexMcpStatus(this.state, this.cloud, config);
    this.ownership = new Ownership(this.cloud, this.state, config.workRoot);
    this.admission = new Admission(() => this.state.limits);
    this.goals = new CodexGoals(this.state, this.ownership, this.cloud,
      id => this.busy(id) || this.admission.isQueued(id), config.codexHome, config.codexBin);
    this.hostSsh = new HostSsh(config.sshDir);
    this.compactions = new CodexCompactions({
      state: this.state, ownership: this.ownership, admission: this.admission, goals: this.goals, cloud: this.cloud,
      busy: id => this.busy(id) || this.scheduling.has(id), home: config.codexHome, bin: config.codexBin,
    });
    this.codexUsage = new CodexUsageIndex(config.codexSessionsDir ?? join(config.codexHome ?? join(homedir(), '.codex'), 'sessions'));
    this.tunnels = new Tunnels((keyId) => this.hub.hostPeer(keyId), log);
    this.interjections = new Interjections({
      cloud: this.cloud,
      stateDir: config.stateDir,
      codexHome: config.codexHome,
      codexBin: config.codexBin,
      notify: (keyId, frame) => this.hub.notifyAll(keyId, frame),
      // 这一轮已结束：请一个在线客户端用该会话上次的选项把插话作为下一条消息发出
      fallback: (keyId, frame) => this.hub.notifyOne(keyId, { ...frame, options: this.hub.fallbackOptionsFor(keyId, String(frame.sessionId)) }),
      log,
    });
    this.stopGuard = new StopGuard({
      cloud: this.cloud,
      dispatch: (frame) => this.hub.dispatchViaGateway(frame),
      notify: (keyId, frame) => this.hub.notifyAll(keyId, frame),
      log,
      steps: config.stopSteps,
    });
    this.hub = new ChatHub({
      cloud: this.cloud, ownership: this.ownership, admission: this.admission, state: this.state,
      hostSsh: this.hostSsh, tunnels: this.tunnels, uploads: this.uploads, log, offlineStopMs: config.offlineStopMs,
      interjections: this.interjections, stopGuard: this.stopGuard, busy: (sessionId) => this.busy(sessionId),
      quota: () => this.quota.peek(), taskStopSteps: config.taskStopSteps,
      threadChanged: (sessionId) => this.codexThreads.delete(sessionId),
      latestContext: (sessionId) => this.latestContext(sessionId),
      priority: () => this.tiers.priority(),
      goalChanging: (sessionId) => this.goals.changing(sessionId),
    });
  }

  authenticate(req: IncomingMessage): KeyRecord | null {
    const secret = bearer(req);
    return secret ? (this.state.byDigest(digestOf(secret)) ?? null) : null;
  }

  /** 每 4 秒用 CloudCLI 的运行列表校正名额，并把网页端发起的运行也计入。 */
  /** 最近一次看到的、这一轮已结束但后台任务仍在运行的会话 */
  private backgroundSessions = new Set<string>();

  /** 会话是否还在工作：网关发起的一轮在跑，或这一轮结束后后台任务还在跑（插话据此决定是否送达）。 */
  busy(sessionId: string): boolean {
    return this.admission.isActive(sessionId) || this.backgroundSessions.has(sessionId);
  }

  /** 只剩后台任务的会话 → 所属 Key（管理端据此显示每把 Key 的后台任务数） */
  private backgroundOwners = new Map<string, string>();

  /** 只统计该 Key 自上次额度重置之后的 Codex 记录。 */
  keyUsage(key: KeyRecord): UsageRecord[] {
    const foreign = this.state.keys().filter((row) => row.id !== key.id).flatMap((row) => row.projects);
    const records = this.codexUsage.records(key.projects, foreign);
    return key.usageResetAt ? records.filter((r) => r.ts >= key.usageResetAt!) : records;
  }

  /** 每把 Key 当前运行中、排队、只剩后台任务的会话数 */
  perKeyRuntime(): Record<string, { active: number; queued: number; background: number }> {
    const out: Record<string, { active: number; queued: number; background: number }> = {};
    for (const [id, v] of Object.entries(this.admission.snapshot().perKey)) out[id] = { ...v, background: 0 };
    for (const keyId of this.backgroundOwners.values()) (out[keyId] ??= { active: 0, queued: 0, background: 0 }).background++;
    return out;
  }

  /** 立即校正一次（测试用；平时每 4 秒自动进行）。 */
  reconcileNow(): Promise<void> {
    return this.reconcile();
  }

  private async reconcile() {
    try {
      const running = await this.cloud.data<{ sessions: Array<{ sessionId: string; provider?: string; background?: boolean }> }>('GET', '/api/providers/sessions/running');
      const background = new Map<string, string>();
      const ids = new Set<string>();
      for (const s of running.sessions) {
        if (s.provider !== undefined && s.provider !== 'codex') continue;
        const path = await this.ownership.sessionPath(s.sessionId);
        const owner = path ? this.state.ownerOfProject(path) : undefined;
        if (!owner) continue;
        if (s.background) {
          background.set(s.sessionId, owner.id);
          continue;
        }
        ids.add(s.sessionId);
        this.admission.markRunning(s.sessionId, owner.id, path ?? undefined);
      }
      this.backgroundOwners = background;
      this.backgroundSessions = new Set(background.keys());
      this.admission.reconcile(ids);
      this.hub.turns.reconcile(sessionId => this.admission.isActive(sessionId));
      // 有未送达插话、但已彻底空闲的会话（例如后台任务被停掉、Codex 没有再开一轮）：改作下一条消息发出
      for (const sessionId of this.interjections.pendingSessions()) {
        if (!this.busy(sessionId) && !ids.has(sessionId)) this.interjections.sessionFinished(sessionId);
      }
    } catch (error) {
      log('校正运行列表失败：' + (error as Error).message);
    }
  }

  /** iPhone 网页版：Safari 打开 https://<IP>/ 即可使用（文件嵌入在网关里），不需要 Key。 */
  private web(req: IncomingMessage, res: ServerResponse, path: string, method: string): void {
    if (method !== 'GET' && method !== 'HEAD') return notFound(res);
    const host = String(req.headers.host ?? '').replace(/[^\w.:\[\]-]/g, '');
    const assets = this.config.webAssets ?? WEB_ASSETS;
    const name = path === '/' ? '/index.html' : path;
    const file = Object.hasOwn(assets, name) ? assets[name] : undefined;
    if (!file) return notFound(res);
    const gz = Buffer.from(file.gz, 'base64');
    const headers = webHeaders(host, file.type);
    // 带哈希的文件名内容不会变，可以长期缓存；页面本身每次都要重新取
    headers['cache-control'] = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    const body = acceptsGzip ? gz : gunzipSync(gz);
    if (acceptsGzip) headers['content-encoding'] = 'gzip';
    headers['vary'] = 'accept-encoding';
    headers['content-length'] = String(body.length);
    res.writeHead(200, headers);
    res.end(method === 'HEAD' ? undefined : body);
  }

  async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://gateway');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (!path.startsWith('/v1/')) {
      this.web(req, res, path, method);
      return;
    }

    if (!hasBearer(req)) return notFound(res);
    const key = this.authenticate(req);
    if (!key) return fail(res, 401, 'KEY_INVALID', 'Key 无效或已撤销');
    this.state.touch(key.id);
    const own = this.ownership;
    let m: RegExpMatchArray | null;

    if (method === 'GET' && path === '/v1/me') {
      const snap = this.admission.snapshot();
      return json(res, 200, { keyId: key.id, note: key.note, providers: providersOf(key), limits: snap.limits, server: { active: snap.active, queued: snap.queued }, mine: snap.perKey[key.id] ?? { active: 0, queued: 0 } });
    }
    const withFolder = <P extends { path: string }>(p: P) => ({
      ...p,
      localFolder: this.state.folderOf(key.id, p.path) ?? null,
      serverOnly: this.state.isServerOnly(key.id, p.path),
      standalone: this.state.isStandalone(p.path) || undefined,
    });
    if (method === 'GET' && path === '/v1/projects') {
      const projects = await Promise.all((await own.ownedProjects(key)).map(async (project) => {
        const { sessions, sessionMeta } = await own.page(project, 0, 20);
        return withFolder({ ...project, sessions, sessionMeta });
      }));
      return json(res, 200, { projects });
    }
    if (method === 'GET' && path === '/v1/projects/archived') {
      return json(res, 200, { projects: (await own.archivedProjects(key)).map(withFolder) });
    }
    if (method === 'POST' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/restore$/))) {
      requireCodex(key);
      const projectId = m[1]!;
      const project = (await own.archivedProjects(key)).find((p) => p.projectId === projectId);
      if (!project) throw new NotFound('已归档项目');
      await this.cloud.request('POST', `/api/projects/${projectId}/restore`, {});
      own.invalidate();
      return json(res, 200, { ok: true });
    }
    if ((method === 'GET' || method === 'POST' || method === 'PUT') && (m = path.match(/^\/v1\/skills(?:\/([a-f0-9]{64}))?$/))) {
      requireCodex(key);
      const ids = url.searchParams.getAll('projectId');
      if (ids.length > 1) throw new UpstreamError(400, '只能选择一个项目', 'INVALID_PROJECT');
      const projectId = ids[0];
      const project = projectId === undefined ? undefined : await own.project(key, projectId);
      const body = method === 'GET' ? {} : await readBody(req, 768 * 1024);
      if (body.projectId !== undefined && body.projectId !== projectId) throw new UpstreamError(400, '技能项目不匹配', 'INVALID_PROJECT');
      if (method === 'POST' && body.scope !== undefined && body.scope !== 'repo') throw new UpstreamError(400, '只能创建项目技能', 'INVALID_SKILL_SCOPE');
      const response = await this.skills.request(key, project, m[1], method, body);
      return json(res, method === 'POST' ? 201 : 200, response);
    }
    if (method === 'GET' && path === '/v1/search') {
      // 按内容搜索对话：交给 CloudCLI 自带的全文搜索，只返回这把 Key 自己的项目
      const q = String(url.searchParams.get('q') ?? '').trim();
      if (q.length < 2 || q.length > 200) return json(res, 200, { results: [] });
      const owned = new Map((await own.ownedProjects(key)).map((p) => [resolvePath(p.path), p.projectId]));
      const found = await this.cloud.searchSessions(q, 100);
      const results: Array<{ projectId: string; sessions: Array<{ sessionId: string; snippet?: string }> }> = [];
      for (const candidate of found) {
        if (!candidate.projectName) continue;
        const projectId = owned.get(resolvePath(candidate.projectName));
        if (!projectId) continue;
        const sessions = [];
        for (const row of candidate.sessions ?? []) {
          if (typeof row.sessionId !== 'string' || (row.provider !== undefined && row.provider !== 'codex')) continue;
          // 搜索结果中的 projectName 是聚合字段，仍逐个会话验证归属与类型。
          const actualPath = await own.sessionPath(row.sessionId);
          if (actualPath && actualPath === candidate.projectName && key.projects.includes(actualPath)) {
            sessions.push({ sessionId: row.sessionId, snippet: firstSnippet(row) });
          }
        }
        if (sessions.length) results.push({ projectId, sessions });
      }
      return json(res, 200, { results });
    }
    if (method === 'POST' && path === '/v1/projects') {
      requireCodex(key);
      const body = await readBody(req);
      const folder = body.folder === undefined ? undefined : validFolderOr400(body.folder);
      if (body.serverOnly !== undefined && typeof body.serverOnly !== 'boolean') throw new UpstreamError(400, '云端项目选项无效', 'INVALID_PROJECT');
      if (body.standalone !== undefined && typeof body.standalone !== 'boolean') throw new UpstreamError(400, '独立聊天选项无效', 'INVALID_PROJECT');
      if (body.standalone && body.serverOnly === false) throw new UpstreamError(400, '独立聊天必须使用独立的云端工作区', 'INVALID_PROJECT');
      const mode = body.standalone ? 'standalone' : body.serverOnly ? 'serverOnly' : undefined;
      if (folder && mode) throw new UpstreamError(400, '云端项目不能同时绑定电脑文件夹', 'INVALID_PROJECT');
      requireCodex(key);
      const project = await own.createProject(key, body.name, mode);
      if (folder) this.state.setFolder(key.id, project.path, folder);
      return json(res, 201, { project: withFolder({ ...project, sessions: [], sessionMeta: { total: 0, hasMore: false } }) });
    }
    if ((method === 'PUT' || method === 'DELETE') && (m = path.match(/^\/v1\/projects\/([\w-]+)$/))) {
      requireCodex(key);
      const project = await own.project(key, m[1]!);
      if (method === 'PUT') {
        const name = String((await readBody(req)).displayName ?? '').trim();
        if (!name || name.length > 64 || /[\r\n]/.test(name)) throw new UpstreamError(400, '项目名须为 1–64 个字符', 'INVALID_NAME');
        if (!key.projects.includes(project.path)) throw new NotFound('项目');
        requireCodex(key);
        await this.cloud.request('PUT', `/api/projects/${project.projectId}/rename`, { displayName: name });
      } else {
        // 归档（CloudCLI 的删除）：从列表隐藏，不删除磁盘上的文件与对话记录
        if (this.compactions.activeFor(key).some(job => job.path === project.path)) {
          throw new UpstreamError(409, '项目中的对话正在压缩上下文，请稍后再归档', 'COMPACT_BUSY');
        }
        await this.cloud.request('DELETE', `/api/projects/${project.projectId}`);
      }
      own.invalidate();
      return json(res, 200, { ok: true });
    }
    if (method === 'GET' && path === '/v1/codex/mcp') {
      requireCodex(key);
      if (url.search) throw new UpstreamError(400, 'MCP 状态请求不接受查询参数', 'INVALID_MCP_STATUS');
      const control = new AbortController();
      const stop = () => control.abort();
      res.once('close', stop);
      try {
        if (!res.destroyed) return json(res, 200, await this.mcpStatus.read(key, control));
        return;
      } finally {
        res.off('close', stop);
      }
    }
    if (method === 'GET' && path === '/v1/quota') {
      requireCodex(key);
      // 只读缓存（旧客户端自动带的 refresh=1 也不触发查询）：查询只在有人手动点"查询额度"时进行
      return json(res, 200, this.quota.peek() ?? NO_QUOTA);
    }
    if (method === 'POST' && (path === '/v1/codex/quota/refresh' || path === '/v1/quota/refresh')) {
      requireCodex(key);
      // 手动查询并推送给在线客户端，20 秒内的重复刷新复用一次 RPC。
      return json(res, 200, await this.quota.refresh());
    }
    if (method === 'POST' && path === '/v1/assets') {
      requireCodex(key);
      // 与 CloudCLI 一致，单个文件最多 10 MiB。
      const name = (url.searchParams.get('name') ?? 'file').slice(0, 200) || 'file';
      const type = (url.searchParams.get('type') ?? 'application/octet-stream').slice(0, 100);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > 10 * 1024 * 1024) throw new UpstreamError(413, '单个附件最多 10 MB', 'TOO_LARGE');
        chunks.push(chunk as Buffer);
      }
      if (!size) throw new UpstreamError(400, '附件为空', 'EMPTY');
      const isImage = /^image\/(png|jpeg|gif|webp)$/.test(type) && size <= 5 * 1024 * 1024;
      const data = Buffer.concat(chunks);
      const [record] = await this.cloud.upload(isImage ? 'images' : 'files', name, type, data);
      if (!record) throw new UpstreamError(502, '上传没有返回结果', 'UPLOAD_FAILED');
      // 原文件原样交给 Codex（CloudCLI 只告诉它文件路径），由它自己读取或写脚本处理
      this.uploads.set(record.path, { keyId: key.id, at: Date.now(), name, ...(isImage ? { digest: imageDigest(data.toString('base64')) } : {}) });
      return json(res, 201, { ...record, kind: isImage ? 'image' : 'file' });
    }
    if (method === 'GET' && path === '/v1/assets/image') {
      // 聊天记录里图片的缩略图：只给这把 Key 自己上传、还没到期清理的图片；不在了一律 404，客户端改显示文件图标
      const file = url.searchParams.get('path') ?? '';
      if (file.startsWith(HISTORY_IMAGE_PREFIX)) {
        // 对话记录里存出来的图片（见 slimHistory）
        const img = this.historyImages.read(file, key.id);
        if (!img) return fail(res, 404, 'NOT_FOUND', '图片不存在');
        return json(res, 200, { dataUrl: `data:${img.type};base64,${img.data.toString('base64')}` });
      }
      const type = IMAGE_TYPES[extname(file).toLowerCase()];
      if (!type || this.uploads.get(file)?.keyId !== key.id) return fail(res, 404, 'NOT_FOUND', '图片不存在');
      const data = await readFile(file).catch(() => undefined);
      if (!data) return fail(res, 404, 'NOT_FOUND', '图片已清理');
      return json(res, 200, { dataUrl: `data:${type};base64,${data.toString('base64')}` });
    }
    if (method === 'GET' && path === '/v1/usage') {
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') ?? 30) || 30));
      const tz = Number(url.searchParams.get('tz') ?? -480);
      const record = this.state.byId(key.id);
      const opts = { days, rate: USD_CNY, tzOffsetMinutes: Number.isFinite(tz) ? tz : -480 };
      const codex = summarize(this.keyUsage(record), opts);
      return json(res, 200, { ...codex, codex });
    }
    if (method === 'PUT' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/folder$/))) {
      requireCodex(key);
      const project = await own.project(key, m[1]!);
      if (this.state.isStandalone(project.path)) throw new UpstreamError(409, '独立聊天不能绑定本机文件夹', 'STANDALONE_PROJECT');
      const folder = validFolderOr400((await readBody(req)).folder);
      this.state.setFolder(key.id, project.path, folder);
      const { sessions, sessionMeta } = await own.page(project, 0, 20);
      return json(res, 200, { project: withFolder({ ...project, sessions, sessionMeta }) });
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/sessions$/))) {
      const project = await own.project(key, m[1]!);
      const limit = Math.max(1, Math.min(100, Math.floor(Number(url.searchParams.get('limit') ?? 20) || 20)));
      const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset') ?? 0) || 0));
      return json(res, 200, await own.page(project, offset, limit));
    }
    if (method === 'POST' && path === '/v1/sessions') {
      const body = await readBody(req);
      if (typeof body.projectId !== 'string') throw new UpstreamError(400, '请选择项目', 'INVALID_PROJECT');
      const project = await own.project(key, body.projectId);
      onlyCodex(body.provider);
      requireCodex(key);
      const standalone = this.state.isStandalone(project.path);
      if (standalone && (this.startingStandalone.has(project.path) || this.state.standaloneSession(project.path))) {
        throw new UpstreamError(409, '请为新聊天创建独立工作区', 'STANDALONE_IN_USE');
      }
      if (standalone) this.startingStandalone.add(project.path);
      try {
        const created = await this.cloud.data<CreatedSession>('POST', '/api/providers/sessions', {
          provider: 'codex',
          projectPath: project.path,
          initialMessage: typeof body.initialMessage === 'string' ? body.initialMessage.slice(0, 2000) : '',
        });
        const session = confirmSession(own, created, project.path);
        if (standalone) this.state.startStandalone(project.path, session.sessionId);
        return json(res, 201, session);
      } finally {
        if (standalone) this.startingStandalone.delete(project.path);
      }
    }
    if (method === 'GET' && path === '/v1/sessions/archived') {
      const page = await this.cloud.data<{ sessions: ArchivedSession[] }>('GET', '/api/providers/sessions/archived');
      const rows = (page?.sessions ?? []).filter((s) => s.provider === 'codex' && s.projectId && s.projectPath && key.projects.includes(s.projectPath));
      return json(res, 200, { sessions: rows });
    }
    if (method === 'POST' && (m = path.match(/^\/v1\/sessions\/([\w-]+)\/(fork|restore)$/))) {
      requireCodex(key);
      const sessionId = m[1]!;
      await own.assertSession(key, sessionId);
      if (m[2] === 'restore') {
        const restored = await this.cloud.data('POST', `/api/providers/sessions/${sessionId}/restore`, {});
        own.invalidate();
        return json(res, 200, restored);
      }
      const body = await readBody(req);
      const params: { upToAnchorId?: string; title?: string } = {};
      if (body.upToAnchorId !== undefined) {
        if (typeof body.upToAnchorId !== 'string' || !body.upToAnchorId.trim() || body.upToAnchorId.length > 512) throw new UpstreamError(400, '分支锚点无效', 'INVALID_ANCHOR');
        params.upToAnchorId = body.upToAnchorId.trim();
      }
      if (typeof body.title === 'string' && body.title.trim()) params.title = body.title.trim().slice(0, 200);
      const projectPath = await own.sessionPath(sessionId);
      if (!projectPath || !key.projects.includes(projectPath)) throw new NotFound('会话');
      requireCodex(key);
      const created = await this.cloud.data<CreatedSession>('POST', `/api/providers/sessions/${sessionId}/fork`, params);
      return json(res, 201, confirmSession(own, created, projectPath));
    }
    if (method === 'GET' && path === '/v1/running') {
      // 这把 Key 正在运行的对话，以及这一轮结束后仍在运行的后台任务（后台命令、子代理、工作流）
      const data = await this.cloud.data<{ sessions?: Array<{ sessionId: string; provider?: string; background?: boolean; tasks?: Array<Record<string, unknown>> }> }>('GET', '/api/providers/sessions/running');
      const out: Array<{ sessionId: string; projectId?: string; background: boolean; tasks: Array<{ taskId: string; taskType?: string; description?: string; workflowName?: string; startedAt?: number }> }> = [];
      // 所在项目（0.21.0 起）：客户端据此在左侧给正在工作的项目显示转圈。项目 ID 不会变，项目列表用较久的缓存
      let projects: Awaited<ReturnType<typeof own.allProjects>> | undefined;
      const projectOf = async (sessionId: string) => {
        const path = await own.sessionPath(sessionId).catch(() => null);
        if (!path) return undefined;
        projects ??= await own.allProjects(60_000).catch(() => []);
        return projects.find((p) => p.path === path)?.projectId;
      };
      for (const s of data?.sessions ?? []) {
        if (s.provider !== undefined && s.provider !== 'codex') continue;
        if (typeof s.sessionId !== 'string' || !(await own.ownsSession(key, s.sessionId))) continue;
        out.push({
          sessionId: s.sessionId,
          projectId: await projectOf(s.sessionId),
          background: s.background === true,
          tasks: (s.tasks ?? [])
            .filter((t) => typeof t.taskId === 'string')
            .map((t) => ({
              taskId: t.taskId as string,
              taskType: typeof t.taskType === 'string' ? t.taskType : undefined,
              description: typeof t.description === 'string' ? t.description.slice(0, 300) : undefined,
              workflowName: typeof t.workflowName === 'string' ? t.workflowName : undefined,
              startedAt: typeof t.startedAt === 'number' ? t.startedAt : undefined,
            })),
        });
      }
      for (const { sessionId } of this.compactions.activeFor(key)) {
        if (out.some(row => row.sessionId === sessionId)) continue;
        const job = { sessionId, projectId: await projectOf(sessionId), background: false, compacting: true, tasks: [] };
        out.push(job);
      }
      return json(res, 200, { running: out });
    }
    if (method === 'GET' && path === '/v1/scheduled') {
      // 全部待发送的定时消息，只保留这把 Key 自己的对话
      const list = (await this.cloud.data<ScheduledMessage[]>('GET', '/api/scheduled-messages')) ?? [];
      const mine: ScheduledMessage[] = [];
      for (const item of list) if (await own.ownsSession(key, item.sessionId)) mine.push(item);
      return json(res, 200, { scheduled: mine.map(stripScheduled) });
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/scheduled(?:\/([\w-]+))?$/))) {
      const sessionId = m[1]!;
      await own.assertSession(key, sessionId);
      const list = async () => ((await this.cloud.data<ScheduledMessage[]>('GET', `/api/scheduled-messages?sessionId=${encodeURIComponent(sessionId)}`)) ?? []).filter((m) => m.sessionId === sessionId).map(stripScheduled);
      if (method === 'GET' && !m[2]) return json(res, 200, { scheduled: await list() });
      if (method === 'POST' && !m[2]) {
        const body = await readBody(req, 512 * 1024);
        const text = typeof body.content === 'string' ? body.content.trim() : '';
        if (!text || text.length > 100_000) throw new UpstreamError(400, '定时消息内容为空或过长', 'INVALID_CONTENT');
        const when = new Date(String(body.scheduledFor ?? ''));
        if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() - 60_000) throw new UpstreamError(400, '发送时间无效或已经过去', 'INVALID_SCHEDULE_TIME');
        if (when.getTime() - Date.now() > 365 * 86_400_000) throw new UpstreamError(400, '定时消息最多提前 365 天', 'INVALID_SCHEDULE_TIME');
        requireCodex(key);
        // 与即时发送保持一致，明确绑定电脑时仍附上本机说明。
        const mobile = req.headers['x-smartrouter-client'] === 'mobile';
        const projectPath = await own.sessionPath(sessionId);
        const folder = projectPath ? this.state.folderOf(key.id, projectPath) : undefined;
        if (!folder && !mobile && !(projectPath && this.state.isServerOnly(key.id, projectPath))) throw new UpstreamError(409, '请先为这个项目选择本机文件夹', 'FOLDER_REQUIRED');
        let content = text;
        const host = this.state.byId(key.id).host;
        // 定时消息到点时电脑是否在线无法预知：电脑上定的、或手机定时电脑正在线，都附本机说明
        const useHost = host && folder && (!mobile || this.hub.hostOnline(key.id));
        if (!text.startsWith('/')) content = `${text}\n\n${useHost ? hostGuidance(host, folder, this.hostSsh.configPath(key.id), this.hostSsh.alias(key.id)) : serverGuidance(Boolean(folder) && mobile)}`;
        if (content.length > 100_000) throw new UpstreamError(400, '定时消息加上项目说明后超过 100000 字，请缩短消息', 'INVALID_CONTENT');
        onlyCodex(body.provider);
        onlyCodex((body.options as Record<string, unknown> | undefined)?.provider);
        if ((body.options as Record<string, unknown> | undefined)?.goal !== undefined) {
          throw new UpstreamError(400, '定时消息不能新建目标', 'INVALID_GOAL');
        }
        if ((body.options as Record<string,unknown> | undefined)?.planMode !== undefined) {
          throw new UpstreamError(400, '定时消息不支持交互式计划', 'INVALID_PLAN');
        }
        const tier = (body.options as Record<string,unknown> | undefined)?.serviceTier;
        if (tier !== undefined && tier !== 'default') {
          throw new UpstreamError(400, '定时发送不支持 Fast，请使用标准速度', 'INVALID_TIER');
        }
        await this.cloud.checkCodexOptions(body.options);
        // 读取请求体时可能发生项目移交、Key 撤销或 Codex 停用，入上游队列前重新检查。
        if (!projectPath || !key.projects.includes(projectPath)) throw new NotFound('会话');
        requireCodex(key);
        const options = deferredCodexOptions(body.options);
        if (this.admission.exclusive(sessionId)) throw new UpstreamError(409, '正在压缩上下文，请稍后再定时发送', 'COMPACT_BUSY');
        this.scheduling.set(sessionId, (this.scheduling.get(sessionId) ?? 0) + 1);
        try {
          const created = await this.cloud.data<ScheduledMessage>('POST', '/api/scheduled-messages', { sessionId, content, options, scheduledFor: when.toISOString() });
          return json(res, 201, { scheduled: stripScheduled({ ...created, content: text }) });
        } finally {
          const count = (this.scheduling.get(sessionId) ?? 1) - 1;
          if (count) this.scheduling.set(sessionId, count);
          else this.scheduling.delete(sessionId);
        }
      }
      if (method === 'DELETE' && m[2]) {
        // 只能取消这个会话自己的定时消息
        if (!(await list()).some((x) => x.id === m![2])) throw new NotFound('定时消息');
        await this.cloud.data('DELETE', `/api/scheduled-messages/${encodeURIComponent(m[2])}`);
        return json(res, 200, { cancelled: true });
      }
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/compact$/)) && (method === 'POST' || method === 'DELETE')) {
      requireCodex(key);
      const sessionId = m[1]!;
      if (method === 'DELETE') return json(res, 200, await this.compactions.cancel(key, sessionId));
      const body = await readBody(req, 8192);
      const control = new AbortController();
      const stop = () => control.abort();
      res.once('close', stop);
      try {
        if (res.destroyed) return;
        const result = await this.compactions.run(key, sessionId, body, control);
        return json(res, 200, result);
      } finally {
        res.off('close', stop);
      }
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/goal$/)) && (method === 'GET' || method === 'PUT' || method === 'DELETE')) {
      requireCodex(key);
      const body = method === 'PUT' ? await readBody(req, 64 * 1024) : undefined;
      return json(res, 200, await this.goals.request(key, m[1]!, method, body));
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/interjections$/)) && method === 'GET') {
      await own.assertSession(key, m[1]!);
      return json(res, 200, { interjections: this.interjections.delivered(m[1]!) });
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)(\/messages|\/token-usage)?$/))) {
      const sessionId = m[1]!;
      await own.assertSession(key, sessionId);
      const sub = m[2];
      if (method === 'GET' && sub === '/messages') {
        const limit = url.searchParams.get('limit');
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
        const qs = `${limit ? `limit=${Math.min(500, Number(limit) || 50)}&` : ''}offset=${offset}`;
        // 图片：这把 Key 自己上传、还没清理的给原路径（刚发的图客户端已有预览，不必再下载）；否则存一份给路径
        const image: ImageRef = (type, base64) => {
          const digest = imageDigest(base64);
          const upload = this.uploads.findImage(digest, key.id);
          if (upload) return upload;
          const path = this.historyImages.stash(type, base64, digest, key.id);
          return path ? { path } : undefined;
        };
        const page = slimHistory(await this.cloud.data('GET', `/api/providers/sessions/${sessionId}/messages?${qs}`), image);
        return json(res, 200, await this.codexContext(sessionId, page));
      }
      if (method === 'GET' && sub === '/token-usage') return json(res, 200, await this.cloud.data('GET', `/api/providers/sessions/${sessionId}/token-usage`));
      if (method === 'GET' && !sub) return json(res, 200, await this.cloud.data('GET', `/api/providers/sessions/${sessionId}`));
      if (method === 'PUT' && !sub) {
        requireCodex(key);
        const body = await readBody(req);
        await own.assertSession(key, sessionId);
        requireCodex(key);
        const changed = await this.cloud.data('PUT', `/api/providers/sessions/${sessionId}`, { summary: String(body.summary ?? '').slice(0, 200) });
        own.invalidate();
        return json(res, 200, changed);
      }
      // 仅归档。永远不向 CloudCLI 转发 force / deletedFromDisk 等永久删除选项。
      if (method === 'DELETE' && !sub) {
        requireCodex(key);
        if (this.admission.exclusive(sessionId)) throw new UpstreamError(409, '正在压缩这段对话，请稍后再归档', 'COMPACT_BUSY');
        const archived = await this.cloud.data('DELETE', `/api/providers/sessions/${sessionId}`);
        own.invalidate();
        return json(res, 200, archived);
      }
    }
    if (method === 'GET' && path === '/v1/models') {
      requireCodex(key);
      for (const provider of url.searchParams.getAll('provider')) onlyCodex(provider);
      const catalog = await this.cloud.data<{ provider?: unknown; models?: { OPTIONS?: unknown[] } }>('GET', '/api/providers/codex/models');
      requireCodex(key);
      // 旧版可能省略 provider。目录本身保留 DEFAULT、自定义模型和上游声明的推理强度。
      if ((catalog?.provider !== undefined && catalog.provider !== 'codex') || !Array.isArray(catalog?.models?.OPTIONS)) {
        throw new UpstreamError(502, 'CloudCLI 未返回 Codex 模型目录', 'INVALID_MODEL_CATALOG');
      }
      const native = supportsNativeTurns(await this.cloud.codexStatus());
      const allowed = native ? await this.tiers.priority() : new Set<string>();
      requireCodex(key);
      const OPTIONS = catalog.models.OPTIONS.map(row => {
        if (!row || typeof row !== 'object') return row;
        const { fast: _ignore, ...model } = row as Record<string,unknown>;
        return typeof model.value === 'string' && allowed.has(model.value) ? { ...model, fast:true } : model;
      });
      return json(res, 200, { provider: 'codex', models: { ...catalog.models, OPTIONS } });
    }
    if (method === 'GET' && path === '/v1/providers') {
      const denied = providerDenied(key);
      const codex = denied ? null : await this.cloud.codexStatus();
      const reason = denied ?? (!codex ? '暂时无法连接 CloudCLI' : !codex.installed ? '服务器上没有安装 Codex' : !codex.authenticated ? '服务器上的 Codex 还没登录' : undefined);
      const native = supportsCodexGoals(codex) && !!codexLauncher(this.config.codexBin);
      return json(res, 200, { providers: [{ id: 'codex', label: 'Codex', ready: !reason, reason, capabilities: { ...CAPABILITIES, contextWindow: supportsCodexContext(codex), goals: native, compact: native, ...(supportsNativeTurns(codex) && { nativeSteer:true }), ...(this.mcpStatus.available(key, codex) && { mcpStatus: true }) } }] });
    }
    return fail(res, 404, 'NOT_FOUND', '接口不存在');
  }

  /** 管理通道：仅本机 Unix 套接字（权限 0600），由管理端经 SSH 调用。 */
  manage(request: Record<string, unknown>): unknown {
    const value = this.manageRaw(request);
    // 管理通道不回传 Key 摘要
    const strip = (v: unknown): unknown => (v && typeof v === 'object' && 'digest' in v ? (({ digest: _d, ...rest }) => rest)(v as KeyRecord) : v);
    return Array.isArray(value) ? value.map(strip) : strip(value);
  }

  private manageRaw(request: Record<string, unknown>): unknown {
    const op = String(request.op ?? '');
    const id = String(request.id ?? '');
    switch (op) {
      case 'status':
        return { version: GATEWAY_VERSION, ...this.admission.snapshot(), perKey: this.perKeyRuntime(), quota: this.quota.peek() ?? null, keys: this.state.keys().length, listen: this.config.listen, tls: this.tlsStatus() };
      case 'gateway.info':
        // 管理端在本地生成 Key 秘密，凭证所需的地址由这里提供（证书由 Let's Encrypt 保证，Key 里不再携带）
        return { version: GATEWAY_VERSION, origin: this.config.publicOrigin ?? null, listen: this.config.listen, tls: this.tlsStatus() };
      case 'keys.list':
        return this.state.keys();
      case 'keys.issue':
        return this.state.issue(String(request.digest ?? ''), String(request.note ?? ''));
      case 'keys.update': {
        const updated = this.state.update(id, {
          note: typeof request.note === 'string' ? request.note : undefined,
          revoked: typeof request.revoked === 'boolean' ? request.revoked : undefined,
          providers: request.providers,
        });
        if (updated.revokedAt || providerDenied(updated)) {
          this.compactions.cancelAll(id);
          this.mcpStatus.cancel(id);
        }
        if (updated.revokedAt) this.hub.revoke(id);
        else if (providerDenied(updated)) {
          for (const sessionId of this.admission.cancelQueuedOf(id)) this.hub.notifyAll(id, { kind: 'cf_canceled', sessionId });
          this.hub.stopKey(id, 'Codex 权限已关闭');
        }
        return updated;
      }
      case 'keys.resetUsage':
        return this.state.resetUsage(id);
      case 'keys.delete':
        this.state.remove(id);
        this.mcpStatus.cancel(id);
        this.compactions.cancelAll(id);
        return { id };
      case 'keys.assignProject':
        this.ownership.invalidate();
        return this.state.assignProject(id, String(request.path ?? ''));
      case 'keys.unassignProject': {
        const path = String(request.path ?? '');
        if (this.state.ownerOfProject(path)?.id === id) {
          this.compactions.cancelAll(id, path);
          this.hub.stopProject(id, path);
          for (const sessionId of this.interjections.pendingSessions()) {
            if (this.ownership.knownPath(sessionId) === path) this.interjections.sessionFinished(sessionId, true);
          }
        }
        this.ownership.invalidate();
        return this.state.unassignProject(id, path);
      }
      case 'usage.summary': {
        const days = Math.min(90, Math.max(1, Number(request.days ?? 30) || 30));
        const tz = Number(request.tz ?? -480);
        const opts = { days, rate: USD_CNY, tzOffsetMinutes: Number.isFinite(tz) ? tz : -480 };
        // .codex 兼容旧版管理端，它与顶层使用同一份汇总，不重复计费。
        const rows = this.state.keys().map((key) => ({ key, records: this.keyUsage(key) }));
        const keys = rows.map(({ key, records }) => {
          const { totals, today, byDay, byModel } = summarize(records, opts);
          const codex = { totals, today, byDay, byModel };
          return { id: key.id, note: key.note, revoked: Boolean(key.revokedAt), usageResetAt: key.usageResetAt ?? null, ...codex, codex };
        });
        const codex = summarize(rows.flatMap(({ records }) => records), opts);
        return { ...codex, codex, keys };
      }
      case 'limits.set': {
        const limits = this.state.setLimits(request.limits as Record<string, number>);
        this.admission.limitsChanged();
        return limits;
      }
      default:
        throw new Error('未知管理操作 ' + op);
    }
  }

  async manageAsync(request: Record<string, unknown>): Promise<unknown> {
    // 额度：refresh=true 时查询一次（管理端"刷新 Codex 额度"），否则只返回缓存
    if (request.op === 'codex.quota' || request.op === 'quota') return request.refresh === true ? await this.quota.refresh() : (this.quota.peek() ?? null);
    if (request.op === 'cloudcli.projects') {
      const all = await this.ownership.allProjects(0);
      return Promise.all(all.map(async (p) => ({
        projectId: p.projectId, path: p.path, displayName: p.displayName,
        standalone: this.state.isStandalone(p.path) || undefined,
        sessions: (await this.ownership.page(p, 0, 1)).total,
        owner: this.state.ownerOfProject(p.path)?.id ?? null,
      })));
    }
    return this.manage(request);
  }

  tlsStatus(): TlsStatus {
    return this.certs ? this.certs.status : { state: 'ok' };
  }

  /**
   * 启动顺序：管理通道 → 80 端口（证书验证 + 跳转）→ 有可用证书就立即监听 443，没有就先向 Let's Encrypt 申请，申请到再监听。
   * 申请失败时网关照常运行（管理端能看到失败原因），每 20 分钟重试一次。
   */
  async start(): Promise<void> {
    const server = createHttpsServer({ requestTimeout: 60_000, headersTimeout: 15_000, keepAliveTimeout: 30_000 }, (req, res) => {
      this.route(req, res).catch((error) => {
        if (res.headersSent) return res.destroy();
        if (error instanceof NotFound || error instanceof UpstreamError) return fail(res, error.status, error.code, error.message);
        log('请求处理异常：' + (error as Error).stack);
        fail(res, 500, 'INTERNAL', '网关内部错误');
      });
    });
    // 浏览器带子协议连接时必须选中一个，否则浏览器会断开
    const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, handleProtocols: (offered) => (offered.has('smartrouter') ? 'smartrouter' : false) });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'https://gateway');
      if (url.pathname !== '/v1/ws' || !hasBearer(req)) {
        socket.end('HTTP/1.1 404 Not Found\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: ' + Buffer.byteLength(NOT_FOUND_HTML) + '\r\nconnection: close\r\n\r\n' + NOT_FOUND_HTML);
        return;
      }
      const key = this.authenticate(req);
      if (!key) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n');
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.hub.attach(ws, key, url.searchParams.get('client') === 'mobile'));
    });
    this.server = server;

    const sockPath = adminSocketPath(this.config.stateDir);
    if (process.platform !== 'win32' && existsSync(sockPath)) unlinkSync(sockPath);
    this.admin = createNetServer((conn) => {
      conn.setTimeout(30_000, () => conn.destroy());
      let buffer = '';
      conn.on('data', async (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.length > 64 * 1024) return conn.destroy();
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const line = buffer.slice(0, newline);
        let reply: unknown;
        try {
          reply = { value: await this.manageAsync(JSON.parse(line) as Record<string, unknown>) };
        } catch (error) {
          reply = { error: (error as Error).message };
        }
        conn.end(JSON.stringify(reply) + '\n');
      });
      conn.on('error', () => undefined);
    });
    // 管理通道起不来时只记录日志：对外服务照常运行，管理端会看到"管理通道没有响应"
    this.admin.on('error', (error) => log('管理通道监听失败：' + (error as Error).message));
    this.admin.listen(sockPath, () => {
      if (process.platform !== 'win32') chmodSync(sockPath, 0o600);
    });

    // 插话：清掉上次运行遗留的收件箱，写入钩子并登记到 Codex 钩子设置（失败不影响其他功能）
    this.interjections.sweep();
    try {
      this.interjections.install();
    } catch (error) {
      log('登记插话钩子失败：' + (error as Error).message);
    }
    this.reconcileTimer = setInterval(() => void this.reconcile(), 4_000);
    // 附件三天后自动删除：启动时清一次，之后每小时一次
    const sweep = () => {
      try {
        const n = this.uploads.sweep();
        if (n) log(`已删除 ${n} 个过期附件`);
        const m = this.historyImages.sweep();
        if (m) log(`已删除 ${m} 张对话记录图片缓存`);
      } catch (error) {
        log('清理过期附件失败：' + (error as Error).message);
      }
    };
    sweep();
    this.sweepTimer = setInterval(sweep, 3_600_000);

    const listenTls = () =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.config.listen.port, this.config.listen.host, () => {
          server.off('error', reject);
          this.port = (server.address() as { port: number }).port;
          log(`SmartRouter 网关 ${GATEWAY_VERSION} 已监听 ${this.config.listen.host}:${this.port}`);
          resolve();
        });
      });

    if (!this.certs) {
      server.setSecureContext({ cert: readFileSync(join(this.config.stateDir, 'cert.pem')), key: readFileSync(join(this.config.stateDir, 'key.pem')) });
      return listenTls();
    }

    const certs = this.certs;
    await this.listenPlain(certs);
    let listening: Promise<void> | undefined;
    const apply = async () => {
      const c = certs.current();
      if (!c) return;
      server.setSecureContext({ cert: c.cert, key: c.key });
      // 监听失败（例如端口被占用）时下次检查再试
      listening ??= listenTls().catch((error) => {
        listening = undefined;
        throw error;
      });
      await listening;
    };
    // 剩余有效期不到一半就续期；失败后等重试间隔再试（Let's Encrypt 对失败的验证有频率限制）
    const check = async () => {
      if (certs.needsRenewal() && certs.dueForRetry()) await certs.renew();
      await apply();
    };
    this.renewTimer = setInterval(() => void check().catch((error) => log('证书检查失败：' + (error as Error).message)), Math.min(RETRY_MS, 10 * 60_000));
    if (certs.current()) {
      await apply();
      // 有证书但快到期：后台续期，不耽误启动
      if (certs.needsRenewal()) void check();
    } else {
      void check();
    }
  }

  /** 80 端口：只应答 Let's Encrypt 的验证，其余请求一律跳转到 https。 */
  private listenPlain(certs: Certificates): Promise<void> {
    const origin = new URL(this.config.publicOrigin!).origin;
    const plain = createHttpServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      const m = /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]{16,128})$/.exec(path);
      if (m) {
        const answer = certs.challenges.get(m[1]!);
        if (!answer) return notFound(res);
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(answer) });
        return res.end(answer);
      }
      res.writeHead(301, { location: origin + (req.url?.startsWith('/') ? req.url : '/'), 'content-length': 0 });
      res.end();
    });
    this.plainServer = plain;
    return new Promise((resolve, reject) => {
      plain.once('error', reject);
      plain.listen(this.config.httpPort ?? 80, this.config.listen.host, () => {
        plain.off('error', reject);
        this.httpPort = (plain.address() as { port: number }).port;
        resolve();
      });
    });
  }

  stop() {
    this.compactions.cancelAll();
    this.mcpStatus.cancel();
    clearInterval(this.reconcileTimer);
    clearInterval(this.sweepTimer);
    clearInterval(this.renewTimer);
    this.hub.closeAll();
    this.tunnels.closeAll();
    this.interjections.close();
    this.stopGuard.close();
    this.admin?.close();
    this.server?.close();
    this.plainServer?.close();
  }
}

function validFolderOr400(value: unknown): string {
  try {
    return validFolder(value);
  } catch (error) {
    throw new UpstreamError(400, (error as Error).message, 'INVALID_FOLDER');
  }
}

export function log(message: string) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

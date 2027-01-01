import { CloudTitles, NEW_CHAT, shortTitle } from './session-title.js';
import { readFileSync, unlinkSync, chmodSync, existsSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, extname, join, resolve as resolvePath } from 'node:path';
import { lstat, opendir, readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { Admission, poolOf, type MemoryUse, type Pool } from './admission.js';
import { Tasks } from './tasks.js';
import { TurnIndex } from './turns.js';
import { BIG_TRANSCRIPT_BYTES, BigHistory, type HistoryPage } from './bighistory.js';
import { systemMemory } from './memory.js';
import { CpuTamer } from './cputame.js';
import { ChatHub } from './chat.js';
import { ScheduledQueue, type ScheduledMessage } from './scheduled.js';
import { ContextViolation, effectiveFor, modelName } from './run-context.js';
import { validateContextPolicy, type CloudContextSupport } from '../../../packages/core/src/context-policy.js';
import { ProjectSessions } from './project-sessions.js';
import { ProjectFolders, folderBusy, folderConflict } from './project-folders.js';
import { stripGuidance } from './hostssh.js';
import { Interjections } from './interject.js';
import { StopGuard } from './stopguard.js';
import { CloudCli, UpstreamError } from './cloudcli.js';
import { HostSsh } from './hostssh.js';
import { Tunnels } from './tunnel.js';
import { CodexUsageIndex, encodeProjectDir, UsageIndex, summarize, type UsageRecord } from './usage.js';
import { QuotaProbe, readCodexQuota, type QuotaView } from './quota.js';
import { codexLauncher, withCodexAppServer } from './codex-rpc.js';
import { NativeModelList } from './native-models.js';
import { UserEnvironments } from './user-environment.js';
import { withBackground, executionProjects } from './execution-status.js';
import { summary, collectUsage } from './execution-usage.js';
import { ExecutionPool } from './execution-pool.js';
import { checkUserChange, unavailable, type ExecutionProfile, type Grant } from './execution-profile.js';
import type { CloudCliOptions } from './cloudcli.js';
import { CodexSkills } from './skills.js';
import { NativeCodex } from './native-codex.js';
import { inspectFile, managedRoot } from './project-files.js';
import { Artifacts } from './artifacts.js';
import { CodexSessions } from './codex-sessions.js';
import { Ownership, NotFound, managedProjectPath, type CloudProject } from './ownership.js';
import { AgyRuntime, type AgyOptions } from './agy.js';
import { GatewayState, accessIdentity, authId, USD_CNY, digestOf, policyOf, providerDenied, providersOf, validFolder, type KeyRecord } from './state.js';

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
  cloudcli?: CloudCliOptions;
  /** 仅控制与鉴权。禁用旧执行、登录、探测、定时任务和共享工作账户。 */
  executionOnly?: boolean;
  /** 专用测试实例只向匹配的当前认证 ID 声明一次性项目。 */
  liveTest?: { instanceId: string; authId: string; projectId: string };
  /** 载入时生效，默认不回退。向各 UID 的首次授权附带同一份配置。 */
  rollback?: { historyIndex?: false; artifactTransfer?: false };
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
  /** Claude Code 对话记录目录，默认 ~/.claude/projects（用于用量统计） */
  claudeProjectsDir?: string;
  /** 仅测试：Claude 对话记录到多大就由网关自己读（默认 128 MB） */
  bigTranscriptBytes?: number;
  /** 仅测试：替代读取整机内存占用 */
  memory?: () => MemoryUse | undefined;
  /** 客户端全部掉线多久后停止该 Key 的任务（毫秒），默认 45 秒 */
  offlineStopMs?: number;
  /** Claude Code 用户设置文件（登记插话钩子），默认 ~/.claude/settings.json */
  claudeSettingsPath?: string;
  /** Claude Code 会话登记目录（停止兜底找进程），默认 ~/.claude/sessions */
  claudeSessionsDir?: string;
  /** Codex 的配置目录（登记插话钩子），默认 ~/.codex */
  codexHome?: string;
  /** Codex 对话记录目录（用量统计），默认 <codexHome>/sessions */
  codexSessionsDir?: string;
  /** Codex 程序（登记钩子时用来确认信任）：可执行文件或 codex.js；默认用 CloudCLI 自带的，false 表示不登记 */
  codexBin?: string | false;
  /** 停止兜底各步骤的时间点（毫秒），测试时缩短 */
  stopSteps?: number[];
  /** 停止单个后台任务后的复查时间（测试时缩短） */
  taskStopSteps?: number[];
  /** CloudCLI 存放附件的目录（到期清理只删这里的文件），默认 ~/.cloudcli/assets */
  assetsDir?: string;
  /** iPhone 网页版的文件（测试时注入；默认用打包时嵌入的） */
  webAssets?: Record<string, { type: string; gz: string }>;
  /** Antigravity（agy）：可执行文件位置等，默认自动查找 ~/.local/bin/agy；测试时注入假的 agy */
  agy?: Partial<Pick<AgyOptions, 'bin' | 'launcher' | 'cli' | 'cancelGraceMs' | 'idleMs' | 'tokenPath'>>;
}

export interface ExecutionRuntime {
  cloudContext?: CloudContextSupport;
  profile: ExecutionProfile;
  admission: Admission;
  register(key: KeyRecord, path: string): Promise<void>;
}

type RuntimeCount = { active: number; queued: number; background: number };
type KeyRuntime = RuntimeCount & { byProvider: Record<Pool, RuntimeCount> };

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
/** 用户消息只留原话：去掉网关附加的说明。整条都是说明又没有附件时原样保留，免得剩个空气泡 */
export function ownWords(m: Record<string, unknown>): Record<string, unknown> {
  if (!m || typeof m !== 'object' || m.kind !== 'text' || m.role !== 'user' || typeof m.content !== 'string') return m;
  const content = stripGuidance(m.content);
  if (content === m.content || (!content.trim() && !['images', 'files', 'attachments'].some((k) => Array.isArray(m[k]) && (m[k] as unknown[]).length))) return m;
  return { ...m, content };
}
/** 一页对话记录：用户消息只留原话，截短工具的大段输出（命令输出、读到的文件、截图的 Base64……），只发界面会显示的部分 */
export function slimHistory(page: unknown, image?: ImageRef): unknown {
  const messages = (page as { messages?: unknown })?.messages;
  if (!Array.isArray(messages)) return page;
  return {
    ...(page as object),
    messages: messages.map((raw: Record<string, unknown>) => {
      const m = ownWords(raw);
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
/**
 * Claude 会话的上下文上限换成自动压缩窗口：CloudCLI 报的是模型窗口（Opus 是 100 万），
 * 而 ~/.claude/settings.json 的 autoCompactWindow（部署默认 300k）到了就会压缩，客户端圆环应以它为满。Codex 会话不动。
 */
export function capContextWindow(page: unknown, window: number | undefined): unknown {
  const p = page as { messages?: Array<{ provider?: unknown }>; tokenUsage?: { total?: unknown } } | undefined;
  if (!window || !p?.tokenUsage || typeof p.tokenUsage.total !== 'number' || p.tokenUsage.total <= window) return page;
  if (!Array.isArray(p.messages) || !p.messages.some((m) => m?.provider === 'claude') || p.messages.some((m) => m?.provider === 'codex')) return page;
  return { ...p, tokenUsage: { ...p.tokenUsage, total: window } };
}
/** 搜索结果里第一处命中的上下文片段（最多 160 字）。 */
const firstSnippet = (session: { matches?: unknown }): string | undefined => {
  const m = Array.isArray(session.matches) ? (session.matches[0] as { snippet?: unknown } | undefined) : undefined;
  return typeof m?.snippet === 'string' ? m.snippet.slice(0, 160) : undefined;
};
/** 给客户端看的定时消息：去掉网关附加的本机远程控制说明。 */
const stripScheduled = (m: ScheduledMessage) => ({
  id: m.id,
  sessionId: m.sessionId,
  projectId: m.projectId,
  content: stripGuidance(String(m.content ?? '')),
  scheduledFor: m.scheduledFor,
  status: m.status,
  failureReason: m.failureReason ?? null,
  createdAt: m.createdAt,
});
/** 还没人手动查过额度时给客户端的回复 */
const NO_QUOTA: QuotaView = { state: 'unavailable', reason: '额度还没有查询过：点右边的按钮（或管理端的"刷新额度"）后，这里会显示最新数值', at: 0 };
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
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' wss://${host}; frame-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  }
  return headers;
}

export class Gateway {
  private readonly turns = new TurnIndex();
  readonly state: GatewayState;
  readonly cloud: CloudCli;
  readonly ownership: Ownership;
  private readonly sessionLists: ProjectSessions;
  readonly admission: Admission;
  readonly hub: ChatHub;
  private readonly titles: CloudTitles;
  readonly schedules: ScheduledQueue;
  readonly tasks: Tasks;
  readonly folders: ProjectFolders;
  readonly artifacts: Artifacts;
  readonly hostSsh: HostSsh;
  readonly tunnels: Tunnels;
  readonly usage: UsageIndex;
  readonly codexUsage: CodexUsageIndex;
  private readonly readingFiles = new Set<symbol>();
  private readonly reads = new Map<string, Set<ServerResponse>>();

  /** 项目被收回或策略收紧时，中止还在等 CloudCLI、磁盘或 gzip 的旧权限读取。 */
  private invalidateReads(id: string) {
    const pending = this.reads.get(id);
    this.reads.delete(id);
    if (pending) for (const res of pending) if (!res.writableEnded) res.destroy();
  }
  private readonly codexSessions: CodexSessions;
  /** Antigravity 对话：网关直接驱动 agy acp */
  readonly agy: AgyRuntime;
  readonly native: NativeCodex;
  private readonly nativeModels = new NativeModelList();
  private readonly modelLimits = new Map<string, number>();

  readonly environments: UserEnvironments;
  private readonly userModels = new Map<string, { models: NativeModelList; limits: Map<string, number> }>();
  private readonly userUsage = new Map<string, CodexUsageIndex>();

  private catalog(key?: KeyRecord) {
    if (!key?.userId) return { models: this.nativeModels, limits: this.modelLimits };
    const entries = this.userModels.get(key.userId) ?? { models: new NativeModelList(), limits: new Map<string, number>() };
    this.userModels.set(key.userId, entries);
    return entries;
  }

  private async loadNativeModels(key?: KeyRecord) {
    const environment = key && this.environments.forKey(key);
    const { models, limits } = this.catalog(key);
    const list = await models.list(this.config.codexBin, environment?.codexHome ?? this.config.codexHome, environment?.env);
    // 仅信任网关直接读取的模型元数据。短时读取失败不抹掉已经知道的上限。
    for (const model of list) {
      if (typeof model.modelLimit === 'number' && Number.isSafeInteger(model.modelLimit) && model.modelLimit > 0) {
        limits.set(model.value.toLowerCase(), model.modelLimit);
      }
    }
    return list;
  }
  knownModelLimit(model: string, key: KeyRecord) {
    return this.catalog(key).limits.get(model.toLowerCase());
  }

  async cloudModelLimit(key: KeyRecord, provider: Pool, options: unknown) {
    if (provider !== 'codex' || !this.state.cloudContext.codexContext) return;
    const model = modelName(provider, (options as { model?: unknown } | null)?.model);
    if (!model) return;
    await this.loadNativeModels(key);
    return this.catalog(key).limits.get(model.toLowerCase());
  }

  readonly skills: CodexSkills;
  /** 额度：只在管理端手动刷新时查询，查到新数值就推送给所有在线客户端 */
  readonly quota: QuotaProbe;
  private compactWindowCache: { at: number; value: number | undefined } | undefined;
  readonly uploads: UploadStore;
  private readonly historyImages: HistoryImages;
  private readonly bigHistory = new BigHistory();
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
    if (!p?.tokenUsage || !Array.isArray(p.messages) || !p.messages.some((m) => m?.provider === 'codex')) return page;
    try {
      // 编辑重发可能更换内部线程，不能永久沿用先前的报告窗口。
      const threadId = (await this.cloud.data<{ sessionId?: string }>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`))?.sessionId;
      if (typeof threadId !== 'string' || !threadId) return page;
      const ctx = this.codexUsage.context(threadId);
      if (!ctx) return page;
      return { ...p, tokenUsage: { ...p.tokenUsage, used: ctx.used, ...(ctx.total > 0 ? { total: ctx.total, reportedWindow: ctx.total } : {}) } };
    } catch {
      return page;
    }
  }

  /**
   * CloudCLI 对小文件的正常结果优先。它在创建线程和登记 JSONL 之间可能暂时返回零条。
   * 超大文件直接从尾部读，避免上游读入整个文件。有 provider-id 接口时只检查当前线程。
   */
  private async cloudPage(sessionId: string, limit: number, offset: number, upstream?: () => Promise<HistoryPage>) {
    const own = this.ownership;
    if (await own.sessionProvider(sessionId) !== 'claude') return upstream?.();
    const project = await own.sessionPath(sessionId);
    if (!project) return upstream?.();
    const root = this.config.claudeProjectsDir ?? join(homedir(), '.claude', 'projects');
    const dir = join(root, encodeProjectDir(project));
    const stat = async (path: string) => lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    // 登记路径、创建文件和写入首条回复可以发生在一次 HTTP 请求内。
    // 仅对整段历史暂为空的响应复查，始终只请求一次上游消息页。
    let response: Promise<HistoryPage> | undefined;
    const load = () => response ??= upstream?.();
    const empty = async () => {
      const page = await load();
      return page && page.total === 0 && !page.hasMore && Array.isArray(page.messages) && !page.messages.length;
    };
    let folder = await stat(dir);
    if (!folder && await empty()) folder = await stat(dir);
    if (!folder) return load();
    const invalid = () => new UpstreamError(503, '无法读取当前会话记录，请稍后重试', 'HISTORY_UNAVAILABLE');
    if (!folder.isDirectory()) throw invalid();
    const min = this.config.bigTranscriptBytes ?? BIG_TRANSCRIPT_BYTES;
    const current = async () => {
      try {
        const url = `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`;
        const id = (await this.cloud.data<{ sessionId?: string }>('GET', url))?.sessionId;
        if (id && (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id))) throw invalid();
        return id;
      } catch (error) {
        if (error instanceof UpstreamError && error.code === 'PROVIDER_SESSION_ID_NOT_AVAILABLE') return;
        if (error instanceof UpstreamError && error.status === 404 && error.code === 'UPSTREAM_ERROR') return null;
        throw error;
      }
    };
    let providerSessionId = await current();
    if (providerSessionId === undefined && await empty()) providerSessionId = await current();
    if (providerSessionId === null) {
      // 旧版没有 provider-id 接口。不能确认目标线程时，只在未发现超大或异常记录时转给上游。
      for await (const entry of await opendir(dir)) {
        if (!entry.name.endsWith('.jsonl')) continue;
        const file = await stat(join(dir, entry.name));
        if (file && (!file.isFile() || file.nlink !== 1 || file.size >= min)) throw invalid();
      }
    }
    if (!providerSessionId) return load();
    const file = join(dir, providerSessionId + '.jsonl');
    let info = await stat(file);
    if (info && (!info.isFile() || info.nlink !== 1)) throw invalid();
    if (!info || info.size < min) {
      if (!await empty()) return response;
      if (!info?.size) info = await stat(file);
      if (!info?.size) return response;
      if (!info.isFile() || info.nlink !== 1 || await current() !== providerSessionId) throw invalid();
    }
    try {
      // 历史中的模型标识只用于估算圆环，不能作为模型实报或受管窗口。
      const contextWindow = (model: string | undefined) => Math.min(/haiku/i.test(model ?? '') ? 200_000 : 1_000_000, this.compactWindow() ?? Infinity);
      const page = await this.bigHistory.page(file, { sessionId, providerSessionId }, limit, offset, contextWindow);
      // 解析队列等待期间，改发可能已将同一会话指向新线程。
      if (await current() !== providerSessionId) throw invalid();
      return page;
    } catch (error) {
      log(`读取会话记录失败：${(error as Error).message}`);
      throw invalid();
    }
  }

  /** Claude Code 用户设置里的 autoCompactWindow（没有设置时为空），缓存 30 秒 */
  compactWindow(): number | undefined {
    // 已核验的 Claude 环境可逐轮覆盖设置。无法从历史恢复每一轮的压缩窗口。
    if (this.state.cloudContext.claudeCompact) return;
    if (this.compactWindowCache && Date.now() - this.compactWindowCache.at < 30_000) return this.compactWindowCache.value;
    let value: number | undefined;
    try {
      const settings = JSON.parse(readFileSync(this.config.claudeSettingsPath ?? join(homedir(), '.claude', 'settings.json'), 'utf8')) as { autoCompactWindow?: unknown };
      if (typeof settings.autoCompactWindow === 'number' && settings.autoCompactWindow > 0) value = settings.autoCompactWindow;
    } catch {
      /* 没有设置文件或无法解析 */
    }
    this.compactWindowCache = { at: Date.now(), value };
    return value;
  }

  readonly pool?: ExecutionPool;

  constructor(readonly config: GatewayConfig, private readonly execution?: ExecutionRuntime) {
    const { liveTest, rollback } = config;
    if (liveTest !== undefined && (!liveTest || typeof liveTest.instanceId !== 'string' ||
        !/^[a-f0-9]{32}$/.test(liveTest.instanceId) || typeof liveTest.authId !== 'string' ||
        !/^[a-f0-9]{16}$/.test(liveTest.authId) || typeof liveTest.projectId !== 'string' ||
        !/^[\w-]{1,2048}$/.test(liveTest.projectId) || Object.keys(liveTest).length !== 3)) {
      throw Error('liveTest 需要专用实例、测试 Key 的认证 ID 和一次性项目 ID');
    }
    if (rollback !== undefined && (!rollback || typeof rollback !== 'object' || Array.isArray(rollback) ||
        Object.entries(rollback).some(([k,v]) => !['historyIndex','artifactTransfer'].includes(k) || v !== false))) {
      throw Error('rollback 只接受 historyIndex 或 artifactTransfer 设为 false');
    }
    if (config.executionOnly !== undefined && typeof config.executionOnly !== 'boolean') throw Error('executionOnly 需要布尔值');
    if (!config.executionOnly && !config.cloudcli) throw Error('共享执行环境缺少 CloudCLI 配置');
    this.state = new GatewayState(config.stateDir, (id) => this.artifacts?.invalidate(id), execution?.cloudContext);
    if (this.state.requiresIsolation && !config.executionOnly) throw Error('已迁移的状态只允许独立控制模式');
    this.environments = new UserEnvironments(this.state, config.stateDir, execution && {
      userId: execution.profile.userId, home: join(execution.profile.root, 'home'),
    });
    const environment = (key: KeyRecord) => this.environments.forKey(key);
    this.skills = new CodexSkills(this.state, config.codexHome, config.codexBin, environment);
    const engines = config.executionOnly ? [] : execution?.profile.engines;
    this.quota = new QuotaProbe({
      claudeBin: execution?.profile.claudeBin,
      ...(engines && !engines.includes('claude') && { runner: async () => NO_QUOTA }),
      onUpdate: (view) => this.hub?.broadcast({ kind: 'cf_quota', quota: view }),
      workdir: join(config.stateDir, 'usage-probe'),
      after: () => this.removeProbeProjects(join(config.stateDir, 'usage-probe')),
      codex: async () => {
        if (engines && !engines.includes('codex') && !engines.includes('native')) return;
        const launcher = codexLauncher(config.codexBin);
        return launcher ? readCodexQuota(launcher, config.codexHome ?? join(homedir(), '.codex'), config.codexHome !== undefined) : undefined;
      },
      agy: !engines || engines.includes('agy') ? () => this.agy.quota() : undefined,
    });
    this.agy = new AgyRuntime({ stateDir: config.stateDir, historyIndex: rollback?.historyIndex, ...config.agy, contextRevision: () => this.state.contextRevision, emit: (sessionId, keyId, frame) => this.hub?.localFrame(sessionId, keyId, frame), log });
    if ((config.tls ?? 'acme') === 'acme') {
      if (!config.publicOrigin) throw new Error('配置缺少 publicOrigin，无法申请证书');
      this.certs = new Certificates(config.stateDir, new URL(config.publicOrigin).hostname, { directory: config.acmeDirectory, log, obtain: config.acmeObtain });
    }
    this.uploads = new UploadStore(config.stateDir, config.assetsDir ? [config.assetsDir] : undefined);
    this.historyImages = new HistoryImages(join(config.stateDir, 'history-images'));
    this.cloud = new CloudCli(config.executionOnly ? undefined : config.cloudcli);
    this.native = new NativeCodex({
      state: this.state, environment, historyIndex: rollback?.historyIndex, stateDir: config.stateDir, workRoot: config.workRoot, codexBin: config.codexBin, codexHome: config.codexHome,
      emit: (id, keyId, frame) => this.hub?.localFrame(id, keyId, frame),
    });
    this.ownership = new Ownership(this.cloud, this.state, config.workRoot, (sessionId) => {
      const n = this.native.get(sessionId);
      if (n) return { path: n.projectPath, provider: 'codex', keyId: n.keyId };
      const s = this.agy.get(sessionId);
      return s ? { path: s.projectPath, provider: 'agy' } : undefined;
    }, execution?.register, id => this.native.isThread(id));
    this.sessionLists = new ProjectSessions(this.cloud, this.native);
    this.artifacts = new Artifacts(this);
    this.admission = execution?.admission ?? new Admission(() => this.state.limits, config.memory ?? systemMemory, id => this.state.userLimit(id));
    if (!execution) this.pool = new ExecutionPool({
      state: this.state, admission: this.admission, catalog: () => this.environments.catalog.list(), rollback, workRoot: config.workRoot,
    });
    this.codexSessions = new CodexSessions({
      cloud: this.cloud, ownership: this.ownership, state: this.state, config, native: this.native, environment,
      busy: (id) => this.busy(id) || this.admission.isQueued(id),
    });
    this.hostSsh = new HostSsh(config.sshDir, !!execution);
    this.usage = new UsageIndex(config.claudeProjectsDir);
    this.codexUsage = new CodexUsageIndex(config.codexSessionsDir ?? join(config.codexHome ?? join(homedir(), '.codex'), 'sessions'));
    this.tunnels = new Tunnels((keyId) => this.hub.hostPeer(keyId), log, 5_000, execution && (id => this.hostSsh.socket(id)));
    this.interjections = new Interjections({
      cloud: this.cloud,
      stateDir: config.stateDir,
      settingsPath: config.claudeSettingsPath,
      codexHome: config.codexHome,
      codexBin: config.codexBin,
      notify: (keyId, frame) => this.hub.notifyAll(keyId, frame),
      // 这一轮已结束：请一个在线客户端用该会话上次的选项把插话作为下一条消息发出
      fallback: (keyId, frame) => this.hub.fallbackInterject(keyId, String(frame.sessionId), frame),
      log,
    });
    this.stopGuard = new StopGuard({
      cloud: this.cloud,
      dispatch: (frame) => this.hub.dispatchViaGateway(frame),
      notify: (keyId, frame) => this.hub.notifyAll(keyId, frame),
      log,
      sessionsDir: config.claudeSessionsDir,
      steps: config.stopSteps,
    });
    this.titles = new CloudTitles(this.state, this.cloud, this.ownership, id => this.listChanged(id));
    this.tasks = new Tasks(this,config.stateDir);
    this.hub = new ChatHub({ tasks:this.tasks, titles: this.titles, artifactTransfer: rollback?.artifactTransfer, cloud: this.cloud, ownership: this.ownership, admission: this.admission, state: this.state, hostSsh: this.hostSsh, tunnels: this.tunnels, uploads: this.uploads, log, offlineStopMs: config.offlineStopMs, interjections: this.interjections, stopGuard: this.stopGuard, busy: (sessionId) => this.busy(sessionId), quota: () => this.quota.peek(), taskStopSteps: config.taskStopSteps, agy: this.agy, native: this.native, isForking: (id) => this.codexSessions.isForking(id), isChanging: (id) => this.codexSessions.isChanging(id), isBinding: (path) => this.folders.isChanging(path),
      loadNativeModels: (key) => this.loadNativeModels(key), knownModelLimit: (model, key) => this.knownModelLimit(model, key) });
    this.schedules = new ScheduledQueue(config.stateDir, this, log);
    this.folders = new ProjectFolders(this);
  }

  authenticate(req: IncomingMessage): KeyRecord | null {
    const secret = bearer(req);
    const key = secret && this.state.byDigest(digestOf(secret));
    if (!key || (this.config.executionOnly && !this.pool?.userFor(key))) return null;
    return key;
  }

  /** 每 4 秒用 CloudCLI 的运行列表校正名额，并把网页端发起的运行也计入。 */
  /** 最近一次看到的、这一轮已结束但后台任务仍在运行的会话 */
  private backgroundSessions = new Set<string>();

  /** 会话是否还在工作：网关发起的一轮在跑，或这一轮结束后后台任务还在跑（插话据此决定是否送达）。 */
  busy(sessionId: string): boolean {
    return this.admission.isActive(sessionId) || this.backgroundSessions.has(sessionId) || this.agy.isRunning(sessionId) || this.native.isRunning(sessionId);
  }

  /** 只剩后台任务的会话 → 所属 Key（管理端据此显示每把 Key 的后台任务数） */
  private backgroundOwners = new Map<string, { keyId: string; provider: Pool }>();

  /** 这把 Key 计入用量的记录（Claude、Codex 或 Antigravity）：只算已用额度归零之后的 */
  keyUsage(key: KeyRecord, provider: 'claude' | 'codex' | 'agy' = 'claude'): UsageRecord[] {
    if (this.config.executionOnly) return [];
    let codex = this.codexUsage;
    if (key.userId && !this.execution) {
      if (this.state.user(key.userId).account || provider !== 'codex') return [];
      codex = this.userUsage.get(key.userId) ?? new CodexUsageIndex(join(this.config.stateDir, 'users', key.userId, 'home', '.codex', 'sessions'));
      this.userUsage.set(key.userId, codex);
    }
    const records = (provider === 'codex' ? codex : provider === 'agy' ? this.agy : this.usage).records(key.projects);
    return key.usageResetAt ? records.filter((r) => r.ts >= key.usageResetAt!) : records;
  }

  /** 每把 Key 当前运行中、排队、只剩后台任务的会话数；byProvider（0.48.0 起）按对话类型分开 */
  perKeyRuntime(): Record<string, KeyRuntime> {
    const none = () => ({ active: 0, queued: 0, background: 0 });
    const out: Record<string, KeyRuntime> = {};
    const of = (keyId: string) => (out[keyId] ??= { ...none(), byProvider: { claude: none(), codex: none(), agy: none() } });
    for (const [id, pools] of Object.entries(this.admission.perKeyByProvider())) {
      const r = of(id);
      for (const pool of Object.keys(pools) as Pool[]) {
        r.active += pools[pool].active;
        r.queued += pools[pool].queued;
        Object.assign(r.byProvider[pool], pools[pool]);
      }
    }
    for (const { keyId, provider } of this.backgroundOwners.values()) {
      const r = of(keyId);
      r.background++;
      r.byProvider[provider].background++;
    }
    return out;
  }

  /** 这把 Key 的项目或对话列表有变化：告诉它在线的全部设备，电脑和手机的列表保持一致 */
  private listChanged(keyId: string, extra: { removedProject?: string; removedSession?: string; folderProject?: string; folderRevision?: number } = {}) {
    this.ownership.invalidate();
    if (extra.removedProject || extra.removedSession) this.artifacts.invalidate(keyId);
    this.hub.notifyAll(keyId, { kind: 'cf_projects_changed', ...extra });
  }

  /**
   * 删掉查询额度在 CloudCLI 里留下的项目（经 CloudCLI 的删除接口：数据库记录与对话记录一并删除）。
   * match 为查询目录路径，或判断路径的函数。CloudCLI 要等文件变化约 2 秒后才登记，所以先等一会儿。
   */
  async removeProbeProjects(match: string | ((path: string) => boolean), waitMs = match instanceof Function ? 0 : 3_000): Promise<number> {
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    const hit = typeof match === 'string' ? (path: string) => resolvePath(path) === resolvePath(match) : match;
    this.ownership.invalidate();
    const targets = (await this.ownership.allProjects(0)).filter((p) => hit(p.path) && !this.state.ownerOfProject(p.path));
    let removed = 0;
    for (const p of targets) {
      try {
        await this.cloud.request('DELETE', `/api/projects/${encodeURIComponent(p.projectId)}?force=true`);
        removed++;
      } catch (error) {
        log('删除额度查询留下的项目失败：' + (error as Error).message);
      }
    }
    this.ownership.invalidate();
    if (typeof match === 'string') {
      // 对话记录删掉后只剩空目录，一并移除
      try {
        rmdirSync(join(this.config.claudeProjectsDir ?? join(homedir(), '.claude', 'projects'), resolvePath(match).replace(/[^A-Za-z0-9]/g, '-')));
      } catch {
        /* 不存在或不是空目录 */
      }
    }
    return removed;
  }

  /** 立即校正一次（测试用；平时每 4 秒自动进行）。 */
  reconcileNow(): Promise<void> {
    return this.reconcile();
  }

  private async reconcile() {
    if (this.config.executionOnly) return;
    try {
      const running = await this.cloud.data<{ sessions: Array<{ sessionId: string; provider?: string; background?: boolean }> }>('GET', '/api/providers/sessions/running');
      this.tasks.reconcile(new Set(running.sessions.map(x=>x.sessionId)));
      this.backgroundSessions = new Set(running.sessions.filter((s) => s.background === true).map((s) => s.sessionId));
      const owners = new Map<string, { keyId: string; provider: Pool }>();
      for (const s of running.sessions) {
        if (s.background !== true) continue;
        const path = await this.ownership.sessionPath(s.sessionId);
        const owner = path ? this.state.ownerOfProject(path) : undefined;
        if (owner) owners.set(s.sessionId, { keyId: owner.id, provider: poolOf(s.provider) });
      }
      this.backgroundOwners = owners;
      // 只剩后台任务的会话不占并发名额（Claude 并没有在生成）
      const live = running.sessions.filter((s) => s.background !== true);
      const ids = new Set(live.map((s) => s.sessionId));
      // Antigravity 对话不在 CloudCLI 的运行列表里：以网关自己的为准
      for (const r of this.agy.running()) {
        ids.add(r.sessionId);
        this.admission.markRunning(r.sessionId, r.keyId, 'agy');
      }
      for (const r of this.native.running()) {
        ids.add(r.sessionId);
        this.admission.markRunning(r.sessionId, r.keyId, 'codex');
      }
      for (const s of live) {
        const path = await this.ownership.sessionPath(s.sessionId);
        const owner = path ? this.state.ownerOfProject(path) : undefined;
        if (owner) this.admission.markRunning(s.sessionId, owner.id, poolOf(s.provider));
      }
      this.admission.reconcile(ids);
      this.hub.pruneContexts();
      // 有未送达插话、但已彻底空闲的会话（例如后台任务被停掉、Claude 没有再开一轮）：改作下一条消息发出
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

  /** 新计划保留原 Key 和项目身份，旧 CloudCLI 任务按实时会话归属过滤。 */
  private async scheduled(key: KeyRecord, sessionId?: string) {
    const url = '/api/scheduled-messages' + (sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '');
    const legacy = await this.cloud.data<ScheduledMessage[]>('GET', url);
    const owned = new Map((await this.ownership.ownedProjects(key)).map((p) => [p.path, p.projectId]));
    const mine: ScheduledMessage[] = [];
    for (const item of legacy) {
      if (sessionId && item.sessionId !== sessionId) continue;
      const path = await this.ownership.sessionPath(item.sessionId);
      if (path && owned.has(path)) mine.push({ ...item, projectId: owned.get(path) });
    }
    for (const plan of this.schedules.list(key.id, sessionId)) {
      if (key.createdAt === plan.keyCreatedAt && owned.get(plan.projectPath) === plan.projectId) mine.push(plan);
    }
    return mine.sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor)).map(stripScheduled);
  }

  async route(req: IncomingMessage, res: ServerResponse, workerKey?: KeyRecord): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://gateway');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (!path.startsWith('/v1/')) {
      this.web(req, res, path, method);
      return;
    }

    if (this.execution ? !workerKey : !hasBearer(req)) return notFound(res);
    const key = this.execution ? workerKey : this.authenticate(req);
    if (!key) return fail(res, 401, 'KEY_INVALID', 'Key 无效或已撤销');
    this.state.touch(key.id);
    if (method === 'GET' || key.userId) {
      const pending = this.reads.get(key.id) ?? new Set<ServerResponse>();
      this.reads.set(key.id, pending);
      pending.add(res);
      res.once('close', () => {
        pending.delete(res);
        if (!pending.size && this.reads.get(key.id) === pending) this.reads.delete(key.id);
      });
    }
    if (this.config.rollback?.artifactTransfer === false && path.includes('/artifacts/')) {
      return fail(res, 403, 'ARTIFACT_DISABLED', '管理员已暂停成果传输');
    }
    const user = this.pool?.userFor(key);
    if (user && !(method === 'GET' && path === '/v1/me')) {
      return this.pool!.http(key, user, req, res);
    }
    const own = this.ownership;
    const nativeOnly = () => !!policyOf(key).nativeOnly;
    let m: RegExpMatchArray | null;

    if (method === 'GET' && path === '/v1/me') {
      const view = user ? await this.pool!.effective(key, user) : key;
      const snap = this.admission.snapshot();
      const test = this.config.liveTest;
      const liveTest = test && test.authId === authId(key) && !policyOf(view).host
        ? { instanceId: test.instanceId, projectId: test.projectId } : undefined;
      return json(res, 200, { keyId: authId(key), note: key.note, providers: providersOf(view), policy: policyOf(view),
        liveTest, artifacts: this.config.rollback?.artifactTransfer !== false, contextRevision: this.state.contextRevision, limits: snap.limits, server: { active: snap.active, queued: snap.queued }, byProvider: snap.byProvider, mine: snap.perKey[key.id] ?? { active: 0, queued: 0 } });
    }
    if (method === 'GET' && path === '/v1/context') {
      const engine = url.searchParams.get('engine');
      if (engine !== 'native' && engine !== 'codex' && engine !== 'claude' && engine !== 'agy') {
        throw new UpstreamError(400, '未知对话引擎', 'INVALID_ENGINE');
      }
      const check = () => {
        const current = this.state.byDigest(key.digest);
        if (current !== key || (engine === 'native' ? !policyOf(current).native : !!policyOf(current).nativeOnly) ||
            providerDenied(current, engine === 'native' ? 'codex' : engine)) throw new NotFound('模型上下文');
      };
      check();
      const model = modelName(engine, url.searchParams.get('model') ?? undefined);
      const hasCatalog = engine === 'native' || (engine === 'codex' && this.state.cloudContext.codexContext);
      if (model && hasCatalog) await this.loadNativeModels(key);
      check();
      const known = hasCatalog && model ? this.catalog(key).limits.get(model.toLowerCase()) : undefined;
      return json(res, 200, effectiveFor(this.state, key.id, engine, model, known));
    }
    const mobile = ['mobile', 'vscode'].includes(String(req.headers['x-smartrouter-client'] ?? ''));
    const checkDesktop = () => {
      if (mobile || !policyOf(key).host) throw new UpstreamError(403, '请在已授权本机回连的电脑上修改目录', 'HOST_DISABLED');
    };
    const withFolder = <P extends { path: string }>(p: P) => ({
      ...p, projectPrompt: key.projectPrompts?.[p.path] ?? null,
      localFolder: policyOf(key).host ? this.state.folderOf(key.id, p.path) ?? null : null,
      folderRevision: this.state.folderRevision(key.id, p.path),
    });
    // 项目里的 Antigravity 对话（网关自己记录）与 CloudCLI 的对话合在一起，按最近活动排序
    const localSessions = (path: string) => [...(nativeOnly() ? [] : this.agy.list(path)), ...this.native.list(path, key.id)];
    const withLocal = async (p: CloudProject): Promise<CloudProject> => {
      const extra = localSessions(p.path);
      if (nativeOnly()) return {
        projectId: p.projectId, displayName: p.displayName, path: p.path, isStarred: p.isStarred,
        sessions: extra.slice(0, 20), sessionMeta: { total: extra.length, hasMore: extra.length > 20 },
      };
      return this.sessionLists.preview(p, extra);
    };
    if (['GET', 'PUT', 'POST'].includes(method) && (m = path.match(/^\/v1\/skills(?:\/([a-f0-9]{64}))?$/))) {
      const policy = policyOf(key);
      if (!(policy.projectSkills || policy.personalSkills || policy.publicSkills) || policy.restrictReads || providerDenied(key, 'codex')) {
        throw new UpstreamError(403, '请联系管理员开启相应的 Codex 技能权限', 'SKILLS_DISABLED');
      }
      const body = method === 'GET' ? {} : await readBody(req, 512 * 1024);
      const project = await own.project(key, url.searchParams.get('projectId') ?? '');
      await managedRoot(this.config.workRoot, key.id, project.path);
      const result = await this.skills.request(key, project, m[1], method as 'GET' | 'PUT' | 'POST', body);
      return json(res, 200, result);
    }
    if (method === 'GET' && path === '/v1/projects') {
      const projects = [];
      const owned = await own.ownedProjects(key);
      if (!nativeOnly()) await this.sessionLists.prepare(owned);
      for (const project of owned) projects.push(withFolder(await withLocal(project)));
      const current = this.state.byDigest(key.digest);
      if (current !== key) throw new NotFound('项目');
      const pinRevision = current.pinRevision ?? 0;
      const pins = new Map(current.pinnedProjects?.map((path, index) => [path,index]));
      // 等待各项目的分页期间也可能有写入。在返回前一次性读取最新顺序。
      const order = new Map(this.state.normalOrder(current).reverse().map((path,index) => [path,index]));
      const visible = projects.filter(p => order.has(p.path)).map(p => ({
        ...p, sortable: true, pinned: pins.has(p.path), pinRevision, projectOrder: order.get(p.path)!,
      }));
      const rank = (path: string) => pins.get(path) ?? pins.size;
      visible.sort((a, b) => rank(a.path) - rank(b.path) || b.projectOrder - a.projectOrder);
      return json(res, 200, { projects: visible, pinRevision });
    }
    if (method === 'PUT' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/(pin|order)$/))) {
      const { pinned, anchorId, after, revision } = await readBody(req);
      const move = m[2] === 'order';
      if (!move && typeof pinned !== 'boolean') throw new UpstreamError(400, '置顶状态无效', 'INVALID_PIN');
      const owned = await own.ownedProjects(key);
      const project = owned.find(p => p.projectId === m![1]);
      if (!project || this.state.byDigest(key.digest) !== key || !key.projects.includes(project.path)) throw new NotFound('项目');
      let changed: boolean;
      if (move) {
        const anchor = owned.find(p => p.projectId === anchorId);
        if (!anchor || !key.projects.includes(anchor.path)) throw new NotFound('项目');
        if (typeof after !== 'boolean' || !Number.isSafeInteger(revision)) return fail(res,400,'INVALID_ORDER','排序参数无效');
        if (revision !== (key.pinRevision ?? 0)) return fail(res,409,'STALE_ORDER','项目顺序已变化，请重新拖动');
        changed = this.state.moveProject(key, project.path, anchor.path, after);
        if (!changed) return fail(res,400,'INVALID_ORDER','只能在同一分组内移动');
      } else changed = this.state.setPinned(key, project.path, pinned === true);
      const ids = new Map(owned.map(p => [p.path, p.projectId]));
      const orderedProjectIds = this.state.normalOrder(key).flatMap(p => ids.get(p) ?? []);
      const pins = { ...(key.manualOrder ? { orderedProjectIds } : {}), pinRevision: key.pinRevision ?? 0, pinnedProjectIds: (key.pinnedProjects ?? []).flatMap(p => ids.get(p) ?? []) };
      if (changed) this.hub.notifyAll(key.id, { kind: 'cf_projects_changed', ...pins });
      return json(res, 200, pins);
    }
    if (method === 'POST' && (m = path.match(/^\/v1\/projects\/([\w-]{1,2048})\/artifacts\/resolve$/))) {
      res.setHeader('cache-control', 'private, no-store');
      return json(res, 200, await this.artifacts.resolve(key, m[1]!, await readBody(req, 32 * 1024)));
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/projects\/([\w-]{1,2048})\/artifacts\/([a-f0-9]{32})\/(download|preview)$/))) {
      if (req.headers.range !== undefined) throw new UpstreamError(416, '暂不支持分段传输，请重新下载', 'ARTIFACT_RANGE');
      return this.artifacts.send(key, m[1]!, m[2]!, m[3] === 'preview' ? 'preview' : 'download',
        req.headers['x-sr-artifact-project'], res);
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/files$/))) {
      if (!policyOf(key).files) throw new UpstreamError(403, '管理员尚未开启 VPS 文件浏览', 'FILES_DISABLED');
      if (this.readingFiles.size >= 8) throw new UpstreamError(429, '请稍后再试', 'FILES_BUSY');
      const token = Symbol();
      this.readingFiles.add(token);
      try {
        const project = await own.project(key, m[1]!);
        const result = await inspectFile(this.config.workRoot, key.id, project.path, url.searchParams.get('path') ?? '');
        const current = this.state.byDigest(key.digest);
        if (!current?.projects.includes(project.path) || !policyOf(current).files) throw new NotFound('项目文件');
        return json(res, 200, result);
      } finally { this.readingFiles.delete(token); }
    }
    if (method === 'GET' && path === '/v1/search') {
      // 按内容搜索对话：交给 CloudCLI 自带的全文搜索，只返回这把 Key 自己的项目
      const q = String(url.searchParams.get('q') ?? '').trim();
      if (q.length < 2 || q.length > 200) return json(res, 200, { results: [] });
      const owned = new Map((await own.ownedProjects(key)).map((p) => [resolvePath(p.path), p.projectId]));
      const found = nativeOnly() ? [] : await this.cloud.searchSessions(q, 100);
      const results = found.flatMap((r) => {
        const projectId = r.projectName ? owned.get(resolvePath(r.projectName)) : undefined;
        if (!projectId) return [];
        const sessions = (r.sessions ?? []).filter((x) => typeof x.sessionId === 'string' && !this.native.isThread(x.sessionId))
          .map((x) => ({ sessionId: x.sessionId as string, snippet: firstSnippet(x) }));
        return sessions.length ? [{ projectId, sessions }] : [];
      });
      // Antigravity 对话的记录在网关这里，单独搜
      const paths = new Set(owned.keys());
      for (const hit of [...(nativeOnly() ? [] : await this.agy.search(paths, q)), ...await this.native.search(key.id, paths, q)]) {
        const projectId = owned.get(resolvePath(hit.projectPath));
        if (!projectId) continue;
        let entry = results.find((r) => r.projectId === projectId);
        if (!entry) results.push((entry = { projectId, sessions: [] }));
        entry.sessions.push({ sessionId: hit.sessionId, snippet: hit.snippet.slice(0, 160) });
      }
      return json(res, 200, { results });
    }
    if (method === 'POST' && path === '/v1/projects') {
      const body = await readBody(req);
      if (body.folder !== undefined) checkDesktop();
      const folder = body.folder === undefined ? undefined : validFolderOr400(body.folder);
      const project = await own.createProject(key, body.name);
      if (folder) {
        this.folders.check(key, project.path, 0);
        this.state.setFolder(key.id, project.path, folder, 0);
      }
      this.listChanged(key.id);
      return json(res, 201, { project: withFolder(nativeOnly() ? await withLocal(project) : project) });
    }
    if ((method === 'PUT' || method === 'DELETE') && (m = path.match(/^\/v1\/projects\/([\w-]+)$/))) {
      const project = await own.project(key, m[1]!);
      if (method === 'PUT') {
        const name = String((await readBody(req)).displayName ?? '').trim();
        if (!name || name.length > 64 || /[\r\n]/.test(name)) throw new UpstreamError(400, '项目名须为 1–64 个字符', 'INVALID_NAME');
        await own.project(key, project.projectId);
        await this.cloud.request('PUT', `/api/projects/${project.projectId}/rename`, { displayName: name });
      } else {
        // 归档（CloudCLI 的删除）：从列表隐藏，不删除磁盘上的文件与对话记录
        await this.cloud.request('DELETE', `/api/projects/${project.projectId}`);
        if (this.state.byDigest(key.digest) === key && key.projects.includes(project.path)) this.state.setPinned(key, project.path, false);
      }
      this.listChanged(key.id, method === 'DELETE' ? { removedProject: project.projectId } : {});
      return json(res, 200, { ok: true });
    }
    if (nativeOnly() && (path === '/v1/quota' || path === '/v1/quota/refresh')) return json(res, 200, NO_QUOTA);
    if (method === 'GET' && path === '/v1/quota') {
      // 只读缓存（旧客户端自动带的 refresh=1 也不触发查询）：查询只在有人手动点"查询额度"时进行
      return json(res, 200, this.quota.peek() ?? NO_QUOTA);
    }
    if (method === 'POST' && path === '/v1/quota/refresh') {
      // 客户端手动点"查询额度"（0.21.0 起）：查一次，结果推给所有在线客户端；管理端读网关状态时也会拿到这个新数值。
      // 20 秒内重复点直接返回刚查到的结果，同时点的合并成一次查询
      return json(res, 200, await this.quota.refresh());
    }
    if (method === 'POST' && path === '/v1/assets') {
      if (policyOf(key).restrictReads) throw new UpstreamError(403, '此 Key 已限制项目外读取，请直接发送文本或选区。', 'ASSETS_DISABLED');
      // 原始字节上传：文件名与类型放在查询参数里，单个文件最多 10 MB（与 CloudCLI 一致）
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
      if (!this.state.byDigest(key.digest)) throw new NotFound('附件');
      if (policyOf(key).restrictReads) throw new UpstreamError(403, '此 Key 已限制项目外读取，请直接发送文本或选区。', 'ASSETS_DISABLED');
      const data = Buffer.concat(chunks);
      const [record] = await this.cloud.upload(isImage ? 'images' : 'files', name, type, data);
      if (!record) throw new UpstreamError(502, '上传没有返回结果', 'UPLOAD_FAILED');
      // 原文件原样交给 Claude（CloudCLI 只告诉它文件路径），由它自己读取或写脚本处理
      this.uploads.set(record.path, { keyId: key.id, at: Date.now(), name, ...(isImage ? { digest: imageDigest(data.toString('base64')) } : {}) });
      return json(res, 201, { ...record, kind: isImage ? 'image' : 'file' });
    }
    if (method === 'GET' && path === '/v1/assets/image') {
      // 聊天记录里图片的缩略图：只给这把 Key 自己上传、还没到期清理的图片；不在了一律 404，客户端改显示文件图标
      const file = url.searchParams.get('path') ?? '';
      if (file.startsWith(HISTORY_IMAGE_PREFIX)) {
        // 对话记录里存出来的图片（见 slimHistory）
        const img = this.historyImages.read(key.id, file);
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
      // 顶层是 Claude（旧客户端只认这部分），Codex 单独放在 codex 里（0.24.0 起），Antigravity 放在 agy 里（0.35.0 起）
      return json(res, 200, { ...summarize(this.keyUsage(record), opts), codex: summarize(this.keyUsage(record, 'codex'), opts), agy: summarize(this.keyUsage(record, 'agy'), opts) });
    }
    if (method === 'PUT' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/prompt$/))) {
      const project = await own.project(key, m[1]!);
      const body = await readBody(req);
      const current = this.state.byDigest(key.digest);
      if (!current?.projects.includes(project.path)) throw new NotFound('项目');
      try { this.state.setPrompt(current.id, project.path, body.before, body.after); }
      catch (err) { throw new UpstreamError(400, (err as Error).message, 'INVALID_PROMPT'); }
      this.hub.notifyAll(current.id, { kind: 'cf_projects_changed' });
      return json(res, 200, { saved: true });
    }
    if ((method === 'PUT' || method === 'DELETE') && (m = path.match(/^\/v1\/projects\/([\w-]+)\/folder$/))) {
      const body = await readBody(req);
      const project = await own.project(key, m[1]!);
      checkDesktop();
      const folder = method === 'PUT' ? validFolderOr400(body.folder) : null;
      const blockers = await this.folders.change(key, project, folder, body.expectedRevision);
      if (blockers.length) return json(res, 409, { error: folderBusy(blockers) });
      const result = withFolder(await withLocal(project));
      this.listChanged(key.id, { folderProject: project.projectId, folderRevision: result.folderRevision });
      return json(res, 200, { project: result });
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/sessions$/))) {
      const project = await own.project(key, m[1]!);
      const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 20)));
      const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0));
      if (!Number.isSafeInteger(offset + limit)) return fail(res, 400, 'INVALID_OFFSET', '会话偏移量无效');
      const extra = localSessions(project.path);
      if (nativeOnly()) return json(res, 200, {
        sessions: extra.slice(offset, offset + limit), total: extra.length, hasMore: offset + limit < extra.length,
      });
      const page = await this.sessionLists.page(project, extra, offset, limit);
      if (this.state.byDigest(key.digest) !== key || !key.projects.includes(project.path)) throw new NotFound('项目');
      return json(res, 200, page);
    }
    if (method === 'POST' && (path === '/v1/sessions' || path === '/v1/codex/sessions')) {
      const body = await readBody(req);
      if (path === '/v1/codex/sessions') { body.provider = 'codex'; body.engine = 'native'; }
      const project = await own.project(key, String(body.projectId ?? ''));
      // 对话属于哪一家在新建时定下，之后不能改（0.24.0 起可选 codex，0.35.0 起可选 agy，默认 claude）
      if (body.provider !== undefined && body.provider !== 'claude' && body.provider !== 'codex' && body.provider !== 'agy') throw new UpstreamError(400, '不支持的类型', 'INVALID_PROVIDER');
      // 管理端给这把 Key 设定的可用类型（0.31.0 起）
      const denied = providerDenied(key, body.provider === 'codex' ? 'codex' : body.provider === 'agy' ? 'agy' : 'claude');
      if (denied) throw new UpstreamError(403, denied, 'PROVIDER_DENIED');
      if (nativeOnly() && body.engine !== 'native') throw new UpstreamError(403, '这把 Key 仅开放原生 Codex', 'NATIVE_ONLY');
      if (body.engine !== undefined) {
        if (body.provider !== 'codex' || body.engine !== 'native') throw new UpstreamError(400, '不支持的对话引擎', 'INVALID_ENGINE');
        if (!policyOf(key).native || !this.native.available()) throw new UpstreamError(403, '尚未启用原生 Codex', 'NATIVE_DISABLED');
        await managedRoot(this.config.workRoot, key.id, project.path);
        if (!this.state.byDigest(key.digest)?.projects.includes(project.path) || !policyOf(key).native || providerDenied(key, 'codex')) throw new NotFound('项目');
        const s = this.native.create(key.id, project.path);
        this.listChanged(key.id);
        return json(res, 201, this.native.details(s));
      }
      if (body.provider === 'agy') {
        // Antigravity 对话不经 CloudCLI：网关自己记录，第一次发消息时才在 agy 里建对话
        if (!this.agy.status().installed) throw new UpstreamError(409, '服务器上没有安装 Antigravity', 'PROVIDER_UNAVAILABLE');
        const s = this.agy.create(project.path);
        this.listChanged(key.id);
        return json(res, 201, { sessionId: s.id, provider: 'agy', projectPath: project.path });
      }
      const title = typeof body.initialMessage === 'string' ? shortTitle(body.initialMessage) : undefined;
      const created = await this.cloud.data<{ sessionId: string }>('POST', '/api/providers/sessions', {
        provider: body.provider === 'codex' ? 'codex' : 'claude',
        projectPath: project.path,
        initialMessage: title ?? NEW_CHAT,
      });
      if (!title) this.state.pendingTitle(key, created.sessionId, project.path);
      own.rememberSession(created.sessionId, project.path, body.provider === 'codex' ? 'codex' : 'claude');
      this.listChanged(key.id);
      return json(res, 201, created);
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/tasks$/))) {
      const id = m[1]!;
      await own.assertSession(key,id);
      if (method === 'GET') return json(res,200,{tasks:this.tasks.view(key,id)});
      if (method === 'POST') return json(res,200,await this.tasks.report(key,id,await readBody(req,2048)));
    }
    if (method === 'GET' && path === '/v1/running') {
      // 这把 Key 正在运行的对话，以及这一轮结束后仍在运行的后台任务（后台命令、子代理、工作流）
      const data = nativeOnly() ? null : await this.cloud.data<{ sessions?: Array<{ sessionId: string; background?: boolean; tasks?: Array<Record<string, unknown>> }> }>('GET', '/api/providers/sessions/running');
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
      for (const r of [...this.agy.running(), ...this.native.running()]) {
        if (await own.ownsSession(key, r.sessionId)) out.push({ sessionId: r.sessionId, projectId: await projectOf(r.sessionId), background: false, tasks: [] });
      }
      // 排队中的对话单独列（0.43.0 起）：旧客户端不认识，不会把它当成正在运行
      const queued: Array<{ sessionId: string; projectId?: string }> = [];
      for (const sessionId of this.admission.queuedSessions(key.id)) queued.push({ sessionId, projectId: await projectOf(sessionId) });
      return json(res, 200, { running: out, queued });
    }
    if (method === 'GET' && path === '/v1/scheduled') {
      return json(res, 200, { scheduled: nativeOnly() ? [] : await this.scheduled(key) });
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/scheduled(?:\/([\w-]+))?$/))) {
      const sessionId = m[1]!;
      const scheduleId = m[2];
      if (method === 'DELETE' && scheduleId && await this.schedules.cancel(key, sessionId, scheduleId)) {
        return json(res, 200, { cancelled: true });
      }
      await own.assertSession(key, sessionId);
      if (this.native.has(sessionId)) {
        if (method === 'GET') return json(res, 200, { scheduled: [] });
        throw new UpstreamError(400, '原生 Codex 暂不支持定时消息', 'UNSUPPORTED');
      }
      if (method === 'GET' && !scheduleId) return json(res, 200, { scheduled: await this.scheduled(key, sessionId) });
      if (method === 'POST' && !scheduleId) {
        const body = await readBody(req, 512 * 1024);
        const text = typeof body.content === 'string' ? body.content.trim() : '';
        if (!text || text.length > 100_000) throw new UpstreamError(400, '定时消息内容为空或过长', 'INVALID_CONTENT');
        const when = new Date(String(body.scheduledFor ?? ''));
        if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() - 60_000) throw new UpstreamError(400, '发送时间无效或已经过去', 'INVALID_SCHEDULE_TIME');
        const provider = poolOf(await own.sessionProvider(sessionId));
        if (provider === 'agy' || this.agy.has(sessionId)) throw new UpstreamError(400, 'Antigravity 对话暂不支持定时消息', 'UNSUPPORTED');
        const projectPath = await own.sessionPath(sessionId);
        if (!projectPath) throw new NotFound('会话');
        const project = (await own.ownedProjects(key)).find((p) => p.path === projectPath);
        const limit = await this.cloudModelLimit(key, provider, body.options);
        const current = this.state.byDigest(key.digest);
        if (!project || current !== key || !current.projects.includes(projectPath) || nativeOnly()) throw new NotFound('会话');
        const denied = providerDenied(current, provider);
        if (denied) throw new UpstreamError(403, denied, 'PROVIDER_DENIED');
        if (this.folders.isChanging(projectPath)) throw new UpstreamError(409, '正在修改本机绑定，请刷新项目后重试', 'FOLDER_BUSY');
        const folderRevision = this.state.folderRevision(key.id, projectPath);
        const expected = (body.options as { folderRevision?: unknown } | null)?.folderRevision;
        if (expected !== undefined && expected !== folderRevision) throw folderConflict();
        if (!this.state.folderOf(key.id, projectPath) && !mobile && policyOf(current).host) {
          throw new UpstreamError(409, '请先为这个项目选择本机文件夹', 'FOLDER_REQUIRED');
        }
        const created = this.schedules.create(current, {
          projectPath, projectId: project.projectId, sessionId, provider, folderRevision,
          mobile, content: text, scheduledFor: when.toISOString(),
        }, body.options, limit);
        return json(res, 201, { scheduled: stripScheduled(created) });
      }
      if (method === 'DELETE' && scheduleId) {
        // 旧 CloudCLI 任务先核对归属，不能借用当前会话取消其他会话的任务。
        const list = await this.scheduled(key, sessionId);
        if (!list.some((x) => x.id === scheduleId && x.sessionId === sessionId)) throw new NotFound('定时消息');
        await own.assertSession(key, sessionId);
        await this.cloud.data('DELETE', '/api/scheduled-messages/' + encodeURIComponent(scheduleId));
        this.hub.notifyAll(key.id, { kind: 'scheduled_messages_changed', sessionId });
        return json(res, 200, { cancelled: true });
      }
    }
    if (method === 'POST' && (m = path.match(/^\/v1\/sessions\/([\w-]+)\/codex\/goal\/control$/))) {
      const body = await readBody(req, 1024);
      const { action, revision } = body;
      if (Object.keys(body).length !== 2 || (action !== 'pause' && action !== 'resume' && action !== 'clear') ||
          typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)) {
        return fail(res, 400, 'INVALID_GOAL_CONTROL', '目标操作或版本无效');
      }
      const result = await this.codexSessions.run(key, m[1]!, { action, revision });
      this.hub.notifyAll(key.id, { kind: 'cf_goal_changed', sessionId: m[1]! });
      return json(res, 200, result);
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/codex\/(goal|fork)$/))) {
      const goal = m[2] === 'goal';
      if (method !== (goal ? 'GET' : 'POST')) return fail(res, 405, 'METHOD_NOT_ALLOWED', '不支持的会话操作');
      if (!goal && Object.keys(await readBody(req, 1024)).length) return fail(res, 400, 'UNEXPECTED_OPTIONS', '分叉不接受额外参数');
      return json(res, goal ? 200 : 201, await this.codexSessions.run(key, m[1]!, goal ? 'goal' : 'fork'));
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/interjections$/)) && method === 'GET') {
      await own.assertSession(key, m[1]!);
      return json(res, 200, { interjections: this.interjections.delivered(m[1]!) });
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)(\/messages|\/token-usage)?$/))) {
      const sessionId = m[1]!;
      await own.assertSession(key, sessionId);
      const sub = m[2];
      const native = this.native.get(sessionId);
      if (method === 'GET' && sub === '/messages' && (url.searchParams.get('view') === 'turns' || url.searchParams.has('process'))) {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1e9) return fail(res,400,'INVALID_OFFSET','历史偏移量无效');
        const scope = JSON.stringify([key.id,sessionId]);
        const process = url.searchParams.get('process');
        const read = async (limit: number, skip: number) => {
          await own.assertSession(key,sessionId);
          if (native) return this.native.history(native,limit,skip);
          if (this.agy.has(sessionId)) return this.agy.history(sessionId,limit,skip);
          const result = await this.cloudPage(sessionId,limit,skip,() => this.cloud.data<HistoryPage>('GET',
            '/api/providers/sessions/'+sessionId+'/messages?limit='+limit+'&offset='+skip));
          if (!result) throw new NotFound('历史');
          return result;
        };
        const data = process != null ? await this.turns.detail(scope,read,process,offset) :
          await this.turns.page(scope,read,offset,this.admission.isActive(sessionId) || this.native.isRunning(sessionId) || this.agy.isRunning(sessionId));
        const image: ImageRef = (type, base64) => {
          const digest = imageDigest(base64);
          const upload = this.uploads.findImage(digest, key.id);
          if (upload) return upload;
          const path = this.historyImages.stash(key.id, type, base64, digest);
          return path ? { path } : undefined;
        };
        const page = slimHistory(data,native || this.agy.has(sessionId) ? undefined : image);
        const result = native || this.agy.has(sessionId) || process ? page : await this.codexContext(sessionId,capContextWindow(page,this.compactWindow()));
        await own.assertSession(key,sessionId);
        return json(res,200,result);
      }
      if (native) {
        if (method === 'GET' && sub === '/messages') {
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          const page = await this.native.history(native, limit, offset);
          await own.assertSession(key, sessionId);
          return json(res, 200, slimHistory(page));
        }
        if (method === 'GET' && sub === '/token-usage') return json(res, 200, native.context ?? {});
        if (method === 'GET' && !sub) return json(res, 200, this.native.details(native));
        if (method === 'PUT' && !sub) {
          const summary = String((await readBody(req)).summary ?? '').trim().slice(0, 200);
          await own.assertSession(key, sessionId);
          native.title = summary;
          this.native.save(native);
          this.listChanged(key.id, native.archived ? { removedSession: sessionId } : {});
          return json(res, 200, { sessionId, summary });
        }
        if (method === 'DELETE' && !sub) {
          if (this.busy(sessionId) || this.admission.isQueued(sessionId) || this.codexSessions.isForking(sessionId) || this.codexSessions.isChanging(sessionId)) throw new UpstreamError(409, '请先结束当前任务', 'SESSION_BUSY');
          native.archived = true;
          this.native.save(native);
          this.listChanged(key.id, native.archived ? { removedSession: sessionId } : {});
          return json(res, 200, { sessionId, archived: true });
        }
        throw new NotFound('接口');
      }
      if (this.agy.has(sessionId)) {
        // Antigravity 对话：记录在网关这里
        if (method === 'GET' && sub === '/messages') {
          const limit = url.searchParams.get('limit');
          const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
          return json(res, 200, slimHistory(await this.agy.history(sessionId, limit ? Math.min(500, Number(limit) || 50) : undefined, offset)));
        }
        if (method === 'GET' && sub === '/token-usage') return json(res, 200, this.agy.get(sessionId)?.context ?? {});
        if (method === 'GET' && !sub) return json(res, 200, this.agy.details(sessionId));
        if (method === 'PUT' && !sub) {
          const summary = String((await readBody(req)).summary ?? '').trim().slice(0, 200);
          this.agy.rename(sessionId, summary);
          this.listChanged(key.id);
          return json(res, 200, { sessionId, summary });
        }
        if (method === 'DELETE' && !sub) {
          this.agy.archive(sessionId);
          this.listChanged(key.id, { removedSession: sessionId });
          return json(res, 200, { sessionId, archived: true });
        }
      }
      if (method === 'GET' && sub === '/messages') {
        const limit = url.searchParams.get('limit');
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
        const qs = `${limit ? `limit=${Math.min(500, Number(limit) || 50)}&` : ''}offset=${offset}`;
        // 图片：这把 Key 自己上传、还没清理的给原路径（刚发的图客户端已有预览，不必再下载）；否则存一份给路径
        const image: ImageRef = (type, base64) => {
          const digest = imageDigest(base64);
          const upload = this.uploads.findImage(digest, key.id);
          if (upload) return upload;
          const path = this.historyImages.stash(key.id, type, base64, digest);
          return path ? { path } : undefined;
        };
        const loaded = await this.cloudPage(sessionId, limit ? Math.min(500, Number(limit) || 50) : 500, offset,
          () => this.cloud.data<HistoryPage>('GET', `/api/providers/sessions/${sessionId}/messages?${qs}`));
        const page = capContextWindow(slimHistory(loaded, image), this.compactWindow());
        const result = await this.codexContext(sessionId, page);
        await own.assertSession(key, sessionId);
        return json(res, 200, result);
      }
      if (method === 'GET' && (sub === '/token-usage' || !sub)) {
        const result = sub ? (await this.cloudPage(sessionId, 1, 0))?.tokenUsage ??
          await this.cloud.data('GET', `/api/providers/sessions/${sessionId}/token-usage`)
          : await this.cloud.data('GET', `/api/providers/sessions/${sessionId}`);
        await own.assertSession(key, sessionId);
        return json(res, 200, result);
      }
      if (method === 'PUT' && !sub) {
        const body = await readBody(req);
        await own.assertSession(key, sessionId);
        const renamed = await this.titles.set(key, sessionId, String(body.summary ?? '').slice(0, 200));
        return json(res, 200, renamed);
      }
      // 只归档，不从磁盘删除对话记录。
      if (method === 'DELETE' && !sub) {
        const archived = await this.cloud.data('DELETE', `/api/providers/sessions/${sessionId}`);
        this.state.pendingTitle(key, sessionId);
        this.listChanged(key.id, { removedSession: sessionId });
        return json(res, 200, archived);
      }
    }
    if (method === 'GET' && path === '/v1/models') {
      if (nativeOnly() && url.searchParams.get('provider') !== 'codex') throw new NotFound('模型');
      if (this.execution && providerDenied(key, poolOf(url.searchParams.get('provider')))) throw new NotFound('模型');
      if (url.searchParams.get('provider') === 'agy') return json(res, 200, { provider: 'agy', models: { OPTIONS: await this.agy.models() } });
      const provider = url.searchParams.get('provider') === 'codex' ? 'codex' : 'claude';
      if (provider === 'codex' && url.searchParams.get('native') === '1') {
        if (!policyOf(key).native || providerDenied(key, provider)) throw new NotFound('模型');
        const list = await this.loadNativeModels(key);
        if (key.userId || list.length) return json(res, 200, { provider, models: { OPTIONS: list } });
      }
      if (key.userId && nativeOnly()) throw new NotFound('模型');
      return json(res, 200, await this.cloud.data('GET', `/api/providers/${provider}/models`));
    }
    if (method === 'GET' && path === '/v1/providers') {
      // 新建对话时可选的类型：先看管理端是否给这把 Key 开通；Claude 开通即可用，Codex 还要服务器上装好并已登录
      const claudeDenied = providerDenied(key, 'claude');
      const codexDenied = providerDenied(key, 'codex');
      if (key.userId && nativeOnly()) {
        const environment = this.environments.forKey(key)!;
        const bin = codexLauncher(this.config.codexBin);
        const ready = !codexDenied && !!bin && await withCodexAppServer(bin, environment.codexHome, true, async call => {
          const result = await call('account/read', { refreshToken: false }) as { account?: unknown; requiresOpenaiAuth?: boolean };
          return !!result.account || result.requiresOpenaiAuth === false;
        }, 8000, true, environment.env).catch(() => false);
        return json(res, 200, { providers: [{ id: 'codex', label: 'Codex', ready,
          reason: codexDenied ?? (!ready ? '请管理员检查此用户的 Codex 安装和独立登录' : undefined) }] });
      }
      const status = (provider: 'claude' | 'codex') => this.cloud.data<{ installed?: boolean; authenticated?: boolean }>(
        'GET', '/api/providers/' + provider + '/auth/status').catch(() => null);
      const [codex, claude] = await Promise.all([
        codexDenied ? null : status('codex'),
        claudeDenied || !this.execution ? null : status('claude'),
      ]);
      const claudeReady = !claudeDenied && (!this.execution || !!(claude?.installed && claude.authenticated));
      // Antigravity（0.35.0 起）：只告诉认识它的客户端（带 agy=1），旧客户端不认识这个类型，会把它当成 Claude 新建
      const agyDenied = providerDenied(key, 'agy');
      const agy = this.agy.status();
      const agyEntry = {
        id: 'agy',
        label: 'Antigravity',
        ready: !agyDenied && agy.installed && agy.authenticated,
        reason: agyDenied ?? (!agy.installed ? '服务器上没有安装 Antigravity' : !agy.authenticated ? '服务器上的 Antigravity 还没登录' : undefined),
      };
      return json(res, 200, {
        providers: [
          { id: 'claude', label: 'Claude Code', ready: claudeReady, reason: claudeDenied ?? (claudeReady ? undefined : '请管理员检查此用户的 Claude 安装和独立登录') },
          {
            id: 'codex',
            label: 'Codex',
            ready: !codexDenied && Boolean(codex?.installed && codex.authenticated),
            reason: codexDenied ?? (!codex?.installed ? '服务器上没有安装 Codex' : !codex.authenticated ? '服务器上的 Codex 还没登录' : undefined),
          },
          ...(url.searchParams.get('agy') === '1' ? [agyEntry] : []),
        ],
      });
    }
    return fail(res, 404, 'NOT_FOUND', '接口不存在');
  }

  /** 先持久化新身份，再停止旧票据及旧环境的所有操作，重启用户也不重投旧任务。 */
  private retireAccess(key: KeyRecord) {
    this.invalidateReads(key.id);
    this.artifacts.invalidate(key.id);
    if (key.userId) this.userModels.delete(key.userId);
    if (this.pool?.userFor(key)) return;
    this.native.enforce(key.id);
    this.hub.policyChanged({ ...key, revokedAt: Date.now() }, true, true);
    this.schedules.suspend(key.id);
  }

  /** 管理通道：仅本机 Unix 套接字（权限 0600），由管理端经 SSH 调用。 */
  manage(request: Record<string, unknown>): unknown {
    const value = this.manageRaw(request);
    if (/^(?:keys\.(?!list$)|users\.save$|limits\.set$|context\.update$|skills\.publish$)/.test(String(request.op))) {
      this.pool?.refresh();
    }
    // 管理通道不回传 Key 摘要
    const strip = (v: unknown): unknown => (v && typeof v === 'object' && 'digest' in v ? (({ digest, ...rest }) => ({ ...rest, ...(rest.userId && { authId: digest.slice(0, 16) }) }))(v as KeyRecord) : v);
    return Array.isArray(value) ? value.map(strip) : strip(value);
  }

  private manageRaw(request: Record<string, unknown>): unknown {
    const op = String(request.op ?? '');
    const id = String(request.id ?? '');
    switch (op) {
      case 'status':
        return { version: GATEWAY_VERSION, executionOnly: !!this.config.executionOnly, rollback: this.config.rollback, ...this.admission.snapshot(), perKey: this.perKeyRuntime(), quota: this.quota.peek() ?? null, keys: this.state.keys().length, listen: this.config.listen, tls: this.tlsStatus() };
      case 'gateway.info':
        // 管理端在本地生成 Key 秘密，凭证所需的地址由这里提供（证书由 Let's Encrypt 保证，Key 里不再携带）
        return { version: GATEWAY_VERSION, origin: this.config.publicOrigin ?? null, listen: this.config.listen, tls: this.tlsStatus() };
      case 'users.list': {
        const directory = this.state.directory;
        for (const user of directory.users) {
          if (user.account) user.execution = this.pool?.status(user);
          const migration = this.state.migrationStatus(user.id);
          if (migration) user.migration = migration;
        }
        return directory;
      }
      case 'users.save': {
        if (this.config.executionOnly && request.enabled && !request.account) throw Error('此网关仅允许使用独立 Linux 账户');
        const before = this.state.keys().filter(k => k.userId && k.userId === request.userId).map(k => this.state.byId(k.id));
        this.state.saveUser(request);
        for (const previous of before) if (this.state.byId(previous.id) !== previous) this.retireAccess(previous);
        return this.manage({ op: 'users.list' });
      }
      case 'skills.public':
        return this.environments.catalog.list();
      case 'skills.publish': {
        const updated = this.environments.catalog.publish(request);
        for (const k of this.state.keys()) {
          if (!k.revokedAt && !this.pool?.userFor(k) && policyOf(k).publicSkills) this.hub.policyChanged(k, true, true);
        }
        return updated;
      }
      case 'keys.bindUser': {
        const previous = this.state.byId(id);
        if (this.schedules.list(id).length) throw Error('请先核对该 Key 的定时任务并执行迁移预检');
        const key = this.state.bindUser(id, request.userId, request.revision);
        this.retireAccess(previous);
        return key;
      }
      case 'keys.rotate': {
        const previous = this.state.byId(id);
        const key = this.state.rotate(id, request.digest, request.revision);
        if (key.digest !== previous.digest) this.retireAccess(previous);
        return key;
      }
      case 'keys.approveSkills': {
        const key = this.state.approveSkills(id, request.path, request.revision);
        this.hub.policyChanged(key, true, true);
        return key;
      }
      case 'keys.list':
        return this.state.keys();
      case 'keys.issue':
        if (this.config.executionOnly && (typeof request.userId !== 'string' || !this.state.user(request.userId).account)) {
          throw Error('请先为用户登记独立 Linux 账户');
        }
        return this.state.issue(String(request.digest ?? ''), String(request.note ?? ''), request.userId);
      case 'keys.update': {
        const existing = this.state.byId(id);
        const mapped = this.pool?.userFor(existing);
        if (mapped) checkUserChange(existing, request, this.pool?.status(mapped));
        const before = policyOf(existing);
        const scope = accessIdentity(existing);
        const key = this.state.update(id, { note: typeof request.note === 'string' ? request.note : undefined, revoked: typeof request.revoked === 'boolean' ? request.revoked : undefined, providers: request.providers, policy: request.policy, guidanceTemplate: request.guidanceTemplate, guidanceSession: request.guidanceSession });
        if (scope === accessIdentity(key)) return key;
        if (mapped) {
          this.invalidateReads(id);
          return key;
        }
        this.native.enforce(id);
        if (key.revokedAt || request.policy !== undefined || request.providers !== undefined) {
          this.invalidateReads(id);
          const after = policyOf(key);
          const changeReads = !!before.restrictReads !== !!after.restrictReads;
          const changeSkills = !!before.personalSkills !== !!after.personalSkills || !!before.publicSkills !== !!after.publicSkills ||
            !!before.projectSkills !== !!after.projectSkills;
          this.hub.policyChanged(key, changeReads || changeSkills || before.host !== after.host || !!before.nativeOnly !== !!after.nativeOnly,
            changeReads || changeSkills || (!before.nativeOnly && !!after.nativeOnly));
        }
        return key;
      }
      case 'keys.resetUsage':
        return this.state.resetUsage(id);
      case 'keys.delete': {
        const previous = this.state.contextRevision;
        this.state.remove(id);
        if (this.state.contextRevision !== previous) this.hub.contextChanged();
        return { id };
      }
      case 'context.get':
        return this.state.contextPolicy;
      case 'context.update': {
        const policy = validateContextPolicy(request.policy);
        if (policy.enabled && this.modelLimits.size) {
          // 用目录公布的上限校验所有继承组合（含通配规则和 90% 压缩约束），不把目录快照写进配置。
          const check = structuredClone(policy);
          const native = check.server.filter((r) => r.engine === 'native');
          for (const [model, limit] of this.modelLimits) {
            const exact = native.find((r) => r.model.toLowerCase() === model);
            if (exact) exact.modelLimit = Math.min(exact.modelLimit ?? limit, limit);
            else if (!native.length || native.some((r) => r.model === '*')) {
              check.server.push({ engine: 'native', model, modelLimit: limit });
            }
          }
          validateContextPolicy(check);
        }
        const saved = this.state.setContextPolicy(policy);
        this.hub.contextChanged();
        return saved;
      }
      case 'keys.assignProject': {
        this.ownership.invalidate();
        const path = String(request.path ?? '');
        const target = this.state.byId(id);
        const mapped = this.pool?.userFor(target);
        const workRoot = mapped ? this.pool!.projectRoot(mapped) : this.config.workRoot;
        const prior = this.state.keys().find(k => k.id === basename(dirname(resolvePath(path))));
        if (!mapped && prior && this.pool?.userFor(prior)) throw Error('此项目已迁入独立用户服务，不能重新划给共享账号');
        if (!mapped && (this.config.executionOnly || /^\/srv\/smartrouter\/users(?:\/|$)/.test(resolvePath(path)))) {
          throw Error('独立执行服务的项目必须保留对应的 Linux 身份和托管目录');
        }
        if (target.userId && (resolvePath(path) !== path || !managedProjectPath(workRoot, id, path))) {
          throw Error('已绑定用户的项目必须在目标 Key 的托管目录，请先迁移并核对所有权');
        }
        const key = this.state.assignProject(id, path, true);
        this.hub.notifyAll(id, { kind: 'cf_projects_changed' });
        return key;
      }
      case 'keys.unassignProject': {
        this.ownership.invalidate();
        const key = this.state.unassignProject(id, String(request.path ?? ''));
        this.invalidateReads(id);
        this.native.enforce(id);
        this.hub.notifyAll(id, { kind: 'cf_projects_changed', removed: true });
        return key;
      }
      case 'usage.summary':
        return summary(this, request);
      case 'limits.set':
        return this.state.setLimits(request.limits as Record<string, number>);
      default:
        throw new Error('未知管理操作 ' + op);
    }
  }

  async manageAsync(request: Record<string, unknown>): Promise<unknown> {
    if (request.op === 'status' && this.pool) {
      const status = this.manage(request) as { perKey: Record<string, KeyRuntime> };
      await withBackground(this, status.perKey);
      return status;
    }
    if (request.op === 'usage.summary') return summary(this, request, await collectUsage(this, request));
    if (this.config.executionOnly) {
      if (request.op === 'cloudcli.projects') return executionProjects(this);
      if (request.op === 'quota' || request.op === 'quota.cleanupLegacy') {
        if (request.op === 'quota' && request.refresh !== true) return null;
        throw Error('仅控制模式已停用共享账户额度查询与清理，请查看用户用量');
      }
    }
    if (request.op === 'context.update' && !this.config.executionOnly) {
      const policy = validateContextPolicy(request.policy);
      if (policy.enabled && [...policy.server, ...Object.values(policy.keys).flat()].some((r) => r.engine === 'native')) {
        await this.loadNativeModels();
      }
    }
    // 额度：refresh=true 时查询一次（管理端"刷新 Claude 额度"），否则只返回缓存
    if (request.op === 'quota') return request.refresh === true ? await this.quota.refresh() : (this.quota.peek() ?? null);
    // 清理 1.6 以前定时查询额度留下的空项目（/tmp/safe-code-usage-*）
    if (request.op === 'quota.cleanupLegacy') return { removed: await this.removeProbeProjects((path) => path.startsWith('/tmp/safe-code-usage-')) };
    if (request.op === 'cloudcli.projects') {
      const all = await this.ownership.allProjects(0).catch(error => {
        if (this.pool && this.state.directory.users.some(u => u.account && u.enabled)) return [];
        throw error;
      });
      // 保持旧工作根的迁移批次可能在归档数据库中留下同一项目 ID，不再将其作为共享项目列出。
      const reserved = new Set(this.state.keys().filter(k => this.pool?.userFor(k)).map(k => k.id));
      const projects = [];
      await this.sessionLists.prepare(all);
      for (const p of all) {
        if (reserved.has(basename(dirname(p.path)))) continue;
        const owner = this.state.ownerOfProject(p.path)?.id ?? null;
        const local = [...this.agy.list(p.path), ...this.native.list(p.path, owner ?? '')];
        const list = await this.sessionLists.preview(p, local);
        projects.push({ projectId: p.projectId, path: p.path, displayName: p.displayName,
          sessions: list.sessionMeta?.total ?? list.sessions?.length ?? 0, owner });
      }
      if (this.pool) projects.push(...await executionProjects(this));
      return projects;
    }
    return this.manage(request);
  }

  respond(req: IncomingMessage, res: ServerResponse, workerKey?: KeyRecord) {
    this.route(req, res, workerKey).catch((error) => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof ContextViolation) return json(res, error.status, { error: { code: error.code, message: error.message, effective: error.effective } });
      if (error instanceof NotFound || error instanceof UpstreamError) return fail(res, error.status, error.code, error.message);
      log('请求处理异常：' + (error as Error).stack);
      fail(res, 500, 'INTERNAL', '网关内部错误');
    });
  }

  /** 只在已核验的用户进程中启动。此处不监听公网、管理套接字或签发任何凭据。 */
  applyGrant(grant: Grant, first: boolean) {
    if (!this.execution || grant.user.id !== this.execution.profile.userId) throw unavailable();
    const previous = this.state.keys();
    const context = this.state.contextRevision;
    const oldPublic = this.environments.catalog.list().revision;
    const withdrawn = previous.filter(k => {
      const next = grant.keys.find(n => n.id === k.id);
      return !next || next.digest !== k.digest || next.executionRevision !== k.executionRevision ||
        next.revokedAt !== k.revokedAt || k.projects.some(p => !next.projects.includes(p)) ||
        JSON.stringify(k.skillReview) !== JSON.stringify(next.skillReview) ||
        (!first && k.policy?.publicSkills && oldPublic !== grant.catalog.revision);
    });
    for (const k of withdrawn) this.schedules.suspend(k.id);
    this.environments.catalog.mirror(grant.catalog);
    this.state.installExecution(grant);
    for (const k of withdrawn) if (!first) this.retireAccess(k);
    this.ownership.invalidate();
    if (context !== grant.contextPolicy.revision) this.hub.contextChanged();
    if (first) {
      this.startRuntime();
      this.schedules.start();
    }
  }

  private startRuntime() {
    // 插话：清掉上次运行遗留的收件箱，写入钩子并登记到 Claude Code 用户设置（失败不影响其他功能）
    this.interjections.sweep();
    try {
      this.interjections.install();
    } catch (error) {
      log('登记插话钩子失败：' + (error as Error).message);
    }
    const tamer = this.execution ? undefined : new CpuTamer(log);
    this.reconcileTimer = setInterval(() => {
      this.admission.recheck();
      try { this.tasks.tick(); } catch { log('后台任务核对失败'); }
      tamer?.check();
      void this.reconcile();
    }, 4_000);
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
  }

  tlsStatus(): TlsStatus {
    return this.certs ? this.certs.status : { state: 'ok' };
  }

  /**
   * 启动顺序：管理通道 → 80 端口（证书验证 + 跳转）→ 有可用证书就立即监听 443，没有就先向 Let's Encrypt 申请，申请到再监听。
   * 申请失败时网关照常运行（管理端能看到失败原因），每 20 分钟重试一次。
   */
  async start(): Promise<void> {
    if (this.execution) throw unavailable();
    const server = createHttpsServer({ requestTimeout: 60_000, headersTimeout: 15_000, keepAliveTimeout: 30_000 },
      (req, res) => this.respond(req, res));
    // 浏览器带子协议连接时必须选中一个，否则浏览器会断开
    // 聊天内容压缩后再发（对方支持才用，电脑和安卓客户端都支持）：AI 输出时流量约为原来的几分之一
    const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: true, handleProtocols: (offered) => (offered.has('smartrouter') ? 'smartrouter' : false) });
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
      wss.handleUpgrade(req, socket, head, ws => {
        const mobile = ['mobile', 'vscode'].includes(url.searchParams.get('client') ?? '');
        const user = this.pool?.userFor(key);
        if (user) {
          try { this.state.touch(key.id); }
          catch { ws.close(1013, 'Storage unavailable'); return; }
          this.pool!.attach(key, user, ws, mobile);
        } else this.hub.attach(ws, key, mobile);
      });
    });
    this.server = server;

    const sockPath = adminSocketPath(this.config.stateDir);
    if (process.platform !== 'win32' && existsSync(sockPath)) unlinkSync(sockPath);
    this.admin = createNetServer((conn) => {
      conn.setTimeout(30_000, () => conn.destroy());
      let buffer = '';
      conn.setEncoding('utf8');
      let received = false;
      conn.on('data', async (chunk) => {
        if (received) return;
        buffer += chunk;
        if (buffer.length > 1024 * 1024) return conn.destroy();
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        received = true;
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

    if (this.config.executionOnly) {
      this.reconcileTimer = setInterval(() => this.admission.recheck(), 4_000);
    } else this.startRuntime();

    const listenTls = () =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.config.listen.port, this.config.listen.host, () => {
          server.off('error', reject);
          this.port = (server.address() as { port: number }).port;
          this.pool?.start();
          if (!this.config.executionOnly) this.schedules.start();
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
    this.pool?.close();
    clearInterval(this.reconcileTimer);
    clearInterval(this.sweepTimer);
    clearInterval(this.renewTimer);
    this.artifacts.close();
    this.tasks.close();
    this.schedules.stop();
    this.hub.closeAll();
    this.tunnels.closeAll();
    this.interjections.close();
    this.stopGuard.close();
    this.native.close();
    this.agy.close();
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

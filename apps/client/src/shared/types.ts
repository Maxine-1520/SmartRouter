import type { NewGoal, GoalUpdate, ThreadGoal } from './goal';
import type { CodexContextOptions } from '../../../../packages/core/src/codexContext';
/** 客户端主进程与界面之间的数据结构。秘密（Key 本身）永不进入界面。 */

export type Frame = Record<string, unknown> & { kind?: string; sessionId?: string | null; seq?: number };

export interface SavedKey {
  id: string;
  name: string;
  origin: string;
  addedAt: number;
}

export type ConnStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface HostControlState {
  /** ready=服务器上的 Codex 可以通过 SSH 操作这台电脑 */
  state: 'ready' | 'preparing' | 'needs-install' | 'installing' | 'failed' | 'offline';
  message?: string;
  alias?: string;
}

export interface ConnState {
  /** Public endpoint identity. Replacing a saved Key's gateway remounts its workspace. */
  gatewayOrigin?: string;
  status: ConnStatus;
  keyId: string | null;
  error?: string;
  attempts: number;
  /** 尚未得到网关确认的消息数 */
  outbox: number;
  host?: HostControlState;
}

export interface SessionSummary {
  id: string;
  summary?: string | null;
  title?: string | null;
  lastActivity?: string | null;
  /** 旧网关可能省略 provider。未明确标记的对话不能当作 Codex 对话。 */
  provider?: string;
}

/** 仅支持网关明确标识的 Codex 会话 */
export type Provider = 'codex';
export type ProjectAccessMode = 'default' | 'acceptEdits' | 'bypassPermissions';


export interface CodexCapabilities {
  fork?: boolean;
  edit?: boolean;
  archiveRestore?: boolean;
  serverOnly?: boolean;
  standalone?: boolean;
  skills?: boolean;
  codexQuota?: boolean;
  contextWindow?: boolean;
  goals?: boolean;
  compact?: boolean;
  mcpStatus?: boolean;
  nativeSteer?: boolean;
}

export interface ArchivedSession {
  sessionId: string;
  projectId: string;
  provider: 'codex';
  projectDisplayName: string;
  sessionTitle?: string;
  lastActivity?: string;
  isProjectArchived: boolean;
}

export interface ProviderOption {
  capabilities?: CodexCapabilities;
  id: Provider;
  label: string;
  /** 服务器上可以用（Codex 要装好并已登录） */
  ready: boolean;
  /** 不能用的原因 */
  reason?: string;
}

export interface Project {
  serverOnly?: boolean;
  standalone?: boolean;
  projectId: string;
  path: string;
  displayName: string;
  sessions?: SessionSummary[];
  sessionMeta?: { hasMore: boolean; total: number; nextOffset?: number };
  /** 本机项目绑定的工作目录。仅在 VPS 上运行的项目无需绑定。 */
  localFolder?: string | null;
}

export interface HistoryPage {
  messages: Frame[];
  total: number;
  hasMore: boolean;
  tokenUsage?: { used?: number; total?: number; inputTokens?: number; outputTokens?: number };
}

export interface McpReport {
  servers: Array<{name:string; authStatus:string; tools:string[]; toolCount:number}>;
  truncated?: boolean;
}

export interface ModelOption {
  fast?: boolean;
  value: string;
  label: string;
  description?: string;
  effort?: { default?: string; values?: Array<{ value: string }> };
}

export interface Me {
  keyId: string;
  note: string;
  limits: { total: number; perKey: number; queue: number };
  server: { active: number; queued: number };
  mine: { active: number; queued: number };
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  requests: number;
  costUsd: number;
  costCny: number;
}

export interface UsageSummary {
  rate: number;
  days: number;
  totals: UsageTotals;
  today: UsageTotals;
  last7: UsageTotals;
  byModel: Array<UsageTotals & { model: string; priced: boolean }>;
  byDay: Array<UsageTotals & { date: string }>;
  unpricedModels: string[];

}

export interface Attachment {
  path: string;
  name: string;
  size: number;
  mimeType: string;
  kind: 'image' | 'file';
}

export type QuotaView = CodexQuotaView;

/** Codex 额度：主窗口通常 5 小时，次窗口通常 1 周，以窗口长度为准 */
export interface CodexQuotaView {
  state: 'available' | 'unavailable';
  primaryUsed?: number;
  primaryWindowMins?: number;
  primaryResetsAt?: number;
  secondaryUsed?: number;
  secondaryWindowMins?: number;
  secondaryResetsAt?: number;
  plan?: string;
  reason?: string;
  at: number;
  stale?: boolean;
}

export interface ScheduledMessage {
  fullAccess?: boolean;
  id: string;
  sessionId: string;
  content: string;
  /** ISO 时间 */
  scheduledFor: string;
  status: 'pending' | 'sent' | 'failed' | 'cancelled' | string;
  failureReason?: string | null;
  createdAt?: string;
}

export interface RunningSession {
  sessionId: string;
  /** 所在项目（网关 0.21.0 起提供） */
  projectId?: string;
  /** true：这一轮已结束，只剩后台任务在跑 */
  background: boolean;
  tasks: Array<{ taskId: string; taskType?: string; description?: string; workflowName?: string; startedAt?: number }>;
}

export interface Interjection {
  native?: boolean;
  id: string;
  text: string;
  /** Codex 在运行中看到这条插话的时间（毫秒） */
  deliveredAt: number;
}

export interface SearchResult {
  projectId: string;
  sessions: Array<{ sessionId: string; snippet?: string }>;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  scope: string;
  enabled: boolean;
  canToggle: boolean;
  displayName?: string;
  shortDescription?: string;
  defaultPrompt?: string;
}

export interface AppSettings {
  /** 正在工作时的默认发送行为 */
  followUp?: 'steer' | 'queue';
  /** 对话正文字号（px） */
  fontSize: number;
  /** 代码块字号（px） */
  codeFontSize: number;
  /** 输入框快捷键，形如 Enter、Ctrl+Enter、Shift+Enter */
  shortcuts: { send: string; newline: string };
  /** 窗口不在前台时，一轮对话结束弹系统通知 */
  notifyOnDone: boolean;
  /** 界面使用显卡加速（电脑端）。个别显卡驱动下会卡死或不刷新，关掉后重启生效 */
  hardwareAcceleration: boolean;
  /** 在支持的模型旁显示持续模式开关。 */
  persistentMode?: boolean;
  searchShortcut?: string;
}

export interface CompactRequest extends CodexContextOptions { model: string; confirmed: true }

export interface SendOptions extends CodexContextOptions {
  /** Per-turn Codex collaboration mode. Never inherited by a timer or a follow-up. */
  planMode?: true;
  serviceTier?: 'priority' | 'default';
  /** Only attached by an explicit /goal request. */
  goal?: NewGoal;
  model?: string;
  effort?: string;
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
  images?: Array<Omit<Attachment, 'kind'>>;
  files?: Array<Omit<Attachment, 'kind'>>;
}

export interface PermissionAnswer {
  requestId: string;
  allow: boolean;
  updatedInput?: unknown;
  message?: string;
}

export interface ClientApi {
  /** 运行在哪：电脑客户端（Electron）或手机客户端（安卓 WebView） */
  platform: 'desktop' | 'mobile';
  /** 安卓：后台运行是否已放行（不受电池优化限制）、请用户放行、打开本应用的系统设置。其他平台没有 */
  background?: { allowed(): boolean; request(): void; settings(): void };
  keys: {
    /** 当前（正在用的）Key */
    current(): Promise<SavedKey | null>;
    /** 电脑客户端：保存的全部 Key（最多三把）与当前是哪把。手机只保存一把，没有这项 */
    list?(): Promise<{ keys: SavedKey[]; current: string | null }>;
    /** 保存一把 Key 并设为当前（手机：替换唯一的那把） */
    set(ticket: string, name?: string): Promise<SavedKey>;
    /** 电脑客户端：切换到另一把已保存的 Key（断开当前的，连上它） */
    use?(id: string): Promise<void>;
    /** 删除一把 Key，不传 ID 时删当前的 */
    remove(id?: string): Promise<void>;
  };
  conn: {
    connect(): Promise<void>;
    installHostControl(): Promise<void>;
    retryHost?(keyId: string): Promise<void>;
    disconnect(): Promise<void>;
    state(): Promise<ConnState>;
    onState(listener: (state: ConnState) => void): () => void;
  };
  api: {
    me(): Promise<Me>;
    skills?(projectId?: string): Promise<Skill[]>;
    skill?(id: string, projectId?: string): Promise<{ skill: Skill; content: string }>;
    toggleSkill?(id: string, enabled: boolean, projectId?: string): Promise<Skill>;
    createSkill?(projectId: string, input: { name: string; description: string; instructions: string }): Promise<Skill>;
    projects(): Promise<Project[]>;
    createServerProject?(name: string): Promise<Project>;
    createStandalone?(): Promise<Project>;
    fork?(sessionId: string, upToAnchorId?: string): Promise<{ sessionId: string }>;
    archivedSessions?(): Promise<ArchivedSession[]>;
    restoreSession?(sessionId: string): Promise<void>;
    archivedProjects?(): Promise<Project[]>;
    restoreProject?(projectId: string): Promise<void>;
    /** folder：电脑上必填（本机文件夹）；手机不传 */
    createProject(name: string, folder?: string): Promise<Project>;
    setFolder(projectId: string, folder: string): Promise<Project>;
    renameProject(projectId: string, displayName: string): Promise<void>;
    deleteProject(projectId: string): Promise<void>;
    usage(days: number): Promise<UsageSummary>;
    quota(refresh?: boolean): Promise<QuotaView>;
    /** 手动查询一次最新额度（网关查完推给所有在线客户端） */
    refreshQuota(): Promise<QuotaView>;
    /**
     * 选择本机文件并上传；返回上传结果（取消时为空数组）。
     * onUpload：手机版选好文件、开始上传时调用（选择过程中不算上传）；电脑版不调用。
     * 手机版部分文件失败时抛出的错误带 attachments（已上传成功的附件）。
     */
    pickAndUpload(onUpload: ((count: number) => void) | undefined, owner: string | null): Promise<Attachment[]>;
    uploadBytes(name: string, type: string, data: Uint8Array, owner: string | null): Promise<Attachment>;
    /** 聊天记录里图片的缩略图（data URL）；图片已清理或网关太旧时为 null */
    assetImage(path: string, owner: string | null): Promise<string | null>;
    /** 用手机相机拍一张照片并上传（只有手机版提供）；取消时返回空数组 */
    capturePhoto?(onUpload?: (count: number) => void): Promise<Array<Attachment & { preview?: string }>>;
    /** 手机：从相册选图片（压缩后上传，带本地预览） */
    pickImages?(onUpload?: (count: number) => void): Promise<Array<Attachment & { preview?: string }>>;
    pickFolder(owner: string | null): Promise<string | null>;
    sessions(projectId: string, offset?: number): Promise<{ sessions: SessionSummary[]; hasMore?: boolean; total?: number; nextOffset?: number }>;
    /** 显式传入 Codex，防止旧网关使用其默认引擎 */
    createSession(projectId: string, provider?: Provider, initialMessage?: string): Promise<{ sessionId: string }>;
    /** Codex 登录与授权状态 */
    providers(): Promise<ProviderOption[]>;
    /** 这段对话的类型（列表里没有这段对话时用） */
    sessionProvider(sessionId: string): Promise<Provider>;
    /** 分页读取：offset=0 是最新的 limit 条，offset 越大越早 */
    history(sessionId: string, page?: { limit?: number; offset?: number }): Promise<HistoryPage>;
    mcp?(): Promise<McpReport>;
    compact?(sessionId: string, options: CompactRequest): Promise<void>;
    cancelCompact?(sessionId: string): Promise<boolean>;
    projectAccess?(keyId: string, projectId: string, folder: string): Promise<ProjectAccessMode|null>;
    setProjectAccess?(keyId: string, projectId: string, folder: string, mode: ProjectAccessMode|null): Promise<void>;
    getGoal?(sessionId: string): Promise<ThreadGoal | null>;
    setGoal?(sessionId: string, update: GoalUpdate): Promise<ThreadGoal | null>;
    clearGoal?(sessionId: string): Promise<ThreadGoal | null>;
    renameSession(sessionId: string, summary: string): Promise<void>;
    archiveSession(sessionId: string): Promise<void>;
    models(provider?: Provider): Promise<ModelOption[]>;
    /** 按内容搜索本 Key 的对话（CloudCLI 全文搜索） */
    search(q: string): Promise<SearchResult[]>;
    /** 这个对话里已送达的插话（不在 CloudCLI 对话记录里，由网关记录） */
    interjections(sessionId: string): Promise<Interjection[]>;
    /** 这把 Key 正在运行的对话及其后台任务 */
    running(): Promise<RunningSession[]>;
    /** 定时消息（CloudCLI 的定时发送）；不传 sessionId 时列出这把 Key 全部待发送的 */
    scheduled(sessionId?: string): Promise<ScheduledMessage[]>;
    schedule(sessionId: string, content: string, scheduledFor: string, options: SendOptions): Promise<ScheduledMessage>;
    /** 取消待发送的，或清除发送失败的提示 */
    cancelScheduled(sessionId: string, id: string): Promise<void>;
  };
  settings: {
    get(): Promise<AppSettings>;
    set(patch: Partial<AppSettings>): Promise<AppSettings>;
  };
  app: {
    /** 隐藏到托盘；没有托盘图标时返回 false */
    hideToTray(): Promise<boolean>;
    windowAction?(action: 'fullscreen' | 'close' | 'quit'): Promise<void>;
    takeChatLink?(): Promise<import('./chatLink').ChatLink | undefined>;
    onCloseRequest?(listener: (action:boolean|'toggleGpu') => void): () => void;
    onChatLink?(listener: () => void): () => void;
    /** 点击完成通知时，主进程请界面打开对应对话 */
    onOpenSession(listener: (sessionId: string) => void): () => void;
    /** 把对话标题告诉主进程，用于完成通知 */
    setTitles(list: Array<[string, string]>): void;
    writeRichClipboard(data: { text: string; html: string }): Promise<void>;
    /** 在资源管理器里显示诊断记录（仅电脑端） */
    openDiagnostics?(): Promise<void>;
    /** 重启客户端（仅电脑端，改显卡加速后用） */
    relaunch?(action?:'toggleGpu'): Promise<void>;
  };
  chat: {
    watch(sessionId: string): void;
    unwatch(sessionId: string): void;
    send(sessionId: string, content: string, options: SendOptions): Promise<string>;
    editSend?(sessionId: string, anchorId: string, content: string, options: SendOptions): Promise<string>;
    abort(sessionId: string): void;
    /** 停止一个后台任务（这一轮结束后仍在运行的后台命令、子代理、工作流） */
    stopTask(sessionId: string, taskId: string): void;
    /** 立即发送：先停下这个对话正在做的事（这一轮和后台任务），再发这条消息 */
    sendNow(sessionId: string, content: string, options: SendOptions): Promise<string>;
    /** 运行中补充信息（插话），返回消息 ID */
    interject(sessionId: string, content: string): Promise<string>;
    answer(answer: PermissionAnswer): void;
    onFrame(listener: (frame: Frame) => void): () => void;
  };
}

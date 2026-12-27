import type { Frame } from './types';

/** 用户消息里的附件：preview 是能直接显示的图片地址（本地预览或 data URL），path 是服务器上的文件（据此取缩略图） */
export type UserAttachment = { name: string; kind: 'image' | 'file'; preview?: string; path?: string };

/** 界面上的一条消息。历史记录与实时事件都归一到这几种。 */
export type ChatItem =
  | {
      type: 'user';
      planMode?: true;
      id: string;
      text: string;
      pending?: boolean;
      /** 编辑和分支必须使用服务器返回的 turn id，历史行 id 每次读取都可能不同。 */
      anchorId?: string;
      clientMessageId?: string;
      attachments?: UserAttachment[];
      /** 插话：运行中补充的信息（pending 表示还没送到 Codex） */
      interject?: boolean;
      at?: number;
    }
  | { type: 'assistant'; id: string; text: string; model?: string; at?: number }
  | { type: 'thinking'; id: string; text: string; at?: number }
  | { type: 'tool'; id: string; toolId?: string; name: string; input: unknown; at?: number; status?: string; result?: { content: string; isError: boolean } }
  | { type: 'notice'; id: string; text: string; level: 'info' | 'error' }
  /** 上下文压缩（/compact 或自动压缩）：进行中 / 完成 / 失败 */
  | { type: 'compact'; id: string; phase: 'running' | 'done' | 'failed'; trigger?: 'manual' | 'auto'; preTokens?: number; postTokens?: number; durationMs?: number; error?: string }
  /** 压缩后 Codex 接着用的摘要（CloudCLI 以助手消息形式给出） */
  | { type: 'summary'; id: string; text: string };

export interface PendingPermission {
  requestId: string;
  toolName: string;
  input: unknown;
}

/** 这一轮结束后仍在运行的后台任务（后台命令、子代理、工作流）。 */
export interface BackgroundTask {
  taskId: string;
  taskType?: string;
  description?: string;
  workflowName?: string;
}

export interface ChatState {
  items: ChatItem[];
  /** 正在流式生成、尚未定稿的助手文本 */
  streaming: string;
  running: boolean;
  queuePosition: number | null;
  permissions: PendingPermission[];
  /** 需要重新读取历史（例如重连时这一轮已经结束） */
  needsReload: boolean;
  tokenUsage?: { used?: number; total?: number };
  /** 仍在运行的后台任务：Codex 会在它们结束后自己再开一轮 */
  background: BackgroundTask[];
}

export const emptyChat = (): ChatState => ({ items: [], streaming: '', running: false, queuePosition: null, permissions: [], needsReload: false, background: [] });

const TASK_DONE = new Set(['completed', 'complete', 'failed', 'error', 'stopped', 'killed', 'cancelled', 'canceled']);

let counter = 0;
const localId = () => `local-${Date.now()}-${counter++}`;

function atOf(m: Frame) {
  const at = typeof m.timestamp === 'string' ? Date.parse(m.timestamp) : m.timestamp;
  return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
}

/** The gateway appends instructions on a folder change. Hide only a recognizable envelope, never user prose alone. */
export function userText(m: Frame) {
  const text = textOf(m.displayText ?? m.content);
  if (!text.includes('你的回复会在 SmartRouter 图形界面里渲染') && !text.includes('把它当作本次会话的项目根目录')) return text;
  const at = text.search(/\r?\n\r?\n(?:本机是 [^\n]+（`Windows`），项目文件夹是 `|这台服务器（VPS）的硬盘不大|用户正在手机上对话，用户的电脑当前不在线)/);
  return at < 0 ? text : text.slice(0, at);
}

/** Live Codex sends objects. The same input is often JSON-encoded in stored transcripts. */
export function toolInputOf(input: unknown): unknown {
  if (typeof input !== 'string' || !/^\s*[\[{]/.test(input)) return input;
  try { return JSON.parse(input); } catch { return input; }
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(textOf).join('\n');
  if (typeof value === 'object' && 'text' in (value as object)) return textOf((value as { text: unknown }).text);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function toolResultOf(raw: unknown): { content: string; isError: boolean } | undefined {
  if (typeof raw === 'string') return { content: raw, isError: false };
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { content?: unknown; isError?: boolean };
  return { content: textOf(r.content), isError: Boolean(r.isError) };
}

/** CloudCLI 把压缩事件规整成带 compact 字段的助手消息，摘要带 isCompactSummary。 */
function special(m: Frame, id: string): ChatItem | undefined {
  if (m.kind !== 'text') return undefined;
  const c = m.compact as { phase?: string; trigger?: string; preTokens?: number; postTokens?: number; durationMs?: number; error?: string | null } | undefined;
  if (c && typeof c === 'object') {
    const phase = c.phase === 'running' || c.phase === 'failed' ? c.phase : 'done';
    return {
      type: 'compact',
      id,
      phase,
      trigger: c.trigger === 'manual' ? 'manual' : c.trigger === 'auto' ? 'auto' : undefined,
      preTokens: Number(c.preTokens) || undefined,
      postTokens: Number(c.postTokens) || undefined,
      durationMs: Number(c.durationMs) || undefined,
      error: typeof c.error === 'string' ? c.error : undefined,
    };
  }
  if (m.isCompactSummary === true) return { type: 'summary', id, text: textOf(m.content) };
  return undefined;
}

/**
 * 部分历史记录携带 data URL，可直接显示。
 * 普通记录只记服务器上的路径，界面按路径向网关要缩略图，图片到期清理后退回文件图标。
 */
function historyAttachments(list: unknown, kind: 'image' | 'file'): UserAttachment[] {
  return (Array.isArray(list) ? list : []).map((raw) => {
    const a = (raw ?? {}) as { name?: unknown; path?: unknown; data?: unknown };
    const path = typeof a.path === 'string' && a.path ? a.path : undefined;
    const name = typeof a.name === 'string' && a.name ? a.name : (path?.split(/[\\/]/).pop() ?? (kind === 'image' ? '图片' : '附件'));
    if (kind !== 'image') return { name, kind };
    const data = typeof a.data === 'string' && a.data.startsWith('data:image/') ? a.data : undefined;
    return { name, kind, ...(data ? { preview: data } : {}), ...(path ? { path } : {}) };
  });
}

function toolItem(m: Frame, id: string): Extract<ChatItem, { type: 'tool' }> {
  return {
    type: 'tool', id,
    toolId: typeof m.toolId === 'string' ? m.toolId : id,
    name: String(m.toolName ?? '工具'),
    input: toolInputOf(m.toolInput),
    status: typeof m.status === 'string' ? m.status : undefined,
    result: toolResultOf(m.toolResult),
    at: atOf(m),
  };
}

function userItem(m: Frame, id: string): Extract<ChatItem, { type: 'user' }> {
  const attachments = [...historyAttachments(m.images, 'image'), ...historyAttachments(m.files, 'file')];
  return {
    type: 'user', id, text: userText(m), at: atOf(m),
    ...(m.planMode === true ? { planMode: true as const } : {}),
    ...(typeof m.transcriptAnchorId === 'string' && m.transcriptAnchorId ? { anchorId: m.transcriptAnchorId } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

/** 把 CloudCLI 历史消息转为界面条目。 */
export function fromHistory(messages: Frame[]): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, Extract<ChatItem, { type: 'tool' }>>();
  for (const m of messages) {
    const id = String(m.id ?? localId());
    const at = atOf(m);
    const sp = special(m, id);
    if (sp) {
      // 历史里不会留下"进行中"；万一有，同一段里后来的结果会替换它
      if (sp.type === 'compact' && sp.phase !== 'running') {
        const i = items.findIndex((x) => x.type === 'compact' && x.phase === 'running');
        if (i >= 0) items.splice(i, 1);
      }
      items.push(sp);
    } else if (m.kind === 'text' && m.role === 'user') {
      if (m.isLocalCommandStdout) continue;
      items.push(userItem(m, id));
    } else if (m.kind === 'text') items.push({ type: 'assistant', id, text: textOf(m.content), model: m.model as string | undefined, at });
    else if (m.kind === 'thinking') items.push({ type: 'thinking', id, text: textOf(m.content), at });
    else if (m.kind === 'tool_use') {
      const tool = toolItem(m, id);
      if (tool.toolId) tools.set(tool.toolId, tool);
      items.push(tool);
    } else if (m.kind === 'tool_result') {
      const tool = tools.get(String(m.toolId));
      if (tool && tool.type === 'tool') tool.result = toolResultOf(m.toolResult ?? m) ?? { content: textOf(m.content), isError: Boolean(m.isError) };
    } else if (m.kind === 'task_notification' && m.summary) items.push({ type: 'notice', id, text: textOf(m.summary), level: 'info' });
    else if (m.kind === 'error') items.push({ type: 'notice', id, text: textOf(m.content), level: 'error' });
  }
  // CloudCLI emits an empty synthetic result for a saved proposed plan.
  // It proves no approval. Keep the suggestion actionable after a reload.
  for (const item of items) {
    if (item.type === 'tool' && item.name === 'ExitPlanMode' && item.result &&
        !item.result.isError && !item.result.content) delete item.result;
  }
  return items;
}

const settlePending = (items: ChatItem[]) => items.map((i) => (i.type === 'user' && i.pending && !i.interject ? { ...i, pending: false } : i));

/** 处理一条实时事件。纯函数：返回新状态。 */
export function applyFrame(state: ChatState, f: Frame): ChatState {
  const s: ChatState = { ...state, items: state.items };
  // 正在运行的一轮既可能出现在历史记录里，又会被订阅补发：按消息 ID 去重
  const push = (item: ChatItem) => {
    if (!item.id.startsWith('local-') && s.items.some((i) => i.id === item.id)) return;
    s.items = [...s.items, item];
  };
  const id = String(f.id ?? localId());
  switch (f.kind) {
    case 'status': {
      const budget = f.tokenBudget as { used?: unknown; total?: unknown } | undefined;
      if (f.text !== 'token_budget' || typeof budget?.used !== 'number' || typeof budget.total !== 'number') return s;
      return { ...s, tokenUsage: { used: budget.used, total: budget.total } };
    }
    case 'task_notification':
      if (f.summary) push({ type: 'notice', id, text: textOf(f.summary), level: 'info' });
      return s;
    case 'cf_queued':
      return { ...s, queuePosition: Number(f.position) || 1 };
    case 'cf_dispatched':
      return { ...s, queuePosition: null, running: true };
    case 'task_status': {
      // 后台任务的实时状态（CloudCLI 把 task_started / progress / updated / notification 统一成 task_status）
      const taskId = typeof f.taskId === 'string' ? f.taskId : '';
      if (!taskId) return s;
      const others = s.background.filter((t) => t.taskId !== taskId);
      const prev = s.background.find((t) => t.taskId === taskId);
      if (f.event === 'notification' || (f.event === 'updated' && TASK_DONE.has(String(f.status)))) return { ...s, background: others };
      if (f.event === 'started' || f.event === 'progress' || prev) {
        const task: BackgroundTask = {
          taskId,
          taskType: (f.taskType as string | undefined) ?? prev?.taskType,
          description: (f.description as string | undefined) ?? (f.summary as string | undefined) ?? prev?.description,
          workflowName: (f.workflowName as string | undefined) ?? prev?.workflowName,
        };
        return { ...s, background: prev ? s.background.map((t) => (t.taskId === taskId ? task : t)) : [...s.background, task] };
      }
      return s;
    }
    case 'cf_interject_delivered':
    case 'cf_interject_fallback': {
      // delivered：Codex 已在这一轮中看到；fallback：这一轮已结束，改作下一条消息发出（回显后去掉"发送中"）
      const ids = new Set(Array.isArray(f.clientMessageIds) ? (f.clientMessageIds as unknown[]).map(String) : []);
      const delivered = f.kind === 'cf_interject_delivered';
      return {
        ...s,
        items: s.items.map((i) => (i.type === 'user' && i.interject && i.clientMessageId && ids.has(i.clientMessageId) ? (delivered ? { ...i, pending: false } : { ...i, interject: false }) : i)),
      };
    }
    case 'cf_stop_status': {
      // 停止兜底的进度：只在需要用户知道时提示（强制停止、失败、无法确认）
      const text =
        f.state === 'forcing' ? '服务器上的任务没有按时停下，正在强制结束…' : f.state === 'failed' || f.state === 'unknown' ? `停止失败：${textOf(f.error) || '原因未知'}` : '';
      if (!text) return s;
      const nid = `stop-${String(f.state)}-${s.items.length}`;
      if (f.state === 'forcing' && s.items.some((i) => i.type === 'notice' && i.text === text)) return s;
      return { ...s, items: [...s.items, { type: 'notice', id: nid, text, level: f.state === 'forcing' ? 'info' : 'error' }] };
    }
    case 'cf_canceled':
      return { ...s, queuePosition: null, running: false, streaming: '', permissions: [],
        items: s.items.filter((i) => !(i.type === 'user' && i.pending && (!f.clientMessageId || i.clientMessageId === f.clientMessageId))) };
    case 'chat_subscribed': {
      const permissions = Array.isArray(f.pendingPermissions)
        ? (f.pendingPermissions as Frame[]).map((p) => ({ requestId: String(p.requestId), toolName: String(p.toolName ?? p._toolName ?? ''), input: p.input ?? p._input }))
        : s.permissions;
      // 刚发出的消息还在路上：发送时的重新订阅会先于这条消息到达 CloudCLI，回答必然是"没在运行"，
      // 这不代表这一轮已经结束——不能因此把状态改成空闲、去重读历史（否则这条消息会显示两遍）
      if (!f.isProcessing && s.items.some((i) => i.type === 'user' && i.pending && !i.interject)) return { ...s, permissions };
      // 重连时这一轮已经结束：完整结果只能从历史记录读取
      const finishedWhileAway = state.running && !f.isProcessing;
      return { ...s, running: Boolean(f.isProcessing), permissions, needsReload: s.needsReload || finishedWhileAway };
    }
    case 'stream_delta':
      return { ...s, running: true, streaming: s.streaming + textOf(f.content) };
    case 'stream_end':
      return s;
    case 'text':
      if (f.role === 'user') {
        // 实时回显的用户消息：已有本地乐观条目则只去掉"发送中"标记（还在等待送达的插话不算）
        const pending = s.items.findIndex((i) => i.type === 'user' && i.pending && !i.interject);
        if (pending >= 0) return { ...s, items: s.items.map((i, n) => (n === pending ? { ...i, pending: false } : i)) };
        push(userItem(f, id));
        return s;
      }
      {
        const sp = special(f, id);
        if (sp?.type === 'compact') {
          // 完成或失败时替换掉"正在压缩"那一行
          if (sp.phase !== 'running') s.items = s.items.filter((i) => !(i.type === 'compact' && i.phase === 'running'));
          push(sp);
          return { ...s, streaming: '', running: true, items: settlePending(s.items) };
        }
        if (sp) {
          push(sp);
          return { ...s, streaming: '', items: settlePending(s.items) };
        }
      }
      const reply: ChatItem = { type: 'assistant', id, text: textOf(f.content), model: f.model as string | undefined, at: atOf(f) ?? Date.now() };
      if (s.items.some((i) => i.id === id && i.type === 'assistant')) {
        s.items = s.items.map((i) => i.id === id && i.type === 'assistant' ? reply : i);
      } else push(reply);
      return { ...s, streaming: '', running: true, items: settlePending(s.items) };
    case 'thinking': {
      const last = s.items[s.items.length - 1];
      if (last?.type === 'thinking' && last.id === id) {
        const incoming = textOf(f.content);
        const text = incoming.startsWith(last.text) ? incoming : last.text.endsWith(incoming) ? last.text : last.text + incoming;
        return { ...s, items: [...s.items.slice(0, -1), { ...last, text }] };
      }
      push({ type: 'thinking', id, text: textOf(f.content), at: atOf(f) });
      return { ...s, running: true };
    }
    case 'tool_use': {
      const next = toolItem(f, id);
      const prev = s.items.find((i) => i.type === 'tool' && (i.id === id || (!!next.toolId && i.toolId === next.toolId)));
      if (prev?.type === 'tool') {
        // 同一个 SDK item 的后续更新需要替换原行，保留运行中已显示的 stdout。
        const updated = { ...next, id: prev.id, at: prev.at ?? next.at, result: next.result ?? prev.result, input: next.input ?? prev.input };
        s.items = s.items.map((i) => i === prev ? updated : i);
      } else push(next);
      return { ...s, running: true, streaming: '', items: settlePending(s.items) };
    }
    case 'tool_result': {
      const result = toolResultOf(f.toolResult) ?? { content: textOf(f.content), isError: Boolean(f.isError) };
      return { ...s, items: s.items.map((i) => (i.type === 'tool' && i.toolId === f.toolId ? { ...i, result } : i)) };
    }
    case 'permission_request':
      if (s.permissions.some((p) => p.requestId === f.requestId)) return s;
      return { ...s, permissions: [...s.permissions, { requestId: String(f.requestId), toolName: String(f.toolName ?? ''), input: f.input }] };
    case 'permission_resolved':
    case 'permission_cancelled':
      return { ...s, permissions: s.permissions.filter((p) => p.requestId !== f.requestId) };
    case 'error':
      push({ type: 'notice', id, text: textOf(f.content ?? f.error) || '运行出错', level: 'error' });
      return s;
    case 'protocol_error':
      // 要停的后台任务已经不在了（刚好自己结束，或已被停掉）：去掉它的显示即可，不算出错，也不影响正在进行的这一轮
      if (f.code === 'NO_SUCH_TASK') return typeof f.taskId === 'string' ? { ...s, background: s.background.filter((t) => t.taskId !== f.taskId) } : s;
      // 没发出去的那条消息从对话里拿掉（界面会把它放回输入框），不留一个看似发出去了的气泡
      if (typeof f.clientMessageId === 'string') s.items = s.items.filter((i) => !(i.type === 'user' && i.clientMessageId === f.clientMessageId));
      push({ type: 'notice', id, text: protocolErrorText(f), level: 'error' });
      if (f.code === 'INVALID_ANSWER' || f.code === 'UNKNOWN_REQUEST') return s;
      if (f.code === 'INVALID_INTERJECTION' || f.code === 'TIER_UNAVAILABLE' || f.code === 'INVALID_TIER' || f.code === 'INVALID_PLAN' || f.code === 'PLAN_UNAVAILABLE') {
        // These can be preflight failures for a supplement or "send now".
        // Keep a real active turn even when a different message was refused.
        const live = f.code === 'INVALID_INTERJECTION' || !state.items.some(i =>
          i.type === 'user' && i.pending && !i.interject && i.clientMessageId === f.clientMessageId);
        if (live) return s;
      }
      return { ...s, queuePosition: null, running: f.code === 'RUN_IN_PROGRESS' ? s.running : false, items: settlePending(s.items) };
    case 'complete':
      // 一轮结束：以服务器历史记录为准重新读取，保证显示与实际记录一致
      // 用户停止（aborted）时进程已被结束，后台任务也随之停止
      return { ...s, running: false, streaming: '', queuePosition: null, permissions: [], needsReload: true, background: f.aborted ? [] : s.background };
    case 'history_truncated': {
      const start = typeof f.anchorId === 'string' ? s.items.findIndex((i) => i.type === 'user' && i.anchorId === f.anchorId) : -1;
      const kept = start < 0 ? s.items : [...s.items.slice(0, start), ...s.items.slice(start).filter((i) => i.type === 'user' && i.pending)];
      return { ...s, streaming: '', items: kept, needsReload: true };
    }
    case 'session_upserted':
      // 对话记录在服务器上有了变化（别的设备或 CloudCLI 网页发的消息、定时消息）：
      // 本机没在跟这一轮的实时输出时重读历史，保证各端看到的内容一致（很快结束、没来得及推过来的一轮也能补上）
      return s.running || s.queuePosition != null ? s : { ...s, needsReload: true };
    default:
      return s;
  }
}

function protocolErrorText(f: Frame): string {
  const map: Record<string, string> = {
    RUN_IN_PROGRESS: '这个对话还在运行，等它结束或先停止再发送。',
    QUEUE_REJECTED: String(f.error ?? '排队已满'),
    SESSION_NOT_OWNED: '这个对话不属于当前 Key。',
    OFFLINE: String(f.error ?? '尚未连接服务器'),
    NO_ACTIVE_RUN: '当前没有正在运行的任务。',
    FOLDER_REQUIRED: '这个项目还没有绑定本机文件夹，绑定后才能发送消息。',
    STOP_FAILED: String(f.error ?? '没能停下正在运行的任务，这条消息没有发送'),
  };
  return map[String(f.code)] ?? String(f.error ?? f.code ?? '网关错误');
}

/**
 * 重读历史后，本地还在"发送中"的消息里哪些仍要显示：服务器记录里新出现了同样内容的用户消息，
 * 说明它已经送到，再显示就成了一亮一暗两个气泡。fresh 是这次重读新出现的记录 ID；
 * 服务器可能在正文后附加说明；不对任意子串匹配。还没送达的插话不进对话记录，照旧保留。
 */
export function keepPending(local: ChatItem[], history: ChatItem[], fresh: ReadonlySet<string>): ChatItem[] {
  const arrived = history.flatMap((i) => (i.type === 'user' && fresh.has(i.id) ? [i.text.trim()] : []));
  return local.filter((i) => {
    if (i.type !== 'user' || !i.pending) return false;
    if (i.interject) return !history.some((h) => h.type === 'user' && h.interject && h.id === 'ij-' + i.clientMessageId);
    const text = i.text.trim();
    const at = arrived.findIndex((h) => h === text || h.startsWith(text + '\n\n'));
    if (at < 0) return true;
    arrived.splice(at, 1);
    return false;
  });
}

/** 本地乐观添加用户消息。 */
export function addUserMessage(state: ChatState, text: string, clientMessageId: string, attachments?: UserAttachment[], interject = false): ChatState {
  const item: ChatItem = { type: 'user', id: clientMessageId, text, at: Date.now(), pending: true, clientMessageId, ...(attachments?.length ? { attachments } : {}), ...(interject ? { interject: true } : {}) };
  return { ...state, items: [...state.items, item], running: interject ? state.running : true };
}

/** Native steers already have a user row in the rollout. Match one receipt
 * to one unanchored user message, and never append a native receipt outside
 * its page or bring a truncated message back after editing an earlier turn. */
export function mergeInterjections(items: ChatItem[], list: Array<{ id: string; text: string; deliveredAt: number; native?:boolean }>): ChatItem[] {
  const out = [...items];
  for (const ij of [...list].sort((a, b) => a.deliveredAt - b.deliveredAt)) {
    if (ij.native) {
      let at = -1;
      let gap = Number.POSITIVE_INFINITY;
      for (const [index,row] of out.entries()) {
        if (row.type !== 'user' || row.interject || row.anchorId || row.text.trim() !== ij.text.trim()) continue;
        const diff = typeof row.at === 'number' ? Math.abs(ij.deliveredAt - row.at) : 0;
        if (diff < gap) { gap = diff; at = index; }
      }
      const existing = out[at];
      if (existing?.type === 'user') out[at] = { ...existing, id:'ij-' + ij.id, interject:true };
      continue;
    }
    const item: ChatItem = { type: 'user', id: 'ij-' + ij.id, text: ij.text, interject: true, at: ij.deliveredAt };
    const index = out.findIndex((i) => 'at' in i && typeof i.at === 'number' && i.at > ij.deliveredAt);
    if (index < 0) out.push(item);
    else out.splice(index, 0, item);
  }
  return out;
}

/**
 * 分页读取历史（CloudCLI 的分页从最新往前数：offset=0 是最新的 limit 条）。
 *
 * 一轮结束后只重新读最新一页，与已经加载的较早记录拼接：最新页的第一条在已加载记录里找得到就从那里接上；
 * 找不到说明这一轮产生的记录超过一页、中间有缺口，只保留最新一页（reset），用户需要时再往前加载。
 */
export function mergeTail(loaded: Frame[], page: Frame[]): { raw: Frame[]; reset: boolean } {
  if (!loaded.length || !page.length) return { raw: page, reset: true };
  const first = page[0]!;
  const at = loaded.findIndex((m) => sameRecord(m, first));
  if (at >= 0) return { raw: [...loaded.slice(0, at), ...page], reset: false };
  return { raw: page, reset: true };
}

// Codex 的正文行 id 可能重读后重建。优先匹配稳定锚点和工具 id；其次匹配同一时间的同类正文。
export function historyIdentity(m: Frame) {
  if (m.transcriptAnchorId && m.role === 'user') return 'turn:' + m.transcriptAnchorId;
  if (m.toolId) return `tool:${m.kind}:${m.toolId}`;
  if (m.timestamp && typeof m.content === 'string' && m.content) return `at:${m.timestamp}:${m.kind}:${m.role}:${m.content}`;
  return m.id == null ? undefined : 'id:' + m.id;
}

function sameRecord(a: Frame, b: Frame) {
  if (a.id != null && a.id === b.id) return true;
  const ka = historyIdentity(a);
  return ka !== undefined && ka === historyIdentity(b);
}

/** 往前加载的一页接到已加载记录前面（两页可能重叠，按 ID 去重）。 */
export function prependOlder(loaded: Frame[], older: Frame[]): Frame[] {
  const ids = new Set(loaded.map(historyIdentity).filter(Boolean));
  return [...older.filter((m) => !ids.has(historyIdentity(m))), ...loaded];
}

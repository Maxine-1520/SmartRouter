import { addUserMessage, applyFrame, emptyChat, fromHistory, keepPending, mergeInterjections, mergeTail, prependOlder, type ChatItem, type ChatState, type UserAttachment } from './chat';
import { Inbox } from './inbox';
import { nativeAccessLabel } from './codex';
import type { Attachment, ClientApi, Frame, HistoryPage, Interjection, RunningSession, RunContext } from './types';

const PAGE = 80;
const WINDOW = 60;
// 共享 CloudCLI 默认每 6 秒轮询文件，再防抖通知索引更新。
const INDEX_RETRY_MS = [300, 1200, 2500, 4500];
type Pending = Attachment & { preview?: string };
type SetValue<T> = T | ((old: T) => T);
type Transport = { api: Pick<ClientApi['api'], 'history' | 'interjections' | 'running'>; chat: Pick<ClientApi['chat'], 'watch' | 'unwatch'> };
type Notice = (level: 'error' | 'warning' | 'info', text: string, error?: unknown) => void;
type Budget = { records: number; bytes: number; idle: number };
type Sent = { text: string; attachments: Pending[] };

export interface ReadingPosition { stick: boolean; top: number; id?: string; offset?: number }

function initial() {
  return {
    chat: emptyChat(), draft: '', attachments: [] as Pending[], uploading: 0,
    visible: WINDOW, loading: true, loadingOlder: false, rawLength: 0,
    older: { hasMore: false, total: 0 },
    runContext: undefined as RunContext | undefined,
    access: '', patch: '', steps: [] as Array<{ step: string; status: string }>,
  };
}

/** HTTP 页只能更新持久化的部分。请求发出后的新消息、工具结果和正在输出的文字由实时事件决定。 */
function reconcile(chat: ChatState, history: ChatItem[], previous: ReadonlySet<string>, atStart: readonly ChatItem[]) {
  const items = new Map(history.map(item => [item.id, item]));
  const fresh = new Set(history.map(item => item.id).filter(id => !previous.has(id)));
  const started = new Set(atStart);
  const pending = new Set(keepPending(chat.items, history, fresh));
  const confirmed = history.filter(i => i.type === 'user' && fresh.has(i.id));
  const delivered = new Set(history.flatMap(i => i.type === 'user' && i.clientMessageId ? [i.clientMessageId] : []));
  for (const item of chat.items) {
    const persisted = items.get(item.id);
    if (persisted) {
      if (item.type === 'tool' && persisted.type === 'tool' && item.result && !persisted.result) items.set(item.id, item);
      if (item.type === 'thinking' && persisted.type === 'thinking' && item.text.startsWith(persisted.text)) items.set(item.id, item);
      continue;
    }
    if (item.type === 'user' && item.clientMessageId && (delivered.has(item.clientMessageId) || item.interject && items.has('ij-' + item.clientMessageId))) continue;
    if (item.type === 'user' && item.pending) {
      if (chat.queuePosition != null || !started.has(item) || pending.has(item)) items.set(item.id, item);
      continue;
    }
    if (previous.has(item.id)) continue;
    if (item.type === 'user' && item.clientMessageId) {
      // 旧原生网关未持久化插话标记和客户端 ID。只有本次新出现且正文完全相同的已送达插话才可认领。
      const at = confirmed.findIndex(i => i.type === 'user' && !i.clientMessageId && (item.interject
        ? i.text.trim() === item.text.trim()
        : !i.interject && i.text.trim().includes(item.text.trim())));
      if (at >= 0) { confirmed.splice(at, 1); continue; }
    }
    // 正常结束后以正式历史为准。未落盘的本轮输出及请求期间到达的消息留在末尾。
    if (chat.running || !started.has(item) || item.type === 'notice' || item.type === 'user' && item.interject) items.set(item.id, item);
  }
  return [...items.values()];
}

/** 一个已授权的会话。只有当前页面订阅快照，连接收包和请求代次独立于 React 的挂载。 */
export class ChatSession {
  private value = initial();
  private listeners = new Set<() => void>();
  private raw: Frame[] = [];
  private turnOffset?: number;
  private focused = false;
  setFocus(on: boolean) {
    if (this.focused === on) return;
    this.focused = on;
    this.turnOffset = undefined;
    this.raw = [];
    this.dirty = true;
    this.generation++;
    this.tailPending = false;
    if (this.opened) this.ensure();
  }
  private persisted = new Set<string>();
  private interjections: Interjection[] = [];
  private results = new Map<string, Frame>();
  private outgoing = new Map<string, Sent>();
  private restored = new Set<string>();
  private generation = 0;
  private tailPending = false;
  private receivedReply?: string;
  private indexWait?: { attempt: number; until: number; timer?: ReturnType<typeof setTimeout> };
  private dirty = true;
  private initialized = false;
  private publishTimer?: ReturnType<typeof setTimeout>;
  private lastFrame = Date.now();
  private misses = 0;
  private receiverPosition = 0;
  private bytes = 0;
  private measuredItems?: ChatItem[];
  disposed = false;
  watched = false;
  opened = false;
  listed = false;
  revealLatest?: () => void;
  reading: ReadingPosition = { stick: true, top: 0 };

  constructor(readonly owner: SessionCache, public projectId: string, readonly id: string) {}

  snapshot = () => this.value;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private patch(update: Partial<ReturnType<typeof initial>>, batch = false) {
    if (this.disposed) return;
    const { chat, visible } = this.value;
    if (update.chat && !this.reading.stick && update.visible == null) {
      const start = Math.max(0, chat.items.length - visible);
      update.visible = Math.max(visible, update.chat.items.length - start);
    }
    this.value = { ...this.value, ...update };
    if (update.chat && !!chat.permissions.length !== !!update.chat.permissions.length) {
      this.owner.inbox.update(this.id, this.projectId, { pending: !!update.chat.permissions.length });
    }
    // 一批回放可能在一次浏览器任务里同步送达上百帧，避免每个片段都触发 React 同步重绘。
    if (!this.listeners.size) return;
    const publish = () => {
      this.publishTimer = undefined;
      for (const fn of this.listeners) fn();
    };
    if (batch) this.publishTimer ??= setTimeout(publish, 16);
    else {
      clearTimeout(this.publishTimer);
      publish();
    }
  }

  setDraft = (next: SetValue<string>) => this.patch({ draft: typeof next === 'function' ? next(this.value.draft) : next });
  setAttachments = (next: SetValue<Pending[]>) => {
    if (!this.disposed) this.patch({ attachments: typeof next === 'function' ? next(this.value.attachments) : next });
  };
  setUploading = (next: SetValue<number>) => this.patch({ uploading: typeof next === 'function' ? next(this.value.uploading) : next });
  remember = (id: string, text: string, attachments: Pending[] = []) => {
    if (this.disposed) return;
    this.outgoing.set(id, { text, attachments });
    if (this.outgoing.size > 30) this.outgoing.delete(this.outgoing.keys().next().value!);
  };
  dispatch = (action: { type: 'user'; text: string; id: string; attachments?: UserAttachment[]; interject?: boolean }) => {
    if (this.disposed || this.restored.has(action.id)) return;
    this.lastFrame = Date.now();
    if (!action.interject) this.stopIndexWait();
    this.patch({ chat: addUserMessage(this.value.chat, action.text, action.id, action.attachments, action.interject) });
  };
  sent(draft: string, attachments?: Pending[]) {
    if (this.value.draft === draft) this.setDraft('');
    if (attachments?.length) this.setAttachments(list => list.filter(file => !attachments.includes(file)));
  }
  owns(id: string) { return this.outgoing.has(id); }

  private restore(id: string, frame: Frame) {
    if (this.restored.has(id)) return;
    const queued = frame.kind === 'cf_canceled';
    const sent = this.outgoing.get(id) ?? (queued && typeof frame.content === 'string'
      ? { text: frame.content, attachments: Array.isArray(frame.attachments) ? frame.attachments as Pending[] : [] } : undefined);
    if (!sent) return;
    this.outgoing.delete(id);
    this.restored.add(id);
    if (this.restored.size > 100) this.restored.delete(this.restored.values().next().value!);
    if (!sent.text && !sent.attachments.length) return;
    this.setDraft(d => d.trim() ? sent.text + '\n\n' + d : sent.text);
    if (sent.attachments.length) this.setAttachments(list => [...sent.attachments, ...list]);
    if (this.opened) this.owner.notify('warning', queued
      ? '排队已取消' + (frame.reason ? '（' + String(frame.reason) + '）' : '') + '，消息已放回输入框'
      : '这条消息没有发出去，已放回输入框');
  }

  frame(f: Frame) {
    if (this.disposed) return;
    this.lastFrame = Date.now();
    this.receiverPosition++;
    this.misses = 0;
    const changes: Partial<ReturnType<typeof initial>> = {};
    if (f.kind === 'cf_dispatched' || f.kind === 'history_truncated' && f.resetStream) {
      changes.access = changes.patch = '';
      changes.steps = [];
    }
    if (f.kind === 'cf_run_context' && typeof f.model === 'string' && typeof f.contextRevision === 'number' &&
        ['native', 'codex', 'claude', 'agy'].includes(String(f.engine))) {
      changes.runContext = { engine: f.engine as RunContext['engine'], model: f.model, contextRevision: f.contextRevision,
        modelContextWindow: typeof f.modelContextWindow === 'number' ? f.modelContextWindow : undefined,
        modelAutoCompactTokenLimit: typeof f.modelAutoCompactTokenLimit === 'number' ? f.modelAutoCompactTokenLimit : undefined };
    }
    if (f.kind === 'complete' || f.kind === 'cf_canceled' || f.kind === 'chat_subscribed' && f.isProcessing === false) changes.runContext = undefined;
    if (f.kind === 'cf_codex_diff') {
      if (f.tooLarge && this.opened) this.owner.notify('info', '本轮差异超过 256 KiB，请查看项目文件。');
      changes.patch = typeof f.diff === 'string' ? f.diff : '';
    }
    if (f.kind === 'cf_codex_access') {
      changes.access = nativeAccessLabel(f);
      changes.patch = '';
      changes.steps = [];
    }
    if (f.kind === 'cf_codex_plan' && Array.isArray(f.plan)) changes.steps = f.plan;
    if (typeof f.clientMessageId === 'string' && (f.kind === 'protocol_error' || f.kind === 'cf_canceled' && f.restore === true)) {
      this.restore(f.clientMessageId, f);
    }
    if (f.kind === 'history_truncated' && f.resetStream || f.kind === 'cf_dispatched') this.results.clear();
    if (f.kind === 'tool_result' && typeof f.toolId === 'string' && !this.value.chat.items.some(i => i.type === 'tool' && i.toolId === f.toolId)) {
      this.results.set(f.toolId, f);
      if (this.results.size > 64) this.results.delete(this.results.keys().next().value!);
    }
    if (f.kind === 'thinking' && f.id != null && this.persisted.has(String(f.id))) return;
    const before = this.value.chat;
    const chat = applyFrame(f.kind === 'history_truncated' && f.resetStream
      ? { ...before, items: before.items.filter(i => i.type !== 'thinking' || this.persisted.has(i.id)) }
      : before, f);
    if (f.kind === 'history_truncated' || f.kind === 'cf_canceled' || f.kind === 'cf_dispatched' ||
        !before.running && chat.running) this.stopIndexWait();
    if (f.kind === 'text') {
      const item = chat.items.at(-1);
      if (item?.type === 'assistant' && item !== before.items.at(-1) && item.text.trim()) this.receivedReply = item.id;
    }
    if (f.kind === 'complete' || f.kind === 'cf_background_complete') {
      changes.steps = [];
      this.listed = false;
      const reply = this.receivedReply;
      this.stopIndexWait();
      if (reply && !f.aborted && !f.exitCode && !f.error && !f.failed) this.owner.inbox.update(this.id, this.projectId, { unread: true });
      if (reply && !this.persisted.has(reply) && !f.aborted && !f.exitCode) {
        this.indexWait = { attempt: 0, until: Date.now() + 10_000 };
      }
    }
    this.patch({ ...changes, chat: chat.needsReload ? { ...chat, needsReload: false } : chat }, f.kind === 'stream_delta' ? !!before.streaming : f.kind === 'thinking' || f.seq != null);
    if (chat.needsReload && !(f.kind === 'session_upserted' && this.tailPending && !this.value.loading)) {
      this.dirty = true;
      if (this.opened || this.initialized) void this.reload();
      if (f.kind === 'complete') this.owner.changed();
    }
  }

  private stopIndexWait() {
    clearTimeout(this.indexWait?.timer);
    this.indexWait = undefined;
    this.receivedReply = undefined;
  }

  /** 只有已收到正式答复，而历史仍是空页或已知末页时才短暂等待。换线程或内容变化立即采用新页。 */
  private waitForIndex(page: HistoryPage) {
    const wait = this.indexWait;
    if (!wait) return false;
    const delay = INDEX_RETRY_MS[wait.attempt++];
    const start = this.raw.length - page.messages.length;
    const unchanged = !page.messages.length ? !page.total && !page.hasMore : page.messages.every((m, i) => {
      const old = this.raw[start + i];
      return m.id != null && old?.id === m.id && old.kind === m.kind && old.role === m.role && old.content === m.content;
    });
    if (!unchanged || delay == null || Date.now() >= wait.until) {
      this.stopIndexWait();
      return false;
    }
    wait.timer = setTimeout(() => {
      if (this.indexWait === wait) void this.reload();
    }, Math.min(delay, wait.until - Date.now()));
    return true;
  }

  private merge(page: HistoryPage, atStart: ChatItem[], position: number, older: boolean) {
    const merged = older
      ? { raw: prependOlder(this.raw, page.messages), reset: true }
      : mergeTail(this.raw, page.messages);
    // 尾读尚未到达文件开头时 total 只是已读数量。是否还能翻页，由最早的连续页决定。
    let hasMore = !!page.hasMore && page.messages.length > 0;
    if (older && merged.raw.length === this.raw.length) hasMore = false; // 空页或全重复，避免反复请求同一 offset
    if (!older && merged.raw.length > page.messages.length) hasMore &&= this.value.older.hasMore;
    if (page.turnOffset != null && !older && !merged.reset && this.turnOffset != null) {
      this.turnOffset += page.total - this.value.older.total;
    } else this.turnOffset = page.turnOffset;
    this.raw = merged.raw;
    const history = mergeInterjections(fromHistory(this.raw), this.interjections);
    const { chat, visible } = this.value;
    let items = reconcile(chat, history, this.persisted, atStart);
    for (const [toolId, result] of this.results) {
      const tool = items.find(i => i.type === 'tool' && i.toolId === toolId);
      if (tool?.type !== 'tool') continue;
      if (!tool.result) items = applyFrame({ ...chat, items }, result).items;
      this.results.delete(toolId);
    }
    this.persisted = new Set(history.map(i => i.id));
    // 历史页的线性开销在读取时计算，逐字输出只做增量归并。
    this.measure(items);
    const tokenUsage = position === this.receiverPosition || !chat.tokenUsage ? page.tokenUsage ?? chat.tokenUsage : chat.tokenUsage;
    this.patch({
      chat: { ...chat, items, tokenUsage }, loading: false, loadingOlder: false,
      rawLength: this.raw.length,
      older: { total: Math.max(page.total ?? 0, this.raw.length), hasMore },
      ...(older ? { visible: visible + WINDOW } : {}),
    });
    this.owner.trim();
  }

  private denied(error: unknown) {
    const status = (error as { status?: number } | null)?.status;
    if (status !== 401 && status !== 403 && status !== 404 && !String(error).includes('SESSION_ACCESS_REVOKED')) return false;
    this.owner.reject(this);
    return true;
  }

  /** 较新的重读、断线、淘汰和撤权均使旧请求失效，分页不能跨过换页或重读边界。 */
  async reload() {
    if (!this.owner.online || this.disposed) return;
    const waiting = this.indexWait;
    clearTimeout(waiting?.timer);
    const request = ++this.generation;
    const atStart = this.value.chat.items;
    const position = this.receiverPosition;
    this.initialized = true;
    this.tailPending = true;
    this.dirty = false;
    this.patch({ loadingOlder: false });
    try {
      const [page, notes] = await Promise.all([
        this.owner.cf.api.history(this.id, { limit: PAGE, offset: 0, ...(this.focused ? {turns:true} : {}) }),
        this.owner.cf.api.interjections(this.id).catch(() => this.interjections),
      ]);
      if (request !== this.generation || waiting && waiting !== this.indexWait) return;
      if (this.waitForIndex(page)) {
        this.patch({ loading: false });
        this.owner.trim();
        return;
      }
      // 离开期间新增超过一页时向前补到已加载边界。若文件被替换或出现分页漂移，退回最新连续页。
      let { messages, hasMore } = page;
      if (page.turnOffset == null && this.raw.length && hasMore && page.total > this.value.older.total && mergeTail(this.raw, messages).reset) {
        const gap = page.total - this.value.older.total;
        let bytes = JSON.stringify(messages).length * 2;
        while (messages.length && messages.length <= gap && messages.length < this.owner.budget.records && bytes < this.owner.budget.bytes) {
          const previous = await this.owner.cf.api.history(this.id, { limit: PAGE, offset: messages.length });
          if (request !== this.generation) return;
          if (previous.total !== page.total) break;
          const combined = prependOlder(messages, previous.messages);
          if (combined.length === messages.length) {
            hasMore = false;
            break;
          }
          messages = combined;
          hasMore = previous.hasMore;
          bytes += JSON.stringify(previous.messages).length * 2;
          if (!hasMore || !mergeTail(this.raw, messages).reset) break;
        }
      }
      this.interjections = notes;
      this.merge({ ...page, messages, hasMore }, atStart, position, false);
    } catch (error) {
      if (request !== this.generation || this.denied(error)) return;
      if (this.indexWait) this.stopIndexWait();
      this.dirty = true;
      this.patch({ loading: false });
      if (this.opened) this.owner.notify('error', '读取对话记录失败', error);
    } finally {
      if (request === this.generation) this.tailPending = false;
    }
  }

  async older(keep: () => void, focus = false) {
    if (this.disposed) return;
    const { chat, visible, older, loadingOlder } = this.value;
    if (!focus && chat.items.length > visible) {
      keep();
      this.patch({ visible: visible + WINDOW });
      return;
    }
    if (!this.owner.online || !older.hasMore || loadingOlder || this.tailPending) return;
    const request = ++this.generation;
    const position = this.receiverPosition;
    this.patch({ loadingOlder: true });
    try {
      const page = await this.owner.cf.api.history(this.id, { limit: PAGE, offset: this.turnOffset ?? this.raw.length, ...(this.focused ? {turns:true} : {}) });
      if (request !== this.generation) return;
      keep();
      // 向前翻页不能抢先清除尚未出现在末页的本轮答复。
      this.merge(page, this.indexWait ? [] : chat.items, position, true);
    } catch (error) {
      if (request !== this.generation || this.denied(error)) return;
      this.patch({ loadingOlder: false });
      if (this.opened) this.owner.notify('error', '读取更早的记录失败', error);
    }
  }

  ensure() {
    if (!this.owner.online || this.disposed) return;
    if (!this.watched) {
      this.watched = true;
      this.owner.cf.chat.watch(this.id);
    }
    if (this.opened && this.dirty && !this.tailPending) void this.reload();
  }
  suspend() {
    this.stopIndexWait();
    this.generation++;
    this.tailPending = false;
    this.dirty = true;
    this.patch({ loadingOlder: false });
  }
  reconcileRunning(entry?: RunningSession) {
    this.listed = !!entry;
    this.misses = entry && !entry.background ? 0 : this.misses + 1;
    const { chat } = this.value;
    const background = entry?.tasks ?? [];
    if (this.misses >= 2 && Date.now() - this.lastFrame > 15_000 && chat.running && chat.queuePosition == null) {
      this.patch({ chat: { ...chat, background, running: false, permissions: [], streaming: '' }, steps: [] });
      this.dirty = true;
      if (this.opened || this.initialized) void this.reload();
    } else if (background.length || chat.background.length) {
      this.patch({ chat: { ...chat, background } });
    }
  }

  get busy() {
    const { chat, uploading } = this.value;
    return this.listed || chat.running || chat.queuePosition != null || chat.permissions.length > 0 ||
      chat.background.length > 0 || uploading > 0 || chat.items.some(i => i.type === 'user' && i.pending);
  }
  private measure(items: ChatItem[]) {
    this.bytes = (JSON.stringify(this.raw).length + JSON.stringify(items).length) * 2;
    this.measuredItems = items;
  }
  get weight() {
    const { chat, patch } = this.value;
    if (this.measuredItems !== chat.items) this.measure(chat.items);
    return { bytes: this.bytes + (patch.length + chat.streaming.length) * 2, records: Math.max(this.raw.length, chat.items.length) };
  }
  get hasDraft() { return !!this.value.draft || !!this.value.attachments.length; }

  evict(dispose: boolean) {
    this.suspend();
    if (this.watched) this.owner.cf.chat.unwatch(this.id);
    this.watched = false;
    this.initialized = false;
    clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
    this.raw = [];
    this.turnOffset = undefined;
    this.bytes = 0;
    this.measuredItems = undefined;
    this.persisted.clear();
    this.interjections = [];
    this.outgoing.clear();
    this.results.clear();
    const { draft, attachments } = this.value;
    this.patch({ ...initial(), ...(dispose ? {} : { draft, attachments }) });
    if (dispose) {
      this.disposed = true;
      this.restored.clear();
      this.listeners.clear();
    }
  }
}

/** 每个网关和 Key 有一个实例。服务端以 sessionId 路由，已知归属变化时丢弃原项目快照。 */
export class SessionCache {
  private sessions = new Map<string, ChatSession>();
  private request = 0;
  private projects?: Set<string>;
  online = false;
  onDenied?: (id: string) => void;

  constructor(readonly cf: Transport, readonly notify: Notice, readonly changed: () => void,
    readonly budget: Budget = { records: 4000, bytes: 32 * 1024 * 1024, idle: 24 }, readonly inbox = new Inbox()) {}

  get(projectId: string, id: string) {
    let item = this.sessions.get(id);
    if (projectId && item?.projectId && item.projectId !== projectId) {
      this.drop(item);
      item = undefined;
    }
    if (!item) {
      item = new ChatSession(this, projectId, id);
      this.sessions.set(id, item);
    } else if (projectId) item.projectId = projectId;
    return item;
  }

  open(item: ChatSession) {
    this.sessions.delete(item.id);
    this.sessions.set(item.id, item);
    item.opened = true;
    item.ensure();
    return () => {
      item.opened = false;
      this.trim();
    };
  }

  frame(f: Frame) {
    if (this.projects && typeof f.projectId === 'string' && !this.projects.has(f.projectId)) return;
    let item = f.sessionId ? this.sessions.get(f.sessionId) : undefined;
    if (!item && f.sessionId && (f.kind === 'cf_queued' || f.kind === 'cf_dispatched' || f.kind === 'cf_user_message' || f.kind === 'cf_canceled' && f.restore === true)) {
      item = this.get(typeof f.projectId === 'string' ? f.projectId : '', f.sessionId);
      item.ensure();
    }
    if (f.sessionId == null && f.kind === 'protocol_error') {
      const id = f.clientMessageId;
      item = [...this.sessions.values()].find(s => typeof id === 'string' ? s.owns(id) : s.opened);
    }
    if (item && f.kind === 'protocol_error' && f.code === 'SESSION_NOT_OWNED') return this.reject(item);
    if (item?.watched || item?.opened) item.frame(f);
  }

  setOnline(online: boolean) {
    if (this.online === online) return;
    this.online = online;
    this.request++;
    for (const session of this.sessions.values()) {
      if (!online) session.suspend();
      else if (session.opened || session.busy) session.ensure();
    }
  }

  async running() {
    if (!this.online) return;
    const request = ++this.request;
    const list = await this.cf.api.running().catch(() => undefined);
    if (request !== this.request || !list) return;
    const all = new Map(list.map(r => [r.sessionId, r]));
    for (const entry of list) {
      if (entry.projectId && this.projects && !this.projects.has(entry.projectId)) continue;
      this.get(entry.projectId ?? '', entry.sessionId).ensure();
    }
    for (const item of this.sessions.values()) item.reconcileRunning(all.get(item.id));
    this.trim();
    return list;
  }

  authorize(projects: Set<string>) {
    this.projects = projects;
    this.inbox.remove(row => !!row.projectId && !projects.has(row.projectId));
    let removed = false;
    for (const item of this.sessions.values()) {
      if (item.projectId && !projects.has(item.projectId)) {
        removed = true;
        this.drop(item);
      }
    }
    if (removed) this.request++;
    return removed;
  }

  reject(item: ChatSession) {
    if (item.disposed) return;
    this.drop(item);
    this.inbox.remove(x => x.sessionId === item.id);
    this.onDenied?.(item.id);
    this.changed();
  }

  private drop(item: ChatSession) {
    this.sessions.delete(item.id);
    item.evict(true);
  }
  remove(matches: (s: ChatSession) => boolean) {
    this.request++;
    for (const item of this.sessions.values()) if (matches(item)) this.drop(item);
  }

  trim() {
    let idle = 0, bytes = 0, records = 0;
    const entries = [...this.sessions.values()];
    // Map 以最后一次打开排序，优先保留近期阅读过的内容。当前页和运行中的会话不截断。
    for (const item of entries.reverse()) {
      if (item.opened || item.busy || !item.watched) continue;
      const weight = item.weight;
      if (idle < this.budget.idle && bytes + weight.bytes <= this.budget.bytes && records + weight.records <= this.budget.records) {
        bytes += weight.bytes;
        records += weight.records;
        idle++;
      } else if (item.hasDraft || !item.reading.stick) item.evict(false);
      else this.drop(item);
    }
  }
}

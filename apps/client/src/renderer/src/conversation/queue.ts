import type { ClientApi, Frame, Project } from '@shared/types';
import { validateObjective } from '../../../shared/goal';
import { chatKey, persistentCommand, planCommand, promptPayload, type Preferences, type Prompt } from './thread';

export interface FollowUp {
  id: number;
  prompt: Prompt;
  prefs: Preferences;
  recoveryOrder?: number;
}

export type QueueState = {
  items: readonly FollowUp[];
  paused?: string;
  sending?: boolean;
  sendingId?: number;
  editing?: { id: number; text: string };
};

interface SessionQueue {
  key: string;
  origin?: string;
  owner: string;
  sessionId: string;
  folder: string | null;
  projectId: string;
  state: QueueState;
  lastEvent: number;
  ready: boolean;
  remoteQueued: boolean;
  idleChecks: number;
  version: number;
}

function sameConnection(job:SessionQueue, state:{ keyId:string|null; gatewayOrigin?:string }) {
  return job.owner === state.keyId && job.origin === state.gatewayOrigin;
}
const accessChanged = '完全访问权限已变更或无法确认，请将待发消息移回输入框后确认';
const empty: QueueState = { items: [] };
type Subscriber = (id: string, prompt: Prompt, requeue: () => boolean) => void;

/**
 * The gateway has a capacity queue, but cannot schedule follow-ups within a running turn.
 * This in-memory FIFO is independent of the visible tab. No prompt is saved to disk.
 * We verify both key and folder immediately before dispatch. Aborts pause the FIFO.
 */
export class FollowUpQueue {
  private jobs = new Map<string, SessionQueue>();
  hasPending() { return this.jobs.size > 0; }
  private subscribers = new Set<() => void>();
  private recipients = new Map<string, Subscriber>();
  private dispose?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private checking = false;
  private sequence = 0;
  private recoveryOrder = 0;

  constructor(
    private client: Pick<ClientApi, 'conn' | 'api' | 'chat' | 'platform'>,
    private onDetachedSend?: (key: string, id: string, prompt: Prompt, requeue: () => boolean) => void,
    private waitingForSteer?: (key: string) => boolean,
  ) {}

  subscribe = (listener: () => void) => {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  };

  onSent(key: string, listener: Subscriber) {
    this.recipients.set(key, listener);
    return () => { this.recipients.delete(key); };
  }

  snapshot = (key: string) => this.jobs.get(key)?.state ?? empty;

  add(owner: string, sessionId: string, projectId: string, folder: string | null, prompt: Prompt, prefs: Preferences, remoteQueued = false, origin?:string) {
    this.insert(owner, sessionId, projectId, folder, prompt, prefs, remoteQueued, origin);
  }

  private insert(owner: string, sessionId: string, projectId: string, folder: string | null, prompt: Prompt,
    prefs: Preferences, remoteQueued: boolean, origin?:string, recovery?: { order: number; reason: string }) {
    const key = chatKey(owner, sessionId, false, undefined, origin);
    const job = this.jobs.get(key) ?? {
      key, origin, owner, sessionId, projectId, folder, state: empty, lastEvent: Date.now(), ready: false,
      idleChecks: 0, version: 0, remoteQueued,
    };
    if (job.folder !== folder || job.projectId !== projectId) throw new Error('项目目录已更改，请先清理原来的待发消息');
    // An in-flight rejection is already the user's data. Never merge it into an
    // unrelated draft just because the queue filled while waiting for the receipt.
    if (prompt.plan && prompt.createGoal) throw new Error('计划模式和创建目标需要分别发送');
    if (!recovery && job.state.items.length >= 20) throw new Error('这段对话最多暂存 20 条待发消息');
    this.jobs.set(key, job);
    const entry: FollowUp = { id: ++this.sequence, prompt, prefs };
    const items = [...job.state.items];
    if (recovery) {
      // Server receipts may arrive one by one, in either order, or as a
      // batch. Place them in original submission order before unsent rows.
      entry.recoveryOrder = recovery.order;
      const at = items.findIndex(row => row.recoveryOrder === undefined || row.recoveryOrder > recovery.order);
      items.splice(at < 0 ? items.length : at, 0, entry);
      this.update(job, { items, paused: recovery.reason });
    } else this.update(job, { items: [...items, entry] });
    this.listen();
    if (!this.timer) this.schedule(4_000);
  }

  /** Keep the original options with a rejected next-turn message, even if
   * its tab has closed since dispatch. Rejections never retry automatically. */
  recovery(owner: string, sessionId: string, projectId: string, folder: string | null,
    prompt: Prompt, prefs: Preferences, reason = '消息未送达，队列已暂停', origin?:string) {
    const order = ++this.recoveryOrder;
    let restored = false;
    return (override?: string) => {
      if (restored) return true;
      try {
        this.insert(owner, sessionId, projectId, folder, prompt, prefs, false, origin, { order, reason:override || reason });
        restored = true;
        return true;
      } catch { return false; }
    };
  }

  remove(key: string, id: number) {
    const job = this.jobs.get(key);
    if (!job || job.state.sendingId === id) return;
    this.update(job, {
      items: job.state.items.filter((item) => item.id !== id),
      editing: job.state.editing?.id === id ? undefined : job.state.editing,
    });
  }

  move(key: string, id: number, to: number) {
    const job = this.jobs.get(key);
    if (!job || job.state.sending || job.state.editing) return;
    const items = [...job.state.items];
    const index = items.findIndex((item) => item.id === id);
    if (index < 0 || index === to || to < 0 || to >= items.length) return;
    items.splice(to, 0, items.splice(index, 1)[0]!);
    this.update(job, { items });
  }

  moveUp(key: string, id: number) {
    this.move(key, id, this.snapshot(key).items.findIndex((item) => item.id === id) - 1);
  }

  // A row being edited stays in its original position, including across tab
  // switches. Preserve its attachments, model, permissions and context limits.
  edit(key: string, id: number, text: string) {
    const job = this.jobs.get(key);
    if (!job || job.state.sending || !job.state.items.some((item) => item.id === id)) return;
    if (job.state.editing && job.state.editing.id !== id) return;
    this.update(job, { editing: { id, text } });
  }

  finishEdit(key: string, save: boolean) {
    const job = this.jobs.get(key);
    const edit = job?.state.editing;
    if (!job || !edit) return;
    const text = edit.text.trim();
    const row = job.state.items.find((item) => item.id === edit.id);
    if (save && (!row || (!text && !row.prompt.files.length) || persistentCommand(text) !== undefined || planCommand(text) !== undefined ||
      (row.prompt.createGoal && validateObjective(text)))) return;
    const items = !save ? job.state.items : job.state.items.map((item) =>
      item.id === edit.id ? { ...item, prompt: { ...item.prompt, text } } : item);
    this.update(job, { editing: undefined, items });
    if (job.ready) this.schedule(0);
  }

  /** A queued local run must not retain a revoked grant or reuse the same
   * folder name after the directory on disk has been replaced. The main
   * process checks both the canonical path and file identity. */
  private async validateDelivery(job: SessionQueue, item: FollowUp): Promise<string | undefined> {
    if (item.prompt.plan && item.prompt.nativePlan) {
      // A native plan must not silently downgrade to a prompt after a server
      // switch. Keep its text in the queue until the user can review the mode.
      const warning = '无法确认原生计划模式，请将待发消息移回输入框后确认';
      try {
        const codex = (await this.client.api.providers()).find(provider => provider.id === 'codex');
        if (!codex?.ready || !codex.capabilities?.nativeSteer) return warning;
      } catch { return warning; }
    }
    if (this.client.platform !== 'desktop' || !job.folder || item.prefs.permissionMode !== 'bypassPermissions') return;
    try {
      if (await this.client.api.projectAccess?.(job.owner, job.projectId, job.folder) !== 'bypassPermissions') return accessChanged;
    } catch { return accessChanged; }
  }

  /** Explicitly steer a waiting message, or send one row while paused.
   * Reserve it before contacting the gateway so completion cannot also auto-send it. */
  async take(key: string, id: number, project: Pick<Project, 'projectId' | 'localFolder'>, post: (item: FollowUp) => Promise<void>, steer = false) {
    const job = this.jobs.get(key);
    const item = job?.state.items.find((entry) => entry.id === id);
    if (!job || !item || job.state.sending || job.state.editing) return;
    if (job.projectId !== project.projectId || (project.localFolder ?? null) !== job.folder) {
      throw new Error('项目目录已更改，请将待发消息移回输入框后确认');
    }
    if (job.remoteQueued) throw new Error('服务器仍在排队，消息已保留');
    if (!steer && this.waitingForSteer?.(key)) throw new Error('上一条补充尚未确认送达，请稍后再发送');
    this.update(job, { sending: true, sendingId: id });
    try {
      if (!steer && (await this.client.api.running()).some((run) => run.sessionId === job.sessionId)) {
        throw new Error('本轮正在运行，消息仍在队列中');
      }
      const current = (await this.client.api.projects()).find((p) => p.projectId === job.projectId);
      if (!current || (current.localFolder ?? null) !== job.folder) throw new Error('项目目录已更改，请将待发消息移回输入框后确认');
      const warning = await this.validateDelivery(job, item);
      if (warning) {
        this.pause(key, warning);
        throw new Error(warning);
      }
      const conn = await this.client.conn.state();
      if (!sameConnection(job,conn) || conn.status !== 'connected' || conn.outbox) throw new Error('连接尚未就绪，请稍后重试');
      if (job.remoteQueued || (!steer && this.waitingForSteer?.(key))) throw new Error('上一条消息尚未确认，消息已保留');
      if (this.client.platform === 'desktop' && job.folder && conn.host && conn.host.state !== 'ready') {
        throw new Error('本机连接尚未就绪，请稍后重试');
      }
      job.ready = false;
      job.lastEvent = Date.now();
      job.idleChecks = 0;
      await post(item);
      this.update(job, { sending: false, sendingId: undefined, items: job.state.items.filter((entry) => entry.id !== id) });
    } catch (error) {
      this.update(job, { sending: false, sendingId: undefined });
      throw error;
    }
  }

  pause(key: string, reason = '队列已暂停') {
    const job = this.jobs.get(key);
    if (job) this.update(job, { paused: reason });
  }

  resume(key: string) {
    const job = this.jobs.get(key);
    if (!job) return;
    // A user-initiated resume is still subject to the running-session check.
    job.ready = true;
    this.update(job, { paused: undefined });
    this.schedule(0);
  }

  private update(job: SessionQueue, patch: Partial<QueueState>) {
    job.version++;
    job.state = { ...job.state, ...patch };
    if (!job.state.items.length) {
      this.jobs.delete(job.key);
      if (!this.jobs.size) {
        clearTimeout(this.timer);
        this.dispose?.();
        this.dispose = undefined;
      }
    }
    this.subscribers.forEach((listener) => listener());
  }

  private listen() {
    if (this.dispose) return;
    const offFrame = this.client.chat.onFrame(this.frame);
    const offState = this.client.conn.onState((state) => {
      for (const job of this.jobs.values()) {
        if (!sameConnection(job,state)) this.pause(job.key, '已切换连接，待发消息已暂停');
      }
      if (state.status === 'connected') this.schedule(500);
    });
    this.dispose = () => { offFrame(); offState(); };
    this.schedule(4_000);
  }

  private frame = (frame: Frame) => {
    if (!frame.sessionId) return;
    for (const job of this.jobs.values()) {
      if (job.sessionId !== frame.sessionId) continue;
      if ((frame.kind === 'complete' && frame.aborted) || frame.kind === 'cf_canceled' || frame.kind === 'protocol_error' || frame.kind === 'error') {
        job.remoteQueued = false;
        if (!job.state.paused) this.pause(job.key, '任务已停止或出错，队列已暂停');
      } else if (frame.kind === 'cf_interject_delivered') {
        if (job.ready) this.schedule(100);
      } else if (frame.kind === 'complete') {
        job.lastEvent = Date.now();
        job.ready = true;
        job.remoteQueued = false;
        job.version++;
        this.schedule(350);
      } else if (['cf_queued', 'cf_dispatched', 'cf_interject_fallback', 'cf_interject_redirected', 'stream_delta', 'tool_use', 'text', 'thinking'].includes(frame.kind ?? '')) {
        job.lastEvent = Date.now();
        job.remoteQueued = frame.kind === 'cf_queued';
        job.idleChecks = 0;
        job.ready = false;
        job.version++;
      }
    }
  };

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (![...this.jobs.values()].some((job) => !job.state.paused)) return;
    this.timer = setTimeout(() => void this.check(), delay);
  }

  private async check() {
    if (this.checking) return;
    this.checking = true;
    try {
      const candidates = [...this.jobs.values()].filter((job) =>
        !job.state.paused && !job.state.sending && !job.state.editing && !job.remoteQueued && (job.ready || Date.now() - job.lastEvent > 18_000),
      ).map((job) => ({ job, version: job.version }));
      if (!candidates.length) return;
      const connection = await this.client.conn.state();
      if (connection.status !== 'connected' || connection.outbox !== 0) return;
      const running = await this.client.api.running();
      for (const { job, version } of candidates) {
        if (!sameConnection(job,connection) || job.version !== version) continue;
        if (running.some((run) => run.sessionId === job.sessionId)) {
          job.idleChecks = 0;
          continue;
        }
        if (!job.ready && ++job.idleChecks < 2) continue;
        // The gateway may still turn the current turn's last steer into its own
        // fallback message. Never let the local FIFO race that acknowledgement.
        if (this.waitingForSteer?.(job.key)) continue;
        await this.deliver(job, version);
      }
    } catch {
      // A failed status check is never proof that a turn has finished.
    } finally {
      this.checking = false;
      this.schedule(4_000);
    }
  }

  private async deliver(job: SessionQueue, version: number) {
    const key = job.key;
    const next = job.state.items[0];
    if (!next) return;
    const project = (await this.client.api.projects()).find((p) => p.projectId === job.projectId);
    const warning = project && (project.localFolder ?? null) === job.folder ? await this.validateDelivery(job, next) : undefined;
    const current = await this.client.conn.state();
    if (job.version !== version || !sameConnection(job,current) || current.status !== 'connected' || current.outbox ||
        this.waitingForSteer?.(key)) return;
    if (!project || (project.localFolder ?? null) !== job.folder) {
      this.pause(key, '项目目录已更改，请将待发消息移回输入框后确认');
      return;
    }
    if (warning) {
      this.pause(key, warning);
      return;
    }
    if (this.client.platform === 'desktop' && job.folder && current.host && current.host.state !== 'ready') return;
    const { content, options } = promptPayload(next.prompt, next.prefs);
    this.update(job, { sending: true, sendingId: next.id });
    try {
      const id = await this.client.chat.send(job.sessionId, content, options);
      job.lastEvent = Date.now();
      job.idleChecks = 0;
      job.ready = false;
      const receiver = this.recipients.get(key);
      this.update(job, { sending: false, sendingId: undefined, items: job.state.items.filter((entry) => entry.id !== next.id) });
      const requeue = this.recovery(job.owner, job.sessionId, job.projectId, job.folder, next.prompt, next.prefs, undefined, job.origin);
      if (receiver) receiver(id, next.prompt, requeue);
      else {
        this.onDetachedSend?.(key, id, next.prompt, requeue);
        this.client.chat.unwatch(job.sessionId);
      }
    } catch {
      this.update(job, { sending: false, sendingId: undefined, paused: '发送失败，点击继续重试' });
    }
  }
}

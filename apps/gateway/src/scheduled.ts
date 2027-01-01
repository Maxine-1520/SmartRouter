import { shortTitle } from './session-title.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { UpstreamError } from './cloudcli.js';
import { guidanceFor, hostGuidance, projectInput, serverGuidance } from './hostssh.js';
import { NotFound } from './ownership.js';
import type { Gateway } from './server.js';
import { sessionOptions } from './session-policy.js';
import { applyCloudContext, requestedContext, resolveRunContext } from './run-context.js';
import { atomicWrite, digestOf, policyOf, providerDenied, sessionTemplate, type KeyRecord } from './state.js';

export interface ScheduledMessage {
  id: string;
  sessionId: string;
  projectId?: string;
  content: string;
  options?: Record<string, unknown>;
  scheduledFor: string;
  status: string;
  failureReason?: string | null;
  createdAt?: string;
}

interface Plan extends ScheduledMessage {
  keyId: string;
  keyCreatedAt: number;
  provider: 'claude' | 'codex';
  projectId: string;
  projectPath: string;
  folderRevision: number;
  /** 6A 的旧计划未记录上下文版本，仍按派发时的策略重新解析。 */
  contextRevision?: number;
  hostAllowed: boolean;
  hostIdentity?: string;
  mobile: boolean;
  status: 'pending' | 'sending' | 'failed';
}

type Context = Pick<Gateway, 'state' | 'cloud' | 'ownership' | 'admission' | 'hub' | 'hostSsh' | 'busy' | 'stopGuard'> & Partial<Pick<Gateway, 'cloudModelLimit' | 'knownModelLimit'>>;
type ScheduleInput = Pick<Plan, 'sessionId' | 'projectPath' | 'projectId' | 'provider' | 'mobile' | 'scheduledFor' | 'content' | 'folderRevision'>;

function hostIdentity(host: NonNullable<KeyRecord['host']>) {
  return digestOf(JSON.stringify([host.username, host.hostname, host.hostKey, host.port]));
}

/**
 * CloudCLI 的定时发送不会回到网关鉴权。新计划按条原子保存，派发前才附加本机说明。
 * 先落盘 sending 标记，再发给上游。中途断电时无法证明上游没收到，恢复后不自动重发。
 */
export class ScheduledQueue {
  private readonly dir: string;
  private readonly plans = new Map<string, Plan>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private readonly checking = new Set<string>();

  constructor(stateDir: string, private readonly ctx: Context, private readonly log: (message: string) => void) {
    this.dir = join(stateDir, 'scheduled');
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir)) {
      if (!/^sr-[a-f0-9-]{36}\.json$/.test(name)) continue;
      const plan = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as Plan;
      if (name !== plan.id + '.json' || !['pending', 'sending', 'failed'].includes(plan.status)) throw new Error('定时消息记录无效');
      if (plan.status === 'sending') this.save({ ...plan, status: 'failed', failureReason: '网关重启，无法确认是否已发出，请检查对话后手动处理' });
      else this.plans.set(plan.id, plan);
    }
  }

  private changed(plan: Plan) {
    const owner = this.ctx.state.ownerOfProject(plan.projectPath);
    if (owner?.id === plan.keyId && !owner.revokedAt && owner.createdAt === plan.keyCreatedAt) {
      this.ctx.hub.notifyAll(plan.keyId, { kind: 'scheduled_messages_changed', sessionId: plan.sessionId });
    }
  }

  private save(plan: Plan) {
    atomicWrite(join(this.dir, plan.id + '.json'), JSON.stringify(plan));
    this.plans.set(plan.id, plan);
    this.changed(plan);
  }

  private remove(plan: Plan) {
    unlinkSync(join(this.dir, plan.id + '.json'));
    this.plans.delete(plan.id);
    this.changed(plan);
  }

  create(key: KeyRecord, input: ScheduleInput, options: unknown, knownLimit?: number) {
    const context = resolveRunContext(this.ctx.state, key.id, input.provider, options, knownLimit);
    const policy = policyOf(key);
    const host = policy.host && !(input.provider === 'codex' && policy.codexWorkspaceOnly) && key.host;
    const useHost = host && this.ctx.state.folderOf(key.id, input.projectPath) && (!input.mobile || this.ctx.hub.hostOnline(key.id));
    const plan: Plan = {
      ...input, id: 'sr-' + randomUUID(), keyId: key.id, keyCreatedAt: key.createdAt, contextRevision: context.contextRevision,
      createdAt: new Date().toISOString(), status: 'pending',
      options: { ...sessionOptions(key, input.provider, options), ...requestedContext(options, context) },
      hostAllowed: policy.host, hostIdentity: useHost && host ? hostIdentity(host) : undefined,
    };
    this.save(plan);
    return plan;
  }

  suspend(keyId: string) {
    for (const plan of this.plans.values()) {
      if (plan.keyId === keyId && plan.status === 'pending') {
        this.save({ ...plan, status: 'failed', failureReason: '用户身份或凭据已变化，请核对后重新安排' });
      }
    }
  }

  list(keyId: string, sessionId?: string) {
    return [...this.plans.values()].filter((p) => p.keyId === keyId && (!sessionId || sessionId === p.sessionId));
  }

  /** 已归档会话可能已无法再从 CloudCLI 查询。网关计划按创建时的 Key 和项目身份核对。 */
  async cancel(key: KeyRecord, sessionId: string, id: string) {
    const plan = this.plans.get(id);
    if (!plan) return false;
    if (plan.keyId !== key.id || plan.keyCreatedAt !== key.createdAt || plan.sessionId !== sessionId) throw new NotFound('定时消息');
    const projects = await this.ctx.ownership.allProjects(0);
    const current = this.ctx.state.byDigest(key.digest);
    if (current !== key || !current.projects.includes(plan.projectPath) ||
        !projects.some((p) => p.projectId === plan.projectId && p.path === plan.projectPath)) throw new NotFound('定时消息');
    const latest = this.plans.get(id);
    if (latest?.status === 'sending') throw new UpstreamError(409, '定时消息正在派发', 'SCHEDULE_SENDING');
    if (latest !== plan) throw new NotFound('定时消息');
    this.remove(plan);
    return true;
  }

  start() {
    this.stopped = false;
    this.timer = setInterval(() => void this.runDue(), 1000);
    this.timer.unref();
    void this.runDue();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  async runDue(now = Date.now()) {
    if (this.stopped || this.checking.size >= 4) return;
    // 同一会话按时间依次派发。单个上游慢响应不能堵住其他会话，也不并发打开无限检查。
    const due = [...this.plans.values()].filter((p) => p.status === 'pending' && Date.parse(p.scheduledFor) <= now);
    const first = new Map<string, Plan>();
    for (const plan of due.sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor))) {
      if (!first.has(plan.sessionId)) first.set(plan.sessionId, plan);
    }
    const pending = first.values();
    const worker = async () => {
      for (const plan of pending) {
        if (this.stopped) return;
        if (this.checking.has(plan.sessionId) || this.plans.get(plan.id) !== plan) continue;
        this.checking.add(plan.sessionId);
        try {
          await this.deliver(plan);
        } catch (err) {
          const current = this.plans.get(plan.id);
          if (!current) continue; // 校验期间已被取消
          const reason = err instanceof UpstreamError && ['SCHEDULE_INVALID', 'SCHEDULE_REJECTED', 'INVALID_OPTIONS'].includes(err.code) ? err.message
            : current.status === 'sending' ? '无法确认是否已发出，请检查对话后手动处理' : '无法核对上游状态，定时消息未派发';
          try {
            this.save({ ...current, status: 'failed', failureReason: reason });
            this.log('定时消息 ' + plan.id + ' 失败：' + reason);
          } catch (error) {
            this.log('无法更新定时消息：' + (error as Error).message);
          }
        } finally {
          this.checking.delete(plan.sessionId);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4 - this.checking.size, first.size) }, worker));
  }

  private current(plan: Plan) {
    const key = this.ctx.state.ownerOfProject(plan.projectPath);
    if (!key || key.revokedAt || !this.ctx.state.byDigest(key.digest) || key.id !== plan.keyId || key.createdAt !== plan.keyCreatedAt ||
        policyOf(key).nativeOnly || providerDenied(key, plan.provider) || policyOf(key).host !== plan.hostAllowed ||
        this.ctx.state.folderRevision(key.id, plan.projectPath) !== plan.folderRevision ||
        (plan.hostIdentity && (!key.host || plan.hostIdentity !== hostIdentity(key.host) ||
          (plan.provider === 'codex' && policyOf(key).codexWorkspaceOnly)))) {
      throw new UpstreamError(409, '项目归属、绑定版本或权限已变化，请核对后重新安排', 'SCHEDULE_INVALID');
    }
    return key;
  }

  private async deliver(plan: Plan) {
    const { sessionId, projectPath, keyId, provider } = plan;
    const { admission, hub, state, hostSsh, ownership, cloud } = this.ctx;
    const knownLimit = await this.ctx.cloudModelLimit?.(this.current(plan), provider, plan.options);
    this.current(plan);
    const initial = resolveRunContext(state, keyId, provider, { ...plan.options, contextRevision: plan.contextRevision }, knownLimit);
    if (this.ctx.busy(sessionId) || admission.isQueued(sessionId)) return;
    const session = await ownership.refreshSession(sessionId);
    if (session?.path !== projectPath || session.provider !== provider ||
        !(await ownership.allProjects(0)).some((p) => p.path === projectPath && p.projectId === plan.projectId)) {
      throw new UpstreamError(409, '原项目或会话已不可用，定时消息未派发', 'SCHEDULE_INVALID');
    }
    const running = await cloud.data<{ sessions: Array<{ sessionId: string }> }>('GET', '/api/providers/sessions/running');
    if (running.sessions.some((s) => s.sessionId === sessionId)) return;
    const send = await hub.gatewaySender();
    if (this.stopped || this.plans.get(plan.id) !== plan || this.ctx.busy(sessionId)) return;
    let sent: Promise<void> | undefined;
    let acquired = false;
    try {
      const started = await admission.tryStartAsync({
        keyId, sessionId, provider, enqueuedAt: Date.now(),
        dispatch: () => {
          acquired = true;
          // 等待中央名额时可能取消或撤权。最后一次同步校验、标记 sending、实际发送之间不允许 await。
          if (this.stopped || this.plans.get(plan.id) !== plan) {
            admission.release(sessionId);
            return;
          }
          const key = this.current(plan);
          const host = plan.hostIdentity && key.host;
          const folder = state.folderOf(key.id, projectPath);
          const alias = hostSsh.alias(keyId);
          const config = hostSsh.configPath(keyId);
          let content = plan.content;
          if (!content.trimStart().startsWith('/')) {
            const local = host && folder ? { host: host.hostname, folder, ssh: 'ssh -F ' + config + ' ' + alias } : undefined;
            const fallback = host && folder ? hostGuidance(host, folder, config, alias) : serverGuidance(Boolean(folder) && plan.mobile);
            const guidance = guidanceFor(sessionTemplate(key, sessionId), fallback, projectPath, local);
            content = projectInput(content + '\n\n' + guidance, key.projectPrompts?.[projectPath]);
          }
          const latest = provider === 'codex' && state.cloudContext?.codexContext && initial.model
            ? this.ctx.knownModelLimit?.(initial.model, key) ?? knownLimit : knownLimit;
          const context = resolveRunContext(state, keyId, provider, { ...plan.options, contextRevision: initial.contextRevision }, latest);
          const options = applyCloudContext(state, sessionOptions(key, provider, plan.options), context);
          this.save({ ...plan, status: 'sending' });
          this.ctx.stopGuard.cancel(sessionId);
          hub.runDispatched(sessionId, keyId, key.pendingTitles?.[sessionId] === projectPath ? shortTitle(plan.content) : undefined);
          hub.announceContext(keyId, sessionId, context);
          sent = send({ type: 'chat.send', sessionId, content, options }, true);
        },
      });
      if (!started || !sent) return; // 等待名额时仍可查看和取消
      await sent;
    } catch (error) {
      if (acquired) admission.release(sessionId);
      throw error;
    }
    this.remove(plan);
    if (state.ownerOfProject(projectPath)?.id === keyId) {
      hub.notifyWatchers(keyId, sessionId, { kind: 'cf_user_message', sessionId, content: plan.content, clientMessageId: plan.id, attachments: [] });
    }
  }
}

import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GatewayClient } from '../src/main/gateway';
import { parseTicket } from '../src/main/ticket';
import { validKeyPolicy } from '../src/shared/key-policy';
import type { Frame, HistoryPage, Me, Project, Provider, ProviderOption, SendOptions } from '../src/shared/types';

export const liveEnabled = (env: NodeJS.ProcessEnv) => env.CF_LIVE_AUTHORIZATION === 'ALLOW_PAID_TEST';

type Engine = 'native' | 'codex' | 'claude' | 'agy';
type Identity = Me & { providers: Provider[]; liveTest?: { instanceId: string; projectId: string } };
type Session = {
  sessionId: string; provider: Provider; engine?: string; isArchived?: boolean; projectPath?: string;
  project?: { projectId?: string; path?: string; isArchived?: boolean };
};
interface LoopbackFixture { root: string; waitMs?: number }

class Refused extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refused(reason);
}

/** 所有非秘密的目标参数必须在接触票据文件之前通过。不可从票据或服务器推断缺省值。 */
function target(env: NodeJS.ProcessEnv) {
  const {
    CF_TICKET_FILE: file, CF_LIVE_ORIGIN: origin, CF_LIVE_INSTANCE_ID: instanceId,
    CF_LIVE_AUTH_ID: authId, CF_LIVE_PROJECT_ID: projectId, CF_LIVE_ENGINE: engine, CF_LIVE_MODEL: model,
  } = env;
  check(file && isAbsolute(file), '缺少绝对路径 CF_TICKET_FILE');
  const host = origin?.match(/^https:\/\/([0-9.]+)(?::([1-9]\d{0,4}))?$/);
  check(origin && host && isIPv4(host[1]!) && Number(host[2] ?? 443) <= 65535, 'CF_LIVE_ORIGIN 必须为精确的 HTTPS 网关地址');
  check(instanceId && /^[0-9a-f]{32}$/.test(instanceId), 'CF_LIVE_INSTANCE_ID 无效');
  check(authId && /^[0-9a-f]{16}$/.test(authId), 'CF_LIVE_AUTH_ID 无效');
  check(projectId && /^[\w-]{1,2048}$/.test(projectId), 'CF_LIVE_PROJECT_ID 无效');
  check(engine === 'native' || engine === 'codex' || engine === 'claude' || engine === 'agy', 'CF_LIVE_ENGINE 无效');
  const valid = engine === 'claude' ? /^[\w./-]{1,150}(?:\[1m\])?$/i : /^[\w./-]{1,150}$/;
  check(model && valid.test(model), 'CF_LIVE_MODEL 无效');
  return { file, origin, instanceId, authId, projectId, engine: engine as Engine,
    provider: (engine === 'native' ? 'codex' : engine) as Provider, model };
}
type Target = ReturnType<typeof target>;

/** 在线检查不代发插话，也不在派发状态未知时补发。VS Code 连接方式不接收本机回连。 */
class ProbeClient extends GatewayClient {
  unexpectedSend = false;
  override send(): string {
    this.unexpectedSend = true;
    return '';
  }

  submit(sessionId: string, token: string, options: SendOptions) {
    this.watch(sessionId);
    return super.send(sessionId, '请勿使用工具或执行其他操作。只回复以下字符串，原样输出且不加标点：' + token,
      options, this.ticket.id);
  }

  disconnect() {
    const socket = (this as unknown as { ws?: { terminate(): void } }).ws;
    check(socket, '没有可断开的连接');
    socket.terminate();
  }
}

function matchesSession(row: Session, t: Target, path: string, created: boolean) {
  const location = created && t.engine !== 'native' ? row.projectPath : row.project?.path;
  return row.provider === t.provider && (t.engine === 'native' ? row.engine === 'native' : row.engine === undefined) &&
    !row.isArchived && !row.project?.isArchived && location === path &&
    (row.project?.projectId === undefined || row.project.projectId === t.projectId);
}

class Probe {
  private limit = Date.now() + 175_000;
  private phase = '实例核验';
  private path?: string;
  private created?: string;
  private attempted = false;
  private confirmed = false;
  private sent?: string;
  private revision?: number;
  private failed = false;
  private dispatched = false;
  private context = false;
  private disconnected = false;
  private reconnected = false;
  private completed = false;
  private cut = false;
  private readonly token = 'SR' + randomBytes(8).toString('hex');

  constructor(private readonly t: Target, private readonly client: ProbeClient, private readonly fixture?: LoopbackFixture) {
    client.on('state', () => {
      const state = client.state();
      if (state.status === 'connected') {
        if (state.keyId !== t.authId || state.origin !== t.origin || state.policy?.host !== false) this.failed = true;
        if (this.disconnected) this.reconnected = true;
      } else if (state.status === 'reconnecting') {
        if (!this.cut || this.reconnected) this.failed = true;
        this.disconnected = true;
      } else if (state.status === 'disconnected') this.failed = true;
    });
    client.on('frame', (f: Frame) => {
      if (f.kind === 'cf_policy' && (!validKeyPolicy(f.policy) || f.policy.host)) this.failed = true;
      if (!this.created || f.sessionId !== this.created) return;
      if (['protocol_error', 'cf_error', 'cf_canceled', 'error', 'permission_request'].includes(f.kind ?? '')) this.failed = true;
      if (f.kind === 'cf_dispatched' && this.sent && f.clientMessageId === this.sent) this.dispatched = true;
      if (this.sent && f.kind === 'cf_run_context') {
        if (f.engine !== t.engine || f.model !== t.model || f.contextRevision !== this.revision) this.failed = true;
        else this.context = true;
      }
      if (this.reconnected && (f.kind === 'complete' || (f.kind === 'chat_subscribed' && f.isProcessing === false))) {
        this.completed = true;
      }
    });
  }

  private async until(done: () => boolean | Promise<boolean>, ms: number, pause = 30) {
    const end = Math.min(this.limit, Date.now() + (this.fixture?.waitMs ?? ms));
    for (;;) {
      this.healthy();
      if (await done()) return;
      check(Date.now() < end, this.phase + '超时');
      await delay(this.fixture ? 10 : pause);
    }
  }

  private healthy() {
    check(!this.failed && !this.client.unexpectedSend, this.phase + '时连接、权限或模型未通过核验');
  }

  private request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) {
    check(Date.now() < this.limit, this.phase + '超时');
    return this.client.http<T>(method, path, body, 6_000);
  }

  private async identity() {
    const me = await this.request<Identity>('GET', '/v1/me');
    check(me.keyId === this.t.authId && me.liveTest?.instanceId === this.t.instanceId &&
      me.liveTest.projectId === this.t.projectId, '网关未确认指定的实例、测试 Key 和项目');
    check(validKeyPolicy(me.policy) && !me.policy.host, '测试必须明确关闭本机回连');
    return me;
  }

  private async project() {
    const { projects } = await this.request<{ projects: Project[] }>('GET', '/v1/projects');
    const found = projects.filter(p => p.projectId === this.t.projectId);
    const project = found[0];
    check(found.length === 1 && project?.path && projects.filter(p => p.path === project.path).length === 1 &&
      (!this.path || this.path === project.path), '未找到唯一且归属不变的测试项目');
    check(project.localFolder === null && project.folderRevision === 0, '一次性项目不能有本机绑定记录');
    return project;
  }

  private async preflight() {
    const t = this.t;
    const me = await this.identity();
    check(Array.isArray(me.providers) && me.providers.includes(t.provider) && (t.engine === 'native' ? me.policy?.native : !me.policy?.nativeOnly),
      '测试 Key 未开通指定引擎');
    this.phase = '检查引擎和模型';
    const providers = await this.request<{ providers: ProviderOption[] }>('GET', '/v1/providers?agy=1');
    const selected = providers.providers.filter(p => p.id === t.provider);
    check(selected.length === 1 && selected[0]?.ready === true, '指定引擎未就绪');
    const suffix = t.engine === 'native' ? '&native=1' : '';
    const models = await this.request<{ provider: Provider; models: { OPTIONS: Array<{ value: string }> } }>(
      'GET', '/v1/models?provider=' + t.provider + suffix);
    check(models.provider === t.provider && models.models.OPTIONS.some(m => m.value === t.model), '指定模型不在该引擎的可用列表');
    this.phase = '建立无回连连接';
    this.client.start();
    await this.until(() => this.client.state().status === 'connected', 20_000);
    this.phase = '检查一次性项目';
    const fresh = await this.identity();
    check(fresh.mine.active === 0 && fresh.mine.queued === 0, '测试 Key 仍有运行或排队任务');
    const project = await this.project();
    this.path = project.path;
    const page = await this.request<{ sessions: unknown[]; total: number; hasMore: boolean }>(
      'GET', '/v1/projects/' + t.projectId + '/sessions?limit=1&offset=0');
    check(!project.sessions?.length && !project.sessionMeta?.total && page.total === 0 && page.hasMore === false &&
      Array.isArray(page.sessions) && page.sessions.length === 0, '一次性项目已有会话或无法确认空项目');
    this.healthy();
  }

  private async ownership() {
    const current = await this.identity();
    const project = await this.project();
    const info = await this.request<Session>('GET', '/v1/sessions/' + this.created);
    check(info.sessionId === this.created && matchesSession(info, this.t, project.path, false), '会话身份、引擎或项目归属未通过核验');
    return current;
  }


  private async exercise() {
    await this.preflight();
    const t = this.t;
    this.phase = '新建专用会话';
    this.attempted = true;
    const row = await this.request<Session>('POST', '/v1/sessions', {
      projectId: t.projectId, provider: t.provider, ...(t.engine === 'native' ? { engine: 'native' } : {}),
    });
    check(typeof row.sessionId === 'string' && /^[\w-]{8,80}$/.test(row.sessionId) &&
      matchesSession(row, t, this.path!, true), '未能确认创建响应来自指定项目和引擎');
    this.created = row.sessionId;
    this.phase = '核验新会话';
    const history = '/v1/sessions/' + this.created + '/messages?offset=0&limit=';
    const me = await this.ownership();
    const empty = await this.request<HistoryPage>('GET', history + '1');
    check(empty.total === 0 && empty.hasMore === false && Array.isArray(empty.messages) && !empty.messages.length,
      '不能向已有记录或无法确认历史的会话发送');
    this.confirmed = true;
    this.healthy();
    check(me.mine.active === 0 && me.mine.queued === 0 && Array.isArray(me.providers) && me.providers.includes(t.provider) &&
      (t.engine === 'native' ? me.policy?.native : !me.policy?.nativeOnly) &&
      me.contextRevision !== undefined && me.contextRevision === this.client.state().contextRevision,
      '发送前任务、权限或上下文版本不符合要求');
    this.phase = '派发';
    this.revision = me.contextRevision;
    this.sent = this.client.submit(this.created, this.token, {
      model: t.model, permissionMode: 'default', folderRevision: 0, contextRevision: me.contextRevision,
    });
    await this.until(() => this.dispatched && this.context, 60_000);
    check(this.client.state().outbox === 0, '派发后发件箱未清空');
    this.phase = '强制重连';
    this.cut = true;
    this.client.disconnect();
    await this.until(() => this.disconnected, 5_000);
    await this.until(() => this.reconnected && this.client.state().status === 'connected', 30_000);
    this.phase = '等待重连后的结束通知';
    await this.until(() => this.completed, 90_000);
    this.phase = '历史回读';
    await this.ownership();
    await this.until(async () => {
      const page = await this.request<HistoryPage>('GET', history + '50');
      return page.messages.some(f => f.kind === 'text' && f.role === 'assistant' &&
        (!f.sessionId || f.sessionId === this.created) && typeof f.content === 'string' && f.content.trim() === this.token);
    }, 30_000, 1500);
    this.healthy();
    const state = this.client.state();
    check(state.status === 'connected' && state.outbox === 0, '重连后的连接或发件箱不符合要求');
  }

  private async archive() {
    this.phase = '归档';
    this.limit = Date.now() + (this.fixture?.waitMs ?? 55_000);
    // 只处理本轮确认新建的会话。即使派发超时，也不能停止同 Key 其他运行中的任务。
    await this.ownership();
    type Entry = { sessionId: string; projectId?: string };
    const idle = async () => {
      const { running, queued } = await this.request<{ running: Entry[]; queued: Entry[] }>('GET', '/v1/running');
      const tasks = [...running, ...queued].filter(s => s.sessionId === this.created);
      check(tasks.every(s => s.projectId === this.t.projectId), '运行中的会话归属不明');
      return !tasks.length;
    };
    if (!(await idle())) {
      // 可能已入队但回执在断线时丢失。等待原客户端重连，只核实和取消本轮任务，不能补发。
      const end = Math.min(this.limit, Date.now() + 12_000);
      while (this.client.state().status === 'reconnecting' && Date.now() < end) await delay(50);
      await this.ownership();
      if (!(await idle())) {
        const state = this.client.state();
        check(this.sent && state.status === 'connected' && state.policy?.host === false, '存在未确认的任务');
        this.client.abort(this.created!);
        while (!(await idle())) await delay(this.fixture ? 20 : 800);
      }
    }
    await this.ownership();
    const result = await this.request<{ sessionId: string; archived?: boolean; action?: string; deletedFromDisk?: boolean }>(
      'DELETE', '/v1/sessions/' + this.created);
    check(result.sessionId === this.created && result.deletedFromDisk !== true && (result.archived === true ||
      (result.action === 'archived' && result.deletedFromDisk === false)), '归档未确认');
  }

  async run() {
    let failure = '';
    try {
      await this.exercise();
    } catch (error) {
      // HTTP、WSS、文件和 JSON 错误可能包含地址、请求正文或票据。只提交本地固定文案给测试框架。
      failure = error instanceof Refused ? error.message : this.phase + '失败';
    }
    try {
      if (this.confirmed) await this.archive();
      else if (this.attempted) failure += '。尚未确认新会话，已跳过归档，请人工检查专用项目';
    } catch {
      failure = (failure ? failure + '。' : '') + '未能确认归档，请人工检查专用项目';
    } finally {
      this.client.stop();
    }
    if (failure) throw new Refused(failure);
  }
}

/** 在线入口不接收自定义根证书。离线夹具只能使用 IPv4 回环。 */
export async function runLive(env: NodeJS.ProcessEnv, fixture?: LoopbackFixture) {
  if (!liveEnabled(env)) return 'skipped';
  try {
    const t = target(env);
    check(!fixture || new URL(t.origin).hostname === '127.0.0.1', '离线夹具仅允许本机回环');
    const stat = lstatSync(t.file);
    check(stat.isFile() && stat.size > 0 && stat.size <= 8192, '票据必须是独立的小型普通文件');
    const ticket = parseTicket(readFileSync(t.file, 'utf8'));
    check(ticket.origin === t.origin && ticket.id === t.authId, '票据与指定的来源或测试 Key 不匹配');
    const client = new ProbeClient(ticket, fixture ? [fixture.root] : undefined, 'vscode');
    await new Probe(t, client, fixture).run();
    return 'passed';
  } catch (error) {
    throw new Error(error instanceof Refused ? error.message : '联调设置或测试票据不可用');
  }
}

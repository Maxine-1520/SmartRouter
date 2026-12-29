import { UpstreamError } from './cloudcli.js';
import { NotFound, type CloudProject } from './ownership.js';
import type { ScheduledMessage } from './scheduled.js';
import type { Gateway } from './server.js';
import { policyOf, type KeyRecord } from './state.js';

export interface FolderBlocker {
  kind: 'running' | 'queued' | 'scheduled' | 'sending';
  sessionId: string;
  scheduleId?: string;
  scheduledFor?: string;
}

const reasons = { running: '运行中', queued: '排队中', scheduled: '定时消息', sending: '待派发' };

export function folderBusy(blockers: FolderBlocker[]) {
  const names = blockers.slice(0, 6).map((b) => reasons[b.kind] + ' ' + b.sessionId + (b.scheduleId ? ' (' + b.scheduleId + ')' : ''));
  return {
    code: 'FOLDER_BUSY', blockers,
    message: '请先结束或取消以下任务：' + names.join('、') + (blockers.length > names.length ? ' 等 ' + blockers.length + ' 项' : ''),
  };
}

export function folderConflict() {
  return new UpstreamError(409, '本机目录绑定已变化，请刷新项目并确认后重试', 'FOLDER_REVISION_CONFLICT');
}

type Context = Pick<Gateway, 'state' | 'ownership' | 'admission' | 'hub' | 'interjections' | 'schedules' | 'cloud' | 'agy' | 'native'>;

export class ProjectFolders {
  /** 从抓取本地任务快照到最终提交，新消息和计划不能再进入这个项目。 */
  private readonly changing = new Set<string>();

  constructor(private readonly ctx: Context) {}

  isChanging(path: string) { return this.changing.has(path); }

  check(key: KeyRecord, path: string, revision: number) {
    const current = this.ctx.state.byDigest(key.digest);
    if (current !== key || !current.projects.includes(path)) throw new NotFound('项目');
    if (!policyOf(current).host) throw new UpstreamError(403, '本机回连未启用', 'HOST_DISABLED');
    if (this.ctx.state.folderRevision(key.id, path) !== revision) throw folderConflict();
  }

  async change(key: KeyRecord, project: CloudProject, folder: string | null, expected: unknown): Promise<FolderBlocker[]> {
    const path = project.path;
    // 旧客户端仅可首次选择。解绑及第二次选择必须显式比较版本，避免 A→B→A 误覆盖。
    const revision = expected === undefined && folder !== null ? 0 : expected;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || this.changing.has(path)) throw folderConflict();
    this.check(key, path, revision);
    this.changing.add(path);
    try {
      let blockers: FolderBlocker[];
      let projects: CloudProject[];
      try {
        blockers = await this.blockers(key, path);
        projects = await this.ctx.ownership.allProjects(0);
      } catch {
        throw new UpstreamError(503, '无法核对项目、运行或定时任务，原绑定未更改，请稍后重试', 'FOLDER_CHECK_FAILED');
      }
      this.check(key, path, revision);
      if (!projects.some((p) => p.projectId === project.projectId && p.path === path)) throw new NotFound('项目');
      if (!blockers.length) this.ctx.state.setFolder(key.id, path, folder, revision);
      return blockers;
    } finally {
      this.changing.delete(path);
    }
  }

  private async blockers(key: KeyRecord, path: string) {
    const { admission, schedules, agy, native, hub, interjections, cloud, ownership } = this.ctx;
    const out: FolderBlocker[] = [];
    const candidates = new Map<string, FolderBlocker['kind']>();
    for (const id of hub.waitingToSend.values()) candidates.set(id, 'sending');
    for (const id of interjections.pendingSessions()) candidates.set(id, 'sending');
    for (const id of admission.queuedSessions(key.id)) candidates.set(id, 'queued');
    for (const id of admission.activeOf(key.id)) candidates.set(id, 'running');
    for (const run of agy.running()) if (run.keyId === key.id) candidates.set(run.sessionId, 'running');
    const addSchedule = (m: ScheduledMessage) => out.push({
      kind: 'scheduled', sessionId: m.sessionId, scheduleId: m.id, scheduledFor: m.scheduledFor,
    });
    for (const plan of schedules.list(key.id)) {
      if (plan.keyCreatedAt === key.createdAt && plan.projectPath === path && plan.status !== 'failed') addSchedule(plan);
    }
    // 旧 CloudCLI 计划中可能已经固化了 SSH 目录。先查待发，再查运行，覆盖转为运行中的任务。
    const legacy = await cloud.data<ScheduledMessage[]>('GET', '/api/scheduled-messages');
    const running = await cloud.data<{ sessions: Array<{ sessionId: string }> }>('GET', '/api/providers/sessions/running');
    if (!Array.isArray(legacy) || !Array.isArray(running?.sessions)) throw new Error('任务列表不可用');
    for (const run of running.sessions) candidates.set(run.sessionId, 'running');
    const matches = async (id: string) => {
      if (typeof id !== 'string' || !id) throw new Error('会话 ID 缺失');
      if (native.has(id)) return false;
      const projectPath = await ownership.sessionPath(id);
      if (!projectPath) throw new Error('会话归属不明');
      return projectPath === path;
    };
    for (const item of legacy) {
      if (!['failed', 'cancelled', 'completed', 'sent'].includes(item.status) && await matches(item.sessionId)) addSchedule(item);
    }
    for (const [sessionId, kind] of candidates) if (await matches(sessionId)) out.push({ kind, sessionId });
    return out;
  }
}

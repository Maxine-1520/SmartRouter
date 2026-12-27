import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { CloudCli } from './cloudcli.js';
type Frame = Record<string, unknown>;

interface RunningEntry {
  sessionId: string;
  background?: boolean;
  canInterrupt?: boolean;
  statusText?: string;
  tasks?: Array<{ taskId?: string }>;
}

export interface StopGuardContext {
  cloud: CloudCli;
  /** 经网关自有连接发给 CloudCLI */
  dispatch(frame: Frame): Promise<void>;
  /** 通知这把 Key 的在线客户端 */
  notify(keyId: string, frame: Frame): void;
  log(message: string): void;
  /** 各步骤的等待时间（毫秒），测试时缩短 */
  steps?: number[];
}

/**
 * 先通过 CloudCLI 重试和确认。仅当仍有匹配的 Codex SDK 进程时，才逐步发送系统信号。
 */
const DEFAULT_STEPS = [3_000, 8_000, 14_000, 20_000, 26_000, 32_000];
/** 每一步做什么（与默认的 steps 一一对应；steps 的最后一步总是判定失败） */
const ACTIONS = ['resend', 'resend', 'SIGINT', 'SIGTERM', 'SIGKILL', 'fail'] as const;

/**
 * 停止兜底：客户端点了停止（或网关因掉线停止任务）后，确认 CloudCLI 真的停了。
 *
 * 可能停不下来的情况：
 * - 这一轮已结束但后台任务还在跑，CloudCLI 认为"没有运行中的一轮"，chat.abort 被拒；
 * - interrupt() 失败，运行继续；
 * - 停止指令在网关与 CloudCLI 之间丢失。
 *
 * 最后通过打开的 rollout 文件及命令行同时核验归属。不会终止交互式终端或其他会话。
 */
export class StopGuard {
  private readonly guarding = new Map<string, { timer?: NodeJS.Timeout; thread?: string }>();

  constructor(private readonly ctx: StopGuardContext) {}

  /** alreadySent：停止指令已由客户端自己的连接发出，这里只负责复查。 */
  stop(sessionId: string, keyId: string, reason: string, alreadySent = false): void {
    if (!alreadySent) void this.ctx.dispatch({ type: 'chat.abort', sessionId }).catch(() => undefined);
    // 已在复查中：停止指令照发，复查流程不重复开
    if (this.guarding.has(sessionId)) return;
    const steps = this.ctx.steps ?? DEFAULT_STEPS;
    const guard: { timer?: NodeJS.Timeout; thread?: string } = {};
    this.guarding.set(sessionId, guard);
    const current = () => this.guarding.get(sessionId) === guard;
    void this.providerId(sessionId).then((id) => (guard.thread = id)).catch(() => undefined);
    const finish = (state: 'stopped' | 'failed' | 'unknown', error?: string) => {
      if (!current()) return;
      this.guarding.delete(sessionId);
      this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state, error });
    };
    const schedule = (step: number) => {
      if (!current()) return;
      const delay = steps[step]! - (step > 0 ? steps[step - 1]! : 0);
      guard.timer = setTimeout(() => void run(step), Math.max(0, delay));
      guard.timer.unref?.();
    };
    this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state: 'stopping' });
    const run = async (step: number) => {
      // 期间已被 cancel（新的一轮开始了）
      if (!current()) return;
      const action = step >= steps.length - 1 ? 'fail' : ACTIONS[Math.min(step, ACTIONS.length - 2)]!;
      const next = () => {
        if (step < steps.length - 1) schedule(step + 1);
      };
      let entry: RunningEntry | undefined;
      try {
        entry = await this.runningEntry(sessionId);
      } catch (error) {
        this.ctx.log(`停止复查失败 ${sessionId}：${(error as Error).message}`);
        // 无法确认正在执行的是被停止的那一轮时，不主动结束系统进程。
        if (step < steps.length - 1) return next();
        return finish('unknown', '无法确认是否已停止');
      }
      if (!current()) return;
      if (!entry) {
        if (step > 0) this.ctx.log(`会话 ${sessionId} 已停止（${reason}，第 ${step + 1} 次复查）`);
        return finish('stopped');
      }
      if (entry.canInterrupt === false && !entry.background) {
        return finish('failed', '这个对话正在服务器终端里直接运行，无法从这里停止');
      }
      if (action === 'resend') {
        this.ctx.log(`会话 ${sessionId} 在停止后仍在运行，重发停止（${reason}）`);
        if (!entry.background && entry.canInterrupt !== false) void this.ctx.dispatch({ type: 'chat.abort', sessionId }).catch(() => undefined);
        for (const task of entry.tasks ?? []) {
          if (typeof task.taskId === 'string') void this.ctx.dispatch({ type: 'chat.stop-task', sessionId, taskId: task.taskId }).catch(() => undefined);
        }
      } else if (action !== 'fail') {
        const thread = guard.thread ?? await this.providerId(sessionId).catch(() => undefined);
        if (!current()) return;
        const proc = thread && codexProcessOf(thread);
        if (proc && proc.sdk) {
          this.ctx.log(`会话 ${sessionId} 仍未停止，向 Codex 进程 ${proc.pid} 发送 ${action}（${reason}）`);
          const targets = action === 'SIGKILL' ? [...descendantsOf(proc.pid), proc.pid] : [proc.pid];
          for (const pid of targets) {
            try {
              process.kill(pid, action);
            } catch {
              /* 进程刚好已退出 */
            }
          }
          this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state: 'forcing' });
        } else {
          void this.ctx.dispatch({ type: 'chat.abort', sessionId }).catch(() => undefined);
        }
      } else {
        this.ctx.log(`会话 ${sessionId} 无法停止（${reason}）`);
        return finish('failed', '服务器上的任务没能停下来，请在管理端检查这台服务器');
      }
      next();
    };
    schedule(0);
  }

  /** 这个会话开始了新的一轮：之前的停止已经过去，不能把新的一轮当成"没停下来"再去停。 */
  cancel(sessionId: string) {
    clearTimeout(this.guarding.get(sessionId)?.timer);
    this.guarding.delete(sessionId);
  }

  close() {
    for (const guard of this.guarding.values()) clearTimeout(guard.timer);
    this.guarding.clear();
  }

  private async runningEntry(sessionId: string): Promise<RunningEntry | undefined> {
    const data = await this.ctx.cloud.data<{ sessions?: RunningEntry[] }>('GET', '/api/providers/sessions/running');
    return (data?.sessions ?? []).find((s) => s.sessionId === sessionId);
  }

  private async providerId(sessionId: string): Promise<string | undefined> {
    const id = (await this.ctx.cloud.data<{ sessionId?: string }>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`))?.sessionId;
    return id;
  }
}

/**
 * 正在写这段 Codex 对话记录的进程（只在 Linux 上可用）。CloudCLI 经 SDK 用 codex exec 运行，
 * 用户在终端里直接运行的交互式 codex 不带 exec（sdk 为 false，不会被强行结束）。
 */
function codexProcessOf(threadId: string): { pid: number; sdk: boolean } | undefined {
  if (process.platform !== 'linux' || !/^[\w-]{8,80}$/.test(threadId)) return undefined;
  const suffix = `-${threadId}.jsonl`;
  let pids: string[];
  try {
    pids = readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return undefined;
  }
  for (const pid of pids) {
    let args: string[];
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    } catch {
      continue;
    }
    if (!args[0] || !/(^|\/)codex$/.test(args[0])) continue;
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (target.endsWith(suffix) && target.includes('/rollout-')) return { pid: Number(pid), sdk: args.includes('exec') && (args.includes('--json') || args.includes('--experimental-json')) };
      } catch {
        /* 刚关闭 */
      }
    }
  }
  return undefined;
}

/** 一个进程启动的全部子孙进程（只在 Linux 上可用；SIGKILL 时一起结束，免得留下没人管的命令） */
function descendantsOf(root: number): number[] {
  if (process.platform !== 'linux') return [];
  const children = new Map<number, number[]>();
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        const list = children.get(ppid) ?? [];
        list.push(Number(name));
        children.set(ppid, list);
      } catch {
        /* 进程刚退出 */
      }
    }
  } catch {
    return [];
  }
  const out: number[] = [];
  const walk = (pid: number) => {
    for (const c of children.get(pid) ?? []) {
      if (out.includes(c)) continue;
      out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

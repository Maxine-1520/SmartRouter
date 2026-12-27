import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CloudCli } from './cloudcli.js';
import { codexLauncher, withCodexAppServer } from './codex-rpc.js';
import { INTERJECT_HOOK_PY } from './embedded.js';

type Frame = Record<string, unknown>;

export interface InterjectContext {
  cloud: CloudCli;
  stateDir: string;
  /** 通知这把 Key 的在线客户端 */
  notify(keyId: string, frame: Frame): void;
  /** 这一轮已经结束：请客户端把插话作为下一条消息发出（只发给一个在线客户端），没有在线客户端返回 false */
  fallback(keyId: string, frame: Frame): boolean;
  log(message: string): void;
  /** Codex 配置目录，默认 ~/.codex */
  codexHome?: string;
  /** Codex 程序（可执行文件或 codex.js），用来确认钩子已受信任；默认用 CloudCLI 自带的，false 表示不确认 */
  codexBin?: string | false;
}

interface Pending {
  id: string;
  clientMessageId: string;
  text: string;
  keyId: string;
  sessionId: string;
  /** 收件箱里的文件；null 表示还没拿到 Codex 会话 ID，只能等这一轮结束后作为下一条消息发出 */
  file: string | null;
  at: number;
  closing?: boolean;
}

export interface DeliveredInterjection {
  id: string;
  text: string;
  deliveredAt: number;
  native?: true;
}

const HOOK_TAG = 'smartrouter-interject.py';
const MAX_LOG = 200;
// Match interject_hook.py and the desktop size check. Keep room for Codex's
// hook wrapper and role notice (default output budget ~2500 tokens).
const fitsLegacyHook = (text: string) =>
  Buffer.byteLength(JSON.stringify([text.trim()]).replace(/[<>]/g, '000000'), 'utf8') <= 8_000;

/**
 * 运行期间的补充消息写入该会话的收件箱，由 Codex 在下一次 PostToolUse 或 Stop 钩子取走。
 * 网关跟踪投递情况。结束时仍没有被认领的消息由在线客户端改为普通消息发送。
 * Codex 只运行已确认的钩子；登记后通过 app-server 确认网关自己写入的命令。
 */
export class Interjections {
  private readonly pending = new Map<string, Pending>();
  private readonly lookups = new Map<string, Promise<string | undefined>>();
  private sequence = 0;
  private timer: NodeJS.Timeout | undefined;
  readonly inbox: string;
  private readonly logDir: string;
  readonly hookPath: string;

  constructor(private readonly ctx: InterjectContext) {
    this.inbox = join(ctx.stateDir, 'interject');
    this.logDir = join(ctx.stateDir, 'interjections');
    this.hookPath = join(ctx.stateDir, 'hooks', HOOK_TAG);
  }

  /** 更新 Codex 插话钩子，保留用户自己的钩子；配置无法解析时原样保留。 */
  install(): void {
    mkdirSync(this.inbox, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.hookPath), { recursive: true, mode: 0o700 });
    writeFileSync(this.hookPath, INTERJECT_HOOK_PY.replace('__INBOX__', JSON.stringify(this.inbox)), { mode: 0o700 });
    void this.installCodex().catch((error) => this.ctx.log('登记 Codex 插话钩子失败：' + (error as Error).message));
  }

  /**
   * 保留 || true。Python 找不到脚本时也会退出 2，Codex 会据此错误地继续工作。
   * 脚本万一不在（python3 找不到文件时正是退出码 2）会让这一轮无休止地继续，白白耗光额度。
   */
  private command(event: 'post' | 'stop') {
    return `python3 -I ${JSON.stringify(this.hookPath)} ${event} || true`;
  }

  /**
   * 在 ~/.codex/hooks.json 里登记插话钩子（保留用户自己的钩子），再确认信任：
   * Codex 只运行确认过的钩子，确认记录是 config.toml 里 hooks.state.<钩子>.trusted_hash。
   * 用 Codex 自己的 app-server 读出钩子的当前摘要并写入，不自己猜摘要算法、也不自己改 TOML。
   * 没装 Codex 时什么也不做。
   */
  async installCodex(): Promise<void> {
    const launcher = codexLauncher(this.ctx.codexBin);
    if (!launcher) return;
    const home = this.ctx.codexHome ?? join(homedir(), '.codex');
    const path = join(home, 'hooks.json');
    let config: Record<string, unknown> = {};
    if (existsSync(path)) {
      try {
        config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('不是对象');
      } catch (error) {
        this.ctx.log(`Codex 钩子配置无法解析，未登记插话钩子：${(error as Error).message}`);
        return;
      }
    }
    const hooks = (config.hooks && typeof config.hooks === 'object' && !Array.isArray(config.hooks) ? config.hooks : {}) as Record<string, unknown>;
    let changed = false;
    for (const [name, event] of [['PostToolUse', 'post'], ['Stop', 'stop']] as const) {
      const list = Array.isArray(hooks[name]) ? (hooks[name] as Array<Record<string, unknown>>) : [];
      // 只替换当前网关登记的命令。用户钩子即使同名或提到脚本，也应保持原样。
      const command = this.command(event);
      const others = list.flatMap((group) => {
        if (!Array.isArray(group?.hooks)) return [group];
        const filtered = group.hooks.filter((hook) => hook?.command !== command);
        if (filtered.length === group.hooks.length) return [group];
        return filtered.length ? [{ ...group, hooks: filtered }] : [];
      });
      // Codex 的 matcher 是正则；不写即匹配全部工具
      const next = [...others, { hooks: [{ type: 'command', command, timeout: 10 }] }];
      if (JSON.stringify(next) !== JSON.stringify(list)) {
        hooks[name] = next;
        changed = true;
      }
    }
    if (changed) {
      config.hooks = hooks;
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const tmp = path + '.smartrouter-tmp';
      writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: existsSync(path) ? statSync(path).mode & 0o777 : 0o600 });
      renameSync(tmp, path);
      this.ctx.log('已在 Codex 钩子配置中登记插话钩子');
    }
    const trusted = await trustCodexHooks(launcher, home, this.ctx.codexHome !== undefined, [this.command('post'), this.command('stop')]);
    if (trusted > 0) this.ctx.log(`已确认 Codex 信任插话钩子（${trusted} 个）`);
  }

  /** 接收一条插话。Codex 会话 ID 拿不到时（新会话刚启动）只登记，等这一轮结束作为下一条消息发出。 */
  async submit(keyId: string, sessionId: string, text: string, clientMessageId: string): Promise<void> {
    // Retries from another device must not create a second hook file.
    if ([...this.pending.values()].some((p) => p.keyId === keyId && p.sessionId === sessionId && p.clientMessageId === clientMessageId)) return;
    // A single device can send two steers in one millisecond. Keep lexical
    // inbox order independent of random suffixes and wall-clock corrections.
    this.sequence = Math.max(Date.now(), this.sequence + 1);
    const id = `${this.sequence.toString().padStart(14, '0')}-${Math.random().toString(16).slice(2, 10)}`;
    // 在查询原生 thread ID 之前登记。查询返回前也可能收到完成、停止或授权撤销。
    const item: Pending = { id, clientMessageId, text, keyId, sessionId, file: null, at: Date.now() };
    this.pending.set(id, item);
    this.ensureTimer();
    // Oversize input from an older client stays intact for the next turn.
    // Never let a later, shorter message overtake it.
    if (!fitsLegacyHook(text)) return;
    let lookup = this.lookups.get(sessionId);
    if (!lookup) {
      lookup = this.providerId(sessionId).finally(() => this.lookups.delete(sessionId));
      this.lookups.set(sessionId, lookup);
    }
    const providerId = await lookup;
    if (providerId && this.pending.has(id) && !item.closing) {
      for (const previous of this.pending.values()) {
        if (previous === item) break;
        if (previous.sessionId === sessionId && !previous.closing && !previous.file) return;
      }
      const dir = join(this.inbox, providerId);
      const file = join(dir, id + '.json');
      const tmp = join(dir, '.' + id + '.tmp');
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(tmp, JSON.stringify({ text }), { mode: 0o600 });
        renameSync(tmp, file);
        item.file = file;
      } catch {
        this.ctx.log(`会话 ${sessionId} 暂时无法写入插话，当前轮结束后将作为下一条消息发出`);
      }
    }
  }

  /** Called only after Codex acknowledges turn/steer on the owning server. */
  recordNative(keyId: string, sessionId: string, clientMessageId: string, text: string): void {
    if (!this.delivered(sessionId).some((item) => item.id === clientMessageId)) {
      this.record(sessionId, [{ id: clientMessageId, text, deliveredAt: Date.now(), native: true }]);
    }
    this.ctx.notify(keyId, { kind: 'cf_interject_delivered', sessionId, clientMessageIds: [clientMessageId] });
  }

  private async providerId(sessionId: string): Promise<string | undefined> {
    // 新会话的第一轮刚启动时 Codex 还没报告会话 ID，稍等重试
    for (let i = 0; i < 4; i++) {
      try {
        const id = (await this.ctx.cloud.data<{ sessionId?: string }>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`))?.sessionId;
        if (typeof id === 'string' && /^[\w-]{8,80}$/.test(id)) return id;
      } catch {
        /* 还没有 */
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return undefined;
  }

  private ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => this.check(), 1_000);
    this.timer.unref?.();
  }

  /** 文件被钩子认领即已送达。 */
  private check() {
    const delivered = new Map<string, Pending[]>();
    for (const p of this.pending.values()) {
      if (p.file && !existsSync(p.file)) {
        this.pending.delete(p.id);
        const key = p.keyId + '\n' + p.sessionId;
        delivered.set(key, [...(delivered.get(key) ?? []), p]);
      }
    }
    for (const list of delivered.values()) {
      const first = list[0]!;
      // The random internal ID is exclusively for the hook filename. The
      // transcript reconciles optimistic messages using their client IDs.
      this.record(first.sessionId, list.map((p) => ({ id: p.clientMessageId, text: p.text, deliveredAt: Date.now() })));
      this.ctx.notify(first.keyId, { kind: 'cf_interject_delivered', sessionId: first.sessionId, clientMessageIds: list.map((p) => p.clientMessageId) });
    }
    if (!this.pending.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 一轮结束（complete）：先看是否刚被认领；仍在收件箱里的收回，交给客户端作为下一条消息发出。 */
  sessionFinished(sessionId: string, aborted = false): void {
    // 用户点了停止：未送达的插话作废，不能停下来又自动发出去
    if (aborted) {
      for (const p of [...this.pending.values()]) {
        if (p.sessionId !== sessionId) continue;
        if (p.file) rmSync(p.file, { force: true });
        this.pending.delete(p.id);
      }
      return;
    }
    // 只收回本轮已登记的插话，不能把下一轮刚提交的补充消息误当作上一轮遗漏。
    const ended = [...this.pending.values()].filter((p) => p.sessionId === sessionId && !p.closing);
    for (const p of ended) p.closing = true;
    if (!ended.length) return;
    setTimeout(() => {
      this.check();
      const left = ended.filter((p) => this.pending.has(p.id));
      if (!left.length) return;
      const taken: Pending[] = [];
      for (const p of left) {
        if (p.file) {
          try {
            unlinkSync(p.file); // 收回；删除失败说明钩子刚好认领了，下一次检查会记为已送达
          } catch {
            continue;
          }
        }
        this.pending.delete(p.id);
        taken.push(p);
      }
      if (!taken.length) return;
      // Fallback is a send request for exactly one connected device. Inform
      // the other devices with IDs only, never another copy of the request.
      for (const keyId of new Set(taken.map((p) => p.keyId))) {
        const batch = taken.filter((item) => item.keyId === keyId);
        const clientMessageIds = batch.map((item) => item.clientMessageId);
        const frame = { kind: 'cf_interject_fallback', sessionId, clientMessageIds, content: batch.map((item) => item.text).join('\n\n') };
        if (this.ctx.fallback(keyId, frame)) this.ctx.notify(keyId, { kind: 'cf_interject_redirected', sessionId, clientMessageIds });
        else this.ctx.log(`会话 ${sessionId} 有 ${batch.length} 条插话未送达且客户端不在线，已丢弃`);
      }
    }, 1_500).unref?.();
  }

  /** 还有未送达插话的会话。 */
  pendingSessions(): string[] {
    return [...new Set([...this.pending.values()].map((p) => p.sessionId))];
  }

  /** 这把 Key 停止全部任务时：未送达的插话一并作废。 */
  dropForKey(keyId: string): void {
    for (const p of [...this.pending.values()]) {
      if (p.keyId !== keyId) continue;
      if (p.file) rmSync(p.file, { force: true });
      this.pending.delete(p.id);
    }
  }

  delivered(sessionId: string): DeliveredInterjection[] {
    try {
      return JSON.parse(readFileSync(this.logFile(sessionId), 'utf8')) as DeliveredInterjection[];
    } catch {
      return [];
    }
  }

  private logFile(sessionId: string) {
    return join(this.logDir, sessionId.replace(/[^\w-]/g, '_') + '.json');
  }

  private record(sessionId: string, items: DeliveredInterjection[]) {
    try {
      mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
      const list = [...this.delivered(sessionId), ...items].slice(-MAX_LOG);
      const file = this.logFile(sessionId);
      writeFileSync(file + '.tmp', JSON.stringify(list), { mode: 0o600 });
      renameSync(file + '.tmp', file);
    } catch (error) {
      this.ctx.log('记录插话失败：' + (error as Error).message);
    }
  }

  /** 清理空的收件箱目录（启动时）。 */
  sweep() {
    try {
      for (const name of readdirSync(this.inbox)) {
        const dir = join(this.inbox, name);
        try {
          // 网关重启前未送达的插话已无人跟踪，清掉，避免以后被意外送达
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* 忽略 */
        }
      }
    } catch {
      /* 目录还不存在 */
    }
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

interface CodexHookInfo {
  key?: string;
  command?: string;
  currentHash?: string;
  trustStatus?: string;
  isManaged?: boolean;
}

/**
 * 只信任与当前网关生成的命令完全相同且未托管的钩子，避免按文件名误匹配其他命令。
 * 20 秒内没完成就放弃（插话仍可用：这一轮结束后作为下一条消息发出）。
 */
export function trustCodexHooks(launcher: string[], home: string, setHome: boolean, commands: string[], timeoutMs = 20_000): Promise<number> {
  return withCodexAppServer(
    launcher,
    home,
    setHome,
    async (call) => {
      const listed = (await call('hooks/list', {})) as { data?: Array<{ hooks?: CodexHookInfo[] }> } | undefined;
      const value: Record<string, { trusted_hash: string }> = {};
      for (const entry of listed?.data ?? []) {
        for (const hook of entry.hooks ?? []) {
          if (!hook.key || !hook.currentHash || !commands.includes(String(hook.command ?? '')) || hook.isManaged || hook.trustStatus === 'trusted') continue;
          value[hook.key] = { trusted_hash: hook.currentHash };
        }
      }
      const count = Object.keys(value).length;
      if (count) await call('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }] });
      return count;
    },
    timeoutMs,
  );
}

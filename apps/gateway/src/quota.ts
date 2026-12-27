import { CodexRpcError, withCodexAppServer } from './codex-rpc.js';

/** 服务器上 Codex（ChatGPT 订阅）的额度：主窗口通常是 5 小时，次窗口通常是 1 周，窗口长度以 Codex 返回的为准。 */
export interface CodexQuotaView {
  state: 'available' | 'unavailable';
  /** 已用百分比 0–100 */
  primaryUsed?: number;
  /** 窗口长度（分钟） */
  primaryWindowMins?: number;
  /** 重置时间（毫秒时间戳） */
  primaryResetsAt?: number;
  secondaryUsed?: number;
  secondaryWindowMins?: number;
  secondaryResetsAt?: number;
  /** 订阅类型（plus、pro 等） */
  plan?: string;
  reason?: string;
  at: number;
  stale?: boolean;
  /** 没登录、或不是订阅登录：不再沿用上次的额度 */
  signedOut?: boolean;
}

/** 同时保留旧客户端认识的 .codex 字段。 */
export interface QuotaView extends CodexQuotaView {
  codex?: CodexQuotaView;
}

const ms = (seconds: unknown) => (typeof seconds === 'number' && Number.isFinite(seconds) ? seconds * 1000 : undefined);

export interface QuotaProbeOptions {
  onUpdate?: (view: QuotaView) => void;
  codex: () => Promise<CodexQuotaView | undefined>;
}

/** 仅响应手动刷新，合并并发查询。app-server 不会生成聊天或额外的 CloudCLI 项目。 */
export class QuotaProbe {
  private cache: QuotaView | undefined;
  /** 上次查询（无论成败）的时间：手动刷新至少间隔 20 秒 */
  private checkedAt = 0;
  private pending: Promise<QuotaView> | undefined;

  constructor(private readonly opts: QuotaProbeOptions) {}

  /** 当前缓存的数值（没有查过时为空），不触发查询。 */
  peek(): QuotaView | undefined {
    return this.cache;
  }

  /** 手动查询一次。20 秒内重复刷新直接返回上次结果；同时到来的多个请求只查询一次。 */
  refresh(): Promise<QuotaView> {
    if (this.cache && Date.now() - this.checkedAt < 20_000) return Promise.resolve(this.cache);
    if (!this.pending) {
      this.pending = Promise.resolve()
        .then(this.opts.codex)
        .catch((): CodexQuotaView => ({ state: 'unavailable', reason: 'Codex 额度查询失败', at: Date.now() }))
        .then((quota) => {
          this.checkedAt = Date.now();
          const previous = this.cache?.codex;
          let current: CodexQuotaView = quota ?? { state: 'unavailable', signedOut: true, reason: '服务器上没有安装 Codex', at: this.checkedAt };
          if (current.state !== 'available' && !current.signedOut && previous?.state === 'available') {
            current = { ...previous, stale: true, reason: current.reason };
          }
          const view: QuotaView = { ...current, codex: current };
          this.cache = view;
          try {
            this.opts.onUpdate?.(view);
          } catch {
            /* 连接已断开不影响额度缓存 */
          }
          return view;
        })
        .finally(() => (this.pending = undefined));
    }
    return this.pending;
  }
}

const AUTH_HINT = /auth|log ?in|sign ?in|credential/i;

/**
 * 经 Codex app-server 的 account/rateLimits/read 读 Codex 额度。没登录、用 API Key 登录（没有订阅额度）时给出原因。
 */
export async function readCodexQuota(launcher: string[], home: string, setHome: boolean, timeoutMs = 20_000): Promise<CodexQuotaView> {
  const at = Date.now();
  type Window = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null } | null | undefined;
  type Snapshot = { primary?: Window; secondary?: Window; planType?: string | null } | null | undefined;
  try {
    const result = await withCodexAppServer(
      launcher,
      home,
      setHome,
      async (call) => {
        try {
          return { limits: (await call('account/rateLimits/read', { excludeResetCreditDetails: true })) as { rateLimits?: Snapshot; rateLimitsByLimitId?: Record<string, Snapshot> | null } };
        } catch (error) {
          if (!(error instanceof CodexRpcError)) throw error;
          // 读不到额度时看看账户状态，给出能照着做的原因
          const account = (await call('account/read', {}).catch(() => undefined)) as { account?: { type?: string } | null } | undefined;
          return { error, account: account?.account };
        }
      },
      timeoutMs,
    );
    if (result.error) {
      const { error, account } = result;
      if (account?.type === 'apiKey') return { state: 'unavailable', reason: '服务器上的 Codex 用的是 API Key 登录，没有订阅额度', signedOut: true, at };
      if (account === null || AUTH_HINT.test(error.rpcMessage)) return { state: 'unavailable', reason: '服务器上的 Codex 还没登录：在服务器终端运行 codex login', signedOut: true, at };
      return { state: 'unavailable', reason: 'Codex 额度暂不可用：' + error.rpcMessage, at };
    }
    if (!result.limits) return { state: 'unavailable', reason: 'Codex 没有返回额度数据', at };
    const snap = result.limits.rateLimitsByLimitId?.codex ?? result.limits.rateLimits;
    if (!snap || (!snap.primary && !snap.secondary)) return { state: 'unavailable', reason: 'Codex 没有返回额度数据', at };
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
    return {
      state: 'available',
      primaryUsed: num(snap.primary?.usedPercent),
      primaryWindowMins: num(snap.primary?.windowDurationMins),
      primaryResetsAt: ms(snap.primary?.resetsAt),
      secondaryUsed: num(snap.secondary?.usedPercent),
      secondaryWindowMins: num(snap.secondary?.windowDurationMins),
      secondaryResetsAt: ms(snap.secondary?.resetsAt),
      plan: typeof snap.planType === 'string' && snap.planType !== 'unknown' ? snap.planType : undefined,
      at,
    };
  } catch (error) {
    return { state: 'unavailable', reason: 'Codex 额度查询失败：' + (error as Error).message, at };
  }
}

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CODEX_IMAGE_NANOS, CODEX_SEARCH_NANOS, openAiModelKey, priceOpenAiNanos, type Tokens } from './pricing.js';

export interface UsageRecord extends Tokens {
  /** API 消息 ID：同一条回复在记录里会写多行，按它去重 */
  id: string;
  ts: number;
  model: string;
  provider: 'codex';
  /** 图片生成、联网搜索等工具按次计费（纳美元）。 */
  fixedNanos?: number;
}

/** 用量面板"按模型"里这两项的名称 */
export const CODEX_IMAGE_MODEL = '图片生成';
export const CODEX_SEARCH_MODEL = '联网搜索';

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Codex 的用量：~/.codex/sessions/年/月/日/rollout-*.jsonl，每个文件是一段对话（含子代理），
 * 第一行 session_meta 记着工作目录（CloudCLI 用项目路径启动 Codex），之后每次请求写一行 token_usage_record
 * （按 response_id 去重）；更早的版本只有 token_count 事件，取其中的 last_token_usage、按累计值去重。
 * 文件只追加，按文件缓存已读位置。
 */
interface CodexFileCache {
  mtimeMs: number;
  offset: number;
  cwd: string | null;
  model: string;
  /** token_usage_record */
  records: Map<string, UsageRecord>;
  /** 旧版本的 token_count（文件里没有 token_usage_record 时才用） */
  counts: Map<string, UsageRecord>;
  /** 按次计费的工具调用：图片生成、联网搜索 */
  extras: Map<string, UsageRecord>;
  lastTotal: number;
  /** 最新一次请求占用的上下文（last_token_usage）与模型上下文窗口 */
  context: { used: number; total: number } | null;
}

type CodexUsage = { input_tokens?: unknown; cached_input_tokens?: unknown; cache_write_input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown };

/** OpenAI 的 input_tokens 含缓存命中与缓存写入，拆开后分别计费。 */
function codexTokens(u: CodexUsage): Tokens {
  const cacheRead = num(u.cached_input_tokens);
  const cacheWrite = num(u.cache_write_input_tokens);
  return { input: Math.max(0, num(u.input_tokens) - cacheRead - cacheWrite), output: num(u.output_tokens), cacheRead, cacheWrite, cacheWrite1h: 0 };
}

export class CodexUsageIndex {
  private readonly files = new Map<string, CodexFileCache>();

  constructor(private readonly root = join(homedir(), '.codex', 'sessions')) {}

  private jsonlFiles(dir: string, depth = 0): string[] {
    if (depth > 4 || !existsSync(dir)) return [];
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...this.jsonlFiles(p, depth + 1));
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(p);
    }
    return out;
  }

  private parse(cache: CodexFileCache, file: string, line: string) {
    const tool = line.includes('"item_completed"') && (line.includes('"image_gen.generation"') || line.includes('"web.search"'));
    if (!tool && !line.includes('"session_meta"') && !line.includes('"turn_context"') && !line.includes('token_')) return;
    let d: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
    try {
      d = JSON.parse(line);
    } catch {
      return;
    }
    const p = d.payload ?? {};
    const ts = Date.parse(d.timestamp ?? '') || 0;
    if (d.type === 'session_meta') {
      // 续接的对话会再写一行较简略的 session_meta，只取第一行的工作目录
      if (cache.cwd === null && typeof p.cwd === 'string') cache.cwd = p.cwd;
    } else if (d.type === 'turn_context') {
      if (typeof p.model === 'string' && p.model) cache.model = p.model;
    } else if (d.type === 'token_usage_record') {
      const usage = p.usage as CodexUsage | undefined;
      if (!usage || typeof usage !== 'object') return;
      const id = typeof p.response_id === 'string' && p.response_id ? p.response_id : `${file}:${ts}`;
      cache.records.set('codex:' + id, { id: 'codex:' + id, ts, model: cache.model, provider: 'codex', ...codexTokens(usage) });
    } else if (d.type === 'event_msg' && p.type === 'item_completed') {
      // 图片生成和联网搜索是 Codex 的扩展工具，记录里没有 token 数，按次计费
      const it = p.item as { type?: unknown; kind?: unknown; id?: unknown; status?: unknown; failure?: unknown; generationId?: unknown } | undefined;
      if (it?.type !== 'Extension') return;
      const ref = (v: unknown) => (typeof v === 'string' && v ? v : `${file}:${ts}`);
      const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
      if (it.kind === 'image_gen.generation') {
        if (it.status !== 'completed' || it.failure) return;
        const id = 'codex-image:' + ref(it.generationId ?? it.id);
        cache.extras.set(id, { id, ts, model: CODEX_IMAGE_MODEL, provider: 'codex', fixedNanos: CODEX_IMAGE_NANOS, ...zero });
      } else if (it.kind === 'web.search') {
        if (it.status !== undefined && it.status !== 'completed') return;
        const id = 'codex-search:' + ref(it.id);
        cache.extras.set(id, { id, ts, model: CODEX_SEARCH_MODEL, provider: 'codex', fixedNanos: CODEX_SEARCH_NANOS, ...zero });
      }
    } else if (d.type === 'event_msg' && p.type === 'token_count') {
      const info = p.info as { total_token_usage?: CodexUsage; last_token_usage?: CodexUsage; model_context_window?: unknown } | null | undefined;
      // 当前上下文 = 最近一次请求的 token 数（与 Codex 自己的上下文提示一致）；total_token_usage 是整段对话的累计
      if (info?.last_token_usage) {
        const last = info.last_token_usage;
        const used = num(last.total_tokens) || num(last.input_tokens) + num(last.output_tokens);
        cache.context = { used, total: num(info.model_context_window) || cache.context?.total || 0 };
      }
      const total = num(info?.total_token_usage?.total_tokens);
      // 同一次请求的 token_count 可能写多遍：累计值没变就是重复
      if (!info?.last_token_usage || total <= cache.lastTotal) return;
      cache.lastTotal = total;
      const id = `codex:${file}:${total}`;
      cache.counts.set(id, { id, ts, model: cache.model, provider: 'codex', ...codexTokens(info.last_token_usage) });
    }
  }

  private refresh(file: string): CodexFileCache {
    const st = statSync(file);
    let cache = this.files.get(file);
    if (cache && cache.mtimeMs === st.mtimeMs && cache.offset >= st.size) return cache;
    if (!cache || st.size < cache.offset) cache = { mtimeMs: 0, offset: 0, cwd: null, model: 'codex', records: new Map(), counts: new Map(), extras: new Map(), lastTotal: 0, context: null };
    const fd = openSync(file, 'r');
    try {
      const chunk = Buffer.alloc(1 << 20);
      let carry = '';
      let pos = cache.offset;
      let consumed = cache.offset;
      for (;;) {
        const n = readSync(fd, chunk, 0, chunk.length, pos);
        if (n <= 0) break;
        pos += n;
        const text = carry + chunk.subarray(0, n).toString('utf8');
        const lines = text.split('\n');
        carry = lines.pop() ?? '';
        consumed = pos - Buffer.byteLength(carry);
        for (const line of lines) this.parse(cache, file, line);
      }
      cache.offset = consumed;
      cache.mtimeMs = st.mtimeMs;
    } finally {
      closeSync(fd);
    }
    this.files.set(file, cache);
    return cache;
  }

  private readonly byThread = new Map<string, string>();

  /**
   * 一段 Codex 对话当前占用的上下文：最近一次请求的 token 数与模型上下文窗口。
   * CloudCLI 报给客户端的是整段对话累计的 token 数，长对话会显示成上限的几十倍，用这个替换。
   */
  context(threadId: string): { used: number; total: number } | undefined {
    if (!/^[\w-]{8,80}$/.test(threadId)) return undefined;
    let file = this.byThread.get(threadId);
    if (!file || !existsSync(file)) {
      const suffix = `-${threadId}.jsonl`;
      file = this.jsonlFiles(this.root).find((f) => f.endsWith(suffix));
      if (!file) return undefined;
      if (this.byThread.size > 5000) this.byThread.clear();
      this.byThread.set(threadId, file);
    }
    try {
      const c = this.refresh(file).context;
      return c && c.used > 0 ? { ...c } : undefined;
    } catch {
      return undefined;
    }
  }

  /** 目录嵌套且分别归不同 Key 时，以最具体的项目为准，不重复计费。 */
  records(projectPaths: string[], otherProjects: string[] = []): UsageRecord[] {
    if (!projectPaths.length) return [];
    const own = new Set(projectPaths);
    const paths = [...projectPaths, ...otherProjects].sort((a, b) => b.length - a.length);
    const inside = (cwd: string) => {
      const match = paths.find((p) => cwd === p || cwd.startsWith(p.endsWith('/') ? p : p + '/'));
      return match !== undefined && own.has(match);
    };
    const out = new Map<string, UsageRecord>();
    for (const file of this.jsonlFiles(this.root)) {
      try {
        const cache = this.refresh(file);
        if (cache.cwd === null || !inside(cache.cwd)) continue;
        for (const r of (cache.records.size ? cache.records : cache.counts).values()) out.set(r.id, r);
        for (const r of cache.extras.values()) out.set(r.id, r);
      } catch {
        /* 单个文件读失败不影响其他 */
      }
    }
    return [...out.values()];
  }
}

export interface UsageTotals extends Tokens {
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

const empty = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, requests: 0, costUsd: 0, costCny: 0 });

function add(t: UsageTotals, r: UsageRecord, nanos: number, rate: number) {
  t.input += r.input;
  t.output += r.output;
  t.cacheRead += r.cacheRead;
  t.cacheWrite += r.cacheWrite;
  t.cacheWrite1h += r.cacheWrite1h;
  t.requests += 1;
  t.costUsd += nanos / 1e9;
  t.costCny += (nanos / 1e9) * rate;
}

/** 日期按客户端时区划分（tzOffsetMinutes 与 Date#getTimezoneOffset 同号，北京时间为 -480）。 */
export function summarize(records: UsageRecord[], opts: { days: number; rate: number; tzOffsetMinutes: number; now?: number }): UsageSummary {
  const now = opts.now ?? Date.now();
  const shift = -opts.tzOffsetMinutes * 60_000;
  const dayOf = (ts: number) => new Date(ts + shift).toISOString().slice(0, 10);
  const today = dayOf(now);
  const since = now - opts.days * 86_400_000;
  const since7 = now - 7 * 86_400_000;
  const totals = empty();
  const t1 = empty();
  const t7 = empty();
  const models = new Map<string, UsageTotals & { model: string; priced: boolean }>();
  const days = new Map<string, UsageTotals & { date: string }>();
  for (let i = opts.days - 1; i >= 0; i--) {
    const date = dayOf(now - i * 86_400_000);
    days.set(date, { ...empty(), date });
  }
  const unpriced = new Set<string>();
  for (const r of records) {
    if (r.ts < since) continue;
    // 订阅的实际付费与 API 价格无关，这里仅按项目费率折算展示。
    const nanos = r.fixedNanos ?? priceOpenAiNanos(r.model, r);
    if (nanos === null) unpriced.add(r.model);
    const cost = nanos ?? 0;
    add(totals, r, cost, opts.rate);
    if (r.ts >= since7) add(t7, r, cost, opts.rate);
    if (dayOf(r.ts) === today) add(t1, r, cost, opts.rate);
    const key = openAiModelKey(r.model);
    if (!models.has(key)) models.set(key, { ...empty(), model: key, priced: nanos !== null });
    add(models.get(key)!, r, cost, opts.rate);
    const d = days.get(dayOf(r.ts));
    if (d) add(d, r, cost, opts.rate);
  }
  return {
    rate: opts.rate,
    days: opts.days,
    totals,
    today: t1,
    last7: t7,
    byModel: [...models.values()].sort((a, b) => b.costUsd - a.costUsd),
    byDay: [...days.values()],
    unpricedModels: [...unpriced],
  };
}

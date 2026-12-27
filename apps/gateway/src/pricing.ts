// 原始计价工具源自 Safe Code 的 pricing.py（MIT License, Copyright (c) 2026 Safe Code contributors）。
export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  /** 全部缓存写入（含 1 小时档） */
  cacheWrite: number;
  /** 其中 1 小时档的缓存写入 */
  cacheWrite1h: number;
}

/**
 * OpenAI API 标准价（Codex 用），2026-12-12 核对：https://developers.openai.com/api/docs/pricing
 * 单位：纳美元 / token，顺序为 输入、缓存读取、输出、缓存写入（30 分钟档；null 表示该模型没有单独的写入价，按输入价计）。
 * 例外：gpt-6.3-astra 按管理员设定，以官方价的 1/2 折算（2026-12-17 起，历史用量也按此重算）。
 * long：单次请求输入超过 272K 时按长上下文价（输入、缓存读取、缓存写入 ×2，输出 ×1.5，与价格表一致）；false 表示没有长上下文价。
 */
type OpenAiRates = { rates: readonly [number, number, number, number | null]; long: boolean };
const OPENAI_RATES: Record<string, OpenAiRates> = {
  'gpt-6.3-astra': { rates: [8000 / 2, 400 / 2, 40000 / 2, 10000 / 2], long: true },
  'gpt-6.2-astra': { rates: [8000, 400, 40000, 10000], long: true },
  'gpt-6.2-sol': { rates: [2000, 100, 10000, 2500], long: true },
  'gpt-6.1-sol': { rates: [2000, 100, 10000, 2500], long: true },
  'gpt-6.1-terra': { rates: [1000, 50, 5000, 1250], long: true },
  'gpt-6-astra': { rates: [10000, 1000, 50000, 12500], long: true },
  'gpt-6-sol': { rates: [2000, 200, 10000, 2500], long: true },
  'gpt-6-luna': { rates: [100, 10, 500, 125], long: true },
  'gpt-5.6-sol': { rates: [5000, 500, 30000, 6250], long: true },
  'gpt-5.6-terra': { rates: [2000, 200, 12000, 2500], long: true },
  'gpt-5.6-luna': { rates: [200, 20, 1200, 250], long: true },
  'gpt-5.5': { rates: [5000, 500, 30000, null], long: true },
  'gpt-5.4': { rates: [2500, 250, 15000, null], long: true },
  'gpt-5.4-mini': { rates: [750, 75, 4500, null], long: false },
};
const OPENAI_LONG_CONTEXT = 272_000;

/**
 * Codex 按次计费的工具（管理员 2026-12-18 设定，纳美元/次）。记录里没有它们的 token 数：
 * 图片生成走单独的图片模型，记录只写了生成了一张图（不写画质），按每张 $0.10 估算；
 * 联网搜索的内容已经作为输入 token 计入，这里补上每次 $0.01 的搜索费（OpenAI API 的价格）。
 */
export const CODEX_IMAGE_NANOS = 100_000_000;
export const CODEX_SEARCH_NANOS = 10_000_000;

export function openAiModelKey(model: string): string {
  return model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
}

/** 按 OpenAI API 标准价估算 Codex 一次请求的费用（纳美元）；未知模型返回 null。 */
export function priceOpenAiNanos(model: string, t: Tokens): number | null {
  const entry = OPENAI_RATES[openAiModelKey(model)];
  if (!entry) return null;
  const [inp, read, out, write] = entry.rates;
  const long = entry.long && t.input + t.cacheRead + t.cacheWrite > OPENAI_LONG_CONTEXT;
  const k = long ? 2 : 1;
  return (t.input * inp + t.cacheRead * read + t.cacheWrite * (write ?? inp)) * k + t.output * out * (long ? 1.5 : 1);
}

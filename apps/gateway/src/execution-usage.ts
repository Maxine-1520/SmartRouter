import type { GatewayUser } from '../../../packages/core/src/users.js';
import { CONTROL_BYTES } from './execution-control.js';
import { userId } from './gateway-users.js';
import { modelKey, openAiModelKey } from './pricing.js';
import type { Gateway } from './server.js';
import { digestOf, PROVIDERS, USD_CNY, type KeyRecord, type Provider } from './state.js';
import { summarize, type UsageSummary, type UsageTotals } from './usage.js';

type Counts = Pick<UsageSummary, 'totals' | 'byDay' | 'byModel' | 'unpricedModels'> & { outsideDays: number };
type KeyCounts = { id: string } & Record<Provider, Counts>;
interface Period { days: number; tz: number; now: number }
interface Scope extends Period { userId: string; binding: string }
interface Query extends Scope { keys: string[] }
export interface WorkerUsage extends Scope { keys: KeyCounts[] }

const batchSize = 16;
const metrics = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'requests', 'costUsd', 'costCny'] as const;
const zero = (): UsageTotals => ({
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, requests: 0, costUsd: 0, costCny: 0,
});
const add = (target: UsageTotals, value: UsageTotals) => {
  for (const field of metrics) target[field] += value[field];
};

function period(request: Record<string, unknown>, now: number): Period {
  const days = Math.min(90, Math.max(1, Math.trunc(Number(request.days ?? 30) || 30)));
  const tz = Number(request.tz ?? -480);
  return { days, tz: Number.isInteger(tz) && Math.abs(tz) <= 1440 ? tz : -480, now };
}

const options = (window: Period) => ({ now: window.now, days: window.days, tzOffsetMinutes: window.tz, rate: USD_CNY });

/** 稳定 Key 与项目归属、重置时间一并核对。轮换票据不改变归属，也不向控制连接发送凭据或项目路径。 */
function scope(user: GatewayUser, keys: KeyRecord[], window: Period): Scope {
  const binding = digestOf(JSON.stringify([user.id, user.account, keys.slice().sort((a, b) => a.id.localeCompare(b.id))
    .map(k => [k.id, k.createdAt, k.usageResetAt ?? null, k.projects.slice().sort()])]));
  return { userId: user.id, binding, ...window };
}

function count(gateway: Gateway, key: KeyRecord, window: Period): KeyCounts {
  const collect = (provider: Provider): Counts => {
    const { totals, byDay, byModel, unpricedModels } = summarize(gateway.keyUsage(key, provider).filter(record => record.ts <= window.now), options(window));
    // 空日期由中央补齐。无论本地或远端，均不传请求 ID、原始用量明细、消息或用户文件。
    // 旧接口 totals 按滚动 24 小时，byDay 按客户端自然日，首日一部分可能只计入 totals。
    const outsideDays = totals.requests - byDay.reduce((sum, d) => sum + d.requests, 0);
    return { totals, outsideDays, byDay: byDay.filter(d => d.requests > 0), byModel, unpricedModels };
  };
  return { id: key.id, claude: collect('claude'), codex: collect('codex'), agy: collect('agy') };
}

function check(pass: unknown): asserts pass {
  if (!pass) throw new Error('用户用量汇总无法核实');
}

function fields(value: unknown, names: readonly string[]) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k)));
}

const validModel = (name: unknown): name is string => typeof name === 'string' && Buffer.byteLength(name) <= 256 &&
  /^[\p{L}\p{N}][\p{L}\p{N}._/+:@()\[\] ~-]*$/u.test(name) && !name.includes('..') && !name.includes('//');
const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-10, Math.max(a, b) * 1e-8);

function checkMetrics(value: UsageTotals, extra: string[] = []) {
  fields(value, [...metrics, ...extra]);
  for (const name of metrics) {
    const v = value[name];
    // 每台网关最多 500 把 Key。合计仍应在安全计数范围内。
    check(Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER / 500);
    if (name !== 'costUsd' && name !== 'costCny') check(Number.isSafeInteger(v));
    if (!value.requests) check(v === 0);
  }
  check(value.cacheWrite1h <= value.cacheWrite && close(value.costCny, value.costUsd * USD_CNY));
}

function checkCounts(data: Counts, dates: Set<string>, provider: Provider) {
  fields(data, ['totals', 'outsideDays', 'byDay', 'byModel', 'unpricedModels']);
  checkMetrics(data.totals);
  check(Array.isArray(data.byDay) && data.byDay.length <= dates.size);
  check(Array.isArray(data.byModel) && data.byModel.length <= 128);
  check(Array.isArray(data.unpricedModels) && data.unpricedModels.length <= 128);
  const names = new Set<string>(), seen = new Set<string>();
  const byModel = zero(), byDay = zero();
  for (const item of data.byModel) {
    checkMetrics(item, ['model', 'priced']);
    check(item.requests && typeof item.priced === 'boolean' && validModel(item.model) && !names.has(item.model));
    names.add(item.model);
    add(byModel, item);
  }
  for (const item of data.byDay) {
    checkMetrics(item, ['date']);
    check(item.requests && dates.has(item.date) && !seen.has(item.date));
    seen.add(item.date);
    add(byDay, item);
  }
  check(Number.isSafeInteger(data.outsideDays) && data.outsideDays >= 0 &&
    data.outsideDays + byDay.requests === data.totals.requests);
  const normalize = provider === 'codex' ? openAiModelKey : modelKey;
  check(new Set(data.unpricedModels).size === data.unpricedModels.length);
  for (const name of data.unpricedModels) check(validModel(name) && names.has(normalize(name)));
  for (const item of data.byModel) {
    if (!item.priced) check(data.unpricedModels.some(m => normalize(m) === item.model));
  }
  for (const field of metrics) {
    const equal = field === 'costUsd' || field === 'costCny' ? close : Object.is;
    check(equal(byModel[field], data.totals[field]));
    check(equal(byDay[field], data.totals[field]) || data.outsideDays > 0 && byDay[field] < data.totals[field]);
  }
}

const wireFields = ['userId', 'binding', 'days', 'tz', 'now', 'keys'];

function verify(report: WorkerUsage, query: Query) {
  fields(report, wireFields);
  check(report.userId === query.userId && report.binding === query.binding && report.days === query.days &&
    report.tz === query.tz && report.now === query.now && Array.isArray(report.keys) && report.keys.length === query.keys.length);
  const expected = new Set(query.keys);
  const dates = new Set(summarize([], options(query)).byDay.map(day => day.date));
  for (const row of report.keys) {
    fields(row, ['id', ...PROVIDERS]);
    check(expected.delete(row.id));
    for (const provider of PROVIDERS) checkCounts(row[provider], dates, provider);
  }
  check(expected.size === 0);
}

/** 用户进程只响应当前授权快照中的稳定 Key。控制载荷低于单帧上限，为 RPC 包装留余量。 */
export function workerUsage(gateway: Gateway, input: unknown): WorkerUsage {
  fields(input, wireFields);
  const q = input as Query;
  check(userId(q.userId) && Number.isSafeInteger(q.now) && q.now >= 0 && q.now < 8e15);
  const window = period({ days: q.days, tz: q.tz }, q.now);
  check(q.days === window.days && q.tz === window.tz && Array.isArray(q.keys) && q.keys.length > 0 &&
    q.keys.length <= batchSize && new Set(q.keys).size === q.keys.length);
  const users = gateway.state.directory.users;
  const user = users[0];
  check(users.length === 1 && user?.enabled && user.account && user.id === q.userId);
  const keys = gateway.state.keys();
  check(keys.every(k => k.userId === user.id) && scope(user, keys, window).binding === q.binding);
  const selected = q.keys.map((id) => {
    const key = keys.find(k => k.id === id);
    check(userId(id) && key);
    return key;
  });
  const result: WorkerUsage = { ...q, keys: selected.map(k => count(gateway, k, window)) };
  verify(result, q);
  check(Buffer.byteLength(JSON.stringify(result)) <= CONTROL_BYTES - 1024);
  return result;
}

/** 一次查询的网关与各用户进程共用同一统计时刻，跨午夜的慢查询也不会混用两个日期。 */
class Reports extends Map<string, WorkerUsage> {
  constructor(readonly window: Period) { super(); }
}

export async function collectUsage(gateway: Gateway, request: Record<string, unknown>): Promise<Map<string, WorkerUsage>> {
  const window = period(request, Date.now());
  const reports = new Reports(window);
  const pool = gateway.pool;
  if (!pool) return reports;
  const keys = gateway.state.keys();
  const pending = gateway.state.directory.users.filter(u => u.account && u.enabled).values();
  const collect = async () => {
    for (const user of pending) {
      const owned = keys.filter(k => k.userId === user.id);
      if (!owned.length) continue;
      const binding = scope(user, owned, window);
      const rows: KeyCounts[] = [];
      try {
        for (let i = 0; i < owned.length; i += batchSize) {
          const query: Query = { ...binding, keys: owned.slice(i, i + batchSize).map(k => k.id) };
          const report = await pool.read(user, 'usage', query) as WorkerUsage;
          verify(report, query);
          rows.push(...report.keys);
        }
        reports.set(user.id, { ...binding, keys: rows });
      } catch { /* 离线、漏报或归属不符时整位用户标记为不完整，绝不回退到中央读取其文件。 */ }
    }
  };
  await Promise.all(Array.from({ length: 8 }, collect));
  return reports;
}

/** 保持现有 usage.summary 的三套独立计价口径和按自然日补零的结果。 */
function merge(rows: KeyCounts[], provider: Provider, dates: string[]) {
  const totals = zero(), today = zero();
  const days = new Map(dates.map(date => [date, { date, ...zero() }]));
  const models = new Map<string, Counts['byModel'][number]>();
  const unpriced = new Set<string>();
  for (const row of rows) {
    const counts = row[provider];
    add(totals, counts.totals);
    for (const d of counts.byDay) add(days.get(d.date)!, d);
    for (const m of counts.byModel) {
      const previous = models.get(m.model);
      if (previous) add(previous, m);
      else models.set(m.model, { ...m });
    }
    for (const name of counts.unpricedModels) unpriced.add(name);
  }
  const byDay = [...days.values()];
  add(today, byDay[byDay.length - 1]!);
  const byModel = [...models.values()].sort((a, b) => b.costUsd - a.costUsd);
  return { totals, today, byDay, byModel, unpricedModels: [...unpriced] };
}

export function summary(gateway: Gateway, request: Record<string, unknown>, remote?: Map<string, WorkerUsage>) {
  const window = period(request, remote instanceof Reports ? remote.window.now : Date.now());
  const dates = summarize([], options(window)).byDay.map(d => d.date);
  const records = gateway.state.keys(), directory = gateway.state.directory.users;
  const byKey = new Map<string, KeyCounts>();
  const incomplete = new Set<string>();
  for (const key of records) {
    if (!key.userId) byKey.set(key.id, count(gateway, key, window));
  }
  for (const user of directory) {
    const owned = records.filter(k => k.userId === user.id);
    if (!owned.length) continue;
    if (!user.account) {
      for (const k of owned) byKey.set(k.id, count(gateway, k, window));
      continue;
    }
    const report = remote?.get(user.id);
    try {
      // 查询期间可能发生项目迁移、归零、增删 Key 或停用用户。完成后以当前归属复核整份结果。
      check(user.enabled && report);
      verify(report, { ...scope(user, owned, window), keys: owned.map(k => k.id) });
      for (const row of report.keys) byKey.set(row.id, row);
    } catch {
      incomplete.add(user.id);
    }
  }
  const keys = records.map(k => {
    const row = byKey.get(k.id);
    const detail = (provider: Provider) => {
      const { totals, today, byDay, byModel } = merge(row ? [row] : [], provider, dates);
      return { totals, today, byDay, byModel };
    };
    return {
      id: k.id, note: k.note, revoked: Boolean(k.revokedAt), usageResetAt: k.usageResetAt ?? null,
      ...detail('claude'), codex: detail('codex'), agy: detail('agy'),
    };
  });
  const users = directory.map(({ id }) => {
    const owned = keys.filter((_, i) => records[i]!.userId === id);
    const sums = (provider: Provider) => {
      const totals = zero(), today = zero();
      for (const key of owned) {
        const detail = provider === 'claude' ? key : key[provider];
        add(totals, detail.totals);
        add(today, detail.today);
      }
      return { totals, today };
    };
    return { id, ...sums('claude'), codex: sums('codex'), agy: sums('agy'), incomplete: incomplete.has(id) };
  });
  const rows = records.flatMap(k => byKey.get(k.id) ?? []);
  return {
    rate: USD_CNY, days: window.days, keys, users,
    ...merge(rows, 'claude', dates), codex: merge(rows, 'codex', dates), agy: merge(rows, 'agy', dates),
  };
}

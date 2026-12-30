import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayUser } from '../../../packages/core/src/users.js';
import { CONTROL_BYTES } from '../src/execution-control.js';
import { grantFor, type ExecutionProfile } from '../src/execution-profile.js';
import { collectUsage, summary, workerUsage, type WorkerUsage } from '../src/execution-usage.js';
import { Gateway } from '../src/server.js';
import { GatewayState, USD_CNY, digestOf, type KeyRecord, type Provider } from '../src/state.js';
import { summarize, type UsageRecord } from '../src/usage.js';

const now = Date.parse('2026-11-28T15:59:59Z'), day = 86_400_000;
const request = { op: 'usage.summary', days: 3, tz: -480 };
const roots: string[] = [];
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now); });
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sample(provider: Provider, input: number, ts = now, model?: string): UsageRecord {
  return {
    id: 'internal-request-' + randomUUID(), input, ts, output: 1, cacheRead: 2, cacheWrite: 3, cacheWrite1h: 1,
    model: model ?? { claude: 'claude-sonnet-4-5[1m]', codex: 'gpt-5.6-sol-2026-11-27', agy: 'gemini-4-carbon-high' }[provider],
    provider: provider === 'claude' ? undefined : provider,
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sr-exec-usage-'));
  roots.push(root);
  const state = new GatewayState(root);
  const ledger = new Map<string, UsageRecord[]>();
  const user = (name: string, account?: string) =>
    state.saveUser({ name, account, enabled: true, revision: state.directory.revision }).users.at(-1)!;
  const issue = (owner?: GatewayUser, records: UsageRecord[] = []) => {
    const key = state.issue(digestOf(randomUUID()), 'private-note', owner?.id);
    const project = join(root, 'projects', key.id, 'private-abc123');
    ledger.set(project, records);
    return state.assignProject(key.id, project);
  };
  const index = (provider: Provider) => ({
    records: (projects: string[]) => projects.flatMap(p => ledger.get(p) ?? []).filter(r => (r.provider ?? 'claude') === provider),
  });
  // 走 Gateway 原有的项目与归零过滤，远端归属只能在对应用户进程读取。
  const gateway = (s: GatewayState, execution?: GatewayUser) => {
    const keyUsage = vi.fn((key: KeyRecord, provider: Provider) => {
      const owner = key.userId && s.user(key.userId);
      if ((owner && owner.account || undefined) !== execution?.account) throw Error('不允许在另一用户环境读取用量');
      const userUsage = new Map(key.userId ? [[key.userId, index('codex')]] : []);
      return Gateway.prototype.keyUsage.call({
        config: { executionOnly: false }, state: s, execution, userUsage, usage: index('claude'), codexUsage: index('codex'), agy: index('agy'),
      } as unknown as Gateway, key, provider);
    });
    return { state: s, keyUsage } as unknown as Gateway;
  };
  const worker = (u: GatewayUser) => {
    const profile: ExecutionProfile = {
      version: 1, root, userId: u.id, account: u.account!, uid: 1001, gid: 1001, sharedGid: 1010,
      socket: 'unused', cloudcliEntry: 'unused', limits: {}, engines: ['native', 'claude', 'codex', 'agy'],
    };
    const dir = join(root, u.id);
    mkdirSync(dir, { recursive: true });
    const s = new GatewayState(dir);
    s.installExecution(grantFor(state, profile, () => ({ revision: 0, skills: [] })));
    return gateway(s, u);
  };
  const read = vi.fn(async (u: GatewayUser, method: string, input: unknown) => {
    if (method !== 'usage') throw Error('未知控制方法');
    return workerUsage(worker(u), structuredClone(input));
  });
  const central = Object.assign(gateway(state), { pool: { read } });
  const run = async (params = request) =>
    await Gateway.prototype.manageAsync.call(central, params) as ReturnType<typeof summary>;
  return { central, worker, run, issue, user, state, read };
}

describe('跨用户服务用量汇总', () => {
  it('以取数开始的同一时刻为截止点，后续批次不混入新事件或次日账单', async () => {
    const { run, user, issue } = fixture();
    const owner = user('甲', 'sr-alpha');
    for (let i = 0; i < 16; i++) issue(owner, [sample('claude',1,now-1)]);
    issue(owner, [sample('claude', 2, now), sample('claude', 3, now+500), sample('claude', 5, now+1500)]);
    const report = await run();
    expect(report.totals.input).toBe(18);
    expect(report.today.input).toBe(18);
    expect(report.byDay.at(-1)?.input).toBe(18);
    expect(report.users[0]?.totals.input).toBe(18);
  });
  it('兼容未分配用户的旧 Key、自然日、滚动窗口和三种独立计价', async () => {
    const { central, run, issue, read } = fixture();
    const records = [
      sample('claude', 5), sample('claude', 7, now - 3 * day), sample('claude', 10, now - 3 * day - 1),
      sample('claude', 100, now - day, 'claude-brand-new-20260101'), sample('codex', 11), sample('agy', 22),
    ];
    const key = issue(undefined, records);
    const old = summarize(records.filter(r => !r.provider), { days: 3, tzOffsetMinutes: -480, rate: USD_CNY, now });
    const { totals, today, byModel, byDay, unpricedModels } = old;
    const result = await run();
    expect(result).toMatchObject({ totals, today, byDay, byModel, unpricedModels, rate: USD_CNY, days: 3, users: [] });
    expect(result.keys[0]).toMatchObject({ id: key.id, note: key.note, revoked: false, usageResetAt: null, totals, today, byModel, byDay });
    expect(result.keys[0]).not.toHaveProperty('unpricedModels');
    expect(result.codex.totals.input).toBe(11);
    expect(result.agy.totals.input).toBe(22);
    expect(result.byDay.map(d => d.requests)).toEqual([0, 1, 1]);
    expect(result.totals.requests).toBe(3);
    expect(summary(central, request)).toEqual(result);
    expect(read).not.toHaveBeenCalled();
  });

  it('合并同用户多把 Key 及轮换前记录，计入已撤销 Key，区分用户与未分配记录', async () => {
    const { central, user, issue, state, read, run } = fixture();
    issue(undefined, [sample('claude', 1)]);
    const a = user('甲', 'sr-alpha'), b = user('乙', 'sr-beta'), c = user('丙'), d = user('丁', 'sr-empty');
    const k1 = issue(a, [sample('claude', 10), sample('codex', 100), sample('agy', 1000)]);
    const k2 = issue(a, [
      sample('claude', 20, now - day), sample('codex', 200, now - 3 * day),
      sample('codex', 1, now, 'unpriced-2026-01-01'), sample('agy', 2000),
      { ...sample('codex', 0, now, '图片生成'), fixedNanos: 100_000_000 },
    ]);
    issue(b, [sample('claude', 40), sample('codex', 400), sample('agy', 4000)]);
    issue(c, [sample('codex', 800)]);
    state.update(k2.id, { revoked: true });
    const before = await run();
    const rotated = state.rotate(k1.id, digestOf(randomUUID()), state.directory.revision);
    const result = await run();
    expect(result).toEqual(before);
    expect(result.users).toMatchObject([
      { id: a.id, incomplete: false, totals: { input: 30 }, today: { input: 10 }, codex: { totals: { input: 301 }, today: { input: 101 } }, agy: { totals: { input: 3000 } } },
      { id: b.id, incomplete: false, totals: { input: 40 }, codex: { totals: { input: 400 } }, agy: { totals: { input: 4000 } } },
      { id: c.id, incomplete: false, codex: { totals: { input: 800 } } },
      { id: d.id, incomplete: false, totals: { requests: 0 } },
    ]);
    expect(result.totals.input).toBe(71);
    expect(result.codex.totals.input).toBe(1501);
    expect(result.agy.totals.input).toBe(7000);
    expect(result.codex.unpricedModels).toEqual(['unpriced-2026-01-01']);
    expect(result.codex.byModel.find(m => m.model === '图片生成')!.costUsd).toBeCloseTo(0.1);
    expect(result.byModel).toMatchObject([{ model: 'sonnet-4-5', requests: 4, input: 71 }]);
    expect(result.keys.find(k => k.id === k2.id)?.revoked).toBe(true);
    for (const [key] of vi.mocked(central.keyUsage).mock.calls) expect([a.id, b.id]).not.toContain(key.userId);
    expect(read).toHaveBeenCalledTimes(4);
    const wire = JSON.stringify([read.mock.calls.map(c => c[2]), await Promise.all(read.mock.calls.map((_, i) => read.mock.results[i]!.value))]);
    for (const sensitive of [k1.digest, rotated.digest, 'private-note', 'private-abc123', 'internal-request-', 'sr-alpha', 'fixedNanos']) {
      expect(wire).not.toContain(sensitive);
    }
  });

  it('离线用户和停用用户只标记自身不完整，其他人仍正常统计', async () => {
    const { user, issue, state, central, read, run } = fixture();
    const a = user('甲', 'sr-alpha'), b = user('乙', 'sr-beta'), c = user('丙', 'sr-disabled');
    issue(a, [sample('codex', 100)]);
    issue(b, [sample('codex', 200)]);
    issue(c, [sample('codex', 300)]);
    state.saveUser({ revision: state.directory.revision, userId: c.id, account: c.account, enabled: false, name: c.name });
    read.mockRejectedValueOnce(Error('offline'));
    const result = await run();
    expect(result.users.map(u => u.incomplete)).toEqual([true, false, true]);
    expect(result.codex.totals.input).toBe(200);
    expect(result.keys.map(k => k.codex.totals.input)).toEqual([0, 200, 0]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(summary(central, request).users.every(u => u.incomplete)).toBe(true);
    expect(central.keyUsage).not.toHaveBeenCalled();
  });

  it('执行进程在读取前拒绝其他用户、伪造或重复的 Key 和未知字段', async () => {
    const { user, issue, central, read, worker } = fixture();
    const a = user('甲', 'sr-alpha'), b = user('乙', 'sr-beta');
    const k1 = issue(a), k2 = issue(b);
    await collectUsage(central, request);
    const query = read.mock.calls[0]![2] as Record<string, unknown>;
    const service = worker(a);
    for (const patch of [
      { userId: b.id }, { keys: [k1.id, k2.id] }, { keys: [k1.id, k1.id] }, { keys: [] },
      { binding: '' }, { path: k1.projects[0] }, { days: 91 }, { tz: '0' }, { now: NaN },
    ]) expect(() => workerUsage(service, { ...query, ...patch })).toThrow();
    expect(() => workerUsage(worker(b), query)).toThrow();
    expect(() => workerUsage(central, query)).toThrow();
    expect(service.keyUsage).not.toHaveBeenCalled();
  });

  it('归零、项目变更或停用后舍弃旧快照，重新查询只计入归零后记录', async () => {
    const { user, issue, state, central, run } = fixture();
    const a = user('甲', 'sr-alpha');
    const key = issue(a, [sample('codex', 10, now - 1), sample('codex', 20)]);
    const before = await collectUsage(central, request);
    expect(summary(central, request, before).codex.totals.input).toBe(30);
    state.resetUsage(key.id, now);
    expect(summary(central, request, before).users[0]?.incomplete).toBe(true);
    const current = await run();
    expect(current.keys[0]).toMatchObject({ usageResetAt: now, codex: { totals: { input: 20 } } });
    const reset = await collectUsage(central, request);
    state.unassignProject(key.id, key.projects[0]!);
    expect(summary(central, request, reset).codex.totals.input).toBe(0);
    expect(summary(central, request, reset).users[0]?.incomplete).toBe(true);
    state.assignProject(key.id, key.projects[0]!);
    state.saveUser({ revision: state.directory.revision, userId: a.id, account: a.account, enabled: false, name: a.name });
    expect(summary(central, request, reset).users[0]?.incomplete).toBe(true);
  });

  it('丢弃错配身份、未授权字段和异常计数，拒绝整个用户的残缺统计', async () => {
    const { user, issue, central, read } = fixture();
    const a = user('甲', 'sr-alpha');
    issue(a, [sample('codex', 50)]);
    issue(a, [sample('codex', 100)]);
    const valid = (await collectUsage(central, request)).get(a.id)!;
    const edits: Array<(r: WorkerUsage) => void> = [
      r => { r.userId = 'ffffffffffffffff'; },
      r => { r.binding = 'different'; },
      r => { r.days++; },
      r => { r.now++; },
      r => { r.keys.pop(); },
      r => { r.keys[0]!.id = r.keys[1]!.id; },
      r => { r.keys[0]!.id = 'ffffffffffffffff'; },
      r => { Object.assign(r.keys[0]!, { message: 'not allowed' }); },
      r => { r.keys[0]!.codex.totals.requests = -1; },
      r => { r.keys[0]!.codex.totals.input = Number.MAX_SAFE_INTEGER; },
      r => { r.keys[0]!.codex.byModel[0]!.model = '../file'; },
      r => { r.keys[0]!.codex.byModel[0]!.input++; },
      r => { r.keys[0]!.codex.byModel[0]!.cacheRead = 1.5; },
      r => { r.keys[0]!.codex.byDay[0]!.costCny = Infinity; },
      r => { r.keys[0]!.codex.byDay[0]!.costUsd = NaN; },
      r => { r.keys[0]!.codex.byDay[0]!.date = '1999-01-01'; },
      r => { r.keys[0]!.codex.byDay[0]!.output++; },
      r => { r.keys[0]!.codex.byDay.pop(); },
      r => { r.keys[0]!.codex.outsideDays++; },
      r => { r.keys[0]!.codex.totals.costCny++; },
      r => { r.keys[0]!.codex.unpricedModels.push('phantom'); },
    ];
    for (const edit of edits) {
      const forged = structuredClone(valid);
      edit(forged);
      read.mockResolvedValueOnce(forged);
      const reports = await collectUsage(central, request);
      expect(reports.size, String(edit)).toBe(0);
      expect(summary(central, request, reports).users[0]).toMatchObject({ incomplete: true, codex: { totals: { requests: 0 } } });
      expect(summary(central, request, new Map([[a.id, forged]])).users[0]?.incomplete).toBe(true);
    }
  });

  it('部分批次丢失时不展示该用户的残缺数据', async () => {
    const { user, issue, read, run, worker } = fixture();
    const a = user('甲', 'sr-alpha');
    for (let i = 0; i < 17; i++) issue(a, [sample('agy', 1)]);
    read.mockImplementationOnce(async (u, _, query) => workerUsage(worker(u), query)).mockRejectedValueOnce(Error('offline'));
    const result = await run();
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.users[0]?.incomplete).toBe(true);
    expect(result.agy.totals.requests).toBe(0);
    expect(result.keys.every(k => k.agy.totals.requests === 0)).toBe(true);
  });

  it('同时最多查询八个执行服务，每位用户只计一次', async () => {
    const { user, issue, read, run, worker } = fixture();
    for (let i = 0; i < 12; i++) issue(user('用户' + i, 'sr-user-' + i), [sample('claude', 1)]);
    let busy = 0, peak = 0;
    read.mockImplementation(async (u, _, input) => {
      peak = Math.max(peak, ++busy);
      await Promise.resolve();
      busy--;
      return workerUsage(worker(u), input);
    });
    const result = await run();
    expect(peak).toBe(8);
    expect(read).toHaveBeenCalledTimes(12);
    expect(result.totals.requests).toBe(12);
    expect(result.users.every(u => u.totals.requests === 1 && !u.incomplete)).toBe(true);
  });

  it('按 Key 分批限制控制帧大小，跨午夜仍按同一统计时刻补全 90 天', async () => {
    const { user, issue, read, run } = fixture();
    const a = user('甲', 'sr-alpha');
    const records = Array.from({ length: 90 }, (_, i) => (['claude','codex','agy'] as const).map(p =>
      sample(p, 1, now - i * day, 'unknown-' + 'm'.repeat(235) + i))).flat();
    for (let i = 0; i < 17; i++) issue(a, records);
    vi.mocked(Date.now).mockReturnValueOnce(now).mockReturnValue(now + 1000);
    const result = await run({ ...request, days: 90 });
    expect(read).toHaveBeenCalledTimes(2);
    const blocks = await Promise.all(read.mock.results.map(r => r.value as Promise<WorkerUsage>));
    expect(blocks.map(b => b.keys.length)).toEqual([16, 1]);
    for (const block of blocks) {
      expect(block.now).toBe(now);
      expect(Buffer.byteLength(JSON.stringify(block))).toBeLessThan(CONTROL_BYTES - 1024);
    }
    expect(result.users[0]).toMatchObject({ incomplete: false, totals: { requests: 17 * 90 }, today: { requests: 17 } });
    expect(result.codex.byDay).toHaveLength(90);
    expect(result.agy.byDay.at(-1)).toMatchObject({ date: '2026-11-28', requests: 17 });
  });
});

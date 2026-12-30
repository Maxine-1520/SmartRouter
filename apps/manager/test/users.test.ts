// 通过真实 GatewayService 和 gatewayAdmin 验证请求内容，只替换 SSH 字节传输与本机票据存储。
import { gzipSync } from 'node:zlib';
import { GatewayService } from '../src/main/gateways';
import { confirmedSkills, confirmedUsers } from '../src/main/users';
import { allowedProviders, initialLimits, readLimits, userTotals } from '../src/renderer/src/executionDraft';
import { supportsExecution, supportsUsers, toChange, toMutation } from '../src/shared/users';
import { ticketAuthId } from '../../../packages/core/src/gateway';

const id = 'a'.repeat(16), userId = 'b'.repeat(16), other = 'c'.repeat(16);
const user = { id: userId, name: '测试甲', enabled: true, createdAt: 1, limits: { concurrency: 2 } };
const directory = { revision: 4, users: [user] };
const owner = { id, userId, revision: 4 };
const policy = { nativeOnly: true, native: true, host: false, codexWorkspaceOnly: true, files: false };
const key = { id, userId, authId: id, policy, projects: [], revokedAt: null };
const skill = { name: 'review-tests', description: '测试说明', instructions: '按原文检查。' };

function fixture(reply: (request: any) => unknown, version = '0.54.0') {
  const calls: Array<{ body: any; retry: boolean }> = [];
  const exec = vi.fn(async (cmd: string, opts: { stdin: string; retryOnDisconnect: boolean }) => {
    const body = JSON.parse(opts.stdin);
    calls.push({ body, retry: opts.retryOnDisconnect });
    expect(cmd).not.toContain('cf2.');
    expect(cmd).toContain(' admin --config ');
    const value = await reply(body);
    if (value === 'offline') return { stdout: '', stderr: '断线' };
    const data = value instanceof Error ? { error: value.message } : { value };
    return { stdout: gzipSync(JSON.stringify(data)).toString('base64'), stderr: '' };
  });
  const entries = new Map<string, string>();
  const store = {
    get: (_: string, k: string) => entries.get(k),
    set: vi.fn((_: string, k: string, ticket: string) => { entries.set(k, ticket); }),
  };
  const service = new GatewayService({ connection: () => ({ ssh: { exec } }) } as never, store as never);
  const manifest = { version, user: 'sample', config: '/test/config', bundle: '/test/gateway', node: '/test/node', origin: 'https://192.0.2.1' };
  Object.assign(service, {
    prefixes: new Map([['s', { at: Date.now(), value: '' }]]),
    manifests: new Map([['s', { at: Date.now(), value: manifest }]]),
  });
  return { service, calls, store, entries };
}

it('执行状态只读，拒绝无效 UID、未识别或重复引擎，保存时不会回传执行身份', async () => {
  const account = 'worker-a';
  const execution = { state: 'online', uid: 701, engines: ['native', 'codex', 'claude'] } as const;
  const row = { ...user, account, execution, limits: { concurrency: 2, cpuPercent: 125, memoryMiB: 1536, diskMiB: 4096 } };
  const { service, calls } = fixture(req => ({ revision: req.op === 'users.save' ? 5 : 4, users: [row] }), '0.55.0');
  expect((await service.users('s')).users[0]?.execution).toEqual(execution);
  const saved = await service.saveUser('s', { ...row, revision: 4, userId });
  expect(saved.users[0]).not.toHaveProperty('execution');
  expect(calls[1]?.body).toEqual({ op: 'users.save', revision: 4, userId, name: user.name, enabled: true, account, limits: row.limits });
  for (const bad of [{ uid: 0 }, { uid: 3.1 }, { state: 'unknown' }, { engines: ['native', 'native'] }, { engines: ['admin'] }]) {
    expect(() => confirmedUsers({ revision: 4, users: [{ ...row, execution: { ...execution, ...bad } }] } as any)).toThrow();
  }
  await expect(service.saveUser('s', { ...row, account: undefined, revision: 4 })).rejects.toThrow('Linux');
  await expect(fixture(() => null).service.saveUser('s', { ...row, revision: 4 })).rejects.toThrow('0.55.0');
  expect(calls).toHaveLength(2);
});

it('四项限额校验区分留空、整数边界及硬资源账号要求', () => {
  expect(supportsExecution('0.54.9')).toBe(false);
  expect(supportsExecution('0.55.0')).toBe(true);
  expect(readLimits(initialLimits())).toEqual({});
  const fields = initialLimits({ concurrency: 500, cpuPercent: 65536, memoryMiB: 64, diskMiB: 16777216 });
  expect(readLimits(fields, 'worker')).toEqual({ concurrency: 500, cpuPercent: 65536, memoryMiB: 64, diskMiB: 16777216 });
  expect(() => readLimits(fields)).toThrow('Linux');
  for (const bad of [{ concurrency: '501' }, { cpuPercent: '0' }, { memoryMiB: '63' }, { diskMiB: '1e4' }, { concurrency: '1.5' }]) {
    expect(() => readLimits({ ...fields, ...bad }, 'worker')).toThrow();
  }
});

it('只允许账号在线时开启对应引擎，双 Codex 模式需两个授权', () => {
  const enabled = { ...user, account: 'worker', execution: { state: 'online' as const, engines: ['codex' as const, 'claude' as const] } };
  const compat = { ...policy, nativeOnly: false };
  expect(allowedProviders(enabled, policy)).toEqual([]);
  expect(allowedProviders(enabled, compat)).toEqual(['claude']);
  expect(allowedProviders(enabled, { ...compat, native: false })).toEqual(['claude', 'codex']);
  expect(allowedProviders({ ...enabled, execution: { state: 'online', engines: ['native', 'codex'] } }, compat)).toEqual(['codex']);
  for (const state of ['disabled', 'pending', 'offline', 'shared'] as const) {
    expect(allowedProviders({ ...enabled, execution: { ...enabled.execution, state } }, compat)).toEqual([]);
  }
  expect(allowedProviders({ ...enabled, enabled: false }, compat)).toEqual([]);
});

it('同时切换策略与类型，核对网关回执，限制读取及个人技能不能转入兼容模式', async () => {
  const compat = { ...policy, nativeOnly: false, native: false, host: true };
  const { service, calls } = fixture(req => ({ ...key, policy: req.policy, providers: ['claude'] }), '0.55.0');
  await service.updateKey('s', id, { policy: compat, providers: ['claude'] });
  expect(calls[0]?.body).toMatchObject({ op: 'keys.update', policy: compat, providers: ['claude'] });
  await expect(service.updateKey('s', id, { policy: compat, providers: ['agy'] })).rejects.toThrow('类型');
  await expect(service.updateKey('s', id, { policy: { ...compat, restrictReads: true } })).rejects.toThrow('仅原生');
  await expect(service.updateKey('s', id, { policy: { ...compat, personalSkills: true } })).rejects.toThrow('技能');
  expect(calls).toHaveLength(2);
});

it('用量按用户 ID 读取网关的累计值与今日值，保留离线不完整标记', async () => {
  const totals = { input: 20, output: 10, cacheRead: 3, cacheWrite: 7, requests: 2, costUsd: 0, costCny: 3 };
  const data = { totals, today: { ...totals, requests: 1 } };
  const row = { id: userId, incomplete: true, ...data, codex: data, agy: data };
  const { service } = fixture(() => ({ days: 7, users: [row] }), '0.55.0');
  const usage = await service.usage('s', 7);
  expect(usage.users).toEqual([row]);
  expect(userTotals(row, 'totals')).toEqual({ tokens: 120, requests: 6, cost: 9 });
  expect(userTotals(row, 'today').requests).toBe(3);
});

it('旧网关保留传统签发，不下发用户或技能操作', async () => {
  for (const version of [undefined, '0.53.99', '0.54.x', '0.54.0-dev']) expect(supportsUsers(version)).toBe(false);
  const { service, calls } = fixture(req => req.op === 'gateway.info' ? { tls: {}, version: '0.53.0' } : { id }, '0.53.0');
  await expect(service.users('s')).rejects.toThrow('0.54.0');
  await expect(service.publicSkills('s')).rejects.toThrow('0.54.0');
  await expect(service.issue('s', '', '', userId)).rejects.toThrow('0.54.0');
  expect(calls).toHaveLength(0);
  await service.issue('s', '', '');
  expect(calls[1]?.body).toMatchObject({ op: 'keys.issue', note: '' });
  expect(calls[1]?.body).not.toHaveProperty('userId');
});

it('升级后旧空 Key 仍可按原认证 ID 复制，未创建用户时兼容签发', async () => {
  let activeId = '';
  const { service } = fixture(r => {
    if (r.op === 'users.list') return { revision: 0, users: [] };
    if (r.op === 'gateway.info') return { version: '0.54.0', tls: {} };
    if (r.op === 'keys.list') return [{ id: activeId, revokedAt: null }];
    activeId = r.digest.slice(0, 16);
    return { id: activeId };
  });
  const issued = await service.issue('s', '兼容', '服务器');
  await expect(service.savedTicket('s', issued.id)).resolves.toBe(issued.ticket);
});

it('用户版本的清单与运行中网关不符时不做用户签发或轮换', async () => {
  const { service, calls } = fixture(r => {
    if (r.op === 'users.list') return directory;
    if (r.op === 'keys.list') return [key];
    return { version: '0.53.0', tls: {} };
  });
  await expect(service.issue('s', '', '', userId)).rejects.toThrow('0.54.0');
  await expect(service.rotate('s', owner, '')).rejects.toThrow('0.54.0');
  expect(calls.some(c => ['keys.issue', 'keys.rotate'].includes(c.body.op))).toBe(false);
});

it('保存用户只发送允许的字段和原版本，保留现有资源限制', async () => {
  const { service, calls } = fixture(() => ({ revision: 5, users: [{ ...user, enabled: false }] }));
  await service.saveUser('s', { revision: 4, ...user, userId, enabled: false, op: 'malformed' } as any);
  expect(calls).toEqual([{ body: { op: 'users.save', revision: 4, userId, name: user.name, enabled: false, limits: user.limits }, retry: false }]);
  for (const patch of [{ name: ' ' }, { enabled: 1 }, { account: 'root' }, { account: 'a;b' }, { limits: { concurrency: 0 } }, { revision: -1 }]) {
    expect(() => toMutation({ ...user, revision: 4, ...patch } as any)).toThrow();
  }
  expect(() => confirmedUsers(directory, { revision: 4, name: user.name, enabled: true })).toThrow();
});

it('用户目录生效后拒绝未选择用户、停用用户及未知用户', async () => {
  const { service, calls } = fixture(() => ({ revision: 1, users: [{ ...user, enabled: false }] }));
  for (const target of [undefined, userId, other]) await expect(service.issue('s', '备注', '服务器', target)).rejects.toThrow();
  expect(calls.map(c => c.body.op)).toEqual(['users.list', 'users.list', 'users.list']);
});

it('仅在用户归属和新票据的认证 ID 确认后保存；SSH 只传摘要', async () => {
  let mismatch = false;
  const { service, calls, store } = fixture(r => r.op === 'users.list' ? directory : r.op === 'gateway.info'
    ? { version: '0.54.0', tls: {} } : { id: r.digest.slice(0, 16), userId: mismatch ? other : userId, authId: r.digest.slice(0, 16) });
  const issued = await service.issue('s', '备注', '服务器', userId);
  const body = calls.at(-1)!.body;
  expect(body).toMatchObject({ op: 'keys.issue', userId, note: '备注' });
  expect(Object.keys(body).sort()).toEqual(['digest', 'note', 'op', 'userId']);
  expect(ticketAuthId(issued.ticket)).toBe(body.digest.slice(0, 16));
  expect(store.set).toHaveBeenCalledWith('s', issued.id, issued.ticket);
  mismatch = true;
  await expect(service.issue('s', '', '', userId)).rejects.toThrow(/归属/);
  expect(store.set).toHaveBeenCalledTimes(1);
});

it('主进程拒绝已有归属、已有项目的旧 Key；合法绑定使用用户目录快照', async () => {
  let previous: any = key;
  const { service, calls } = fixture(r => r.op === 'keys.list' ? [previous] : key);
  await expect(service.bindUser('s', owner)).rejects.toThrow(/改绑/);
  previous = { ...key, userId: undefined, projects: ['/existing'] };
  await expect(service.bindUser('s', owner)).rejects.toThrow(/迁移/);
  previous.projects = [];
  await expect(service.bindUser('s', owner)).resolves.toEqual(key);
  expect(calls.filter(c => c.body.op === 'keys.bindUser')).toEqual([{ body: { op: 'keys.bindUser', ...owner }, retry: false }]);
});

it.each([false, true])('轮换保留稳定 ID，核对更换后的认证 ID，丢应答时查证而不重复执行（%s）', async lost => {
  let active = key;
  const { service, calls, entries } = fixture(r => {
    if (r.op === 'keys.list') return [active];
    if (r.op === 'gateway.info') return { version: '0.54.0', tls: {} };
    active = { ...key, authId: r.digest.slice(0, 16) };
    return lost ? 'offline' : active;
  });
  const issued = await service.rotate('s', owner, '示例');
  expect(issued.id).toEqual(id);
  expect(entries.get(id)).toBe(issued.ticket);
  expect(ticketAuthId(issued.ticket)).toBe(active.authId);
  expect(await service.savedTicket('s', id)).toEqual(issued.ticket);
  const rotates = calls.filter(c => c.body.op === 'keys.rotate');
  expect(rotates).toHaveLength(1);
  expect(rotates[0]).toMatchObject({ body: { id, revision: 4 }, retry: false });
  active = { ...key, authId: other };
  await expect(service.savedTicket('s', id)).rejects.toThrow(/轮换/);
});

it('排在轮换之后的复制只会读到当前票据，不能把旧票据写回', async () => {
  let active = key;
  const { service, entries } = fixture(r => {
    if (r.op === 'keys.list') return [active];
    if (r.op === 'gateway.info') return { version: '0.54.0', tls: {} };
    active = { ...key, authId: r.digest.slice(0, 16) };
    return active;
  });
  entries.set(id, 'stale');
  const rotating = service.rotate('s', owner, '示例');
  const copying = service.savedTicket('s', id);
  const rotated = await rotating;
  expect(await copying).toBe(rotated.ticket);
  expect(entries.get(id)).toEqual(rotated.ticket);
});

it('轮换已完成但本机存储不可用时保留一次获取票据的机会', async () => {
  const { service, store } = fixture(r => r.op === 'keys.list' ? [key] : r.op === 'gateway.info'
    ? { version: '0.54.0', tls: {} } : { ...key, authId: r.digest.slice(0, 16) });
  store.set.mockImplementation(() => { throw Error('磁盘不可用'); });
  const issued = await service.rotate('s', owner, '');
  expect(issued.saved).toBe(false);
  expect(issued.ticket).toMatch(/^cf2\./);
});

it('只有仍归属于当前 Key 的待审核项目可通过，审核请求不携带外部提供的额外字段', async () => {
  const item = { ...key, projects: ['/allowed', '/other'], skillReview: ['/allowed'] };
  const { service, calls } = fixture(r => r.op === 'keys.list' ? [item] : { ...item, skillReview: [] });
  await expect(service.approveSkills('s', owner, '/other')).rejects.toThrow(/已变化/);
  await service.approveSkills('s', owner, '/allowed');
  expect(calls.at(-1)).toEqual({ body: { op: 'keys.approveSkills', id, path: '/allowed', revision: 4 }, retry: false });
});

it('公共技能按版本提交，确认发布和移除，拒绝未知操作及错误回应', async () => {
  const { service, calls } = fixture(r => r.op === 'skills.public' ? { revision: 1, skills: [] }
    : { revision: r.revision + 1, skills: r.skill ? [r.skill] : [] });
  await service.publicSkills('s');
  await service.publishSkill('s', { revision: 1, skill });
  await service.publishSkill('s', { revision: 2, remove: skill.name });
  expect(calls).toEqual([
    { body: { op: 'skills.public' }, retry: true },
    { body: { op: 'skills.publish', revision: 1, skill }, retry: false },
    { body: { op: 'skills.publish', revision: 2, remove: skill.name }, retry: false },
  ]);
  expect(() => confirmedSkills({ revision: 2, skills: [] }, { revision: 1, skill })).toThrow();
  expect(() => toChange({ revision: 1, remove: 'abc', skill } as any)).toThrow();
  expect(() => toChange({ revision: 1, remove: '../unsafe' })).toThrow();
});

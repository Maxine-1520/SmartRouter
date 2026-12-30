import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { ControlPeer } from '../src/execution-control.js';
import { Admission, type Job, type Pool } from '../src/admission.js';
import { AdmissionController, WorkerAdmission } from '../src/execution-admission.js';
import { ScheduledQueue } from '../src/scheduled.js';
import { GatewayState, digestOf, type Limits } from '../src/state.js';

const limits = (patch: Partial<Limits> = {}): Limits => ({
  total: 3, perKey: 2, codexTotal: 3, codexPerKey: 2, agyTotal: 3, agyPerKey: 2, queue: 8, memoryPercent: 0, ...patch,
});
const job = (keyId: string, sessionId: string, provider: Pool = 'claude') => ({
  keyId, sessionId, provider, enqueuedAt: Date.now(), dispatch: vi.fn(), notify: vi.fn(), canceled: vi.fn(),
  message: { content: 'private message', clientMessageId: 'secret-mid', attachments: [{ path: '/private/path' }] },
} satisfies Job);
const user = (key: string) => key.startsWith('old') ? undefined : { userId: key[0]!, concurrency: 1 };
const gate = () => {
  let resume!: () => void;
  const wait = new Promise<void>((done) => { resume = done; });
  return { wait, resume };
};

function connect(central: Admission, userId: string, authorize = (_id: string, _pool: Pool, _full: boolean) => true) {
  type Frame = Record<string, unknown>;
  let worker: WorkerAdmission;
  const requests: Frame[] = [], notices: Frame[] = [];
  const state = { wait: undefined as Promise<void> | undefined, delayNotices: false, failRelease: false };
  const controller = new AdmissionController(central, userId, authorize, (frame) => {
    const message = JSON.parse(JSON.stringify(frame)) as Frame;
    notices.push(message);
    if (!state.delayNotices) worker.handle(message);
  });
  worker = new WorkerAdmission(() => central.snapshot().limits, async (frame) => {
    const data = JSON.parse(JSON.stringify(frame)) as Frame;
    requests.push(data);
    if (state.failRelease && data.op === 'release') throw new Error('temporary');
    const result = controller.handle(data);
    if (state.wait && data.op !== 'release') await state.wait;
    return structuredClone(result);
  });
  return { worker, controller, requests, notices, state };
}

describe('用户总并发和中央准入', () => {
  it('合并所有引擎和多把 Key，保留旧 Key、原有池上限、Key 上限和公平性', () => {
    let cap: number | undefined = 1;
    const central = new Admission(() => limits({ perKey: 1, queue: 1 }), undefined, (key) =>
      key.startsWith('a') ? { userId: 'a', concurrency: cap } : undefined);
    const first = job('a1', 'first'), second = job('a2', 'second', 'codex');
    expect(central.admit(first).status).toBe('started');
    expect(central.admit(second)).toMatchObject({ status: 'queued', reason: 'user', max: 1, active: 1 });
    expect(central.admit(job('a3', 'third', 'agy')).status).toBe('rejected');
    // 单用户排队占满等待队列时不能让同类型的其他可运行用户饥饿。
    expect(central.admit(job('old', 'fourth', 'codex')).status).toBe('started');
    expect(central.admit(job('old', 'fifth')).status).toBe('started');
    cap = 2;
    central.recheck();
    expect(second.dispatch).toHaveBeenCalledOnce();
    expect(central.admit(job('a1', 'sixth'))).toMatchObject({ status: 'queued', reason: 'key' });
    cap = undefined;
    expect(central.admit(job('a2', 'seventh', 'agy')).status).toBe('started');
    central.release('first');
    expect(central.isActive('sixth')).toBe(true);
  });

  it('隔离跨用户同名会话，不传正文、附件和客户端 ID，中央本地校正不能提前释放远端名额', async () => {
    const central = new Admission(() => limits(), undefined, user);
    const a = connect(central, 'a'), b = connect(central, 'b'), second = connect(central, 'a');
    const turn = job('a1', 'same-session', 'codex');
    expect(await a.worker.admitAsync(turn)).toEqual({ status: 'started' });
    expect(await b.worker.admitAsync(job('b1', 'same-session', 'codex'))).toEqual({ status: 'started' });
    expect((await second.worker.admitAsync(job('a1', 'same-session', 'codex'))).status).toBe('rejected');
    expect((await a.worker.admitAsync(turn)).status).toBe('rejected');
    expect(turn.dispatch).toHaveBeenCalledOnce();
    expect(JSON.stringify(a.requests)).not.toMatch(/private|secret-mid|same-session|dispatch|attachment/);
    expect(Object.keys(a.requests[0]!).sort()).toEqual(['full', 'keyId', 'op', 'provider', 'session', 'token']);
    expect(central.activeOf('a1')).toEqual([]);
    central.markRunning('same-session', 'old1');
    central.reconcile(new Set(), 0);
    expect(central.snapshot().active).toBe(2);
    const waiting = job('a2', 'delayed', 'agy');
    expect(await a.worker.admitAsync(waiting)).toMatchObject({ status: 'queued', reason: 'user' });
    expect(a.worker.queuedOf('delayed')?.job.message).toEqual(waiting.message);
    expect(a.worker.queuedSessions('a2')).toEqual(['delayed']);
    expect(central.queuedSessions('a2')).toEqual([]);
    expect(a.worker.snapshot()).toMatchObject({ active: 1, queued: 1 });
    expect(a.worker.perKeyByProvider().a2?.agy.queued).toBe(1);
    expect(central.perKeyByProvider().b1?.codex.active).toBe(1);
    a.worker.release('same-session');
    expect(waiting.dispatch).toHaveBeenCalledOnce();
    expect(central.snapshot().active).toBe(2);
    a.controller.close();
    expect(central.snapshot().active).toBe(1);
    b.worker.release('same-session');
    expect(central.snapshot().active).toBe(0);
  });

  it('同一等待队列落实整机内存和引擎上限，位置通知与取消顺序一致', async () => {
    const cfg = limits({ total: 1, memoryPercent: 80 });
    const memory = { usedBytes: 9 * 1024 ** 3, totalBytes: 10 * 1024 ** 3 };
    const central = new Admission(() => cfg, () => memory, user);
    const a = connect(central, 'a'), b = connect(central, 'b');
    central.admit(job('old', 'local'));
    const first = job('a1', 'one'), second = job('b1', 'two');
    expect(await a.worker.admitAsync(first)).toMatchObject({ position: 1, reason: 'server' });
    expect(await b.worker.admitAsync(second)).toMatchObject({ position: 2, reason: 'server' });
    expect(a.worker.cancelQueued('one', 'wrong')).toBeUndefined();
    expect(a.worker.cancelQueued('one', 'a1')).toBe(first);
    expect(second.notify).toHaveBeenCalledWith(expect.objectContaining({ position: 1 }));
    cfg.total = 2;
    central.recheck();
    expect(b.worker.queuedOf('two')?.info.reason).toBe('memory');
    expect(b.worker.snapshot().memoryWaiting).toBe(1);
    b.worker.handle(b.notices[0]);
    expect(b.worker.queuedOf('two')?.info.reason).toBe('memory');
    memory.usedBytes = 1;
    central.recheck();
    expect(second.dispatch).toHaveBeenCalledOnce();
    expect(first.dispatch).not.toHaveBeenCalled();
  });

  it('拒绝跨用户、失效权限和附带内容的申请，旧释放和重复派发不影响下一轮', async () => {
    let enabled = true;
    const central = new Admission(() => limits(), undefined, user);
    const a = connect(central, 'a', (_, pool, full) => enabled && pool === 'codex' && !full);
    expect((await a.worker.admitAsync(job('b1', 'wrong', 'codex'))).status).toBe('rejected');
    expect((await a.worker.admitAsync(job('a1', 'claude'))).status).toBe('rejected');
    expect((await a.worker.admitAsync({ ...job('a1', 'full', 'codex'), nativeFullAccess: true })).status).toBe('rejected');
    const first = job('a1', 'running', 'codex');
    await a.worker.admitAsync(first);
    const token = a.requests.at(-1)!.token;
    expect(a.controller.handle(a.requests.at(-1))).toMatchObject({ status: 'rejected' });
    const waiting = job('a2', 'later', 'codex');
    await a.worker.admitAsync(waiting);
    enabled = false;
    central.recheck();
    expect(waiting.canceled).toHaveBeenCalledOnce();
    expect(waiting.dispatch).not.toHaveBeenCalled();
    expect(central.snapshot().queued).toBe(0);
    enabled = true;
    a.worker.release('running');
    await a.worker.admitAsync(first);
    a.controller.handle({ op: 'release', token });
    expect(central.snapshot().active).toBe(1);
    expect(a.controller.handle({ ...a.requests.at(-1), token: '100.' + 'a'.repeat(32), content: 'not allowed' })).toMatchObject({ status: 'rejected' });
    expect(first.dispatch).toHaveBeenCalledTimes(2);
    a.controller.close();
    expect(central.snapshot().active).toBe(0);
  });

  it('先收到派发事件或先取消，均不因迟到应答而重复启动', async () => {
    const central = new Admission(() => limits(), undefined, user);
    const a = connect(central, 'a');
    central.admit(job('a1', 'busy'));
    const gate1 = gate();
    a.state.wait = gate1.wait;
    const pending = job('a2', 'after');
    const accepted = a.worker.admitAsync(pending);
    central.release('busy');
    expect(a.notices.at(-1)?.kind).toBe('started');
    expect(pending.dispatch).not.toHaveBeenCalled();
    gate1.resume();
    expect(await accepted).toEqual({ status: 'started' });
    a.worker.handle(a.notices.at(-1));
    expect(pending.dispatch).toHaveBeenCalledOnce();
    a.worker.release('after');
    const gate2 = gate();
    a.state.wait = gate2.wait;
    const canceled = job('a2', 'after');
    const inFlight = a.worker.admitAsync(canceled);
    expect(a.worker.cancelQueued('after')).toBe(canceled);
    expect(await inFlight).toEqual({ status: 'canceled' });
    gate2.resume();
    expect(canceled.dispatch).not.toHaveBeenCalled();
    expect(central.snapshot()).toMatchObject({ active: 0, queued: 0 });
  });

  it('取消与派发交错后不残留名额，旧事件不能替代新申请', async () => {
    const central = new Admission(() => limits(), undefined, user);
    const a = connect(central, 'a');
    a.state.delayNotices = true;
    central.admit(job('a1', 'busy'));
    const first = job('a2', 'again', 'codex');
    await a.worker.admitAsync({ ...first, nativeFullAccess: true });
    central.release('busy');
    const notice = a.notices.at(-1);
    expect(notice?.kind).toBe('started');
    expect(a.worker.cancelQueuedOf('a2', true)).toHaveLength(1);
    expect(central.snapshot().active).toBe(0);
    central.admit(job('a1', 'busy'));
    const next = job('a2', 'again', 'codex');
    await a.worker.admitAsync(next);
    a.worker.handle(notice);
    expect(first.dispatch).not.toHaveBeenCalled();
    expect(next.dispatch).not.toHaveBeenCalled();
    expect(a.worker.cancelQueuedOf('a2', true)).toEqual([]);
    a.state.delayNotices = false;
    central.cancelQueuedOf('a2');
    expect(next.canceled).toHaveBeenCalledOnce();
    expect(a.worker.isQueued('again')).toBe(false);
  });

  it('外部启动只占用名额，定期校正仅释放已结束的运行，队列后继保留自己的名额', async () => {
    const central = new Admission(() => limits(), undefined, user);
    const a = connect(central, 'a');
    a.worker.markRunning('observed', 'a1', 'agy');
    a.worker.markRunning('observed', 'a1', 'agy');
    expect(a.requests).toHaveLength(1);
    expect(central.snapshot().byProvider.agy.active).toBe(1);
    const second = job('a2', 'later', 'codex');
    await a.worker.admitAsync(second);
    a.worker.reconcile(new Set(['observed']), 0);
    expect(second.dispatch).not.toHaveBeenCalled();
    a.worker.reconcile(new Set(), 0);
    expect(second.dispatch).toHaveBeenCalledOnce();
    expect(central.snapshot().byProvider.codex.active).toBe(1);
    expect(a.worker.activeOf('a2')).toEqual(['later']);
    a.worker.reconcile(new Set(), 0);
    expect(central.snapshot().active).toBe(0);
    central.markRunning('other', 'a1');
    const duplicate = job('a2', 'same');
    await a.worker.admitAsync(duplicate);
    a.worker.markRunning('same', 'a2');
    expect(duplicate.canceled).toHaveBeenCalledOnce();
    expect(central.snapshot()).toMatchObject({ active: 2, queued: 0 });
    expect(duplicate.dispatch).not.toHaveBeenCalled();
  });

  it('关闭连接先取消该连接的队列，释放失败可重试，断开后禁止本地放行', async () => {
    const central = new Admission(() => limits({ total: 1 }), undefined, user);
    const a = connect(central, 'a'), b = connect(central, 'b');
    const canceled = job('a2', 'would-run'), next = job('b1', 'other');
    await a.worker.admitAsync(job('a1', 'first'));
    await a.worker.admitAsync(canceled);
    await b.worker.admitAsync(next);
    a.controller.close();
    a.worker.close();
    expect(canceled.dispatch).not.toHaveBeenCalled();
    expect(canceled.canceled).toHaveBeenCalledOnce();
    expect(next.dispatch).toHaveBeenCalledOnce();
    expect(central.snapshot()).toMatchObject({ active: 1, queued: 0 });
    expect((await a.worker.admitAsync(canceled)).status).toBe('rejected');
    expect(a.worker.admit(canceled).status).toBe('rejected');
    expect(a.worker.tryStart(canceled)).toBe(false);
    b.state.failRelease = true;
    b.worker.release('other');
    await Promise.resolve();
    expect(central.snapshot().active).toBe(1);
    b.state.failRelease = false;
    b.worker.recheck();
    expect(central.snapshot().active).toBe(0);
  });

  it('真实回环 WebSocket 控制连接只传准入信息，突发断连释放运行且不启动残留排队项', async () => {
    const sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(sockets, 'listening');
    const connection = once(sockets, 'connection');
    const client = new WebSocket('ws://127.0.0.1:' + (sockets.address() as { port: number }).port);
    const [[server]] = await Promise.all([connection, once(client, 'open')]) as [[WebSocket], unknown];
    const central = new Admission(limits, undefined, user);
    const frames: string[] = [];
    server.on('message', (frame) => frames.push(String(frame)));
    let controller: AdmissionController, worker: WorkerAdmission;
    const master = new ControlPeer(server, (_, payload) => controller.handle(payload), () => controller.close());
    const remote = new ControlPeer(client, (_, payload) => worker.handle(payload), () => worker.close());
    controller = new AdmissionController(central, 'a', (key) => key.startsWith('a'), (f) => master.notify('admission', f));
    worker = new WorkerAdmission(limits, (frame) => remote.call('admission', frame));
    try {
      const first = job('a1', 'confidential-session-1'), second = job('a2', 'confidential-session-2', 'codex');
      const pending = job('a1', 'confidential-session-3');
      expect(await worker.admitAsync(first)).toEqual({ status: 'started' });
      expect(await worker.admitAsync(second)).toMatchObject({ status: 'queued', reason: 'user' });
      worker.release(first.sessionId);
      await vi.waitFor(() => expect(second.dispatch).toHaveBeenCalledOnce());
      expect(await worker.admitAsync(pending)).toMatchObject({ status: 'queued' });
      expect(frames.join('')).not.toMatch(/private|confidential|secret-mid/);
      client.terminate();
      await vi.waitFor(() => {
        expect(central.snapshot()).toMatchObject({ active: 0, queued: 0 });
        expect(worker.snapshot()).toMatchObject({ active: 0, queued: 0 });
      });
      expect(pending.dispatch).not.toHaveBeenCalled();
      expect(pending.canceled).toHaveBeenCalledOnce();
    } finally {
      master.close();
      remote.close();
      sockets.close();
    }
  });

  it('中央 RPC 异常、错误返回、派发失败都不会静默执行或泄漏名额', async () => {
    const bad = job('a1', 'bad');
    for (const send of [async () => { throw new Error('private'); }, async () => ({}), async () => ({ status: 'queued', position: 1 })]) {
      const worker = new WorkerAdmission(limits, send);
      expect(await worker.admitAsync(bad)).toMatchObject({ status: 'rejected' });
      expect(worker.isQueued(bad.sessionId)).toBe(false);
      expect(bad.dispatch).not.toHaveBeenCalled();
    }
    const central = new Admission(limits, undefined, user);
    const a = connect(central, 'a');
    bad.dispatch.mockImplementation(() => { throw Error('delivery failed'); });
    await expect(a.worker.tryStartAsync(bad)).rejects.toThrow('delivery failed');
    expect(central.snapshot().active).toBe(0);
    expect(await a.worker.tryStartAsync(job('a1', 'current'))).toBe(true);
    expect(await a.worker.tryStartAsync(job('a2', 'busy'))).toBe(false);
    expect(central.snapshot().queued).toBe(0);
  });
});

describe('定时任务等待中央名额期间的竞态', () => {
  it.each(['取消', '停用', '修改绑定', '上下文变化', '成功'])('%s', async (action) => {
    const dir = mkdtempSync(join(tmpdir(), 'sr-central-schedule-'));
    try {
      const state = new GatewayState(dir);
      const { id } = state.issue(digestOf('scheduled-test'));
      state.assignProject(id, dir);
      const key = state.byId(id);
      const sessionId = 'schedule-session';
      const caller = connect(new Admission(limits), 'a');
      const latch = gate();
      caller.state.wait = latch.wait;
      const send = vi.fn(async () => {});
      const schedules = new ScheduledQueue(dir, {
        state, admission: caller.worker, busy: (sid: string) => caller.worker.isActive(sid),
        ownership: { refreshSession: async () => ({ path: dir, provider: 'claude' }), allProjects: async () => [{ projectId: 'p', path: dir }] },
        cloud: { data: async () => ({ sessions: [] }) },
        hostSsh: { alias: () => 'test', configPath: () => 'test' },
        stopGuard: { cancel: vi.fn() },
        hub: { notifyAll: vi.fn(), gatewaySender: async () => send, runDispatched: vi.fn(), announceContext: vi.fn(), notifyWatchers: vi.fn() },
      } as unknown as ConstructorParameters<typeof ScheduledQueue>[1], () => {});
      const plan = schedules.create(key, {
        sessionId, projectPath: dir, projectId: 'p', provider: 'claude', mobile: true,
        scheduledFor: new Date(1).toISOString(), content: 'schedule-content', folderRevision: 0,
      }, {});
      const due = schedules.runDue();
      await vi.waitFor(() => expect(caller.requests[0]?.op).toBe('try'));
      expect(send).not.toHaveBeenCalled();
      if (action === '取消') expect(await schedules.cancel(key, sessionId, plan.id)).toBe(true);
      if (action === '停用') state.update(id, { revoked: true });
      if (action === '修改绑定') state.setFolder(id, dir, 'C:\\temp', 0);
      if (action === '上下文变化') state.setContextPolicy({ ...state.contextPolicy, enabled: true });
      latch.resume();
      await due;
      await schedules.runDue();
      expect(send).toHaveBeenCalledTimes(action === '成功' ? 1 : 0);
      if (action === '取消' || action === '成功') expect(schedules.list(id)).toEqual([]);
      else expect(schedules.list(id)[0]?.status).toBe('failed');
      if (action !== '成功') expect(caller.worker.isActive(sessionId)).toBe(false);
      expect(JSON.stringify(caller.requests)).not.toContain('schedule-content');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

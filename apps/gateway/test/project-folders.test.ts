import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Admission } from '../src/admission.js';
import { ScheduledQueue } from '../src/scheduled.js';
import { GatewayState, digestOf, validFolder } from '../src/state.js';

let dir: string;
let state: GatewayState;
const digest = digestOf('folder-tests');
const path = '/work/project-a';
const projectId = 'projectA';
const sessionId = 'sess-1234';
const policy = { host: true, files: false, codexWorkspaceOnly: false, native: false };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cfgw-folder-'));
  state = new GatewayState(dir);
  const { id } = state.issue(digest);
  state.assignProject(id, path);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('persistent project folders', () => {
  it('checks Windows absolute paths and normalizes drives, UNC and Unicode', () => {
    expect(validFolder('D:\\')).toBe('D:\\');
    expect(validFolder('C:/论文 计划/')).toBe('C:\\论文 计划');
    expect(validFolder('\\\\server\\share\\notes\\')).toBe('\\\\server\\share\\notes');
    for (const value of [null, 'D:', '..\\work', '/tmp', 'C:\\x\\..\\y', 'C:\\..', '\\\\server', '\\\\?\\C:\\bad', 'C:\\x:foo', 'C:\\a\nb', 'D:\\NUL']) {
      expect(() => validFolder(value)).toThrow();
    }
  });

  it('migrates pre-version state and preserves CAS across restart, unbind and reassignment', () => {
    const id = state.byDigest(digest)!.id;
    const file = join(dir, 'state.json');
    const legacy = JSON.parse(readFileSync(file, 'utf8'));
    legacy.keys[0].folders = { [path]: 'C:\\old' };
    writeFileSync(file, JSON.stringify(legacy));
    state = new GatewayState(dir);
    expect(state.folderRevision(id, path)).toBe(1);
    expect(() => state.setFolder(id, path, 'D:\\wrong')).toThrow('版本');
    state.setFolder(id, path, null, 1);
    state = new GatewayState(dir);
    expect(state.folderOf(id, path)).toBeUndefined();
    expect(state.folderRevision(id, path)).toBe(2);
    state.setFolder(id, path, 'D:\\新 文件夹', 2);
    state = new GatewayState(dir);
    expect(state.folderOf(id, path)).toBe('D:\\新 文件夹');
    state.unassignProject(id, path);
    state.assignProject(id, path);
    expect(state.folderRevision(id, path)).toBe(4);
    expect(() => state.setFolder(id, path, null, 3)).toThrow('版本');
    state.update(id, { policy: { ...policy, host: false } });
    expect(() => state.setFolder(id, path, 'D:\\x', 4)).toThrow('权限');
    state.update(id, { policy, revoked: true });
    expect(() => state.setFolder(id, path, 'D:\\x', 4)).toThrow('权限');
  });

  it('does not publish an in-memory folder change when the atomic write fails', () => {
    const key = state.byDigest(digest)!;
    state.setFolder(key.id, path, 'C:\\old', 0);
    const file = join(dir, 'state.json');
    renameSync(file, file + '.bak');
    mkdirSync(file);
    expect(() => state.setFolder(key.id, path, 'D:\\new', 1)).toThrow();
    expect(key.folders?.[path]).toBe('C:\\old');
    expect(state.folderRevision(key.id, path)).toBe(1);
  });
});

describe('durable scheduled dispatch', () => {
  function setup() {
    const key = state.byDigest(digest)!;
    state.setFolder(key.id, path, 'C:\\work');
    state.setHost(key.id, { username: 'user', hostname: 'PC', hostKey: 'test-host' });
    const send = vi.fn(async (_frame: Record<string, unknown>, _confirm?: boolean) => {});
    const events = vi.fn();
    const ctx = {
      state,
      admission: new Admission(() => state.limits),
      busy: () => false,
      ownership: {
        refreshSession: vi.fn(async () => ({ path, provider: 'claude' })),
        allProjects: vi.fn(async () => [{ projectId, path }]),
      },
      cloud: { data: vi.fn(async () => ({ sessions: [] })) },
      hub: { notifyAll: events, notifyWatchers: vi.fn(), runDispatched: vi.fn(), announceContext: vi.fn(), gatewaySender: vi.fn(async () => send) },
      hostSsh: { alias: () => 'pc', configPath: () => '/config' },
      stopGuard: { cancel: vi.fn() },
    };
    const queue = () => new ScheduledQueue(dir, ctx as unknown as ConstructorParameters<typeof ScheduledQueue>[1], vi.fn());
    const q = queue();
    const plan = q.create(key, {
      projectId, projectPath: path, sessionId, provider: 'claude', mobile: false,
      content: '定时测试', scheduledFor: new Date(5000).toISOString(), folderRevision: 1,
    }, { model: 'opus', cwd: '/bad', folderRevision: 1 });
    return { key, queue, q, ctx, plan, send, events };
  }

  it('survives a restart, waits for capacity and dispatches once without an online client', async () => {
    const { key, queue, q, ctx, plan, send, events } = setup();
    q.stop();
    const restarted = queue();
    await restarted.runDue(4999);
    expect(send).not.toHaveBeenCalled();
    state.setLimits({ total: 1, perKey: 1 });
    ctx.admission.markRunning('blocking', key.id);
    await restarted.runDue(5001);
    expect(restarted.list(key.id)).toMatchObject([{ status: 'pending', id: plan.id }]);
    ctx.admission.release('blocking');
    await Promise.all([restarted.runDue(5001), restarted.runDue(5002)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ sessionId, options: { model: 'opus' }, content: expect.stringContaining('C:\\work') }), true);
    expect(events).toHaveBeenCalledWith(key.id, { kind: 'scheduled_messages_changed', sessionId });
    expect(queue().list(key.id)).toHaveLength(0);
  });

  it.each(['revision', 'revoked', 'host', 'moved', 'provider', 'identity', 'project'])('rejects changes to %s during dispatch preparation', async (change) => {
    const { key, q, ctx, send, queue } = setup();
    ctx.hub.gatewaySender.mockImplementationOnce(async () => {
      if (change === 'revision') state.setFolder(key.id, path, 'C:\\work', 1);
      if (change === 'revoked') state.update(key.id, { revoked: true });
      if (change === 'host') state.update(key.id, { policy: { ...policy, host: false } });
      if (change === 'moved') state.unassignProject(key.id, path);
      if (change === 'provider') state.update(key.id, { providers: [] });
      if (change === 'identity') state.setHost(key.id, { username: 'other', hostname: 'NEWPC', hostKey: 'other' });
      return send;
    });
    if (change === 'project') ctx.ownership.allProjects.mockResolvedValueOnce([]);
    await q.runDue(5001);
    expect(send).not.toHaveBeenCalled();
    expect(queue().list(key.id)).toMatchObject([{ status: 'failed', failureReason: expect.any(String) }]);
    expect(ctx.admission.isActive(sessionId)).toBe(false);
  });

  it('never starts the same session twice while a slow acknowledgement lets other sessions progress', async () => {
    const { key, q, send, plan } = setup();
    const another = 'sess-5678';
    const input = {
      projectId, projectPath: path, provider: 'claude' as const, mobile: false, folderRevision: 1,
      content: 'another task', scheduledFor: new Date(5001).toISOString(),
    };
    q.create(key, { ...input, sessionId }, {});
    q.create(key, { ...input, sessionId: another }, {});
    let resolve!: () => void;
    const pending = new Promise<void>((done) => { resolve = done; });
    send.mockImplementation(async (frame) => { if (frame.sessionId === sessionId) await pending; });
    const firstRun = q.runDue(5002);
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      await q.runDue(5003);
      expect(send.mock.calls.map(([f]) => f.sessionId).sort()).toEqual([sessionId, another]);
      await expect(q.cancel(key, sessionId, plan.id)).rejects.toMatchObject({ status: 409 });
    } finally {
      resolve();
      await firstRun;
    }
    expect(q.list(key.id)).toMatchObject([{ sessionId, status: 'pending' }]);
  });

  it('does not launch a stale scheduled message after a policy change while the socket was opening', async () => {
    const { key, q, ctx, send, queue } = setup();
    ctx.hub.gatewaySender.mockImplementationOnce(async () => {
      state.setContextPolicy({ ...state.contextPolicy, server: [{ engine: 'claude', model: '*', maxWindow: 120_000 }] });
      return send;
    });
    await q.runDue(5001);
    expect(send).not.toHaveBeenCalled();
    expect(queue().list(key.id)).toMatchObject([{ status: 'failed', failureReason: expect.stringContaining('策略') }]);
    expect(ctx.admission.isActive(sessionId)).toBe(false);
  });

  it('lets cancellation win while ownership lookups are pending', async () => {
    const { key, q, plan, ctx, send, queue } = setup();
    ctx.ownership.allProjects.mockImplementationOnce(async () => {
      await expect(q.cancel(key, 'wrong', plan.id)).rejects.toMatchObject({ status: 404 });
      expect(await q.cancel(key, sessionId, plan.id)).toBe(true);
      return [{ path, projectId }];
    });
    await q.runDue(5001);
    expect(send).not.toHaveBeenCalled();
    expect(queue().list(key.id)).toHaveLength(0);
  });

  it('records the uncertain interval before the first socket write and never replays it', async () => {
    const { key, queue, q, ctx, plan, send } = setup();
    let statusBeforeSend = '';
    send.mockImplementationOnce(async () => {
      statusBeforeSend = JSON.parse(readFileSync(join(dir, 'scheduled', plan.id + '.json'), 'utf8')).status;
      throw new Error('socket closed');
    });
    await q.runDue(5001);
    expect(statusBeforeSend).toBe('sending');
    expect(q.list(key.id)[0]?.status).toBe('failed');
    expect(ctx.admission.isActive(sessionId)).toBe(false);
    // 模拟进程在 socket 写入后、确认前退出。
    writeFileSync(join(dir, 'scheduled', plan.id + '.json'), JSON.stringify({ ...plan, status: 'sending' }));
    const restarted = queue();
    await restarted.runDue(5002);
    expect(send).toHaveBeenCalledTimes(1);
    expect(restarted.list(key.id)[0]).toMatchObject({ status: 'failed', failureReason: expect.stringContaining('重启') });
    expect(await restarted.cancel(key, sessionId, plan.id)).toBe(true);
  });
});

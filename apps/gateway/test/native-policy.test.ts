import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { accessRequest, verifiedAccess } from '../src/native-access.js';
import { nativeModels } from '../src/native-models.js';
import { NativeApprovals } from '../src/native-approvals.js';
import { goalCommand, parseCommand } from '../src/native-commands.js';
import type { NativeFrame as Frame } from '../src/codex-channel.js';

const root = resolve('test');
const ask = 'item/tool/requestUserInput';
const cmd = 'item/commandExecution/requestApproval';

function harness() {
  const rpc = { reply: vi.fn(), close: vi.fn(), request: vi.fn() };
  const frames: Frame[] = [];
  const approvals = new NativeApprovals(rpc, root, (f) => frames.push(f));
  return { approvals, rpc, frames };
}

describe('Native session policy', () => {
  it('reads positive model limits only from the catalog, independently of runtime usage', async () => {
    const models = await nativeModels(async () => ({ data: [
      { model: 'One', maxContextWindow: 200000, contextWindow: 160000 },
      { model: 'Two', context_window: '400000', maxContextWindow: -1, tokenUsage: { modelContextWindow: 300000 } },
    ] }));
    expect(models.map(m => m.modelLimit)).toEqual([160000, undefined]);
  });

  it('requires effective workspace, reviewer, no extra directories and no network', () => {
    const req = accessRequest(root, false, false);
    const policy = { type: 'workspaceWrite', writableRoots: [root], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true };
    const res = { ...req, sandbox: policy };
    expect(verifiedAccess(req, res)).toEqual({ access: 'workspaceWrite', approval: 'on-request' });
    expect(verifiedAccess(req, { ...res, sandbox: { type: 'readOnly', networkAccess: false } })?.access).toBe('readOnly');
    for (const patch of [{ approvalsReviewer: 'auto_review' }, { cwd: 'other' }, { runtimeWorkspaceRoots: [root, 'other'] },
      { approvalPolicy: 'untrusted' }, ...[{ type: 'dangerFullAccess' }, { excludeSlashTmp: false }, { excludeTmpdirEnvVar: false },
        { networkAccess: true }, { writableRoots: ['other'] }].map((p) => ({ sandbox: { ...policy, ...p } }))]) {
      expect(verifiedAccess(req, { ...res, ...patch })).toBeUndefined();
    }
    expect(verifiedAccess(accessRequest(root, true, true), { ...res, approvalPolicy: 'never' })).toBeUndefined();
    expect(verifiedAccess(accessRequest(root, false, true), res)).toBeUndefined();
  });

  it('requires an exact effective Full Access reply and never accepts it on sandboxed turns', () => {
    const full = accessRequest(root, false, false, false, true);
    expect(full).toMatchObject({sandbox:'danger-full-access',approvalPolicy:'never'});
    const effective = {...full, sandbox:{type:'dangerFullAccess'}, activePermissionProfile:null};
    expect(verifiedAccess(full, effective)).toEqual({access:'dangerFullAccess',approval:'never'});
    expect(verifiedAccess(accessRequest(root,false,false), effective)).toBeUndefined();
    for (const patch of [{cwd:'wrong'}, {approvalPolicy:'on-request'}, {approvalsReviewer:'other'},
      {runtimeWorkspaceRoots:[]}, {sandbox:{type:'readOnly',networkAccess:false}}, {activePermissionProfile:{id:'unexpected'}}]) {
      expect(verifiedAccess(full, {...effective,...patch})).toBeUndefined();
    }
    expect(() => accessRequest(root, true, false, false, true)).toThrow();
    expect(() => accessRequest(root, false, true, false, true)).toThrow();
    expect(() => accessRequest(root, false, false, true, true)).toThrow();
  });

  it('checks the requested permission profile on every restricted turn, without a legacy fallback', () => {
    for (const readOnly of [true, false]) {
      const request = accessRequest(root, readOnly, false, true);
      if (!('permissions' in request)) throw new Error('未构造命名权限配置');
      const name = request.permissions;
      const parent = readOnly ? ':read-only' : ':workspace';
      expect(name).toMatch(/^sr-[0-9a-f-]+$/);
      expect(accessRequest(root, readOnly, true, true)).not.toHaveProperty('permissions', name);
      expect(request).not.toHaveProperty('sandbox');
      expect(request.config.sandbox_workspace_write).toBeUndefined();
      expect(request.config.permissions?.[name]).toMatchObject({
        extends: parent, filesystem: { ':root': 'deny', ':minimal': 'read', ':tmpdir': 'deny', ':slash_tmp': 'deny' },
        network: { enabled: false },
      });
      if (readOnly) expect(request.config.permissions?.[name]?.filesystem).toMatchObject({ ':workspace_roots': { '.': 'read' } });
      expect(request.approvalPolicy).toBe('never');
      const activePermissionProfile = { id: name, extends: parent };
      const write = { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true };
      const res = { ...request, activePermissionProfile, sandbox: { type: 'readOnly', networkAccess: false } };
      expect(verifiedAccess(request, res)?.access).toBe('readOnly');
      expect(verifiedAccess(request, { ...res, sandbox: write })?.access).toBe(readOnly ? undefined : 'workspaceWrite');
      for (const patch of [{ activePermissionProfile: null }, { activePermissionProfile: { id: 'other', extends: parent } },
        { activePermissionProfile: { id: name, extends: ':danger-full-access' } }, { approvalPolicy: 'on-request' },
        { sandbox: { type: 'externalSandbox', networkAccess: false } }]) {
        expect(verifiedAccess(request, { ...res, ...patch })).toBeUndefined();
      }
    }
  });

  it('declines opaque changes, secret questions, unsupported command scopes and misleading or oversized content', () => {
    const { rpc, approvals } = harness();
    const base = { command: 'echo sample', cwd: root };
    approvals.request(cmd, base, 0, false);
    const invalid = [{ command: 'A'.repeat(3201) }, { kind: 'writeStdin' }, { command: 'abc\u202E' },
      { cwd: resolve(root, '..') }, { environmentId: 'remote' }, { additionalPermissions: {} },
      { networkApprovalContext: {} }, { availableDecisions: ['acceptForSession'] }];
    invalid.forEach((change, i) => approvals.request(cmd, { ...base, ...change }, i + 1, true));
    approvals.request('item/fileChange/requestApproval', { reason: 'edit' }, 10, true);
    approvals.request(ask, { questions: [{ question: 'your key', id: 'a', isSecret: true }] }, 11, true);
    approvals.request(ask, { questions: [{ question: 'constructor', id: 'a' }] }, 12, true);
    expect(approvals.list()).toHaveLength(0);
    expect(rpc.reply).toHaveBeenCalledTimes(invalid.length + 4);
    expect(rpc.reply).toHaveBeenCalledWith(10, { decision: 'decline' });
    expect(rpc.reply).toHaveBeenCalledWith(11, { answers: {} });
  });

  it('binds answers to the questions and declines stalled approvals exactly once', () => {
    vi.useFakeTimers();
    const { rpc, approvals, frames } = harness();
    try {
      approvals.request(ask, { questions: [{ id: 'purpose', question: '目的', options: null }] }, 'a', false);
      const key = frames[0]!.requestId as string;
      expect(approvals.answer(key, true, { answers: { wrong: 'a' } })).toBe(false);
      expect(approvals.answer(key, true, { answers: { 目的: '复现' } })).toBe(true);
      expect(rpc.reply).toHaveBeenCalledWith('a', { answers: { purpose: { answers: ['复现'] } } });
      expect(approvals.answer(key, true)).toBe(false);
      approvals.request(cmd, { command: 'echo sample', cwd: root, availableDecisions: ['decline', 'accept'] }, 5, true);
      expect(approvals.list()).toHaveLength(1);
      vi.advanceTimersByTime(300_000);
      expect(approvals.list()).toHaveLength(0);
      expect(rpc.reply).toHaveBeenCalledWith(5, { decision: 'decline' });
      expect(rpc.reply).toHaveBeenCalledTimes(2);
    } finally { approvals.clear(); vi.useRealTimers(); }
  });

  it('will not start when the server drops the user budget and requests a pause', async () => {
    const { rpc } = harness();
    rpc.request.mockResolvedValueOnce({ goal: { threadId: 'id', status: 'active', objective: '复现', tokenBudget: null } })
      .mockResolvedValueOnce({});
    await expect(goalCommand(rpc, 'id', parseCommand('/goal --budget 1000 复现'))).rejects.toThrow('预算');
    expect(rpc.request).toHaveBeenLastCalledWith('thread/goal/set', { threadId: 'id', origin: 'user', status: 'paused' });
  });

  it('limits control commands to exact slash names and validated budgets', () => {
    expect(parseCommand('/goal --budget 30000 复现\n生成记录')).toEqual({ kind: 'goal', tokenBudget: 30000, objective: '复现\n生成记录' });
    expect(parseCommand('/goal status')).toEqual({ kind: 'status' });
    expect(parseCommand('/plan/example')).toEqual({ kind: 'turn', text: '/plan/example' });
    for (const s of ['/plan', '/goal --budget 0 x', '/goal --budget 42', '/goal --budget 99999999999999999 x', '/goal ' + 'x'.repeat(4001)]) {
      expect(() => parseCommand(s)).toThrow();
    }
  });
});

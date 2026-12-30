import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executionRoot, grantFor, type ExecutionProfile } from '../src/execution-profile.js';
import { effectiveFor, resolveRunContext } from '../src/run-context.js';
import { digestOf, GatewayState } from '../src/state.js';

let dir: string, state: GatewayState, worker: GatewayState, profile: ExecutionProfile;
let a1: string, a2: string, b: string, otherId: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sr-context-isolation-'));
  state = new GatewayState(join(dir, 'controller'));
  worker = new GatewayState(join(dir, 'worker'));
  const alice = state.saveUser({ name: 'Alice', account: 'sr_alice', enabled: true, revision: 0 }).users[0]!;
  const bob = state.saveUser({ name: 'Bob', account: 'sr_bob', enabled: true, revision: state.directory.revision })
    .users.find(u => u.account === 'sr_bob')!;
  a1 = state.issue(digestOf('alice-one'), 'A1', alice.id).id;
  a2 = state.issue(digestOf('alice-two'), 'A2', alice.id).id;
  otherId = bob.id;
  b = state.issue(digestOf('bob-only'), 'B', otherId).id;
  profile = {
    version: 1, userId: alice.id, account: 'sr_alice', uid: 3101, gid: 3101, sharedGid: 3200,
    root: executionRoot(alice.id), socket: '/run/smartrouter/' + alice.id + '.sock', limits: {},
    engines: ['native', 'codex', 'claude', 'agy'], codexBin: '/opt/codex', claudeBin: '/opt/claude',
    agyBin: '/opt/agy', cloudcliEntry: '/opt/cloud/index.js',
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

function sync() {
  const grant = grantFor(state, profile, () => ({ skills: [], revision: 0 }));
  const wire = JSON.stringify(grant);
  for (const other of [b, otherId, 'sr_bob', 'private-model', ':123456789']) {
    expect(wire).not.toContain(other);
  }
  worker.installExecution(JSON.parse(wire));
  expect(worker.contextRevision).toBe(state.contextRevision);
  expect(Object.keys(worker.contextPolicy.keys).every(id => [a1, a2].includes(id))).toBe(true);
}

const proposed = { model: 'mock', modelContextWindow: 128_000, modelAutoCompactTokenLimit: 90_000 };

describe('context policy in isolated execution services', () => {
  it('keeps native overrides closed for both local keys when only another UID has a rule', () => {
    state.setContextPolicy({ ...state.contextPolicy, keys: {
      [b]: [{ engine: 'native', model: 'private-model', allowWindow: true, maxWindow: 123456789 }],
    } });
    sync();
    for (const id of [a1, a2]) {
      const central = effectiveFor(state, id, 'native', 'mock');
      expect(central).toMatchObject({ managed: true, canWindow: false, canCompact: false });
      expect(effectiveFor(worker, id, 'native', 'mock')).toEqual(central);
      expect(() => resolveRunContext(worker, id, 'native', proposed)).toThrow(/未授权/);
      expect(() => resolveRunContext(worker, id, 'native', { model: 'mock', modelAutoCompactTokenLimit: 90000 }))
        .toThrow(/未授权/);
      expect(resolveRunContext(worker, id, 'native', { model: 'mock' })).not.toHaveProperty('modelContextWindow');
    }
  });

  it.each(['claude', 'codex', 'agy'] as const)('preserves managed state for %s without transferring another UID’s limits', engine => {
    state.setContextPolicy({ ...state.contextPolicy, keys: {
      [b]: [{ engine, model: 'private-model', defaultCompact: 123456789 }],
    } });
    sync();
    expect(effectiveFor(worker, a1, engine, 'mock')).toEqual(effectiveFor(state, a1, engine, 'mock'));
    expect(resolveRunContext(worker, a1, engine, { model: 'mock' })).toMatchObject({ contextManaged: true });
    expect(effectiveFor(worker, a1, 'native', 'mock')).toMatchObject({ managed: false, canWindow: true });
  });

  it('keeps per-key grants separate within one UID and never broadens the server model list', () => {
    state.setContextPolicy({ ...state.contextPolicy, server: [{ engine: 'native', model: 'mock', maxWindow: 160_000 }],
      keys: {
        [a1]: [{ engine: 'native', model: '*', allowWindow: true }],
        [a2]: [{ engine: 'native', model: '*', allowCompact: true }],
        [b]: [{ engine: 'native', model: 'private-model', maxWindow: 123456789 }],
      } });
    sync();
    expect(effectiveFor(worker, a1, 'native', 'mock')).toMatchObject({ canWindow: true, canCompact: false });
    expect(effectiveFor(worker, a2, 'native', 'mock')).toMatchObject({ canWindow: false, canCompact: true });
    for (const id of [a1, a2]) {
      expect(() => resolveRunContext(worker, id, 'native', { model: 'unknown' })).toThrow(/模型/);
      expect(resolveRunContext(worker, id, 'native', { model: 'mock' }).modelContextWindow).toBe(160_000);
    }
  });

  it('keeps the other local key read-only until the final remote key rule is removed with the key', () => {
    state.setContextPolicy({ ...state.contextPolicy, keys: {
      [a1]: [{ engine: 'native', model: '*', allowWindow: true }],
      [b]: [{ engine: 'native', model: 'private-model', allowCompact: true }],
    } });
    sync();
    expect(effectiveFor(worker, a1, 'native', 'mock')).toMatchObject({ canWindow: true, canCompact: false });
    expect(effectiveFor(worker, a2, 'native', 'mock')).toMatchObject({ canWindow: false, canCompact: false });
    const onlyRemote = state.contextPolicy;
    delete onlyRemote.keys[a1];
    state.setContextPolicy(onlyRemote);
    sync();
    const managed = effectiveFor(worker, a2, 'native', 'mock');
    state.update(b, { revoked: true });
    state.remove(b);
    sync();
    expect(managed).toMatchObject({ managed: true, canWindow: false, canCompact: false });
    expect(effectiveFor(worker, a2, 'native', 'mock')).toMatchObject({ managed: false, canWindow: true, canCompact: true });
  });

  it('restores compatibility on disable or removal of the final rule and rejects a stale revision', () => {
    const initial = state.setContextPolicy({ ...state.contextPolicy, keys: {
      [b]: [{ engine: 'native', model: '*', allowWindow: true }],
    } });
    sync();
    const canSetWindow = () => effectiveFor(worker, a1, 'native', 'mock').canWindow;
    const observed = [canSetWindow()];
    state.setContextPolicy({ ...state.contextPolicy, enabled: false });
    sync();
    observed.push(canSetWindow());
    state.setContextPolicy({ ...state.contextPolicy, enabled: true });
    sync();
    observed.push(canSetWindow());
    state.setContextPolicy({ ...state.contextPolicy, keys: {} });
    sync();
    observed.push(canSetWindow());
    expect(observed).toEqual([false, true, false, true]);
    expect(() => resolveRunContext(worker, a1, 'native', { ...proposed, contextRevision: initial.revision })).toThrow(/策略已更新/);
    expect(resolveRunContext(worker, a1, 'native', proposed)).toMatchObject(proposed);
  });
});

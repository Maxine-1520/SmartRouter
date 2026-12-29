import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyContextPolicy, type ContextPolicy } from '../../../packages/core/src/context-policy.js';
import { effectiveFor, resolveRunContext } from '../src/run-context.js';
import { GatewayState, digestOf } from '../src/state.js';

let dir: string;
let file: string;
let state: GatewayState;
let id: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cfgw-context-'));
  file = join(dir, 'state.json');
  state = new GatewayState(dir);
  id = state.issue(digestOf('context-user')).id;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function policy(): ContextPolicy {
  return {
    ...emptyContextPolicy(), revision: state.contextRevision,
    server: [{ engine: 'native', model: '*', maxWindow: 260_000, defaultWindow: 128_000 }],
    keys: { [id]: [{ engine: 'native', model: '*', maxWindow: 160_000, allowCompact: true }] },
  };
}

describe('versioned gateway context settings', () => {
  it('migrates old state, preserves unrelated policy/folders and keeps original behavior when disabled', () => {
    state.assignProject(id, '/p');
    state.setFolder(id, '/p', 'C:\\before');
    expect(JSON.parse(readFileSync(file, 'utf8')).contextPolicy).toBeUndefined();
    state = new GatewayState(dir);
    expect(state.contextPolicy).toEqual(emptyContextPolicy());
    const personal = { model: 'mock', modelContextWindow: 210_000 };
    expect(resolveRunContext(state, id, 'native', personal)).toMatchObject({ contextManaged: false, modelContextWindow: 210_000 });
    expect(() => resolveRunContext(state, id, 'agy', { model: 'm', modelAutoCompactTokenLimit: 21_000 })).toThrow('授权');
    const first = state.setContextPolicy(policy());
    expect(first.revision).toBe(1);
    first.keys[id]![0]!.allowWindow = true;
    state.contextPolicy.server.length = 0;
    expect(() => resolveRunContext(state, id, 'native', personal)).toThrow('授权');
    state = new GatewayState(dir);
    expect(state.folderOf(id, '/p')).toBe('C:\\before');
    expect(state.byId(id).policy).toBeUndefined();
    expect(resolveRunContext(state, id, 'native', { model: 'mock', modelAutoCompactTokenLimit: 99_000 })).toMatchObject({
      modelContextWindow: 128_000, modelAutoCompactTokenLimit: 99_000, contextRevision: 1,
    });
    expect(() => state.setContextPolicy({ ...policy(), revision: 0 })).toThrow('版本');
    state.setContextPolicy({ ...policy(), enabled: false });
    expect(resolveRunContext(state, id, 'native', personal)).toMatchObject({ contextManaged: false, modelContextWindow: 210_000 });
    expect(() => resolveRunContext(state, id, 'native', { ...personal, contextRevision: 1 })).toThrow('策略');
    expect(new GatewayState(dir).contextRevision).toBe(2);
  });

  it('rejects invalid references and prevents override inheritance after reissuing a deleted Key', () => {
    expect(() => state.setContextPolicy({ ...policy(), keys: { '0000000000000000': [] } })).toThrow('不存在');
    state.setContextPolicy(policy());
    state.update(id, { revoked: true });
    state.remove(id);
    state = new GatewayState(dir);
    expect(state.contextRevision).toBe(2);
    expect(state.contextPolicy.keys).toEqual({});
    expect(state.issue(digestOf('context-user')).id).toBe(id);
    expect(effectiveFor(state, id, 'native', 'mock')).toMatchObject({ canCompact: false, maxWindow: 260_000 });
  });

  it('does not publish failed writes or silently ignore malformed persisted policy', () => {
    const first = state.setContextPolicy(policy());
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    renameSync(file, file + '.bak');
    mkdirSync(file);
    expect(() => state.setContextPolicy({ ...policy(), enabled: false })).toThrow();
    expect(state.contextPolicy).toEqual(first);
    rmSync(file, { recursive: true });
    writeFileSync(file, JSON.stringify({ ...saved, contextPolicy: { ...first, enabled: 0 } }));
    expect(() => new GatewayState(dir)).toThrow('启用');
  });

  it('caps known limits from the catalog and never trusts caller-supplied model limits', () => {
    state.setContextPolicy({ ...policy(), keys: { [id]: [{ engine: 'native', model: '*', allowWindow: true }] } });
    const input = { model: 'mock', modelContextWindow: 140_000, modelLimit: 900_000, contextManaged: false };
    expect(() => resolveRunContext(state, id, 'native', input, 135_000)).toThrow('135000');
    expect(resolveRunContext(state, id, 'native', input, 145_000)).toMatchObject({ modelContextWindow: 140_000, contextManaged: true });
    expect(() => resolveRunContext(state, id, 'native', { ...input, contextRevision: '1' }, 145_000)).toThrow('策略');
    expect(() => resolveRunContext(state, id, 'native', { ...input, model: ['mock'] })).toThrow('模型');
    expect(() => resolveRunContext(state, id, 'native', [input])).toThrow('对象');
  });
});

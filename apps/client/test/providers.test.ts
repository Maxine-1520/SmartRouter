import { describe, expect, it } from 'vitest';
import { codexModels, codexProjects, normalizeQuota, normalizeUsage } from '../src/shared/providers';

describe('Codex only', () => {
  it('keeps the gateway paging cursor even for a mixed page', () => {
    const data = [{ projectId: 'p', displayName: 'Demo', path: '/', sessionMeta: { hasMore: true, total: 9 },
      sessions: [{ id: 'legacy' }, { id: 'a', provider: 'other' }, { id: 'b', provider: 'codex' }] }];
    const project = codexProjects(data)[0]!;
    expect(project.sessions?.map((s) => s.id)).toEqual(['b']);
    expect(project.sessionMeta?.nextOffset).toBe(3);
    expect(data[0]!.sessions).toHaveLength(3);
  });
  it('rejects unsupported and unlabelled usage instead of leaking other metrics', () => {
    expect(() => normalizeUsage({ totals: {}, today: {} })).toThrow();
    expect(normalizeQuota({ state: 'available', at: 1 }).state).toBe('unavailable');
    expect(normalizeQuota({ codex: { state: 'available', at: 2 } }).at).toBe(2);
    expect(normalizeUsage({ totals: {}, codex: { totals: { requests: 5 }, today: {} } }).totals.requests).toBe(5);
  });
});

it('prefers CloudCLI DEFAULT, but never adds unavailable models or reorders the source', () => {
  const options = ['a','b','c'].map(value=>({value,label:value}));
  expect(codexModels({OPTIONS:options,DEFAULT:'c'}).map((v)=>v.value)).toEqual(['c','a','b']);
  expect(codexModels({OPTIONS:options,DEFAULT:{value:'b'}})[0]?.value).toBe('b');
  expect(codexModels({OPTIONS:options,DEFAULT:'missing'})).toEqual(options);
  expect(options[0]?.value).toBe('a');
  expect(codexModels()).toEqual([]);
});

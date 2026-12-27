import { describe, expect, it, vi } from 'vitest';
import type { GatewayClient } from '../src/main/gateway';
import type { WorkspaceController } from '../src/main/workspaceIpc';
import { forwardCodex, registerCodexApi, sessions } from '../src/main/workspaceGateway';
import { diffRows, quickMatches, totals } from '../src/shared/workspaceReview';

function bridge(http: ReturnType<typeof vi.fn>) {
  const client = { http, ticket: { id: 'key' } } as unknown as GatewayClient;
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const workspace = { replace: vi.fn() } as unknown as WorkspaceController;
  registerCodexApi((key, fn) => handlers.set(key, fn as (...args: unknown[]) => unknown), () => client, workspace);
  return { client, call: async (name: string, ...args: unknown[]) => handlers.get('api:' + name)!(...args) };
}

describe('Codex desktop IPC', () => {
  it('forwards only MCP server labels and tool names, never raw config, URLs or tool schemas', async () => {
    const http = vi.fn(async () => ({ servers: [
      {name:'test',authStatus:'oAuth',tools:['read','read','https://discard.invalid',2],toolCount:1,config:{env:'private'}},
      {name:'https://discard.invalid',authStatus:'unauthenticated',tools:[],toolCount:0},
      {name:'坏数据',tools:42},
    ] }));
    const {call} = bridge(http);
    expect(await call('mcp')).toEqual({
      servers:[{name:'test',authStatus:'oAuth',tools:['read'],toolCount:1}],truncated:true,
    });
    expect(http).toHaveBeenCalledWith('GET','/v1/codex/mcp',undefined,45_000);
  });

  it('preserves capabilities, filters legacy lists and forwards only known Codex session events', async () => {
    const http = vi.fn(async (_method: string, path: string) => {
      const entries = [{ id: 'current', provider: 'codex' }, { id: 'old' }, { id: 'second', provider: 'legacy' }];
      if (path === '/v1/projects') return { projects: [{ projectId: 'project', path: '/v', sessions: entries, sessionMeta: { hasMore: true, total: 6 } }] };
      if (path === '/v1/providers') return { providers: [{ id: 'legacy' }, { id: 'codex', ready: true, capabilities: { fork: true } }] };
      if (path === '/v1/running') return { running: entries.map((entry) => ({ sessionId: entry.id })) };
      if (path.startsWith('/v1/search')) return { results: [{ projectId: 'project', sessions: entries.map((entry) => ({ sessionId: entry.id })) }] };
      if (path === '/v1/scheduled') return { scheduled: entries.map((entry) => ({ sessionId: entry.id })) };
      throw new Error('unexpected ' + path);
    });
    const { client, call } = bridge(http);
    expect(await call('projects')).toMatchObject([{ sessions: [{ id: 'current' }], sessionMeta: { nextOffset: 3 } }]);
    expect(await call('providers')).toEqual([{ id: 'codex', ready: true, capabilities: { fork: true } }]);
    expect(await call('scheduled')).toEqual([{ sessionId: 'current' }]);
    expect(await call('running')).toEqual([{ sessionId: 'current' }]);
    expect(await call('search', 'hello')).toMatchObject([{ sessions: [{ sessionId: 'current' }] }]);
    const deliver = vi.fn();
    forwardCodex(client, { kind: 'complete', sessionId: 'old' }, deliver);
    forwardCodex(client, { kind: 'complete', sessionId: 'current' }, deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith({ kind: 'complete', sessionId: 'current' });
    await expect(call('history', 'old')).rejects.toThrow(/Codex/);
    await expect(call('archiveSession', 'second')).rejects.toThrow(/Codex/);
  });

  it('refreshes only Codex quota and never exposes unrelated usage', async () => {
    const codex = { state: 'available', at: 20, primaryUsed: 11, totals: {}, today: {} };
    const http = vi.fn(async () => ({ state: 'available', fiveHourUsed: 99, codex }));
    const { client, call } = bridge(http);
    expect(await call('quota')).toEqual(codex);
    expect(http).toHaveBeenLastCalledWith('GET', '/v1/quota', undefined, 60000);
    for (const [name, flag] of [['quota', true], ['refreshQuota', undefined]] as const) {
      expect(await call(name, flag)).toEqual(codex);
      expect(http).toHaveBeenLastCalledWith('POST', '/v1/codex/quota/refresh', undefined, 90000);
    }
    expect(await call('usage', 7)).toEqual(codex);
    const deliver = vi.fn();
    forwardCodex(client, { kind: 'cf_quota', quota: { unrelated: 99, codex } }, deliver);
    expect(deliver).toHaveBeenCalledWith({ kind: 'cf_quota', quota: codex });
  });

  it('validates skill operations before the gateway call and checks the project scope', async () => {
    const skill = { id: 'b'.repeat(64) };
    const http = vi.fn(async () => ({ skill, skills: [skill], content: 'test' }));
    const { call } = bridge(http);
    await expect(call('skills', '../other')).rejects.toThrow();
    await expect(call('skill', '../other')).rejects.toThrow();
    await expect(call('toggleSkill', skill.id, 'yes')).rejects.toThrow();
    await expect(call('createSkill', 'project', { name: 'a--b', description: 'ok', instructions: 'ok' })).rejects.toThrow();
    await expect(call('createSkill', 'project', { name: 'a', description: 'two\nlines', instructions: 'ok' })).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
    expect(await call('skills', 'project')).toEqual([skill]);
    expect(await call('toggleSkill', skill.id, true, 'project')).toEqual(skill);
    expect(http).toHaveBeenLastCalledWith('PUT', '/v1/skills/' + skill.id + '?projectId=project', { enabled: true });
    const body = { name: 'example-skill', description: '示例', instructions: '执行测试' };
    expect(await call('createSkill', 'project', body)).toEqual(skill);
    expect(http).toHaveBeenLastCalledWith('POST', '/v1/skills?projectId=project', body);
  });

  it('restores only archived Codex sessions and denies unlabelled entries before writes', async () => {
    const http = vi.fn(async (method: string, path: string) => {
      if (path === '/v1/sessions/archived' && method === 'GET') return {
        sessions: [{ sessionId: 'allowed', provider: 'codex' }, { sessionId: 'unknown' }, { sessionId: 'old', provider: 'legacy' }],
      };
      if (path === '/v1/sessions/allowed/restore' && method === 'POST') return {};
      throw new Error('unexpected ' + path);
    });
    const { call } = bridge(http);
    await expect(call('restoreSession', '../private')).rejects.toThrow();
    expect(await call('archivedSessions')).toEqual([{ sessionId: 'allowed', provider: 'codex' }]);
    await expect(call('restoreSession', 'unknown')).rejects.toThrow(/Codex/);
    await expect(call('restoreSession', 'old')).rejects.toThrow(/Codex/);
    await call('restoreSession', 'allowed');
    expect(http).toHaveBeenCalledTimes(2);
    expect(http).toHaveBeenLastCalledWith('POST', '/v1/sessions/allowed/restore', {});
  });

  it('requires standalone drafts to stay server-only when the gateway accepts them', async () => {
    const good = { projectId: 'single', serverOnly: true, standalone: true };
    const http = vi.fn(async () => ({ project: good })).mockResolvedValueOnce({ project: { ...good, serverOnly: false } });
    const { call } = bridge(http);
    await expect(call('createStandalone')).rejects.toThrow(/不支持/);
    expect(await call('createStandalone')).toMatchObject(good);
    expect(http).toHaveBeenLastCalledWith('POST', '/v1/projects', expect.objectContaining({ serverOnly: true, standalone: true }));
  });

  it('forks an approved session and remembers the new provider immediately', async () => {
    const http = vi.fn(async () => ({ sessionId: 'copy', provider: 'codex' }));
    const { call, client } = bridge(http);
    sessions(client).created('source');
    expect(await call('fork', 'source', 'anchor')).toMatchObject({ sessionId: 'copy' });
    expect(http).toHaveBeenCalledWith('POST', '/v1/sessions/source/fork', { upToAnchorId: 'anchor' });
    expect(await call('sessionProvider', 'copy')).toBe('codex');
    expect(http).toHaveBeenCalledTimes(1);
  });
});

describe('workspace review model', () => {
  it('tracks original and new line numbers across multiple hunks', () => {
    const rows = diffRows('--- a/file\n+++ b/file\n@@ -5,2 +5,3 @@\n alpha\n-before\n+after\n+++code\n@@ -9 +10 @@\n last\n');
    expect(rows[2]).toEqual({ kind: 'remove', before: 6, content: 'before' });
    expect(rows[3]).toEqual({ kind: 'add', after: 6, content: 'after' });
    expect(rows[4]).toEqual({ kind: 'add', after: 7, content: '++code' });
    expect(rows.at(-1)).toEqual({ kind: 'context', before: 9, after: 10, content: 'last' });
  });

  it('retains partial status and ranks exact file matches first', () => {
    const stats = totals([{ path: 'a', index: 'M', tree: 'M', conflict: false, staged: { added: 3, removed: 1 }, working: { added: 0, removed: 0, binary: true } }]);
    expect(stats).toEqual({ added: 3, removed: 1, unknown: true });
    const files = ['src/io/api.test.ts', 'src/Api.ts', 'api.ts/index.ts', 'src/stuff.js'];
    expect(quickMatches(files, 'api.ts', 1)).toEqual(['src/Api.ts']);
    expect(quickMatches(files, 'stf')).toContain('src/stuff.js');
  });
});

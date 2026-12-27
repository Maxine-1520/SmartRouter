import { codexContextError } from '../../../../packages/core/src/codexContext';
import type { CompactRequest, McpReport, ProjectAccessMode } from '../shared/types';
import { goalPatch, parseGoalResponse, type GoalUpdate } from '../shared/goal';
import { codexModels, codexProjects, normalizeQuota, normalizeUsage } from '../shared/providers';
import type { ArchivedSession, Frame, HistoryPage, Interjection, ModelOption, Project, ProviderOption, RunningSession, ScheduledMessage, SearchResult, SendOptions, Skill } from '../shared/types';
import { GatewayClient, GatewayHttpError } from './gateway';
import type { WorkspaceController } from './workspaceIpc';
import { CodexSessions } from './workspaceSessions';

const indexes = new WeakMap<GatewayClient, CodexSessions>();
export function sessions(client: GatewayClient): CodexSessions {
  let index = indexes.get(client);
  if (!index) indexes.set(client, index = new CodexSessions(client));
  return index;
}

/** Project/session APIs on older gateways may still return other providers. */
export function forwardCodex(client: GatewayClient, frame: Frame, deliver: (frame: Frame) => void) {
  if (frame.kind === 'cf_quota') return deliver({ ...frame, quota: normalizeQuota(frame.quota) });
  if (!frame.sessionId) return deliver(frame);
  const index = sessions(client);
  const known = index.known(frame.sessionId);
  if (known) deliver(frame);
  else if (known === undefined) {
    void index.isCodex(frame.sessionId).then((ok) => { if (ok) deliver(frame); }).catch(() => {});
  }
}

function id(value: string) {
  if (typeof value !== 'string' || !/^[\w-]{1,512}$/.test(value)) throw new Error('项目或对话标识无效');
  return encodeURIComponent(value);
}

function skillUrl(skillId?: string, projectId?: string) {
  if (skillId !== undefined && (typeof skillId !== 'string' || !/^[a-f0-9]{64}$/.test(skillId))) {
    throw new Error('技能标识无效');
  }
  return '/v1/skills' + (skillId ? '/' + encodeURIComponent(skillId) : '') + (projectId !== undefined ? '?projectId=' + id(projectId) : '');
}

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) throw new Error('内容为空或过长');
  return value.trim();
}

type Handle = <A extends unknown[], R>(name: string, fn: (...args: A) => R) => void;

export function registerCodexApi(handle: Handle, current: () => GatewayClient, workspace: WorkspaceController) {
  const active = (client: GatewayClient) => {
    if (current() !== client) throw new Error('已切换连接，请重试');
    return client;
  };
  const session = async (sessionId: string) => {
    const client = current();
    await sessions(client).require(sessionId);
    return active(client);
  };

  const access = async (keyId:string, projectId:string, folder:string, mode?:ProjectAccessMode|null) => {
    const client = current();
    if (!keyId || client.ticket.id !== keyId || typeof folder !== 'string' || !folder) throw new Error('连接或项目已切换');
    const binding = { keyId, projectId:id(projectId), folder, origin:client.ticket.origin };
    const result = mode === undefined ? await workspace.projectAccess.get(binding) : await workspace.projectAccess.set(binding,mode);
    active(client);
    return result;
  };
  handle('api:projectAccess', (keyId:string,projectId:string,folder:string) => access(keyId,projectId,folder));
  handle('api:setProjectAccess', (keyId:string,projectId:string,folder:string,mode:ProjectAccessMode|null) => access(keyId,projectId,folder,mode));
  handle('api:projects', async () => {
    const client = current();
    const { projects } = await client.http<{ projects: Project[] }>('GET', '/v1/projects');
    sessions(active(client)).projects(projects);
    workspace.replace(client.ticket.id, projects);
    return codexProjects(projects);
  });
  const bind = async (folder: string, name?: string, projectId?: string) => {
    const client = current();
    const ticket = client.ticket.id;
    // The folder must come from the local picker, never solely from the VPS.
    const selected = await workspace.selection(ticket, folder);
    const { project } = projectId
      ? await active(client).http<{ project: Project }>('PUT', `/v1/projects/${id(projectId)}/folder`, { folder })
      : await active(client).http<{ project: Project }>('POST', '/v1/projects', { name, folder });
    workspace.bind(active(client).ticket.id, project, selected);
    workspace.projectAccess.forget(ticket,project.projectId);
    sessions(client).projects([project]);
    return codexProjects([project])[0]!;
  };
  handle('api:createProject', (name: string, folder: string) => bind(folder, text(name, 128)));
  handle('api:setFolder', (projectId: string, folder: string) => bind(folder, undefined, id(projectId)));
  handle('api:createStandalone', async () => {
    const client = current();
    const name = '独立对话-' + crypto.randomUUID().slice(0, 8);
    const { project } = await client.http<{ project: Project }>('POST', '/v1/projects', { name, serverOnly: true, standalone: true });
    active(client);
    if (!project.standalone || !project.serverOnly || project.localFolder) throw new Error('此网关不支持独立对话，请先更新网关。');
    return codexProjects([project])[0]!;
  });
  handle('api:createServerProject', async (name: string) => {
    const { project } = await current().http<{ project: Project }>('POST', '/v1/projects', { name: text(name, 128), serverOnly: true });
    return codexProjects([project])[0]!;
  });
  handle('api:renameProject', (projectId: string, displayName: string) => current().http('PUT', `/v1/projects/${id(projectId)}`, { displayName }));
  handle('api:deleteProject', async (projectId: string) => {
    const client = current();
    await client.http('DELETE', `/v1/projects/${id(projectId)}`);
    workspace.forget(active(client).ticket.id, projectId);
  });
  handle('api:archivedProjects', async () => codexProjects((await current().http<{ projects: Project[] }>('GET', '/v1/projects/archived')).projects));
  handle('api:restoreProject', async (projectId: string) => { await current().http('POST', `/v1/projects/${id(projectId)}/restore`, {}); });
  handle('api:usage', async (days: number) => normalizeUsage(await current().http('GET', `/v1/usage?days=${Math.min(90, Math.max(1, Math.trunc(days) || 30))}&tz=${new Date().getTimezoneOffset()}`, undefined, 60_000)));
  const refreshQuota = async () => normalizeQuota(await current().http('POST', '/v1/codex/quota/refresh', undefined, 90000));
  handle('api:quota', async (refresh?: boolean) => refresh ? refreshQuota() : normalizeQuota(await current().http('GET', '/v1/quota', undefined, 60000)));
  handle('api:refreshQuota', refreshQuota);

  handle('api:sessions', (projectId: string, offset: number = 0) => sessions(current()).page(projectId, offset));
  handle('api:createSession', (projectId: string, initialMessage?: string) => sessions(current()).create(projectId, initialMessage));
  handle('api:sessionProvider', async (sessionId: string) => { await session(sessionId); return 'codex'; });
  handle('api:providers', async () => {
    try {
      const { providers } = await current().http<{ providers: ProviderOption[] }>('GET', '/v1/providers');
      const entry = providers.find((p) => p.id === 'codex');
      if (entry) return [entry];
    } catch (error) {
      if (!(error instanceof GatewayHttpError && error.status === 404)) throw error;
    }
    return [{ id: 'codex', label: 'Codex', ready: false, reason: '网关不支持 Codex，请在管理端更新网关' }] satisfies ProviderOption[];
  });
  handle('api:history', async (sessionId: string, page?: { limit?: number; offset?: number }) => {
    const limit = Math.min(500, Math.max(1, Math.floor(Number(page?.limit) || 150)));
    const offset = Math.max(0, Math.floor(Number(page?.offset) || 0));
    return (await session(sessionId)).http<HistoryPage>('GET', `/v1/sessions/${id(sessionId)}/messages?limit=${limit}&offset=${offset}`, undefined, 60_000);
  });
  handle('api:mcp', async ():Promise<McpReport> => {
    const client = current();
    const data = await client.http<McpReport>('GET','/v1/codex/mcp',undefined,45_000);
    active(client);
    const valid = (s:unknown):s is string => typeof s === 'string' && /^[\p{L}\p{N}_.-]{1,160}$/u.test(s);
    if (!Array.isArray(data?.servers)) throw new Error('无法读取 MCP 状态，请更新网关');
    const servers = [];
    const seen = new Set<string>();
    for (const item of data.servers.slice(0,200)) {
      if (!valid(item?.name) || seen.has(item.name) || !Array.isArray(item.tools)) continue;
      seen.add(item.name);
      const tools = [...new Set(item.tools.filter(valid).slice(0,500))];
      const n = Number.isSafeInteger(item.toolCount) && item.toolCount >= tools.length ? item.toolCount : tools.length;
      servers.push({ name:item.name, authStatus:valid(item.authStatus)?item.authStatus:'unknown', tools, toolCount:n });
    }
    return { servers, truncated:!!data.truncated || servers.length < data.servers.length };
  });
  handle('api:compact', async (sessionId: string, options: CompactRequest) => {
    const { model, modelContextWindow, modelAutoCompactTokenLimit, confirmed } = options ?? {};
    if (confirmed !== true) throw new Error('请先确认压缩请求');
    const body = { model:text(model,256), modelContextWindow, modelAutoCompactTokenLimit, confirmed };
    const error = codexContextError(body);
    if (error) throw new Error(error);
    const client = await session(sessionId);
    const result = await active(client).http<{compacted?:boolean}>('POST','/v1/sessions/'+id(sessionId)+'/compact',body,180_000);
    active(client);
    if (result?.compacted !== true) throw new Error('Codex 未确认压缩完成，请刷新后再试');
  });
  handle('api:cancelCompact', async (sessionId: string) => {
    const client = await session(sessionId);
    const result = await active(client).http<{cancelled?:boolean}>('DELETE','/v1/sessions/'+id(sessionId)+'/compact');
    active(client);
    return result?.cancelled === true;
  });
  const goal = async (method: 'GET'|'PUT'|'DELETE', sessionId: string, body?:GoalUpdate) => {
    const path = `/v1/sessions/${id(sessionId)}/goal`;
    const client = await session(sessionId);
    const response = await active(client).http(method,path,body,45_000);
    active(client);
    return parseGoalResponse(response);
  };
  handle('api:getGoal', (sessionId: string) => goal('GET',sessionId));
  handle('api:setGoal', (sessionId: string, update: GoalUpdate) => goal('PUT',sessionId,goalPatch(update)));
  handle('api:clearGoal', (sessionId: string) => goal('DELETE',sessionId));
  handle('api:renameSession', async (sessionId: string, summary: string) => (await session(sessionId)).http('PUT', `/v1/sessions/${id(sessionId)}`, { summary }));
  handle('api:archiveSession', async (sessionId: string) => (await session(sessionId)).http('DELETE', `/v1/sessions/${id(sessionId)}`));
  const archived = async (client: GatewayClient) => {
    const list = await client.http<{ sessions: ArchivedSession[] }>('GET', '/v1/sessions/archived');
    return sessions(active(client)).archived(list.sessions);
  };
  handle('api:archivedSessions', () => archived(current()));
  handle('api:restoreSession', async (sessionId: string) => {
    const safe = id(sessionId);
    const client = current();
    const index = sessions(client);
    if (index.known(sessionId) === undefined) await archived(client);
    if (!index.known(sessionId)) throw new Error('仅可恢复 Codex 对话');
    await active(client).http('POST', '/v1/sessions/' + safe + '/restore', {});
  });
  handle('api:fork', async (sessionId: string, upToAnchorId?: string) => {
    const client = await session(sessionId);
    const next = await client.http<{ sessionId: string; provider?: string }>('POST', `/v1/sessions/${id(sessionId)}/fork`,
      upToAnchorId === undefined ? {} : { upToAnchorId: text(upToAnchorId, 512) });
    if (next.provider === 'codex') sessions(active(client)).created(next.sessionId);
    else await sessions(active(client)).require(next.sessionId);
    return next;
  });
  handle('api:search', async (query: string) => {
    const client = current();
    const { results } = await client.http<{ results: SearchResult[] }>('GET', `/v1/search?q=${encodeURIComponent(String(query).slice(0, 200))}`, undefined, 30_000);
    const kept = new Set((await sessions(active(client)).filter(results.flatMap((r) => r.sessions))).map((s) => s.sessionId));
    return results.map((r) => ({ ...r, sessions: r.sessions.filter((s) => kept.has(s.sessionId)) })).filter((r) => r.sessions.length);
  });
  handle('api:models', async () => {
    const data = await current().http<{ models?: { OPTIONS?: ModelOption[]; DEFAULT?: string } }>('GET', '/v1/models?provider=codex');
    return codexModels(data.models);
  });

  handle('api:skills', async (projectId?: string) => (await current().http<{ skills: Skill[] }>('GET', skillUrl(undefined, projectId), undefined, 45_000)).skills);
  handle('api:skill', (skillId: string, projectId?: string) => current().http<{ skill: Skill; content: string }>('GET', skillUrl(text(skillId, 512), projectId)));
  handle('api:toggleSkill', async (skillId: string, enabled: boolean, projectId?: string) => {
    if (typeof enabled !== 'boolean') throw new Error('启用状态无效');
    return (await current().http<{ skill: Skill }>('PUT', skillUrl(text(skillId, 512), projectId), { enabled })).skill;
  });
  handle('api:createSkill', async (projectId: string, input: { name: string; description: string; instructions: string }) => {
    const body = { name: text(input?.name, 64), description: text(input?.description, 1024), instructions: text(input?.instructions, 128000) };
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body.name) || /[\r\n]/.test(body.description) || Buffer.byteLength(JSON.stringify(body)) > 768 * 1024) {
      throw new Error('技能名仅支持小写字母、数字与连字符，描述须为单行，请检查内容长度');
    }
    return (await current().http<{ skill: Skill }>('POST', skillUrl(undefined, id(projectId)), body)).skill;
  });

  handle('chat:send', async (sessionId: string, content: string, options: SendOptions) => (await session(sessionId)).send(sessionId, content, options));
  handle('chat:editSend', async (sessionId: string, anchorId: string, content: string, options: SendOptions) =>
    (await session(sessionId)).editSend(sessionId, text(anchorId, 512), content, options));
  handle('chat:sendNow', async (sessionId: string, content: string, options: SendOptions) => (await session(sessionId)).sendNow(sessionId, content, options));
  handle('chat:interject', async (sessionId: string, content: string) => (await session(sessionId)).interject(sessionId, String(content).slice(0, 20_000)));
  handle('api:running', async () => {
    const client = current();
    const { running } = await client.http<{ running: RunningSession[] }>('GET', '/v1/running');
    return sessions(active(client)).filter(running);
  });
  handle('api:scheduled', async (sessionId?: string) => {
    const client = sessionId ? await session(sessionId) : current();
    const { scheduled } = await client.http<{ scheduled: ScheduledMessage[] }>('GET', sessionId ? `/v1/sessions/${id(sessionId)}/scheduled` : '/v1/scheduled');
    return sessions(active(client)).filter(scheduled);
  });
  handle('api:schedule', async (sessionId: string, content: string, scheduledFor: string, options: SendOptions) =>
    (await (await session(sessionId)).http<{ scheduled: ScheduledMessage }>('POST', `/v1/sessions/${id(sessionId)}/scheduled`, { content, scheduledFor, options })).scheduled);
  handle('api:cancelScheduled', async (sessionId: string, scheduledId: string) =>
    (await session(sessionId)).http('DELETE', `/v1/sessions/${id(sessionId)}/scheduled/${id(scheduledId)}`));
  handle('api:interjections', async (sessionId: string) => (await (await session(sessionId)).http<{ interjections: Interjection[] }>('GET', `/v1/sessions/${id(sessionId)}/interjections`)).interjections);
}

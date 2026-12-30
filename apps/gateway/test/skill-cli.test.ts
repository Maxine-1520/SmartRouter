/** 仅使用显式配置的测试 CLI。用户配置、项目、模型和网络均隔离在回环测试夹具内。 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withCodexAppServer } from '../src/codex-rpc.js';
import { CodexSkills, prepareNativeSkills, skillLaunchArgs } from '../src/skills.js';
import { GatewayState, digestOf, type KeyRecord } from '../src/state.js';
import { UserEnvironments } from '../src/user-environment.js';

const bin = process.env.SMARTROUTER_TEST_CODEX;

describe.skipIf(!bin)('Skill 来源 · 真实 CLI 和固定回环模型', () => {
  let dir: string, url: string, state: GatewayState, users: UserEnvironments, skills: CodexSkills;
  const payloads: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') { res.writeHead(404); return res.end(); }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8')).input;
    payloads.push(JSON.stringify(input));
    const id = randomUUID();
    const answer = { type: 'output_text', text: '固定回复' };
    const output = { id: 'msg' + id, type: 'message', role: 'assistant', status: 'completed', content: [answer] };
    const emit = (type: string, fields: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    emit('response.created', { response: { id, status: 'in_progress' } });
    emit('response.output_item.added', { output_index: 0, item: { ...output, status: 'in_progress', content: [] } });
    emit('response.output_text.delta', { output_index: 0, content_index: 0, item_id: output.id, delta: answer.text });
    emit('response.output_item.done', { output_index: 0, item: output });
    emit('response.completed', { response: { id, status: 'completed', output: [output], usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } } });
    res.end();
  });

  const policy = { nativeOnly: true, native: true, codexWorkspaceOnly: true, host: false, files: false,
    personalSkills: true, projectSkills: true, publicSkills: true };
  const environment = (key: KeyRecord) => {
    const env = users.forKey(key)!;
    Object.assign(env.env, { OPENAI_BASE_URL: url, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost' });
    return env;
  };

  function issue(userId: string, name: string) {
    const { id } = state.issue(digestOf(randomUUID()), name, userId);
    const path = join(dir, 'work', id, 'project-abc123');
    mkdirSync(join(path, '.git'), { recursive: true });
    state.assignProject(id, path);
    const set = (overrides: Record<string, boolean> = {}) => state.update(id, { policy: { ...policy, ...overrides } });
    set();
    const key = state.byId(id);
    const env = environment(key);
    const config = join(env.codexHome, 'config.toml');
    if (!existsSync(config)) writeFileSync(config, [
      'model = "gpt-5.4"', 'model_provider = "local_fixture"', 'check_for_update_on_startup = false',
      '[model_providers.local_fixture]', 'name = "local_fixture"', 'base_url = "' + url + '"',
      'wire_api = "responses"', 'requires_openai_auth = false',
      '[[skills.config]]', 'name = "sr-off-by-policy"', 'enabled = false', '',
    ].join('\n'));
    const project = { projectId: id, displayName: name, path };
    const request = (method: 'GET' | 'POST' | 'PUT', skillId?: string, body: Record<string, unknown> = {}) =>
      skills.request(key, project, skillId, method, body);
    const create = (scope: string, instructions: string, skillName = 'sr-shared') =>
      request('POST', undefined, { scope, name: skillName, description: '技能描述', instructions });
    const list = async () => (await request('GET')).skills!;
    return { key, project, config, request, create, list, set };
  }
  type Fixture = ReturnType<typeof issue>;
  let a1: Fixture, a2: Fixture, b: Fixture;

  async function turn(item: Fixture, text: string) {
    const env = environment(item.key);
    const cwd = item.project.path;
    const args = await skillLaunchArgs([bin!], item.key, cwd, env);
    expect(args).toContain('-c');
    expect(args.at(-1)).toContain('sr-off-by-policy');
    return withCodexAppServer(args, env.codexHome, true, async (call) => {
      const plan = await prepareNativeSkills(call, item.key, cwd, env, text);
      const result = await call('thread/start', { cwd, model: 'gpt-5.4', approvalPolicy: 'never', sandbox: 'read-only',
        ephemeral: true, config: plan.config }) as { thread: { id: string } };
      await plan.verify();
      const count = payloads.length;
      await call('turn/start', { threadId: result.thread.id, input: [{ type: 'text', text, text_elements: [] }, ...plan.input] });
      await vi.waitFor(() => expect(payloads.length).toBe(count + 1), { timeout: 10_000 });
      return payloads[count]!;
    }, 25_000, true, env.env);
  }

  beforeAll(async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
    dir = mkdtempSync(join(tmpdir(), 'sr-user-skills-'));
    state = new GatewayState(dir);
    users = new UserEnvironments(state, dir);
    const alice = state.saveUser({ revision: 0, enabled: true, name: '甲' }).users[0]!;
    const bob = state.saveUser({ revision: 1, enabled: true, name: '乙' }).users[1]!;
    users.catalog.publish({ revision: 0, skill: { name: 'sr-shared', description: '公开内容', instructions: 'SR_BODY_ADMIN' } });
    skills = new CodexSkills(state, undefined, bin, environment);
    a1 = issue(alice.id, '甲 1');
    a2 = issue(alice.id, '甲 2');
    b = issue(bob.id, '乙');
    for (const [item, marker] of [[a1, 'A1'], [a2, 'A2'], [b, 'B']] as const) await item.create('repo', 'SR_BODY_REPO_' + marker);
    await a1.create('user', 'SR_BODY_USER_A');
    await b.create('user', 'SR_BODY_USER_B');
    await a1.create('user', 'SR_BODY_A_ONLY', 'sr-a-only');
    await a1.create('user', 'SR_BODY_FORBIDDEN', 'sr-off-by-policy');
    await a1.create('repo', 'SR_BODY_A1_ONLY', 'sr-a1-only');
  }, 40_000);

  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it('分离授权、源码和公共只读权限，同名冲突必须明确选择来源', async () => {
    const first = await a1.list(), second = await a2.list(), other = await b.list();
    const matches = first.filter((s) => s.name === 'sr-shared');
    expect(matches.map((s) => s.scope).sort()).toEqual(['admin', 'repo', 'user']);
    expect(matches.every((s) => s.conflict)).toBe(true);
    expect(second.some((s) => s.name === 'sr-a1-only')).toBe(false);
    expect(second.some((s) => s.name === 'sr-a-only')).toBe(true);
    expect(other.some((s) => s.name === 'sr-a-only')).toBe(false);
    expect(other.every((s) => s.name === 'sr-shared')).toBe(true);
    expect(first.find((s) => s.name === 'sr-off-by-policy')?.enabled).toBe(false);
    const personal = matches.find((s) => s.scope === 'user')!;
    const admin = matches.find((s) => s.scope === 'admin')!;
    expect(admin.canToggle).toBe(false);
    expect((await a1.request('GET', admin.id)).content).toContain('SR_BODY_ADMIN');
    await expect(b.request('GET', personal.id)).rejects.toMatchObject({ status: 404 });
    await expect(b.request('PUT', personal.id, { enabled: false })).rejects.toMatchObject({ status: 404 });
    await expect(a1.request('PUT', admin.id, { enabled: false })).rejects.toMatchObject({ status: 403 });
    await expect(a1.create('admin', 'attempt')).rejects.toMatchObject({ status: 403 });
    await expect(a1.create('user', 'duplicate')).rejects.toMatchObject({ status: 409 });
    await expect(turn(a1, '使用 $sr-shared')).rejects.toThrow(/同名技能/);
    await expect(turn(b, '使用 $sr-a-only@user')).rejects.toThrow(/未获授权/);
    expect(payloads.length).toBe(0);
  }, 35_000);

  it('模型请求中仅注入明确选择的对应用户、项目或公共文件', async () => {
    for (const [item, qualifier, expected] of [
      [a1, 'user', 'USER_A'], [a2, 'user', 'USER_A'], [b, 'user', 'USER_B'],
      [a1, 'repo', 'REPO_A1'], [a2, 'repo', 'REPO_A2'], [b, 'repo', 'REPO_B'], [a1, 'admin', 'ADMIN'],
    ] as const) {
      const payload = await turn(item, '使用 $sr-shared@' + qualifier);
      expect(payload.match(/SR_BODY_[A-Z0-9_]+/g)).toEqual(['SR_BODY_' + expected]);
      expect(payload.includes('sr-off-by-policy')).toBe(false);
      expect(payload.includes('sr-a1-only')).toBe(item === a1);
      expect(payload.includes('sr-a-only')).toBe(item !== b);
    }
    const both = await turn(a1, '$sr-shared@user 和 $sr-shared@repo');
    expect(both.match(/SR_BODY_[A-Z0-9_]+/g)).toEqual(['SR_BODY_USER_A', 'SR_BODY_REPO_A1']);
    const unique = await turn(a2, '$sr-a-only');
    expect(unique.match(/SR_BODY_[A-Z0-9_]+/g)).toEqual(['SR_BODY_A_ONLY']);
  }, 50_000);

  it('启停仅落到本人 CODEX_HOME，另一把获准的 Key 可见，其他用户无变化', async () => {
    const skill = (await a1.list()).find((s) => s.name === 'sr-a-only')!;
    const previous = readFileSync(b.config, 'utf8');
    try {
      expect((await a1.request('PUT', skill.id, { enabled: false })).skill?.enabled).toBe(false);
      expect(readFileSync(a2.config, 'utf8')).toContain('sr-a-only');
      expect(readFileSync(b.config, 'utf8')).toBe(previous);
      expect((await a2.list()).find((s) => s.name === 'sr-a-only')?.enabled).toBe(false);
      expect((await turn(a2, '检查技能')).includes('sr-a-only')).toBe(false);
      await expect(turn(a2, '$sr-a-only')).rejects.toThrow(/未启用/);
    } finally { await a1.request('PUT', skill.id, { enabled: true }); }
    expect((await a2.list()).find((s) => s.name === 'sr-a-only')?.enabled).toBe(true);
  }, 30_000);

  it('Key 无个人授权、项目待审和 restrictReads 在真实模型列表上同样生效', async () => {
    const key = a1.key;
    const cwd = a1.project.path;
    const env = environment(key);
    const unrelated = join(env.codexHome, 'skills', 'sr-unrelated');
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, 'SKILL.md'), '---\nname: sr-unrelated\ndescription: not managed\n---\nSKIPPED\n');
    try {
      a1.set({ personalSkills: false, publicSkills: false });
      expect((await a1.list()).every((s) => s.scope === 'repo')).toBe(true);
      const repoOnly = await turn(a1, '使用 $sr-shared');
      expect(repoOnly.match(/SR_BODY_[A-Z0-9_]+/g)).toEqual(['SR_BODY_REPO_A1']);
      expect(repoOnly.includes('sr-a-only') || repoOnly.includes('sr-unrelated')).toBe(false);
      a1.set();
      state.unassignProject(key.id, cwd);
      state.assignProject(key.id, cwd, true);
      expect((await a1.list()).some((s) => s.scope === 'repo')).toBe(false);
      await expect(a1.create('repo', 'attempt', 'new-one')).rejects.toMatchObject({ status: 403 });
      expect((await turn(a1, '检查技能')).includes('sr-a1-only')).toBe(false);
      await expect(turn(a1, '$sr-a1-only@repo')).rejects.toThrow(/未获授权/);
      a1.set({ restrictReads: true, publicSkills: false, personalSkills: false, projectSkills: false });
      await expect(a1.list()).rejects.toMatchObject({ status: 403 });
      const none = await turn(a1, '检查技能');
      for (const name of ['sr-shared', 'sr-unrelated', 'sr-a-only', 'sr-a1-only']) expect(none.includes(name)).toBe(false);
    } finally {
      a1.set();
      state.unassignProject(key.id, cwd);
      state.assignProject(key.id, cwd);
    }
  }, 35_000);
});

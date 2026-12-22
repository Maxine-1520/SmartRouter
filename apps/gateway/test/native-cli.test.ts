/** 可选离线联调。仅指定测试版可执行文件路径，不使用真实登录。 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect, vi } from 'vitest';
import { NativeCodex } from '../src/native-codex.js';
import { withCodexAppServer } from '../src/codex-rpc.js';
import { CodexSessions } from '../src/codex-sessions.js';
import { GatewayState, digestOf } from '../src/state.js';
import { Ownership } from '../src/ownership.js';
import type { CloudCli } from '../src/cloudcli.js';
import type { NativeFrame } from '../src/codex-channel.js';

const bin = process.env.SMARTROUTER_TEST_CODEX;
describe.skipIf(!bin)('Codex App Server · 本地固定模型', () => {
  it('原生启动、恢复、Goal、压缩、分叉和历史，模型请求只走本地', async () => {
    const requests: number[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        if (req.url !== '/v1/responses' || requests.length > 8) { res.writeHead(404); return res.end(); }
        requests.push(Date.now());
        const id = randomUUID();
        const output = { id: 'msg' + id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '本地固定响应' }] };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const emit = (type: string, fields: NativeFrame) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
        emit('response.created', { response: { id, status: 'in_progress' } });
        emit('response.output_item.added', { output_index: 0, item: { ...output, status: 'in_progress', content: [] } });
        emit('response.output_text.delta', { output_index: 0, content_index: 0, item_id: output.id, delta: '本地固定响应' });
        emit('response.output_item.done', { output_index: 0, item: output });
        emit('response.completed', { response: { id, status: 'completed', output: [output], usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } } });
        res.end();
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
    const lab = mkdtempSync(join(tmpdir(), 'sr-native-'));
    const home = join(lab, 'codex');
    mkdirSync(home);
    for (const k of Object.keys(process.env)) if (/token|api_key|secret|password/i.test(k)) vi.stubEnv(k, undefined);
    for (const [k, v] of Object.entries({
      HOME: lab, USERPROFILE: lab, CODEX_HOME: home, OPENAI_BASE_URL: url,
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
    })) vi.stubEnv(k, v);
    writeFileSync(join(home, 'config.toml'), [
      'model = "gpt-5.4"', 'model_provider = "local_fixture"', 'check_for_update_on_startup = false',
      '[model_providers.local_fixture]', 'name = "local_fixture"', 'base_url = "' + url + '"',
      'wire_api = "responses"', 'requires_openai_auth = false', '',
    ].join('\n'));
    const state = new GatewayState(lab);
    const { id } = state.issue(digestOf(randomUUID()));
    const root = join(lab, 'work');
    const project = join(root, id, 'lab-abc123');
    mkdirSync(project, { recursive: true });
    state.assignProject(id, project);
    state.update(id, { policy: { native: true, codexWorkspaceOnly: true, files: false, host: false } });
    const key = state.byId(id);
    let signal: (() => void) | undefined;
    const frames: NativeFrame[] = [];
    const config = { workRoot: root, codexBin: bin!, codexHome: home, stateDir: lab };
    const native = new NativeCodex({ ...config, state, emit: (_id, _key, frame) => {
      frames.push(frame);
      if (frame.kind === 'complete') signal?.();
    } });
    const cloud = {} as CloudCli;
    const ownership = new Ownership(cloud, state, root, (sessionId) => {
      const s = native.get(sessionId);
      return s && { path: s.projectPath, keyId: s.keyId, provider: 'codex' };
    });
    const tools = new CodexSessions({ cloud, ownership, state, config, native, busy: (s) => native.isRunning(s) });
    const turn = async (session: string, text: string) => {
      frames.length = 0;
      const finished = new Promise<void>((resolve) => { signal = resolve; });
      expect(native.send(session, key, text, {})).toBe(true);
      await finished;
      expect(frames.filter((f) => f.kind === 'error'), text).toEqual([]);
      expect(frames.filter((f) => f.kind === 'complete')).toHaveLength(1);
    };
    try {
      const session = native.create(id, project);
      await turn(session.id, '/plan 准备测试');
      expect(session.access).toBe('readOnly');
      expect(frames.some((f) => f.content === '本地固定响应')).toBe(true);
      const saved = session.threadId;
      await turn(session.id, '/goal --budget 12 联调');
      expect(session.threadId).toBe(saved);
      expect(await tools.run(key, session.id, 'goal')).toMatchObject({ ready: true, goal: { objective: '联调', tokenBudget: 12, status: 'budgetLimited' } });
      expect(requests.length).toBeGreaterThanOrEqual(3);
      expect(requests.length).toBeLessThan(8);
      // 在未加载的同一测试线程设置一个 active 目标，再用网关暂停。不能为控制指令恢复线程。
      await withCodexAppServer([bin!], home, true, (call) => call('thread/goal/set',
        { threadId: saved, origin: 'user', objective: '待暂停的测试目标', tokenBudget: 1250, status: 'active' }));
      const before = requests.length;
      await turn(session.id, '/goal pause');
      expect(await tools.run(key, session.id, 'goal')).toMatchObject({ goal: { status: 'paused' } });
      await turn(session.id, '/goal clear');
      expect(requests.length).toBe(before);
      expect(await tools.run(key, session.id, 'goal')).toMatchObject({ goal: null });
      await turn(session.id, '/compact');
      expect(frames.some((f) => (f.compact as NativeFrame)?.phase === 'done')).toBe(true);
      const branch = await tools.run(key, session.id, 'fork') as { sessionId: string };
      expect(native.get(branch.sessionId)?.threadId).not.toBe(saved);
      const n = (await native.history(session, 100, 0)).total;
      await turn(branch.sessionId, '分支消息');
      expect((await native.history(session, 100, 0)).total).toBe(n);
      expect((await native.history(native.get(branch.sessionId)!, 100, 0)).total).toBeGreaterThan(n);
    } finally {
      native.close();
      server.close();
      vi.unstubAllEnvs();
      // Windows 需要等子进程完成退出，否则工作目录仍被占用。
      await rm(lab, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  }, 90_000);
});

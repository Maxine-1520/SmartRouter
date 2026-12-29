/** 可选离线联调。仅指定测试版可执行文件路径，不使用真实登录。 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect, vi } from 'vitest';
import { checkEditorTransport } from './native-editor.js';
import { resolveRunContext } from '../src/run-context.js';
import { NativeModelList } from '../src/native-models.js';
import { NativeCodex } from '../src/native-codex.js';
import { CodexRpcError, withCodexAppServer } from '../src/codex-rpc.js';
import { accessRequest, verifiedAccess } from '../src/native-access.js';
import { CodexSessions } from '../src/codex-sessions.js';
import { GatewayState, digestOf } from '../src/state.js';
import { Ownership } from '../src/ownership.js';
import type { CloudCli } from '../src/cloudcli.js';
import type { NativeFrame } from '../src/codex-channel.js';

const bin = process.env.SMARTROUTER_TEST_CODEX;
describe.skipIf(!bin)('Codex App Server · 本地固定模型', () => {
  it('原生启动、恢复、Goal、压缩、分叉和历史，模型请求只走本地', async () => {
    const requests: number[] = [];
    let hold = false;
    let ask = true;
    let observedPrompts = false;
    let commandSent = false;
    let sawAnswer = false;
    let responseText = '本地固定响应';
    const server = createServer((req, res) => {
      const buffers: Buffer[] = [];
      req.on('data', (buf: Buffer) => buffers.push(buf));
      req.once('end', () => {
        if (req.url !== '/v1/responses' || requests.length > 14) { res.writeHead(404); return res.end(); }
        requests.push(Date.now());
        const payload = Buffer.concat(buffers).toString('utf8');
        if (payload.includes('SR_GUIDE_01') && payload.includes('SR_BEFORE_01\\n\\n原生完全放行测试\\n\\nSR_AFTER_01')) observedPrompts = true;
        if (payload.includes('function_call_output') && payload.includes('基线')) sawAnswer = true;
        const id = randomUUID();
        const output = { id: 'msg' + id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: responseText }] };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const emit = (type: string, fields: NativeFrame) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
        emit('response.created', { response: { id, status: 'in_progress' } });
        // 保持模型流打开，确保网关插话和停止到达同一个正在执行的真实轮次。
        if (hold) return;
        if (!commandSent && payload.includes('全权限回环测试')) {
          // 只用固定本地响应执行输出标记，不读取项目数据，不访问外网。
          commandSent = true;
          const tool = payload.includes('"name":"shell_command"') ? 'shell_command' : 'exec_command';
          const call = {type:'function_call', id:'fc_'+id, call_id:'call_'+id, name:tool,
            arguments:JSON.stringify(tool === 'shell_command' ? {command:'echo SR_NATIVE_OK',login:false} : {cmd:'echo SR_NATIVE_OK',login:false}),
            status:'completed'};
          emit('response.output_item.added', {output_index:0, item:{...call,status:'in_progress',arguments:''}});
          emit('response.output_item.done', {output_index:0, item:call});
          emit('response.completed', {response:{id,status:'completed',output:[call],usage:{input_tokens:4,output_tokens:5,total_tokens:9}}});
          return res.end();
        }
        if (ask) {
          ask = false;
          const question = { header: '实验', id: 'experiment', question: '先复核哪个结果？', options: [
            { label: '基线', description: '先复现基线' }, { label: '消融', description: '先复现消融' },
          ] };
          const call = { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: 'request_user_input',
            arguments: JSON.stringify({ questions: [question] }), status: 'completed' };
          emit('response.output_item.added', { output_index: 0, item: { ...call, status: 'in_progress', arguments: '' } });
          emit('response.output_item.done', { output_index: 0, item: call });
          emit('response.completed', { response: { id, status: 'completed', output: [call], usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } } });
          return res.end();
        }
        emit('response.output_item.added', { output_index: 0, item: { ...output, status: 'in_progress', content: [] } });
        emit('response.output_text.delta', { output_index: 0, content_index: 0, item_id: output.id, delta: responseText });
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
    const turn = async (session: string, text: string, options = {}) => {
      frames.length = 0;
      const finished = new Promise<void>((resolve) => { signal = resolve; });
      expect(native.send(session, key, text, options)).toBe(true);
      await finished;
      expect(frames.filter((f) => f.kind === 'error'), text).toEqual([]);
      expect(frames.filter((f) => f.kind === 'complete')).toHaveLength(1);
    };
    try {
      const catalog = new NativeModelList();
      const lookup = catalog.list(bin!, home);
      expect(catalog.list(bin!, home)).toBe(lookup);
      const models = await lookup;
      expect(models.some(model => model.value && model.effort.values.length > 0)).toBe(true);
      // 不请求模型。支持精细读取限制时必须回报匹配的配置。Windows 非特权沙箱应明确拒绝，不能回退。
      for (const readOnly of [true, false]) {
        const requested = accessRequest(project, readOnly, true, true);
        try {
          const response = await withCodexAppServer([bin!], home, true, (call) =>
            call('thread/start', { ...requested, ephemeral: true }), 16_000, true);
          const confirmed = verifiedAccess(requested, response as NativeFrame);
          expect(confirmed?.approval).toBe('never');
          if (readOnly) expect(confirmed?.access).toBe('readOnly');
        } catch (err) {
          if (process.platform !== 'win32' || !(err instanceof CodexRpcError)) throw err;
          expect(err.rpcMessage).toMatch(/windows.*cannot enforce split filesystem read restrictions/i);
        }
      }
      expect(requests).toHaveLength(0);
      await checkEditorTransport(lab, bin!, home, url);
      expect(sawAnswer).toBe(true);
      requests.length = 0;
      const full = native.create(id, project);
      state.update(id, {policy:{native:true,host:false,files:false,codexWorkspaceOnly:false,nativeFullAccess:true}});
      state.update(id,{guidanceSession:full.id,guidanceTemplate:'{{default}} SR_GUIDE_01'});
      state.setPrompt(id,project,'SR_BEFORE_01','SR_AFTER_01');
      state.setContextPolicy({ ...state.contextPolicy, server: [{ engine: 'native', model: '*', maxWindow: 160000,
        defaultWindow: 128000, defaultCompact: 90000 }], keys: { [id]: [{ engine: 'native', model: 'gpt-5.4', allowWindow: true }] } });
      await turn(full.id, '原生完全放行测试', { nativeFullAccess: true, effort: 'high',
        ...resolveRunContext(state, id, 'native', { model: 'gpt-5.4' }) });
      expect(full.context?.total).toBe(121600);
      expect(observedPrompts).toBe(true);
      const history = (await native.history(full,100,0)).messages;
      expect(history.some(x=>x.role==='user' && x.content==='原生完全放行测试')).toBe(true);
      for (const frame of frames.filter(x=>x.kind==='text')) {
        expect(frame.timestamp).toBeTruthy();
        expect(history.find(row=>row.id===frame.id)?.timestamp).toBe(frame.timestamp);
      }
      state.setPrompt(id,project,'','');
      state.update(id,{guidanceSession:full.id,guidanceTemplate:''});
      expect(full.access).toBe('dangerFullAccess');
      const fullThread = full.threadId;
      await turn(full.id, '普通消息', resolveRunContext(state, id, 'native', { model: 'gpt-5.4', modelContextWindow: 100000 }));
      state.setContextPolicy({ ...state.contextPolicy, enabled: false });
      expect(full.context?.total).toBe(95000);
      expect(full.access).not.toBe('dangerFullAccess');
      await turn(full.id, '在同一线程再次确认', {nativeFullAccess:true});
      expect(full.access).toBe('dangerFullAccess');
      expect(full.threadId).toBe(fullThread);
      expect(full.context?.total).toBeGreaterThan(95000);
      await turn(full.id, '/plan 只读测试', {nativeFullAccess:true});
      expect(full.access).toBe('readOnly');
      state.update(id, {policy:{native:true,host:false,files:false,codexWorkspaceOnly:true}});
      requests.length = 0;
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
      // 改写目标文本仍会沿用原计数。先清掉达到预算的旧目标，再开始新的独立目标。
      await turn(session.id, '/goal clear');
      // 在未加载的同一测试线程设置一个 active 目标，再用网关暂停。不能为控制指令恢复线程。
      await withCodexAppServer([bin!], home, true, (call) => call('thread/goal/set',
        { threadId: saved, origin: 'user', objective: '待暂停的测试目标', tokenBudget: 12, status: 'active' }));
      const before = requests.length;
      await turn(session.id, '/goal pause');
      expect(await tools.run(key, session.id, 'goal')).toMatchObject({ goal: { status: 'paused' } });
      expect(requests.length).toBe(before);
      await turn(session.id, '/goal resume');
      expect(requests.length).toBeGreaterThan(before);
      expect(await tools.run(key, session.id, 'goal')).toMatchObject({ goal: { objective: '待暂停的测试目标', status: 'budgetLimited' } });
      const resumed = requests.length;
      await turn(session.id, '/goal clear');
      expect(requests.length).toBe(resumed);
      expect(await tools.run(key, session.id, 'goal')).toMatchObject({ goal: null });
      await turn(session.id, '/compact');
      expect(frames.some((f) => (f.compact as NativeFrame)?.phase === 'done')).toBe(true);
      const branch = await tools.run(key, session.id, 'fork') as { sessionId: string };
      expect(native.get(branch.sessionId)?.threadId).not.toBe(saved);
      const n = (await native.history(session, 100, 0)).total;
      await turn(branch.sessionId, '分支消息');
      expect((await native.history(session, 100, 0)).total).toBe(n);
      expect((await native.history(native.get(branch.sessionId)!, 100, 0)).total).toBeGreaterThan(n);
      responseText = JSON.stringify({ findings: [], overall_correctness: 'patch is correct',
        overall_explanation: '离线审阅成功', overall_confidence_score: 0.9 });
      await turn(branch.sessionId, '/review 复核本项目的实验记录');
      expect(native.get(branch.sessionId)?.access).toBe('readOnly');
      expect(frames.some((f) => f.role === 'assistant' && String(f.content).includes('离线审阅成功')), JSON.stringify(frames)).toBe(true);
      hold = true;
      const prev = requests.length;
      const pending = turn(branch.sessionId, '等待补充');
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(prev), { timeout: 8000 });
      expect(await native.steer(branch.sessionId, 'foreign', '不是我的会话')).toBe(false);
      expect(await native.steer(branch.sessionId, id, '同轮补充')).toBe(true);
      expect(native.cancel(branch.sessionId)).toBe(true);
      await pending;
      expect(frames.some((f) => f.kind === 'complete' && f.aborted)).toBe(true);
      const end = await native.history(native.get(branch.sessionId)!, 100, 0);
      expect(end.messages.some((f) => f.content === '同轮补充')).toBe(true);
      expect(end.messages.some((f) => f.content === '不是我的会话')).toBe(false);
    } finally {
      native.close();
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
      // Windows 需要等子进程完成退出，否则工作目录仍被占用。
      await rm(lab, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  }, 90_000);
});

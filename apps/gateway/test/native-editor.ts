import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, vi } from 'vitest';
import { GatewayClient } from '../../client/src/main/gateway.js';
import { parseTicket } from '../../client/src/main/ticket.js';
import type { Frame } from '../../client/src/shared/types.js';
import { Gateway } from '../src/server.js';
import { digestOf } from '../src/state.js';

/** 从编辑器实际使用的传输层，经 HTTPS、WSS、真实网关到独立的 App Server。测试根证书也验证 IP。 */
export async function checkEditorTransport(lab: string, bin: string, home: string, baseUrl: string) {
  const stateDir = join(lab, 'editor');
  const workRoot = join(stateDir, 'work');
  mkdirSync(workRoot, { recursive: true });
  const fixture = (name: string) => fileURLToPath(new URL('./fixtures/le/' + name, import.meta.url));
  copyFileSync(fixture('leaf-127.0.0.1.pem'), join(stateDir, 'cert.pem'));
  copyFileSync(fixture('leaf-127.0.0.1.key'), join(stateDir, 'key.pem'));
  const gw = new Gateway({
    listen: { host: '127.0.0.1', port: 0 }, tls: 'static', stateDir, workRoot, codexHome: home, codexBin: bin,
    assetsDir: join(stateDir, 'assets'), sshDir: join(stateDir, 'ssh'), claudeSettingsPath: join(stateDir, 'settings.json'),
    cloudcli: { baseUrl, username: 'fixture', password: 'fixture' },
  });
  const secret = randomBytes(32).toString('base64url');
  const { id } = gw.state.issue(digestOf(secret));
  const path = join(workRoot, id, 'workbench-abc123');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'thesis.tex'), '离线实验');
  gw.state.assignProject(id, path);
  const policy = { host: false, native: true, nativeOnly: true, files: true, codexWorkspaceOnly: true };
  gw.state.update(id, { policy });
  // CloudCLI 项目索引由固定数据提供。只用原生对话，不能连接上游的聊天 Socket。
  vi.spyOn(gw.interjections, 'install').mockImplementation(() => {});
  vi.spyOn(gw.ownership, 'allProjects').mockResolvedValue([{ projectId: 'p1', displayName: '测试', path }]);
  vi.spyOn(gw.cloud, 'data').mockResolvedValue({ sessions: [] });
  const legacy = vi.spyOn(gw.cloud, 'openSocket').mockRejectedValue(new Error('不应访问 CloudCLI 聊天'));
  let client: GatewayClient | undefined;
  try {
    await gw.start();
    const ticket = parseTicket('cf2.' + Buffer.from(JSON.stringify({ u: 'https://127.0.0.1:' + gw.port, k: secret })).toString('base64url'));
    client = new GatewayClient(ticket, [readFileSync(fixture('root.pem'), 'utf8')], 'vscode');
    const editor = client;
    const received: Frame[] = [];
    client.on('frame', (f: Frame) => {
      received.push(f);
      if (f.kind === 'permission_request' && f.toolName === 'AskUserQuestion') {
        editor.answer(String(f.requestId), true, { answers: { '先复核哪个结果？': '基线' } });
      }
    });
    expect(await client.http('GET', '/v1/me')).toMatchObject({ keyId: id, policy });
    expect(await client.http('GET', '/v1/projects/p1/files?path=thesis.tex')).toMatchObject({ content: '离线实验' });
    const { sessionId } = await client.http<{ sessionId: string }>('POST', '/v1/codex/sessions', { projectId: 'p1' });
    client.start();
    await vi.waitFor(() => expect(editor.state().status).toBe('connected'));
    client.watch(sessionId);
    const mid = client.send(sessionId, '/plan 编辑器联调', { permissionMode: 'acceptEdits' });
    await vi.waitFor(() => expect(received.some((f) => f.kind === 'complete')).toBe(true), { timeout: 12000 });
    expect(received.some((f) => f.kind === 'cf_dispatched' && f.clientMessageId === mid)).toBe(true);
    expect(received.some((f) => f.kind === 'cf_codex_access' && f.access === 'readOnly')).toBe(true);
    expect(received.some((f) => f.content === '本地固定响应')).toBe(true);
    expect(received.some((f) => f.kind === 'permission_request' && f.toolName === 'AskUserQuestion'), JSON.stringify(received)).toBe(true);
    expect(received.some((f) => f.kind === 'permission_resolved')).toBe(true);
    expect(received.filter((f) => f.kind === 'cf_codex_turn')).toHaveLength(1);
    expect(editor.state().outbox).toBe(0);
    const messages = await client.http<{ messages: Frame[] }>('GET', '/v1/sessions/' + sessionId + '/messages');
    expect(messages.messages.some((f) => f.content === '/plan 编辑器联调')).toBe(true);
    // 从已有原生对话切换。全权限申请走独立字段，真实回执必须匹配。
    gw.manage({op:'keys.update',id,policy:{...policy,codexWorkspaceOnly:false,nativeFullAccess:true}});
    await vi.waitFor(() => expect(editor.state().policy?.nativeFullAccess).toBe(true));
    received.length = 0;
    editor.send(sessionId, '全权限回环测试', {permissionMode:'acceptEdits',nativeFullAccess:true});
    await vi.waitFor(() => expect(received.some((f) => f.kind === 'complete')).toBe(true), {timeout:20000});
    expect(received).toContainEqual(expect.objectContaining({kind:'cf_codex_access', access:'dangerFullAccess', approval:'never'}));
    expect(received.some((f) => f.content === '本地固定响应')).toBe(true);
    expect(received.some((f) => f.kind === 'permission_request')).toBe(false);
    expect(received.some((f) => f.kind === 'tool_result' && (f.toolResult as Frame)?.isError === false &&
      String((f.toolResult as Frame).content).includes('SR_NATIVE_OK')), JSON.stringify(received.map(f=>f.kind))).toBe(true);
    expect(legacy).not.toHaveBeenCalled();
    gw.manage({ op: 'keys.update', id, revoked: true });
    await vi.waitFor(() => expect(editor.state().status).toBe('disconnected'));
    await expect(client.http('GET', '/v1/projects')).rejects.toMatchObject({ status: 401 });
  } finally {
    client?.stop();
    gw.stop();
    vi.restoreAllMocks();
  }
}

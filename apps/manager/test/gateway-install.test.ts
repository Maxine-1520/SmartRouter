// Actual management code and SSH framing, all remote commands intercepted in memory.
import { GatewayService } from '../src/main/gateways';
import { GATEWAY_VERSION } from '../../gateway/src/version';

const manifest = {
  version: GATEWAY_VERSION, user: 'workspace', home: '/home/workspace', config: '/home/workspace/config.json',
  node: '/opt/node', bundle: '/opt/gateway.mjs', port: 443, installedAt: 1, origin: 'https://192.0.2.7',
};

function fixture(probe: Record<string, unknown>, reply = {}, uploadFailed = false) {
  const calls: string[] = [];
  const requests: Array<Record<string, unknown>> = [];
  const ssh = {
    exec: vi.fn(async (command: string, options: { stdin: string }) => {
      calls.push(command);
      if (command === 'python3 -I -') return { code: 0, stdout: JSON.stringify(probe) };
      if (command.startsWith('sh -c')) return { code: uploadFailed ? 1 : 0, stdout: '' };
      if (!command.startsWith('python3 -I -c ')) throw Error('unexpected command');
      expect(command).not.toContain('fixture');
      const args = JSON.parse(options.stdin.split('\n')[0]!);
      expect(options.stdin.slice(options.stdin.indexOf('\n') + 1)).toContain("globals()['install_args']");
      requests.push(args);
      const data = { ...manifest, executionOnly: !!probe.executionOnly, ...reply };
      return { code: 0, stdout: 'CF_RESULT:' + JSON.stringify(data) };
    }),
  };
  const service = new GatewayService({ connection: () => ({ ssh, host: '192.0.2.7' }) } as never, {} as never);
  Object.assign(service, { prefixes: new Map([['s', { at: Date.now(), value: '' }]]) });
  return { service, calls, requests };
}

it('预配置独立控制网关既不依赖共享 CloudCLI 在线也不传登录字段', async () => {
  const { service, calls, requests } = fixture({ installed: false, active: false, cloudcli: false, executionOnly: true });
  expect(await service.status('s')).toMatchObject({ executionOnly: true, cloudcli: false, installed: false });
  await expect(service.install('s', { username: 'fixture', password: 'fixture' })).rejects.toThrow(/独立控制/);
  expect(calls.every(c => c === 'python3 -I -')).toBe(true);
  await expect(service.install('s')).resolves.toMatchObject({ version: GATEWAY_VERSION });
  await service.install('s');
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request).not.toHaveProperty('cloudcli');
    expect(request).toMatchObject({ expectedExecutionOnly: true, version: GATEWAY_VERSION });
    expect(request.bundle).toMatch(/^\/tmp\/claudefans-gateway-upload-[a-f0-9]{32}\.mjs$/);
  }
  expect(requests[0].bundle).not.toBe(requests[1].bundle);
});

it('共享路径保留安装参数并核对模式回执', async () => {
  const probe = { installed: false, active: false, cloudcli: true, executionOnly: false };
  const { service, requests } = fixture(probe);
  await service.install('s', { username: 'fixture', password: 'fixture' });
  expect(requests[0]).toMatchObject({ expectedExecutionOnly: false, cloudcli: { username: 'fixture' } });
  for (const wrong of [{ version: '0.1.0' }, { executionOnly: true }]) {
    await expect(fixture(probe, wrong).service.install('s')).rejects.toThrow(/回执/);
  }
});

it('更新待恢复、版本倒退或上传失败时不能启动安装器', async () => {
  for (const probe of [{ blocked: '待恢复' }, { installed: true, manifest: { ...manifest, version: '999.0.0' } }]) {
    const { service, calls } = fixture(probe);
    expect((await service.status('s')).blocked).toBeTruthy();
    await expect(service.install('s')).rejects.toThrow(/恢复|降级/);
    expect(calls.every(c => c === 'python3 -I -')).toBe(true);
  }
  const failure = fixture({ executionOnly: true }, {}, true);
  await expect(failure.service.install('s')).rejects.toThrow(/上传/);
  expect(failure.requests).toEqual([]);
});

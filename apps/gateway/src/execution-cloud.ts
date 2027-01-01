import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { lstatSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWrite, newSecret } from './state.js';
import { projectRoot, type ExecutionProfile } from './execution-profile.js';
import { contextBootstrap, verifiedClaudeAdapter, verifiedCodexAdapter, type ContextAdapter } from './cloud-context.js';
import { unixFetch } from './unix-http.js';
import { CloudCli, type CloudCliOptions } from './cloudcli.js';

/**
 * CloudCLI 1.37.7 的入口固定调用 server.listen(SERVER_PORT, HOST, callback)。
 * 在该子进程加载入口前，把这一次监听改到私有目录。版本或调用约定变化时拒绝启动。
 * 不写入 node_modules，不通过 NODE_OPTIONS 影响模型和工具进程。
 */
export function socketBootstrap(socket: string, codex?: ContextAdapter, claude?: ContextAdapter) {
  const script = contextBootstrap(codex, claude) + `import { Server } from 'node:net';
    const original = Server.prototype.listen;
    let bound = false;
    Server.prototype.listen = function(port, host, callback) {
      if (bound || port !== 3001 || host !== '127.0.0.1' || typeof callback !== 'function')
        throw Error('CloudCLI listener not supported');
      finishAdapter();
      bound = true;
      return original.call(this, {path: ` + JSON.stringify(socket) + `, exclusive:true}, callback);
    };`;
  return 'data:text/javascript;base64,' + Buffer.from(script).toString('base64');
}

/** 首次在本 UID 的数据库中创建随机内部身份。绝不导入旧网关的 CloudCLI 凭据。 */
async function localLogin(stateDir: string, socketPath: string): Promise<CloudCliOptions> {
  const file = join(stateDir, 'cloud-identity.json');
  const baseUrl = 'http://localhost';
  const status = await unixFetch(socketPath, baseUrl + '/api/auth/status', { signal: AbortSignal.timeout(5000) });
  if (!status.ok) throw Error('无法识别用户的 CloudCLI');
  const body = await status.json() as { needsSetup?: boolean };
  if (body.needsSetup === true && !existsSync(file)) {
    atomicWrite(file, JSON.stringify({ username: 'sr_private', password: newSecret() }));
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 2048 || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077) {
    throw Error('内部数据库标识文件无效');
  }
  const { username, password } = JSON.parse(readFileSync(file, 'utf8')) as CloudCliOptions;
  if (username !== 'sr_private' || !/^[\w-]{43}$/.test(password)) throw Error('内部数据库未就绪');
  if (body.needsSetup === true) {
    const registration = await unixFetch(socketPath, baseUrl + '/api/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(8000),
    });
    if (!registration.ok) throw Error('创建用户私有数据库失败');
    await registration.arrayBuffer();
  }
  const opts = { socketPath, baseUrl, username, password };
  await new CloudCli(opts).request('GET','/api/providers/sessions/running');
  return opts;
}

export async function startPrivateCloud(p: ExecutionProfile, onExit: () => void) {
  const home = join(p.root, 'home'), state = join(p.root, 'state');
  const socket = join(state,'cloud.sock');
  if (existsSync(socket)) {
    if (!lstatSync(socket).isSocket()) throw Error('CloudCLI 套接字路径已占用');
    unlinkSync(socket);
  }
  const codex = verifiedCodexAdapter(p);
  const claude = await verifiedClaudeAdapter(p);
  const child = spawn(process.execPath, ['--import', pathToFileURL(process.argv[1]!).href + '?cloud-stream', '--import', socketBootstrap(socket, codex, claude), p.cloudcliEntry], {
    cwd: home, stdio: 'ignore', env: {
      ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(':'),
      // 独立服务使用本机 Linux 文件系统。CloudCLI 默认轮询相隔 6 秒，新会话会短暂显示空历史。
      CHOKIDAR_USEPOLLING: 'false',
      NODE_ENV: 'production', HOST: '127.0.0.1', SERVER_PORT: '3001',
      WORKSPACES_ROOT: projectRoot(p), DATABASE_PATH: join(state,'cloud.db'), ...(p.engines.includes('claude') && { CLAUDE_CLI_PATH: p.claudeBin }),
    },
  });
  let ending = false, failed = false;
  child.once('error', () => { failed = true; });
  child.once('exit', () => { failed = true; if (!ending) onExit(); });
  const stop = () => { ending = true; if (!failed) child.kill('SIGTERM'); };
  try {
    const end = Date.now() + 40_000;
    while (!failed && !existsSync(socket) && Date.now() < end) await delay(100);
    const stat = lstatSync(socket);
    if (failed || !stat.isSocket() || stat.uid !== p.uid || stat.mode & 0o077) throw Error('用户私有 CloudCLI 无法启动');
    const options = await localLogin(state, socket);
    return { options, stop, cloudContext: {
      ...(codex && { codexContext: true as const }),
      ...(claude && { claudeCompact: true as const }),
    } };
  } catch (error) {
    stop();
    throw error;
  }
}

import { createServer, type IncomingMessage } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';
import { workerUsage } from './execution-usage.js';
import { WorkerAdmission } from './execution-admission.js';
import { CONTROL_BYTES, ControlPeer } from './execution-control.js';
import { checkIdentity, projectRoot, readProfile, unavailable, verifyMapping, workerFingerprint, type Grant } from './execution-profile.js';
import { startPrivateCloud } from './execution-cloud.js';
import { Gateway, type GatewayConfig } from './server.js';
import { authId, DEFAULT_LIMITS, type KeyRecord } from './state.js';
import { userEnvironment } from './user-environment.js';
import { GATEWAY_VERSION } from './version.js';

/** systemd 把唯一一个监听描述符交给该 UID。此进程不读取控制网关配置或公网证书。 */
export async function runWorker(configPath: string) {
  const profile = readProfile(configPath);
  checkIdentity(profile);
  process.umask(0o077);
  const home = join(profile.root,'home'), stateDir = join(profile.root,'state');
  process.chdir(home);
  for (const name of Object.keys(process.env)) delete process.env[name];
  process.env.PATH = [dirname(process.execPath), '/usr/bin', '/bin'].join(':');
  process.env.LANG = 'C.UTF-8';
  const environment = userEnvironment(home, profile.userId, join(stateDir,'public-skills'));
  Object.assign(process.env, environment.env, {
    USER: profile.account, LOGNAME: profile.account, XDG_RUNTIME_DIR: join(profile.root, 'tmp'),
  });

  let peer: ControlPeer | undefined, gateway: Gateway | undefined, admission: WorkerAdmission | undefined;
  let cloud: Awaited<ReturnType<typeof startPrivateCloud>> | undefined;
  let lease = '', starting = false, stopping = false;
  const shutdown = (failed = false) => {
    if (stopping) return;
    stopping = true;
    if (failed) process.stderr.write('用户执行服务失去授权或初始化失败，已停止派发\n');
    // systemd KillMode=control-group 回收此 UID 服务中的全部子进程。
    setTimeout(() => process.exit(failed ? 1 : 0), 250);
    server.close();
    server.closeAllConnections();
    peer?.close();
    gateway?.stop();
    admission?.close();
    cloud?.stop();
  };

  const apply = async (method: 'start' | 'grant', payload: unknown) => {
    const { grant, lease: token, version, rollback } = payload as {
      grant: Grant; lease: string; version: string; rollback?: GatewayConfig['rollback'];
    };
    if (!peer || stopping || starting || (method === 'start') === !!gateway ||
        typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token) || (lease && lease !== token) ||
        version !== GATEWAY_VERSION || grant.fingerprint !== workerFingerprint(profile)) throw unavailable();
    verifyMapping(profile, grant.user);
    starting = true;
    if (!gateway) {
      cloud = await startPrivateCloud(profile, () => shutdown(true));
      if (stopping) { cloud.stop(); throw unavailable(); }
      admission = new WorkerAdmission(() => gateway?.state.limits ?? DEFAULT_LIMITS,
        frame => peer!.call('admission', frame));
      gateway = new Gateway({
        rollback, tls: 'static', listen: { host: '127.0.0.1', port: 0 }, stateDir,
        workRoot: projectRoot(profile), cloudcli: cloud.options,
        codexBin: profile.engines.some(e => e === 'native' || e === 'codex') ? profile.codexBin : false,
        codexHome: environment.codexHome, agy: { bin: profile.engines.includes('agy') ? profile.agyBin : false },
        assetsDir: join(home,'.cloudcli','assets'), sshDir: join(home,'.ssh','claudefans-hosts'),
      }, {
        profile, admission, cloudContext: cloud.cloudContext,
        register: async (key,path) => {
          const ok = await peer!.call('created', { id: key.id, auth: authId(key), leaf: basename(path) });
          if (ok !== true || stopping) throw unavailable();
        },
      });
    }
    gateway.applyGrant(grant, method === 'start');
    lease = token;
    starting = false;
    return cloud && Object.keys(cloud.cloudContext).length
      ? { fingerprint: grant.fingerprint, ...cloud.cloudContext } : grant.fingerprint;
  };

  const control = (method: string, payload: unknown) => {
    if (method === 'start' || method === 'grant') return apply(method,payload).catch(() => { shutdown(true); throw unavailable(); });
    if (!gateway || stopping) throw unavailable();
    if (method === 'admission') return admission!.handle(payload);
    if (method === 'usage') return workerUsage(gateway, payload);
    if (method === 'background') return gateway.perKeyRuntime();
    if (method === 'projects') return gateway.manageAsync({ op: 'cloudcli.projects' });
    throw unavailable();
  };

  function keyFor(req: IncomingMessage): KeyRecord | undefined {
    const id = req.headers['x-sr-id'];
    if (!gateway || !lease || stopping || starting || req.headers['x-sr-connection'] !== lease ||
        typeof id !== 'string' || !req.url?.startsWith('/v1/')) return;
    try {
      const key = gateway.state.byId(id);
      if (key.userId === profile.userId && req.headers['x-sr-auth'] === authId(key) &&
          gateway.state.byDigest(key.digest) === key) return key;
    } catch { /* 已退役 */ }
  }

  const server = createServer({ requestTimeout: 60_000, headersTimeout: 15_000 }, (req, res) => {
    const key = keyFor(req);
    if (!key) { res.writeHead(403).end(); return; }
    gateway!.respond(req, res, key);
  });
  const controlWs = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: CONTROL_BYTES });
  const sessionWs = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/control' && !peer && !stopping) {
      controlWs.handleUpgrade(req, socket, head, ws => {
        peer = new ControlPeer(ws, control, () => shutdown());
      });
      return;
    }
    const key = keyFor(req);
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!key || url.pathname !== '/v1/ws') { socket.destroy(); return; }
    sessionWs.handleUpgrade(req, socket, head, ws => gateway!.hub.attach(ws, key, url.searchParams.get('client') === 'mobile'));
  });
  server.on('error', () => shutdown(true));
  process.once('SIGINT', () => shutdown());
  process.once('SIGTERM', () => shutdown());
  setTimeout(() => { if (!lease) shutdown(true); }, 70_000).unref();
  server.listen({ fd: 3 });
}

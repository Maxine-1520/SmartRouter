import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { NativeFrame as Frame } from './codex-channel.js';

/** Linux 沙箱要再次执行 Codex 本体。只授予只读访问已核实的程序文件，不放开安装树。 */
function linuxRuntime(bin?: string | false) {
  if (process.platform !== 'linux' || !bin) return {};
  try {
    let candidates = [bin];
    if (/\.[cm]?js$/.test(bin)) {
      const arch = process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : '';
      if (!arch) return {};
      const pkg = createRequire(bin).resolve('@openai/codex-linux-' + process.arch + '/package.json');
      const dir = join(dirname(pkg),'vendor',arch + '-unknown-linux-musl');
      candidates = ['bin','codex'].map(d => join(dir,d,'codex'));
    }
    for (const path of candidates) {
      if (!/^\/(?:opt|usr)\/[a-zA-Z0-9@_./+-]+$/.test(path)) continue;
      const stat = lstatSync(path, {throwIfNoEntry:false});
      if (stat?.isFile() && stat.uid === 0 && !(stat.mode & 0o022) && (stat.mode & 0o111) && realpathSync.native(path) === path) {
        return { [path]:'read' };
      }
    }
  } catch { /* 无法定位时保留默认最小读取范围 */ }
  return {};
}

/** 只为网关原生线程设置。计划、审阅和复制历史都不授权写入或提权。 */
export function accessRequest(root: string, readOnly: boolean, noApproval: boolean, restrictReads = false, fullAccess = false, codexBin?: string | false) {
  const base = {
    cwd: root, runtimeWorkspaceRoots: [root], approvalsReviewer: 'user',
    approvalPolicy: readOnly || noApproval || restrictReads ? 'never' : 'on-request',
  };
  if (fullAccess) {
    if (readOnly || noApproval || restrictReads) throw new Error('冲突的原生权限请求');
    return { ...base, sandbox: 'danger-full-access', approvalPolicy: 'never' };
  }
  if (!restrictReads) return {
    ...base,
    sandbox: readOnly ? 'read-only' : 'workspace-write',
    config: { sandbox_workspace_write: {
      writable_roots: [], network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true,
    } },
  };
  // 配置文件按同名配置合并。每次用独立名称，避免混入工作账号预设的其他目录。
  // 新版权限配置与旧版 sandbox 参数互斥，不能同时传入或在启动失败时回退。
  const permissions = 'sr-' + randomUUID();
  const profile = {
    extends: readOnly ? ':read-only' : ':workspace',
    filesystem: {
      ...linuxRuntime(codexBin),
      ':root': 'deny', ':minimal': 'read', ':tmpdir': 'deny', ':slash_tmp': 'deny',
      ...(readOnly ? { ':workspace_roots': { '.': 'read' } } : {}),
    },
    network: { enabled: false },
  };
  return {
    ...base, permissions,
    config: {
      permissions: { [permissions]: profile },
      allow_login_shell: false, shell_environment_policy: { inherit: 'core' }, web_search: 'disabled',
    },
  };
}

/** 测试版协议如有变化，拒绝无法确认的权限。允许客户端请求可写而系统实际只授予只读。 */
export function verifiedAccess(request: ReturnType<typeof accessRequest>, reply: Frame) {
  const sandbox = reply.sandbox as Frame | undefined;
  const approval = reply.approvalPolicy;
  const roots = reply.runtimeWorkspaceRoots;
  if (reply.cwd !== request.cwd || !Array.isArray(roots) || roots.length !== 1 || roots[0] !== request.cwd ||
      reply.approvalsReviewer !== 'user') return;
  if ('sandbox' in request && request.sandbox === 'danger-full-access') {
    if (approval !== 'never' || sandbox?.type !== 'dangerFullAccess' || sandbox.networkAccess === false ||
        reply.activePermissionProfile != null) return;
    return { access: 'dangerFullAccess', approval } as const;
  }
  if (sandbox?.networkAccess !== false ||
      (approval !== 'never' && (request.approvalPolicy === 'never' || approval !== 'on-request'))) return;
  let canWrite = 'sandbox' in request && request.sandbox === 'workspace-write';
  if ('permissions' in request) {
    const named = reply.activePermissionProfile as Frame | null;
    const parent = request.config.permissions[request.permissions]!.extends;
    if (named?.id !== request.permissions || named?.extends !== parent) return;
    canWrite = parent === ':workspace';
  }
  if (sandbox.type === 'readOnly') return { access: sandbox.type, approval } as const;
  if (!canWrite || sandbox.type !== 'workspaceWrite' ||
      sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true ||
      !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some((r) => r !== request.cwd)) return;
  return { access: sandbox.type, approval } as const;
}

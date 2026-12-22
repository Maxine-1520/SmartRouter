import type { NativeFrame as Frame } from './codex-channel.js';

/** 只为网关原生线程设置。计划、审阅和复制历史都不授权写入或提权。 */
export function accessRequest(root: string, readOnly: boolean, noApproval: boolean) {
  return {
    cwd: root, runtimeWorkspaceRoots: [root], approvalsReviewer: 'user',
    approvalPolicy: readOnly || noApproval ? 'never' : 'on-request',
    sandbox: readOnly ? 'read-only' : 'workspace-write',
    config: { sandbox_workspace_write: {
      writable_roots: [], network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true,
    } },
  };
}

/** 测试版协议如有变化，拒绝无法确认的权限。允许客户端请求可写而系统实际只授予只读。 */
export function verifiedAccess(request: ReturnType<typeof accessRequest>, reply: Frame) {
  const sandbox = reply.sandbox as Frame | undefined;
  const approval = reply.approvalPolicy;
  const roots = reply.runtimeWorkspaceRoots;
  if (reply.cwd !== request.cwd || !Array.isArray(roots) || roots.length !== 1 || roots[0] !== request.cwd ||
      reply.approvalsReviewer !== 'user' || sandbox?.networkAccess !== false ||
      (approval !== 'never' && (request.approvalPolicy === 'never' || approval !== 'on-request'))) return;
  if (sandbox.type === 'readOnly') return { access: sandbox.type, approval } as const;
  if (request.sandbox !== 'workspace-write' || sandbox.type !== 'workspaceWrite' ||
      sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true ||
      !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some((r) => r !== request.cwd)) return;
  return { access: sandbox.type, approval } as const;
}

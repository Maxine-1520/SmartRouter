import type { Pool } from './admission.js';
import { policyOf, type KeyRecord } from './state.js';
import type { UploadStore } from './uploads.js';

type Frame = Record<string, unknown>;

/** 所有 Codex 请求共用一份选项白名单。客户端不能覆盖工作目录、线程 ID、审批或沙箱。 */
export function sessionOptions(key: KeyRecord, provider: Pool, input: unknown, uploads?: UploadStore, native = false): Frame {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input as Frame : {};
  const out: Frame = provider === 'codex' ? {} : { ...raw };
  for (const field of ['cwd', 'projectPath', 'sessionId', 'folderRevision']) delete out[field];
  if (provider === 'codex') {
    for (const field of ['model', 'effort', 'permissionMode']) {
      const value = raw[field];
      if (typeof value === 'string' && /^[a-z0-9._/-]{1,150}$/i.test(value)) out[field] = value;
    }
    if (native && out.model) {
      for (const field of ['modelContextWindow', 'modelAutoCompactTokenLimit']) {
        const value = raw[field];
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) out[field] = value;
      }
    }
    if (policyOf(key).codexWorkspaceOnly) out.permissionMode = 'acceptEdits';
  }
  for (const field of ['images', 'files', 'attachments']) {
    const items = raw[field];
    delete out[field];
    if (uploads && Array.isArray(items)) {
      out[field] = items.filter((file) => typeof file?.path === 'string' && uploads.get(file.path)?.keyId === key.id);
    }
  }
  return out;
}

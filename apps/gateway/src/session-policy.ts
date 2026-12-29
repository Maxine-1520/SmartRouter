import type { Pool } from './admission.js';
import { modelName } from './run-context.js';
import { policyOf, type KeyRecord } from './state.js';
import type { UploadStore } from './uploads.js';

type Frame = Record<string, unknown>;

/** 引擎只接收公开选项白名单。目录、线程、执行参数和上下文均不能从任意原始字段传入。 */
export function sessionOptions(key: KeyRecord, provider: Pool, input: unknown, uploads?: UploadStore): Frame {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input as Frame : {};
  const out: Frame = {};
  for (const field of ['model', 'effort', 'permissionMode']) {
    const value = raw[field];
    if (typeof value !== 'string' || !value) continue;
    if (field === 'model') out.model = modelName(provider, value);
    else if (/^[a-z0-9._/-]{1,150}$/i.test(value)) out[field] = value;
  }
  if (provider === 'codex' && policyOf(key).codexWorkspaceOnly) out.permissionMode = 'acceptEdits';
  for (const field of ['images', 'files', 'attachments']) {
    const items = raw[field];
    if (uploads && Array.isArray(items)) {
      out[field] = items.filter((file) => typeof file?.path === 'string' && uploads.get(file.path)?.keyId === key.id);
    }
  }
  return out;
}

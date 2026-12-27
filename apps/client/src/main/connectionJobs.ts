import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { Attachment, HostControlState } from '../shared/types';
import type { HostBridge } from './hostbridge';
import type { GatewayClient } from './gateway';

/** A late probe must never overwrite the only SSH key with an earlier gateway's key.
 * A new hello invalidates the previous probe even when the same client reconnects. */
export function hostHandshake(
  bridge: Pick<HostBridge, 'status' | 'authorize'>,
  gateway: Pick<GatewayClient, 'registerHost'>,
  active: () => boolean,
  update: (value: HostControlState) => void,
) {
  let generation = 0;
  return async (info: unknown) => {
    if (!active()) return;
    const request = ++generation;
    const current = () => generation === request && active();
    const h = info as { publicKey?: string; alias?: string } | undefined;
    if (!h?.publicKey) return update({ state: 'failed', message: '未收到本机连接信息，请在管理端检查这把 Key 的 Codex 权限和网关版本，然后重试' });
    update({ state: 'preparing', alias: h.alias });
    try {
      const status = await bridge.status();
      if (!current()) return;
      if (status.state !== 'ready') return update({ state: 'needs-install', message: status.message, alias: h.alias });
      bridge.authorize(h.publicKey);
      gateway.registerHost(status);
    } catch (error) {
      if (current()) update({ state: 'failed', message: '准备本机连接失败：' + (error as Error).message, alias: h.alias });
    }
  };
}

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv',
};
const maxBytes = 10 * 1024 * 1024;
type Owner = Pick<GatewayClient, 'ticket' | 'upload'>;

/** Bind every step of a native dialog or a batch to its original connection.
 * The renderer also sends its Key ID, since reading a dropped File can outlive the chat. */
export function connectionFiles(get: () => Owner, keyId: string | null) {
  const owner = get();
  const check = () => {
    if (owner !== get() || !keyId || owner.ticket.id !== keyId) throw new Error('已切换连接，请重新选择文件或文件夹');
  };
  check();
  const upload = async (name: string, type: string, bytes: Uint8Array) => {
    check();
    if (bytes.byteLength > maxBytes) throw new Error(`${name} 超过 10 MB，无法上传`);
    const path = `/v1/assets?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`;
    const result = await owner.upload<Attachment>(path, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
    check();
    return result;
  };
  const uploadSelection = async (files: string[]) => {
    check();
    const out: Attachment[] = [];
    for (const file of files.slice(0, 10)) {
      check();
      const fileInfo = await stat(file);
      check();
      if (!fileInfo.isFile()) throw new Error(`${basename(file)} 不是普通文件`);
      if (fileInfo.size > maxBytes) throw new Error(`${basename(file)} 超过 10 MB，无法上传`);
      const data = await readFile(file);
      out.push(await upload(basename(file), MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', data));
    }
    return out;
  };
  return { check, upload, uploadSelection };
}

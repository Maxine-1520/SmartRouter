import type { CloudCli } from './cloudcli.js';
import { NotFound, type Ownership } from './ownership.js';
import type { GatewayState, KeyRecord } from './state.js';

export const NEW_CHAT = '新对话';

/** Only call with the original, visible message. Never process injected host or project instructions. */
export function shortTitle(message: string, media: { images?: unknown; files?: unknown; attachments?: unknown } = {}) {
  const has = (value: unknown) => Array.isArray(value) && value.length > 0;
  const fallback = has(media.files) || has(media.attachments) ? '文件分析' : has(media.images) ? '图片分析' : undefined;
  const raw = message.trim().slice(0, 4096);
  if (!raw || (fallback && /^请查看附件[。.]?$/.test(raw))) return fallback;
  if (/^\/(?:compact|clear|help|status|model|goal(?:\s+(?:status|pause|clear|resume))?$|persistent\s+(?:on|off))(?:\s|$)/i.test(raw)) return;
  const lines = raw.replace(/~~~[\s\S]*?(?:~~~|$)|```[\s\S]*?(?:```|$)/g,'\n')
    .split(/\r?\n/);
  for (const line of lines) {
    if (/^\s*(?:>|(?:const|let|var|import|from|function|class|def|export|return|at)\s|[{}[\]]|Traceback|(?:ERROR|WARN|INFO|DEBUG)\b|\d{4}-\d\d-\d\dT|ssh\s)/i.test(line)) continue;
    let text = line.replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)、])\s*/, '')
      .replace(/^\/(?:plan|review|goal|persistent)\s+/i,'')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]*>|(?:https?:\/\/|[A-Za-z]:[\\/]|\/(?:home|Users|mnt|root|srv)\/)\S+/gi, ' ')
      .replace(/(?:\b(?:password|passwd|api[_ -]?key|access[_ -]?key|secret|token|authorization|bearer|cookie)\b|密码|口令|密钥|令牌)\s*(?:[:=：]|是|[ \t]+(?=[\w-]{8})).*/i, '')
      .replace(/(?:cf[12]\.|sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]+|[\w-]{24,}/gi,' ')
      .replace(/[`*~#]|[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim()
      .replace(/^(?:你好[，,！! ]*|麻烦|请你?|帮我|一下|能否|可以|please\s+|could you\s+)+/i,'')
      .replace(/^(.{1,5})一下/,'$1').replace(/[。！？!?,，、：:；;]+$/,'').trim();
    if (!text || !/[\p{L}\p{N}]/u.test(text) || /^(?:继续|好的?|谢谢|hello|hi|ok)$/i.test(text)) continue;
    text = text.split(/[。！？；]|[.!?;]\s/)[0]!.trim();
    if (!text) continue;
    const chars = Array.from(text);
    const max = /\p{Script=Han}/u.test(text) ? 20 : 48;
    if (chars.length <= max) return text;
    const part = chars.slice(0, max).join('');
    const tidy = /[a-z0-9]$/i.test(part) && /[a-z0-9]/i.test(chars[max]!) ? part.replace(/\s+\S+$/, '') : part;
    return tidy.replace(/[，,、：:；;\s]+$/,'') + '…';
  }
  return fallback;
}

/** Serialize only writes for the same CloudCLI session. A manual rename arriving
 * while an automatic PUT is in flight must be the last write. */
export class CloudTitles {
  private writes = new Map<string, Promise<unknown>>();
  constructor(private state: GatewayState, private cloud: CloudCli, private owner: Ownership,
      private changed: (keyId: string) => void) {}

  async set(key: KeyRecord, id: string, summary: string, auto = false) {
    const previous = this.writes.get(id);
    const write = (async () => {
      await previous?.catch(() => {});
      if (auto) {
        const path = key.pendingTitles?.[id];
        if (!path || this.state.byDigest(key.digest) !== key || !key.projects.includes(path)) return;
        const detail = await this.cloud.data<{ sessionId: string; summary?: string; isArchived?: boolean; project?: {path?: string} }>('GET', '/api/providers/sessions/' + id);
        if (detail.sessionId !== id || detail.isArchived || detail.project?.path !== path || key.pendingTitles?.[id] !== path) return;
        // Also respect renames performed directly in CloudCLI.
        if (detail.summary && detail.summary !== NEW_CHAT && detail.summary !== 'Untitled Session') {
          this.state.pendingTitle(key, id);
          return;
        }
      }
      await this.owner.assertSession(key, id);
      if (this.state.byDigest(key.digest) !== key) throw new NotFound('会话');
      if (auto && !key.pendingTitles?.[id]) return;
      const result = await this.cloud.data('PUT', '/api/providers/sessions/' + id, { summary });
      this.state.pendingTitle(key, id);
      this.changed(key.id);
      return result;
    })();
    this.writes.set(id, write);
    try { return await write; }
    finally { if (this.writes.get(id) === write) this.writes.delete(id); }
  }
}

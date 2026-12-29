export type PreviewBounds = { x: number; y: number; width: number; height: number };
export type PreviewPoint = PreviewBounds & { token: string };
export type PreviewComment = { id: string; point?: PreviewPoint };
export type PreviewTarget = { address: string; point: PreviewBounds };
export type PreviewAction = 'comment' | 'cancelComment' | 'back' | 'forward' | 'reload' | 'reloadHard' | 'stop' | 'copy' | 'external' | 'clearNotice';
export type PreviewSnapshot = {
  url: string;
  title: string;
  loading: boolean;
  back: boolean;
  forward: boolean;
  error?: string;
  notice?: string;
  comment?: PreviewComment;
};
export type PreviewEvent =
  | { id: string; kind: 'state'; state: PreviewSnapshot }
  | { id: string; kind: 'focus' | 'close' | 'copied' };
export interface BrowserPreviewApi {
  open(id: string, address: string): Promise<void>;
  action(id: string, command: PreviewAction): Promise<void>;
  takePoint(id: string, token: string): Promise<PreviewTarget | null>;
  place(id: string, bounds: PreviewBounds | null): void;
  close(id: string): void;
  onEvent(listener: (event: PreviewEvent) => void): () => void;
}

declare global {
  interface Window { localPreview?: BrowserPreviewApi }
}

export const previewChannels = {
  open: 'local-preview:open', action: 'local-preview:action', place: 'local-preview:place',
  close: 'local-preview:close', event: 'local-preview:event', takePoint: 'local-preview:take-point',
} as const;

export const previewAddressHint = '仅支持 localhost、127.0.0.1 和 [::1] 上的 HTTP 或 HTTPS 地址。';

/** Check the literal authority before URL canonicalization can turn an integer, hex
 * host, IDNA look-alike or escaped delimiter into a different-looking address. */
export function previewURL(input: unknown): URL | undefined {
  if (typeof input !== 'string' || input.length > 8192 || /[\u0000-\u001f\u007f\\]/.test(input)) return;
  const raw = input.trim();
  const address = /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
  const match = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?(?=[/?#]|$)/i.exec(address);
  if (!match || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) return;
  try {
    const url = new URL(address);
    if (url.username || url.password || url.hostname !== match[1]?.toLowerCase()) return;
    return url;
  } catch { return; }
}

/** Every request, including redirects, assets and live-reload sockets, stays on
 * the exact scheme/host/port explicitly selected in the trusted address bar. */
export function previewRequest(origin: string, target: string, kind: string): boolean {
  if (['subFrame', 'object', 'ping', 'cspReport'].includes(kind)) return false;
  if (kind !== 'mainFrame' && (target.startsWith('data:') || target.startsWith('blob:' + origin + '/'))) {
    return ['image', 'media', 'font', 'script', 'stylesheet', 'xhr', 'other'].includes(kind);
  }
  const socket = kind === 'webSocket';
  if (!(socket ? /^wss?:\/\//i : /^https?:\/\//i).test(target)) return false;
  const url = previewURL(socket ? target.replace(/^ws/i, 'http') : target);
  return !!url && url.origin === origin;
}

/** Keep trusted app chrome outside the native view. Electron uses DIPs whereas
 * getBoundingClientRect returns CSS pixels for the current renderer zoom. */
export function fitPreviewBounds(value: PreviewBounds | null, width: number, height: number, zoom: number): PreviewBounds | null {
  if (!value || ![value.x, value.y, value.width, value.height, width, height, zoom].every(Number.isFinite) || zoom <= 0) return null;
  const x = Math.ceil(value.x * zoom);
  const y = Math.ceil(value.y * zoom);
  const w = Math.floor((value.x + value.width) * zoom) - x;
  const h = Math.floor((value.y + value.height) * zoom) - y;
  if (x < 0 || y < 30 || w < 80 || h < 50 || x + w > width + 1 || y + h > height + 1) return null;
  return { x, y, width: Math.min(width - x, w), height: Math.min(height - y, h) };
}

// A note contains only the position the user chose, a query-free path, and
// their own words. Never include the page title, DOM, page text or a screenshot.
export function commentAddress(address: string): string | undefined {
  const url = previewURL(address);
  return url && url.origin + url.pathname;
}

export function commentText(target: PreviewTarget, note: string) {
  const address = commentAddress(target.address);
  const { x, y, width, height } = target.point;
  if (!address || !note.trim() || ![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 || y < 0 || x >= width || y >= height) return;
  return [
    '本地预览 ' + address,
    '标注位置距左侧 ' + x + ' px、距顶部 ' + y + ' px（可见区域 ' + width + ' × ' + height + ' px）',
    note.trim(),
  ].join('\n');
}

export type PreviewShortcut = 'comment' | 'focus' | 'close' | 'back' | 'forward' | 'reload' | 'reloadHard' | 'copy';
export function previewShortcut(key: string, ctrl: boolean, alt: boolean, shift: boolean): PreviewShortcut | undefined {
  const k = key.toLowerCase();
  if (ctrl && !alt) {
    if (!shift && (k === 'l' || k === 't')) return 'focus';
    if (!shift && (k === 'w' || k === 'f4')) return 'close';
    if (shift && k === 'c') return 'copy';
    if (shift && ['.', '>', 'period'].includes(k)) return 'comment';
    if (k === 'r') return shift ? 'reloadHard' : 'reload';
  }
  if (alt && !ctrl && !shift && k === 'arrowleft') return 'back';
  if (alt && !ctrl && !shift && k === 'arrowright') return 'forward';
  if (!alt && k === 'f5') return ctrl || shift ? 'reloadHard' : 'reload';
}

/** Store URLs only. Back/forward still works when changing ports caused us to
 * destroy the previous sandbox and its cookies, cache and navigation entries. */
export class PreviewHistory {
  private entries: string[] = [];
  private index = -1;
  get url() { return this.entries[this.index] ?? ''; }
  get back() { return this.index > 0; }
  get forward() { return this.index + 1 < this.entries.length; }
  push(url: string) {
    if (url === this.url) return;
    this.entries.splice(this.index + 1);
    this.entries.push(url);
    if (this.entries.length > 80) this.entries.shift();
    this.index = this.entries.length - 1;
  }
  move(step: -1 | 1) {
    if (!(step < 0 ? this.back : this.forward)) return;
    this.index += step;
    return this.url;
  }
}

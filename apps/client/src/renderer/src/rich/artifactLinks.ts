import type MarkdownIt from 'markdown-it';

export interface FileReference { path: string; original: string; label: string }
type Match = FileReference & { end: number; remove: number };
const MAX = 4096;
const forbidden = /[\\:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u;

/** 只解一层 URL 转义。网关还会检查项目归属、实际路径、敏感路径、链接和文件句柄。 */
export function referencePath(value: string, absolute = false) {
  let path: string;
  if (absolute) path = value;
  else if (value.startsWith('sandbox:/')) path = value.slice(8);
  else if (value.startsWith('sr-file:')) path = value.slice(8);
  else if (value.startsWith('./')) path = value;
  else return;
  // citation 中是文件系统路径，百分号本身有含义。
  if (!absolute) {
    try { path = decodeURIComponent(path); } catch { return; }
    if (path.startsWith('./')) path = path.slice(2);
  }
  if (!path || path.length > 2048 || path.startsWith('//') || forbidden.test(path) ||
      (absolute && !path.startsWith('/')) || (value.startsWith('sr-file:') && path.startsWith('/'))) return;
  const parts = path.replace(/^\//, '').split('/');
  if (parts.some(s => !s || s.trim() !== s || s === '.' || s === '..' || s.endsWith('.'))) return;
  return path;
}

function matchReference(src: string, pos: number, pending: string, partial: boolean): Match | undefined {
  const sample = src.slice(pos, pos + MAX);
  let original: string, path: string | undefined, label = '', remove = 0;
  if (sample.startsWith('[')) {
    if (src[pos - 1] === '!') return;
    const first = /^\[([^\]\n]{0,300})\]\((?=<?\s*(?:sandbox:|sr-file:|\.\/))/.exec(sample);
    if (!first) return;
    let level = 1, i = first[0].length;
    for (; i < sample.length; i++) {
      if (sample[i] === '\n') return;
      if (sample[i] === '\\') { i++; continue; }
      if (sample[i] === '(') level++;
      if (sample[i] === ')' && --level === 0) break;
    }
    if (level) return;
    const url = sample.slice(first[0].length, i).trim().replace(/\s+"[^"]*"$/, '').replace(/^<(.+)>$/, '$1').replace(/\\([()])/g, '$1');
    original = sample.slice(0, i + 1);
    label = first[1]!;
    path = referencePath(url);
  } else if (sample.startsWith(':codex-file-citation{')) {
    const citation = /^:codex-file-citation\{((?:\s*(?:path|purpose)="[^"\n]*"){1,2})\s*\}/.exec(sample);
    if (!citation) return;
    const attrs = [...citation[1]!.matchAll(/(path|purpose)="([^"]*)"/g)];
    if (attrs.filter(a => a[1] === 'path').length !== 1) return;
    const raw = attrs.find(a => a[1] === 'path')![2]!;
    original = citation[0];
    path = referencePath(raw, raw.startsWith('/'));
  } else {
    // markdown-it 的 text 规则可能已将 "sandbox" 读入 pending，冒号处再合并。
    const word = sample.startsWith(':') ? /(?:^|[^\w/:.-])(sandbox|sr-file)$/.exec(pending)?.[1] : undefined;
    if (word) remove = word.length;
    const start = pos - remove;
    if (start && (/[\w/:\[.-]/.test(src[start - 1]!) || src.slice(Math.max(0, start - 2), start) === '](')) return;
    const rest = (word ?? '') + sample;
    const scheme = /^(?:sandbox:\/(?!\/)|sr-file:(?!\/))/.exec(rest);
    if (!scheme) return;
    let raw = rest.split(/[\r\n`<>"|，。；！、【】\]\}]/u, 1)[0]!;
    // 优先读到完整扩展名，支持路径带空格。后方普通说明和结束标点保留原样。
    const file = /^.*?\.(?:[a-zA-Z][a-zA-Z0-9]{0,15}|7z|3mf|3gp)(?=$|[\s,;:!?)）*\]]|\.(?=$|\s))/u.exec(raw);
    raw = (file?.[0] ?? raw.split(/\s/, 1)[0]!).replace(/[.,;!?)）*]+$/g, '');
    if (raw.length <= scheme[0].length || raw.length >= MAX || partial && start + raw.length === src.length && !file) return;
    original = raw;
    path = referencePath(raw);
  }
  if (!path) return;
  return { path, label: label || path.split('/').at(-1)!, original, end: pos - remove + original.length, remove };
}

/** 不生成 href，模型文本不能触发系统浏览器、请求元数据或选择本机路径。 */
export function artifactLinks(md: MarkdownIt) {
  md.inline.ruler.before('text', 'sr_artifact', (state, silent) => {
    if (('linkLevel' in state && state.linkLevel) || !'[:s'.includes(state.src[state.pos] ?? '')) return false;
    const ref = matchReference(state.src, state.pos, state.pending, state.env?.partial === true);
    if (!ref || ref.end > state.posMax) return false;
    if (!silent) {
      if (ref.remove) state.pending = state.pending.slice(0, -ref.remove);
      state.push('sr_artifact', 'button', 0).meta = ref;
    }
    state.pos = ref.end;
    return true;
  });
  md.renderer.rules.sr_artifact = (tokens, i) => {
    const { path, original, label } = tokens[i]!.meta as FileReference;
    const esc = md.utils.escapeHtml;
    return '<button type="button" class="sr-artifact" data-file="' + esc(path) + '" data-original="' + esc(original) +
      '" title="' + esc(path) + '" aria-label="查看文件 · ' + esc(label) + '"><span>' + esc(label) + '</span></button>';
  };
}

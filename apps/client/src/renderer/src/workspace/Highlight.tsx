import hljs from 'highlight.js';
import type { ReactNode } from 'react';

const aliases: Record<string, string> = {
  tsx: 'typescript', ts: 'typescript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  yml: 'yaml', vue: 'xml', html: 'xml', sh: 'bash', zsh: 'bash', ps1: 'powershell', jsonl: 'json',
};

/** Highlight one bounded viewport at a time to retain multi-line comments.
 * Only emit React text and styled spans. Never mount the file as raw HTML. */
export function highlightLines(path: string, lines: string[]): ReactNode[] {
  if (!lines.length || lines.length > 2400) return lines;
  const extension = path.split('/').at(-1)?.split('.').at(-1)?.toLowerCase() ?? '';
  const language = Object.hasOwn(aliases, extension) ? aliases[extension]! : extension;
  if (!language || !hljs.getLanguage(language)) return lines;
  const text = lines.join('\n');
  if (text.length > 96_000 || lines.some((line) => line.length > 4000)) return lines;
  try {
    const highlighted = hljs.highlight(text, { language, ignoreIllegals: true }).value;
    const root = new DOMParser().parseFromString('<pre><code>' + highlighted + '</code></pre>', 'text/html').querySelector('code');
    if (!root || root.textContent !== text) return lines;
    const result: ReactNode[][] = [[]];
    const walk = (node: Node, style: string) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const pieces = (node.textContent ?? '').split('\n');
        pieces.forEach((piece, index) => {
          if (index > 0) result.push([]);
          if (!piece) return;
          const row = result[result.length - 1]!;
          row.push(style ? <span key={row.length} className={style}>{piece}</span> : piece);
        });
      } else if (node instanceof Element) {
        const next = node.className.split(' ').find((name) => /^hljs-[\w-]+$/.test(name)) ?? style;
        for (const child of Array.from(node.childNodes)) walk(child, next);
      }
    };
    walk(root, '');
    return result.length === lines.length ? result : lines;
  } catch {
    return lines;
  }
}

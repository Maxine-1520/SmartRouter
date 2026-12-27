/** Large transcripts can be replayed in a single websocket frame after a
 * reconnect. Freeze complete Markdown blocks in groups so committing one new
 * paragraph cannot replace earlier DOM nodes or the user's text selection.
 * Offsets are derived from the text alone, never from transport chunk sizes.
 */
export function streamParts(text: string, target = 2_048): { blocks: string[]; tail: string } {
  const blocks: string[] = [];
  if (text.length < target || /^\s*<think>/i.test(text)) return { blocks, tail:text };
  let start = 0;
  let from = 0;
  let fence = '';
  let math = '';
  while (from < text.length) {
    const to = text.indexOf('\n', from);
    if (to < 0) break;
    const line = text.slice(from, to);
    from = to + 1;

    if (fence) {
      const trimmed = line.trim();
      if (trimmed.startsWith(fence) && /^(?:`+|~+)$/.test(trimmed)) fence = '';
      continue;
    }
    if (math) {
      if (line.includes(math)) math = '';
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) { fence = marker; continue; }
    const equation = line.trimStart();
    if (equation.startsWith('$$') && !equation.slice(2).includes('$$')) { math = '$$'; continue; }
    if (equation.startsWith('\\[') && !equation.includes('\\]')) { math = '\\]'; continue; }
    // Wait for a complete blank line *and* a following paragraph. Don't
    // separate a list, quotation, indented continuation or link definition.
    if (from - start < target || line.trim() || from === text.length) continue;
    if (/^(?:[\s>]|(?:[-*+]|\d+[.)])\s|\[[^\]]+\]:)/.test(text.slice(from, from + 200))) continue;
    blocks.push(text.slice(start, from));
    start = from;
  }
  return { blocks, tail:text.slice(start) };
}

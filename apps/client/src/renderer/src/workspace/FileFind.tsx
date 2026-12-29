import { CaseSensitive, ChevronDown, ChevronUp, WholeWord, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Tool } from './parts';

interface Hit { row: number; offset: number; length: number }
const cap = 10_000;
const word = /[\p{L}\p{N}\p{M}_]/u;

// Always literal. Scan the source, including lines outside the rendered slice.
// Only build DOM ranges for the visible slice and bound very common queries.
function matches(lines: string[], text: string, exact: boolean, whole: boolean) {
  const found: Hit[] = [];
  if (!text) return found;
  const needle = exact ? text : text.toLowerCase();
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]!;
    const lower = exact ? line : line.toLowerCase();
    // Lowercasing can expand Unicode characters. Map folded offsets to
    // original UTF-16 offsets in one forward pass, only when needed.
    let original = 0;
    let folded = 0;
    const offsetAt = (index: number) => {
      if (line.length === lower.length) return index;
      while (folded < index && original < line.length) folded += line.charAt(original++).toLowerCase().length;
      return original;
    };
    for (let offset = lower.indexOf(needle); offset >= 0; offset = lower.indexOf(needle, offset + needle.length)) {
      const start = offsetAt(offset);
      const end = offsetAt(offset + needle.length);
      if (line.length !== lower.length && line.slice(start, end).toLowerCase() !== needle) continue;
      if (whole && (word.test(line.charAt(start - 1)) || word.test(line.charAt(end)))) continue;
      found.push({ row, offset: start, length: end - start });
      if (found.length === cap) return found;
    }
  }
  return found;
}

// A hit may span multiple syntax-colored tokens. Never rewrite the code DOM.
function rangeAt(element: Element, start: number, length: number) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let node: Node | null;
  let pos = 0;
  while ((node = walker.nextNode())) {
    const next = pos + (node.nodeValue?.length ?? 0);
    if (start >= pos && start < next) range.setStart(node, start - pos);
    if (start + length <= next) {
      range.setEnd(node, start + length - pos);
      return range;
    }
    pos = next;
  }
}

export function FileFind({ source, lines, start, end, initial, jump, close }: {
  source: RefObject<HTMLDivElement | null>; lines: string[]; start: number; end: number;
  initial: string; jump(line: number): void; close(): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [term, setTerm] = useState(initial);
  const [exact, setExact] = useState(false);
  const [whole, setWhole] = useState(false);
  const [index, setIndex] = useState(0);
  const hits = useMemo(() => matches(lines, term, exact, whole), [lines, term, exact, whole]);
  const current = hits.length ? index % hits.length : 0;
  const advance = (step: number) => {
    if (hits.length) setIndex((current + step + hits.length) % hits.length);
    input.current?.focus();
  };
  useEffect(() => { input.current?.select(); }, []);
  const jumpTo = useRef(jump);
  jumpTo.current = jump;
  useEffect(() => {
    const pane = source.current;
    const active = hits[current];
    if (!pane || !active) return;
    if (active.row < start || active.row >= end) {
      jumpTo.current(active.row + 1);
      return;
    }
    const rows = pane.querySelectorAll('.ws-code-text');
    const ranges: Range[] = [];
    let selected: Range | undefined;
    for (const entry of hits) {
      if (entry.row < start || entry.row >= end || (ranges.length >= 1000 && entry !== active)) continue;
      const row = rows[entry.row - start];
      if (!row) continue;
      const range = rangeAt(row, entry.offset, entry.length);
      if (entry === active) selected = range;
      else if (range) ranges.push(range);
    }
    if (!selected) return;
    CSS.highlights.set('ws-match', new Highlight(...ranges));
    CSS.highlights.set('ws-current', new Highlight(selected));
    const view = pane.getBoundingClientRect();
    const hit = selected.getBoundingClientRect();
    if (hit.top < view.top || hit.bottom > view.bottom) pane.scrollTop += hit.top - view.top - pane.clientHeight / 2;
    if (hit.left < view.left || hit.right > view.right) pane.scrollLeft += hit.left - view.left - pane.clientWidth / 3;
    return () => { CSS.highlights.delete('ws-match'); CSS.highlights.delete('ws-current'); };
  }, [source, hits, current, start, end]);

  return <div className="ws-find" role="search" aria-label="文件查找" onKeyDown={(event) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'F3' || (event.key === 'Enter' && event.target === input.current)) {
      event.preventDefault(); advance(event.shiftKey ? -1 : 1);
    }
  }}>
    <input id="ws-file-find-input" ref={input} autoFocus aria-label="在文件中查找" placeholder="在文件中查找" value={term}
      maxLength={512} onChange={(e) => { setTerm(e.target.value); setIndex(0); }}/>
    <Tool tip="区分大小写" active={exact} onClick={() => { setExact(!exact); setIndex(0); input.current?.focus(); }}><CaseSensitive size={16}/></Tool>
    <Tool tip="全字匹配" active={whole} onClick={() => { setWhole(!whole); setIndex(0); input.current?.focus(); }}><WholeWord size={15}/></Tool>
    <span aria-live="polite">{hits.length ? (current + 1) + '/' + hits.length + (hits.length === cap ? '+' : '') : term ? '无结果' : ''}</span>
    <Tool tip="上一个匹配" shortcut="Shift+Enter" disabled={!hits.length} onClick={() => advance(-1)}><ChevronUp size={15}/></Tool>
    <Tool tip="下一个匹配" shortcut="Enter" disabled={!hits.length} onClick={() => advance(1)}><ChevronDown size={15}/></Tool>
    <Tool tip="关闭文件查找" shortcut="Esc" onClick={close}><X size={14}/></Tool>
  </div>;
}

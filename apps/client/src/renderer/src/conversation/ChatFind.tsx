import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { handlesChatKey } from './shortcuts';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Native CSS highlights avoid writing <mark> nodes inside Markdown, KaTeX or highlighted code. */
function matches(root: HTMLElement, term: string) {
  const ranges: Range[] = [];
  const needle = term.toLowerCase();
  if (!needle) return ranges;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode()) && ranges.length < 2000) {
    if (node.parentElement?.closest('button, .cx-actions, .katex-mathml, [aria-hidden=true]')) continue;
    const text = (node.nodeValue ?? '').toLowerCase();
    for (let offset = text.indexOf(needle); offset >= 0 && ranges.length < 2000; offset = text.indexOf(needle, offset + needle.length)) {
      if (offset + needle.length > (node.nodeValue?.length ?? 0)) continue;
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + needle.length);
      ranges.push(range);
    }
  }
  return ranges;
}

export function ChatFind({ root, close, revision, hold, reload, side }: {
  side?: boolean;
  root: RefObject<HTMLDivElement | null>;
  close(): void;
  revision: unknown;
  hold(): void;
  reload?: () => void;
}) {
  const highlight = side ? 'cx-side-found' : 'cx-found';
  const selection = side ? 'cx-side-selected' : 'cx-selected';
  const [term, setTerm] = useState('');
  const [ranges, setRanges] = useState<Range[]>([]);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const indexNow = ranges.length ? index % ranges.length : 0;
  const advance = (step: number) => setIndex((n) => ranges.length ? (n + step + ranges.length) % ranges.length : 0);
  const active = ranges[indexNow];
  const lastHit = useRef<{ node: Node; offset: number } | null>(null);

  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  useEffect(() => {
    if (!root.current) return;
    const found = matches(root.current, term);
    setRanges(found);
    if (typeof Highlight !== 'function' || !CSS.highlights) return;
    CSS.highlights.set(highlight, new Highlight(...found));
    return () => { CSS.highlights.delete(highlight); };
  }, [root, term, revision, highlight]);
  useLayoutEffect(() => {
    if (!active?.startContainer.isConnected) { lastHit.current = null; return; }
    const changed = lastHit.current?.node !== active.startContainer || lastHit.current.offset !== active.startOffset;
    lastHit.current = { node: active.startContainer, offset: active.startOffset };
    const el = active.startContainer.parentElement;
    if (!el) return;
    if (changed) hold();
    let parent = el.closest('details');
    while (parent) {
      parent.open = true;
      parent = parent.parentElement?.closest('details') ?? null;
    }
    if (typeof Highlight === 'function' && CSS.highlights) CSS.highlights.set(selection, new Highlight(active));
    else el.classList.add('cx-found');
    const pane = root.current?.parentElement;
    if (pane && changed) {
      const rect = active.getBoundingClientRect();
      pane.scrollTop += rect.top - pane.getBoundingClientRect().top - pane.clientHeight / 2;
    }
    return () => {
      CSS.highlights?.delete(selection);
      el.classList.remove('cx-found');
    };
  }, [root, active, hold, selection]);

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.altKey || !handlesChatKey(event, input.current)) return;
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault(); input.current?.focus(); input.current?.select(); return;
      }
      if (event.defaultPrevented) return;
      if (event.key === 'F3' || (event.ctrlKey && event.key.toLowerCase() === 'g') ||
          (event.target === input.current && event.key === 'Enter')) {
        event.preventDefault(); advance(event.shiftKey ? -1 : 1); return;
      }
      if (event.key === 'Escape') {
        event.preventDefault(); close();
      }
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });

  return (
    <div className="cx-find" role="search">
      <Search size={15} />
      <input ref={input} aria-label="在对话中查找" placeholder="在对话中查找" value={term} onChange={(event) => {
        setTerm(event.currentTarget.value);
        setIndex(0);
      }} />
      <span>{ranges.length ? `${indexNow + 1}/${ranges.length}${ranges.length >= 2000 ? '+' : ''}` : term ? '无结果' : ''}</span>
      {reload && <button type="button" title="加载更早的消息" onClick={reload}>更多</button>}
      <button type="button" disabled={!ranges.length} onClick={() => advance(-1)} aria-label="上一处"><ChevronUp size={15} /></button>
      <button type="button" disabled={!ranges.length} onClick={() => advance(1)} aria-label="下一处"><ChevronDown size={15} /></button>
      <button type="button" onClick={close} aria-label="关闭查找"><X size={15} /></button>
    </div>
  );
}

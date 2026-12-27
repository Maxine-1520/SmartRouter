import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MenuName } from './useSuggestions';

interface Menu {
  name: MenuName;
  anchor: HTMLElement;
  closing?: boolean;
}

export function useComposerMenu() {
  const [menu, setMenu] = useState<Menu>();
  const close = useCallback(() => {
    const instant = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setMenu((current) => !current || instant ? undefined : current.closing ? current : { ...current, closing: true });
  }, []);
  useEffect(() => {
    if (!menu?.closing) return;
    // Keep the inert surface around for its short exit. Rapid reopens supersede it.
    const id = window.setTimeout(() => setMenu((now) => now === menu ? undefined : now), 160);
    return () => window.clearTimeout(id);
  }, [menu]);

  return {
    menu, close,
    open: (name: MenuName, anchor: HTMLElement) => setMenu((current) =>
      current?.name === name && !current.closing ? { ...current, closing: true } : { name, anchor }),
  };
}

interface Options {
  anchor: HTMLElement;
  align?: 'start' | 'end';
  closing?: boolean;
  typing?: boolean;
  close(): void;
  key?(event: KeyboardEvent): void;
}

/** A portal can overlap the terminal without being clipped by a narrow conversation.
 * Follow the trigger while the terminal or the conversation split is resized. */
export function usePopover({ anchor, align = 'start', closing, typing, close, key }: Options) {
  const panel = useRef<HTMLDivElement>(null);
  const restore = useRef<HTMLElement>(anchor);
  const handlers = useRef({ close, key });
  handlers.current = { close, key };

  useLayoutEffect(() => {
    const el = panel.current;
    if (!el || closing) return;
    const parent = anchor.closest('.cx-chat');
    const previous = document.activeElement;
    // StrictMode immediately remounts layout effects while the slider still has focus.
    if (!el.contains(previous)) restore.current = previous instanceof HTMLTextAreaElement && parent?.contains(previous) ? previous : anchor;
    const position = () => {
      if (!anchor.isConnected || !anchor.getClientRects().length) return handlers.current.close();
      const box = anchor.getBoundingClientRect();
      const pane = parent?.getBoundingClientRect();
      const gap = 8;
      const above = box.top - 42 - gap;
      const below = window.innerHeight - box.bottom - gap - 8;
      const up = above >= Math.min(352, el.scrollHeight + 2) || above >= below;
      const w = el.offsetWidth;
      const fits = pane && pane.width >= w + 16;
      const left = fits ? Math.max(8, pane.left + 8) : 8;
      const right = fits ? Math.min(window.innerWidth - 8, pane.right - 8) : window.innerWidth - 8;
      const x = Math.max(left, Math.min(align === 'end' ? box.right - w : box.left, right - w));
      el.style.setProperty('--cx-pivot', `${Math.max(0, Math.min(w, box.left + box.width / 2 - x))}px`);
      el.dataset.side = up ? 'top' : 'bottom';
      el.style.maxHeight = `${Math.max(56, Math.min(352, up ? above : below))}px`;
      el.style.left = `${x}px`;
      el.style.top = `${Math.max(42, up ? box.top - el.offsetHeight - gap : box.bottom + gap)}px`;
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(anchor)) position();
    };
    const outside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || el.contains(target) || anchor.contains(target)) return;
      handlers.current.close();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handlers.current.close();
        restore.current.focus({ preventScroll: true });
      } else handlers.current.key?.(event);
    };
    position();
    if (!typing) (el.querySelector<HTMLElement>('[data-autofocus]') ?? el).focus({ preventScroll: true });
    const resize = new ResizeObserver(position);
    resize.observe(anchor);
    resize.observe(el);
    if (parent) resize.observe(parent);
    const entry = anchor.closest('.cx-entry');
    if (entry) resize.observe(entry);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', scroll, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', keyboard, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', scroll, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', keyboard, true);
    };
  }, [anchor, align, typing, closing]);

  return panel;
}

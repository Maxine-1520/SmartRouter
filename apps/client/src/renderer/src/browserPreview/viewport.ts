import { useLayoutEffect, type RefObject } from 'react';
import type { PreviewBounds } from '@shared/browserPreview';

const overlays = [
  '[role="dialog"]', '[role="listbox"]', '[role="menu"]', '[popover]:popover-open',
  '.ant-modal-mask', '.ant-drawer-mask', '.ant-dropdown', '.ant-popover', '.ant-tooltip',
  '.ant-select-dropdown', '.ant-picker-dropdown', '.ant-image-preview-wrap', '.ant-message-notice',
  '.ant-notification-notice', '.cx-choice-popup', '.st-ask-side', '.ws-menu', '.ws-context-menu',
].join(',');

function covered(node: HTMLElement, box: DOMRect) {
  if (document.hidden || !node.getClientRects().length || !box.width || !box.height) return true;
  for (const layer of document.querySelectorAll<HTMLElement>(overlays)) {
    if (node.contains(layer) || layer.contains(node) || !layer.getClientRects().length) continue;
    const rect = layer.getBoundingClientRect();
    if (rect.left >= box.right || rect.right <= box.left || rect.top >= box.bottom || rect.bottom <= box.top) continue;
    const css = getComputedStyle(layer);
    if (css.visibility !== 'hidden' && css.opacity !== '0') return true;
  }
  // Catch custom overlays that have no UI-library class or ARIA role.
  const points = [
    [box.x + 4, box.y + 4], [box.right - 4, box.y + 4], [box.x + 4, box.bottom - 4],
    [box.right - 4, box.bottom - 4], [box.x + box.width / 2, box.y + box.height / 2],
  ] as const;
  return points.some(([x, y]) => !node.contains(document.elementFromPoint(x, y)));
}

/** Native views composite above renderer DOM. Hide them before overlays and
 * splitter drags, and relay only changed rectangles to the main process. */
export function usePreviewViewport(id: string, active: boolean, ref: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const api = window.localPreview;
    const node = ref.current;
    if (!api || !node || !active) return;
    let previous = '';
    let frame = 0;
    let dragging = false;
    const sync = () => {
      frame = 0;
      const rect = node.getBoundingClientRect();
      const obscured = dragging || covered(node, rect);
      const bounds: PreviewBounds | null = obscured ? null : {
        x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      };
      const key = JSON.stringify(bounds);
      if (previous === key) return;
      previous = key;
      node.dataset.obscured = String(obscured);
      api.place(id, bounds);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    const down = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('[role=separator],.ws-resizer')) dragging = true;
      schedule();
    };
    const up = () => { dragging = false; schedule(); };
    const changes = new MutationObserver(schedule);
    const sizes = new ResizeObserver(schedule);
    changes.observe(document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['open', 'class', 'style', 'aria-hidden', 'hidden', 'aria-expanded', 'data-full'],
    });
    sizes.observe(node);
    if (node.parentElement) sizes.observe(node.parentElement);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    window.addEventListener('blur', up);
    document.addEventListener('visibilitychange', schedule);
    document.addEventListener('transitionend', schedule, true);
    document.addEventListener('animationend', schedule, true);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      changes.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('blur', up);
      document.removeEventListener('visibilitychange', schedule);
      document.removeEventListener('transitionend', schedule, true);
      document.removeEventListener('animationend', schedule, true);
      api.place(id, null);
    };
  }, [id, active, ref]);
}

// The main and side chats can be mounted at the same time. Keep window-scoped
// accelerators with the chat the user last focused or clicked, including the
// transcript whitespace where the browser usually moves focus back to body.
export function markChat(element: HTMLElement) {
  if (element.dataset.cxActive) return;
  document.querySelectorAll<HTMLElement>('.cx-chat[data-cx-active]').forEach((other) => other.removeAttribute('data-cx-active'));
  element.dataset.cxActive = 'true';
}

export function handlesChatKey(event: KeyboardEvent, child: HTMLElement | null) {
  if (event.isComposing || event.keyCode === 229 || event.metaKey || !child?.getClientRects().length) return false;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (target?.closest('.xterm,[role=dialog]:not(.cx-popover),[contenteditable=true]') || document.querySelector('[role=dialog]:not(.cx-popover)')) return false;
  const panel = child.closest('.cx-chat');
  const focused = target?.closest('.cx-chat') ??
    (target?.closest('.cx-popover') ? document.querySelector('.cx-chat[data-cx-active]') : null);
  if (!panel || !focused && target?.closest('textarea,input,[role=textbox]')) return false;
  if (focused) return focused === panel;
  const active = document.querySelector('.cx-chat[data-cx-active]');
  if (active?.isConnected && active.getClientRects().length) return active === panel;
  return !panel.matches('[data-cx-side=true]');
}

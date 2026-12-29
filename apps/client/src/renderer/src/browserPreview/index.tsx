import {
  ArrowLeft, ArrowRight, Check, Copy, Crosshair, ExternalLink, Globe2, LockKeyhole, Maximize2, MessageSquarePlus,
  Minimize2, RefreshCw, TriangleAlert, X,
} from 'lucide-react';
import {
  useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode,
} from 'react';
import {
  commentText, previewAddressHint, previewShortcut, previewURL, type PreviewAction, type PreviewSnapshot,
} from '@shared/browserPreview';
import { usePreviewViewport } from './viewport';
import './preview.css';

function Tool({ label, keys, click, children, disabled }: {
  label: string; keys?: string; click(): void; children: ReactNode; disabled?: boolean;
}) {
  return <button type="button" className="bp-tool" disabled={disabled} aria-label={label}
    title={keys ? label + ' (' + keys + ')' : label} onClick={click}>{children}</button>;
}

const blank: PreviewSnapshot = { url: '', title: '', loading: false, back: false, forward: false };

export function BrowserPreview({ onClose, contextId }: { onClose(): void; contextId?: string }) {
  // A new thread, project or account always starts with a fresh guest and notes.
  return <PreviewPanel key={contextId} onClose={onClose} />;
}

function PreviewPanel({ onClose }: { onClose(): void }) {
  const api = window.localPreview;
  const [id] = useState(() => crypto.randomUUID());
  const [state, setState] = useState(blank);
  const [address, setAddress] = useState('');
  const [width, setWidth] = useState<number>();
  const [full, setFull] = useState(false);
  const [problem, setProblem] = useState('');
  const [copied, setCopied] = useState(false);
  const [note, setNote] = useState('');
  const [added, setAdded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const annotation = state.comment;
  const point = annotation?.point;
  const editor = useRef<HTMLTextAreaElement>(null);
  const alive = useRef(false);
  const view = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const last = useRef('');
  const editing = useRef(false);
  const close = useRef(onClose);
  const drag = useRef<{ x: number; width: number } | null>(null);
  close.current = onClose;

  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => { setNote(''); }, [annotation?.id]);
  useEffect(() => {
    if (!point) return;
    const frame = requestAnimationFrame(() => editor.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [point?.token]);
  useEffect(() => {
    if (!added) return;
    const timer = setTimeout(() => setAdded(false), 4300);
    return () => clearTimeout(timer);
  }, [added]);

  const focus = useCallback(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);
  useEffect(() => {
    let copyTimer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(focus);
    const unsubscribe = api?.onEvent((event) => {
      if (event.id !== id) return;
      switch (event.kind) {
        case 'state': {
          setState(event.state);
          if (event.state.loading || event.state.comment) setAdded(false);
          if (event.state.url !== last.current && !editing.current) setAddress(event.state.url);
          last.current = event.state.url;
          break;
        }
        case 'focus': focus(); break;
        case 'close': close.current(); break;
        case 'copied':
          setCopied(true);
          clearTimeout(copyTimer);
          copyTimer = setTimeout(() => setCopied(false), 1800);
          break;
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      unsubscribe?.();
      clearTimeout(copyTimer);
      api?.close(id);
    };
  }, [api, id, focus]);

  const active = Boolean(state.url && !state.error);
  usePreviewViewport(id, active, view);
  const canComment = active && !state.loading && state.url === address;
  const insertNote = async () => {
    if (!api || !point || !canComment || !note.trim() || submitting) return;
    setSubmitting(true);
    try {
      // Only a random location token goes to main. The comment itself stays in
      // the trusted renderer until the user later submits their chat draft.
      const location = await api.takePoint(id, point.token);
      if (!alive.current) return;
      const text = location && commentText(location, note);
      if (!text) {
        setProblem('页面或标注位置已变更，请重新选点。');
        return;
      }
      setFull(false);
      setAdded(true);
      window.dispatchEvent(new CustomEvent('codex:compose', { detail: { side: false, text } }));
    } catch {
      if (alive.current) setProblem('无法添加评论，请重新选择位置。');
    } finally {
      if (alive.current) setSubmitting(false);
    }
  };
  const go = () => {
    const url = previewURL(address);
    if (!url || !api) {
      setProblem(api ? previewAddressHint : '此客户端未提供本地预览。');
      focus();
      return;
    }
    setProblem('');
    editing.current = false;
    setAddress(url.href);
    pane.current?.focus({ preventScroll: true });
    void api.open(id, url.href).catch(() => setProblem('无法启动本地预览，请关闭面板后重试。'));
  };
  const command = (action: PreviewAction) => {
    if (!state.url || !api) return;
    if (action === 'comment' && !canComment && !annotation) return;
    if (action !== 'copy' && action !== 'external' && action !== 'clearNotice') {
      editing.current = false;
      setAddress(state.url);
      setProblem('');
    }
    void api.action(id, action).catch(() => setProblem(
      action === 'external' ? '无法打开系统浏览器。' : '无法执行预览操作，请关闭面板后重试。',
    ));
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.metaKey) return;
    if (event.key === 'Escape' && annotation) {
      event.preventDefault();
      event.stopPropagation();
      command('cancelComment');
      return;
    }
    const action = previewShortcut(event.code === 'Period' ? 'Period' : event.key, event.ctrlKey, event.altKey, event.shiftKey);
    if (!action) {
      if (event.key === 'Escape' && event.target === input.current) {
        event.preventDefault();
        event.stopPropagation();
        setProblem('');
        editing.current = false;
        setAddress(state.url);
        input.current?.blur();
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (action === 'focus') focus();
    else if (action === 'close') onClose();
    else command(action);
  };
  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => {
      if (!api || !canComment || event.defaultPrevented || event.isComposing || event.metaKey || event.repeat) return;
      if (previewShortcut(event.code === 'Period' ? event.code : event.key, event.ctrlKey, event.altKey, event.shiftKey) !== 'comment') return;
      if (document.querySelector('[role=dialog]') || (event.target instanceof Element && event.target.closest('.xterm,[role=menu]'))) return;
      if (!pane.current?.getClientRects().length) return;
      event.preventDefault();
      void api.action(id, 'comment').catch(() => setProblem('无法切换评论模式。'));
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [api, canComment, id]);
  const adjust = (next: number) => {
    const available = pane.current?.parentElement?.clientWidth ?? window.innerWidth;
    setWidth(Math.max(320, Math.min(available - 310, next)));
  };
  const resize = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || event.altKey || event.ctrlKey) return;
    event.preventDefault();
    adjust((pane.current?.offsetWidth ?? 450) + (event.key === 'ArrowLeft' ? 32 : -32));
  };
  const notice = problem || state.notice;
  const error = !api ? '此客户端未提供本地预览。' : state.error;
  return (
    <aside className="bp-pane" tabIndex={-1} aria-label="本地浏览器" ref={pane} data-full={full}
      style={width ? { '--bp-width': width + 'px' } as CSSProperties : undefined} onKeyDown={keys}>
      <div className="bp-divider" role="separator" aria-orientation="vertical" aria-label="调整预览宽度" tabIndex={0}
        onDoubleClick={() => setWidth(undefined)} onKeyDown={resize}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, width: pane.current?.offsetWidth ?? 450 };
        }}
        onPointerMove={(event) => {
          const current = drag.current;
          if (current && event.currentTarget.hasPointerCapture(event.pointerId)) adjust(current.width + current.x - event.clientX);
        }}
        onLostPointerCapture={() => { drag.current = null; }} />
      <header className="bp-head">
        <Globe2 size={16} />
        <span className="bp-title" title={state.title || '本地预览'}>{state.title || '浏览器'}</span>
        <button type="button" className="bp-tool bp-comment-toggle" aria-label="评论模式" title="评论模式 (Ctrl+Shift+.)"
          aria-pressed={!!annotation} disabled={!canComment && !annotation} onClick={() => command('comment')}>
          <MessageSquarePlus />
        </button>
        <Tool label={copied ? '已复制网址' : '复制网址'} keys="Ctrl+Shift+C" disabled={!state.url || address !== state.url} click={() => command('copy')}>
          {copied ? <Check /> : <Copy />}
        </Tool>
        <Tool label="在默认浏览器中打开" disabled={!state.url || state.loading || !!state.error || address !== state.url} click={() => command('external')}><ExternalLink /></Tool>
        <span className="bp-max"><Tool label={full ? '还原分栏' : '展开预览'} click={() => setFull(!full)}>
          {full ? <Minimize2 /> : <Maximize2 />}
        </Tool></span>
        <Tool label="关闭浏览器" keys="Ctrl+W" click={onClose}><X /></Tool>
      </header>
      <div className="bp-nav">
        <Tool label="后退" keys="Alt+←" click={() => command('back')} disabled={!state.back}><ArrowLeft /></Tool>
        <Tool label="前进" keys="Alt+→" click={() => command('forward')} disabled={!state.forward}><ArrowRight /></Tool>
        {state.loading
          ? <Tool label="停止加载" click={() => command('stop')}><X /></Tool>
          : <Tool label="刷新预览" keys="Ctrl+R" click={() => command('reload')} disabled={!state.url}><RefreshCw /></Tool>}
        <form className="bp-location" onSubmit={(event) => { event.preventDefault(); go(); }}>
          {state.url.startsWith('https://') && !error && state.url === address && <LockKeyhole size={13} />}
          <input ref={input} type="text" inputMode="url" value={address} onFocus={(e) => e.currentTarget.select()}
            placeholder="输入本地网址" aria-label="本地网址" title="输入本地网址 (Ctrl+L)" spellCheck={false}
            autoComplete="off" autoCapitalize="none" aria-invalid={!!problem}
            onChange={(e) => {
              if (annotation) command('cancelComment');
              editing.current = true; setAddress(e.currentTarget.value); setProblem('');
            }} />
          <button className="bp-go" aria-label="转到此地址" type="submit" disabled={!api || !address.trim()}><ArrowRight size={15} /></button>
        </form>
        {state.loading && <span className="bp-loading" role="progressbar" aria-label="正在加载预览"/>}
      </div>
      {notice && <div className="bp-notice" role="status">
        <TriangleAlert size={14} /><span>{notice}</span>
        <Tool label="关闭预览提示" click={() => { setProblem(''); if (state.notice) command('clearNotice'); }}><X /></Tool>
      </div>}
      {added && !notice && <div className="bp-added" role="status">
        <Check size={15} /><span>评论已添加到主对话草稿，可继续编辑</span>
        <button type="button" onClick={onClose}>查看草稿</button>
      </div>}
      <div className="bp-viewport" ref={view}>
        {error || !state.url ? (
          <div className="bp-empty">
            {error ? <TriangleAlert size={28} /> : <Globe2 size={30} />}
            <strong>{error ? '无法显示预览' : '预览本地应用'}</strong>
            <p>{error || <>启动开发服务器后，在地址栏输入本机地址，例如 <code>http://localhost:5173</code>。</>}</p>
            {!error && <small>仅加载同源内容。关闭或换站时清除数据。</small>}
            {state.url && error && <button type="button" className="bp-retry" onClick={() => command('reload')}>重新加载</button>}
          </div>
        ) : <span className="bp-hidden-note">预览暂时隐藏</span>}
      </div>
      {annotation && <section className="bp-comment" aria-label="网页评论">
        <div className="bp-comment-head">
          <Crosshair size={15} />
          <span aria-live="polite">{point ? '标注位置 (' + point.x + ', ' + point.y + ') · ' + point.width + ' × ' + point.height : '点击网页中要评论的位置'}</span>
          <Tool label="退出评论" keys="Esc" click={() => command('cancelComment')}><X /></Tool>
        </div>
        <textarea ref={editor} aria-label="评论内容" rows={2} value={note} placeholder="描述希望调整的地方…"
          readOnly={submitting} onChange={(e) => setNote(e.currentTarget.value)} />
        <div className="bp-comment-actions">
          <small title="仅添加本地地址路径、点击位置和你的评论。不会自动发送。">仅加入草稿</small>
          <button type="button" disabled={!point || !note.trim() || submitting || !canComment}
            onClick={() => void insertNote()}>添加到主对话草稿</button>
        </div>
      </section>}
    </aside>
  );
}

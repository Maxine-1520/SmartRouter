import { App } from 'antd';
import { handlesChatKey } from './shortcuts';
import {
  ArrowDown, Check, ChevronRight, CircleAlert, Copy, GitBranch, Info, Layers, LoaderCircle, PenLine, Quote, RotateCw,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatItem } from '@shared/chat';
import { CopyMenu } from '../rich/CopyMenu';
import { MessageContent, StreamingMarkdown } from '../rich/MessageContent';
import { AttachmentThumb } from '../components/AttachmentThumb';
import { PermissionCard } from '../components/PermissionCard';
import { Checklist, PlanRecord, QuestionRecord } from '../components/SpecialTools';
import { useSmoothText } from '../smooth';
import { streamParts } from './streamParts';
import { ActivityGroup } from './Activity';
import { ChatFind } from './ChatFind';
import { durationLabel, readPlan, specializedTool, timelineRows, type ChatProps, type Row } from './thread';
import type { Session } from './useSession';

interface Props {
  view: ChatProps;
  session: Session;
  edit(text: string, anchorId?: string, planMode?: boolean): void;
  searchSignal: number;
}

function TextActions({ text, edit, branch, quote, at, model }: {
  text: string;
  edit?: () => void;
  branch?: () => void;
  quote?: boolean;
  at?: number;
  model?: string;
}) {
  const { message } = App.useApp();
  const [copied, setCopied] = useState(false);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { clearTimeout(timeout.current); }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timeout.current);
      timeout.current = setTimeout(() => setCopied(false), 1_600);
    } catch { message.warning('无法访问剪贴板，请使用右键复制'); }
  };
  const reply = (event: React.MouseEvent<HTMLButtonElement>) => {
    const selection = window.getSelection();
    const message = event.currentTarget.closest('.cx-answer')?.querySelector('.cx-prose');
    const selected = selection?.rangeCount && message?.contains(selection.getRangeAt(0).commonAncestorContainer)
      ? selection.toString().trim() : '';
    const quote = (selected || text).split('\n').map((line) => '> ' + line).join('\n') + '\n\n';
    window.dispatchEvent(new CustomEvent('codex:compose', {
      detail: { side: Boolean(event.currentTarget.closest('[data-cx-side=true]')), text: quote },
    }));
  };
  return (
    <div className="cx-actions">
      <button type="button" title={copied ? '已复制' : '复制'} aria-label="复制消息" onClick={() => void copy()}>
        {copied ? <Check size={15} /> : <Copy size={15} />}
      </button>
      {edit && <button type="button" title="编辑消息" aria-label="编辑消息" onClick={edit}><PenLine size={15} /></button>}
      {quote && <button type="button" title="引用回复" aria-label="引用回复" onMouseDown={(e) => e.preventDefault()} onClick={reply}><Quote size={15} /></button>}
      {branch && <button type="button" title="从这里创建分支" aria-label="从这里创建分支" onClick={branch}><GitBranch size={15} /></button>}
      {at && <time title={new Date(at).toLocaleString()}>{new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}
      {model && <small>{model}</small>}
    </div>
  );
}

function Message({ row, edit, branch, last, owner }: {
  owner: string | null;
  row: Extract<Row, { kind: 'message' }>;
  edit?: () => void;
  branch?: () => void;
  last: boolean;
}) {
  const { item, index, duration } = row;
  switch (item.type) {
    case 'user': {
      const { text, plan } = readPlan(item.text, item.planMode);
      return (
        <div className="cx-user" data-cx-user>
          <CopyMenu markdown={text} index={index}>
            <div className="cx-user-text" data-pending={!!item.pending}>
              {item.interject && <div className="cx-tag">{item.pending ? '等待下一步送达' : '补充指令'}</div>}
              {plan && <div className="cx-tag">计划模式</div>}
              {item.attachments?.length ? <div className="cx-attached">{item.attachments.map((file, n) =>
                <AttachmentThumb owner={owner} key={`${n}:${file.path ?? file.name}`} attachment={file} />)}</div> : null}
              <MessageContent copyable content={text} className="cx-prose" />
            </div>
          </CopyMenu>
          {!item.pending && <TextActions text={text} edit={edit} branch={branch} at={item.at} />}
        </div>
      );
    }
    case 'assistant': return (
      <div className="cx-answer" data-last={last}>
        {duration && <div className="cx-divider">已工作 {durationLabel(duration)}</div>}
        <CopyMenu markdown={item.text} index={index}><MessageContent copyable content={item.text} className="cx-prose" /></CopyMenu>
        <TextActions text={item.text} quote at={item.at} model={item.model} />
      </div>
    );
    case 'tool':
      switch (specializedTool(item.name)) {
        case 'questions': return <QuestionRecord input={item.input} result={item.result} />;
        case 'checklist': return <Checklist input={item.input} />;
        case 'plan': return <PlanRecord input={item.input} result={item.result} />;
        default: return <ActivityGroup items={[item]} live={false} />;
      }
    case 'thinking': return <ActivityGroup items={[item]} live={false} />;
    case 'compact': return (
      <div className="cx-divider">
        {item.phase === 'running' ? <LoaderCircle size={14} className="cx-spin" /> : <Layers size={14} />}
        {item.phase === 'running' ? '正在压缩上下文' : item.phase === 'failed' ? '上下文压缩失败 ' + (item.error ?? '') :
          (item.trigger === 'auto' ? '已自动压缩上下文' : '已压缩上下文')}
        {item.preTokens && item.postTokens ? ` · ${item.preTokens.toLocaleString()} → ${item.postTokens.toLocaleString()} tokens` : ''}
      </div>
    );
    case 'summary': return <details className="cx-activity">
      <summary><Layers size={14} />上下文摘要<ChevronRight size={14} className="cx-chevron" /></summary>
      <MessageContent content={item.text} className="cx-thought cx-prose" />
    </details>;
    case 'notice': return <div role="status" className={`cx-notice${item.level === 'error' ? ' cx-activity-error' : ''}`}>
      {item.level === 'error' ? <CircleAlert size={16} /> : <Info size={16} />}<span>{item.text}</span>
    </div>;
  }
}

function Working({ items }: { items: ChatItem[] }) {
  const [since] = useState(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.type === 'user' && !item.interject && item.at) return item.at;
    }
    return Date.now();
  });
  const [elapsed, setElapsed] = useState(() => Date.now() - since);
  useEffect(() => {
    const interval = setInterval(() => setElapsed(Date.now() - since), 1_000);
    return () => clearInterval(interval);
  }, [since]);
  return (
    <div className="cx-working">
      <span>正在工作</span>{elapsed >= 5_000 && <small>· {durationLabel(elapsed)}</small>}
    </div>
  );
}

// Only this leaf updates on animation frames. The transcript and composer do not
// need to render, read scrollHeight, or reset scrollTop for every added character.
function LiveTail({ text }: { text: string }) {
  const smooth = useSmoothText(text);
  return smooth ? <StreamingMarkdown text={smooth} /> : null;
}

function LiveAnswer({ text }: { text: string }) {
  const { blocks, tail } = useMemo(() => streamParts(text), [text]);
  // Replaying many highlighted code blocks at once can block input. Limit
  // first paint to a few groups and keep normal streaming at full speed.
  const [limit, setLimit] = useState(2);
  const backlog = blocks.length > limit;
  const empty = !text;
  useEffect(() => {
    if (empty) { setLimit(2); return; }
    if (!backlog) return;
    const frame = requestAnimationFrame(() => setLimit((n) => n + 2));
    return () => cancelAnimationFrame(frame);
  }, [backlog, limit, empty]);
  if (empty) return null;
  const replay = blocks.length > limit + 1;
  return <div className="cx-stream cx-prose">
    {(replay ? blocks.slice(0, limit) : blocks).map((content, i) => <MessageContent key={i} content={content} />)}
    {!replay && <LiveTail key={`${blocks.length}-${Math.floor(tail.length / 4096)}`} text={tail} />}
  </div>;
}

export function Timeline({ view, session, edit, searchSignal }: Props) {
  const { state, loading, loadError, busy, start, revealLoaded, remaining, more, paging } = session;
  const [finding, setFinding] = useState(false);
  const [down, setDown] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const upward = useRef(0);
  const finger = useRef<number | undefined>(undefined);
  const anchor = useRef<number | null>(null);
  const jumping = useRef(0);
  const hold = useCallback(() => {
    if (jumping.current) cancelAnimationFrame(jumping.current);
    jumping.current = 0;
    upward.current = Date.now();
    pinned.current = false;
  }, []);
  useEffect(() => () => cancelAnimationFrame(jumping.current), []);
  const bottom = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    if (jumping.current) cancelAnimationFrame(jumping.current);
    jumping.current = 0;
    pinned.current = true;
    upward.current = 0;
    el.scrollTop = el.scrollHeight;
    setDown(false);
  }, []);

  const jump = () => {
    const el = scroller.current;
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return bottom();
    hold();
    setDown(false);
    const from = el.scrollTop;
    const begin = performance.now();
    const frame = (time: number) => {
      const t = Math.max(0, (time - begin) / 245);
      if (t >= 1) return bottom();
      el.scrollTop = from + (el.scrollHeight - el.clientHeight - from) * (1 - (1 - t) ** 3);
      jumping.current = requestAnimationFrame(frame);
    };
    jumping.current = requestAnimationFrame(frame);
  };

  const rows = useMemo(() => timelineRows(state.items, start, busy), [state.items, start, busy]);
  const returnFocus = useRef<HTMLElement | null>(null);
  const openFind = useCallback(() => {
    const el = scroller.current;
    if (!el || el.parentElement?.querySelector('.cx-find')) return;
    const previous = document.activeElement;
    returnFocus.current = previous instanceof HTMLTextAreaElement && el.closest('.cx-chat')?.contains(previous) ? previous : el;
    anchor.current = el.scrollHeight - el.scrollTop;
    revealLoaded();
    setFinding(true);
  }, [revealLoaded]);
  const closeFind = () => {
    const el = scroller.current;
    if (el) anchor.current = el.scrollHeight - el.scrollTop;
    setFinding(false);
    returnFocus.current?.focus({ preventScroll: true });
  };
  const load = () => void session.previous(() => {
    const el = scroller.current;
    hold();
    if (el) anchor.current = el.scrollHeight - el.scrollTop;
  });

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (anchor.current != null) {
      el.scrollTop = el.scrollHeight - anchor.current;
      anchor.current = null;
    } else if (pinned.current && !finding) bottom();
  }, [rows, state.permissions, bottom, finding]);
  useEffect(() => {
    if (!body.current || !scroller.current) return;
    const observer = new ResizeObserver(() => {
      const el = scroller.current;
      if (pinned.current && !finding && anchor.current == null) bottom();
      else if (el && !jumping.current) setDown(el.scrollHeight > el.scrollTop + el.clientHeight + 60);
    });
    observer.observe(body.current);
    observer.observe(scroller.current);
    return () => observer.disconnect();
  }, [bottom, finding]);
  useEffect(() => { if (searchSignal) openFind(); }, [searchSignal, openFind]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!scroller.current || e.defaultPrevented || !handlesChatKey(e, scroller.current)) return;
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault(); openFind(); return;
      }
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const messages = Array.from(scroller.current.querySelectorAll<HTMLElement>('[data-cx-user]'));
        const top = scroller.current.getBoundingClientRect().top;
        const chosen = e.key === 'ArrowUp' ? messages.reverse().find((el) => el.getBoundingClientRect().top < top - 1)
          : messages.find((el) => el.getBoundingClientRect().top > top + 1);
        if (chosen) { hold(); chosen.scrollIntoView({ block: 'start' }); }
        else if (e.key === 'ArrowDown') bottom();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [bottom, hold, openFind]);

  const last = rows.at(-1);
  const hasAnswer = !busy && last?.kind === 'message' && last.item.type === 'assistant';
  const owner = view.conn.keyId;
  const editable = !busy && !session.queue.items.length && !!view.capabilities?.edit && !!window.claudefans.chat.editSend;
  const forkable = !busy && !!view.capabilities?.fork && !!view.onSessionAction;
  const actions = useRef({ edit, session: view.onSessionAction });
  actions.current = { edit, session: view.onSessionAction };
  const history = useMemo(() => rows.map((row, index) => {
    const key = row.kind + ':' + row.id;
    if (row.kind === 'activity') return <ActivityGroup key={key} items={row.items} searchable={finding} live={busy && row === last} />;
    const item = row.item;
    const user = item.type === 'user' && item.anchorId ? item : undefined;
    return <Message owner={owner} key={key} row={row} last={hasAnswer && index === rows.length - 1}
      edit={user && editable && !user.attachments?.length ? () => actions.current.edit(user.text, user.anchorId, user.planMode) : undefined}
      branch={user && forkable ? () => actions.current.session?.('fork', user.anchorId) : undefined} />;
  }), [rows, finding, busy, last, owner, hasAnswer, editable, forkable]);
  return (
    <div className="cx-conversation">
      {finding && <ChatFind side={view.side} root={body} revision={rows} hold={hold} close={closeFind} reload={more && !paging ? load : undefined} />}
      <div ref={scroller} className="cx-scroll" tabIndex={0} aria-label="对话记录"
        onScroll={(event) => {
          const el = event.currentTarget;
          if (jumping.current) return;
          const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
          if (distance > 12) pinned.current = false;
          else if (Date.now() - upward.current > 400 || distance < 1) pinned.current = true;
          setDown(distance > 60);
        }}
        onWheel={(event) => {
          if (event.ctrlKey || event.deltaY >= 0 || !event.currentTarget.scrollTop) return;
          const nested = event.target instanceof Element ? event.target.closest('pre, .cx-thought, .cx-result > .cx-prose') : null;
          if (!nested?.scrollTop) hold();
        }}
        onPointerDown={() => { if (jumping.current) hold(); }}
        onClickCapture={(e) => { if (e.target instanceof Element && e.target.closest('summary')) hold(); }}
        onKeyDown={(event) => { if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) hold(); }}
        onTouchStart={(event) => { finger.current = event.touches[0]?.clientY; }}
        onTouchMove={(event) => {
          const y = event.touches[0]?.clientY;
          if (y !== undefined && finger.current !== undefined && y > finger.current + 2) hold();
          finger.current = y;
        }}
      >
        <div className="cx-transcript" ref={body}>
          {loading && !state.items.length && <div role="status" className="cx-loading"><LoaderCircle className="cx-spin" size={18} />正在加载对话</div>}
          {loadError && <div className="cx-notice cx-activity-error"><CircleAlert size={16} />无法读取对话，{loadError}
            <button type="button" className="cx-link" onClick={() => void session.refresh()}><RotateCw size={14} />重试</button></div>}
          {more && <div className="cx-earlier"><button type="button" onClick={load} disabled={paging}>
            {paging ? '加载中…' : `加载更早的消息${remaining ? ' · ' + remaining : ''}`}
          </button></div>}
          {history}
          <LiveAnswer text={state.streaming} />
          {!state.streaming && state.running && state.queuePosition == null && !state.permissions.length && <Working items={state.items} />}
          {state.permissions.map((permission) =>
            <PermissionCard key={permission.requestId} permission={permission} disabled={view.conn.status !== 'connected'} />)}
          {hasAnswer && view.changes}
        </div>
      </div>
      {down && <button type="button" className="cx-jump" aria-label="滚动到底部" title="滚动到底部" onMouseDown={(e) => e.preventDefault()} onClick={jump}><ArrowDown size={18} /></button>}
    </div>
  );
}

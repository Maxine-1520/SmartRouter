import { ArrowUpRight, MessageSquarePlus, SquarePen, X } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { ChatView } from '../components/ChatView';
import { useWorkspace } from '../workspace';
import { useStudio } from './controller';
import { sessionTitle, standaloneDraft, type SideChat } from './model';
import { ToolButton } from './ui';
import './side.css';

/** A second conversation in this project. It never reuses the main thread's ID. */
export function SideConversation({ side }: { side: SideChat }) {
  const s = useStudio();
  const ws = useWorkspace();
  const pane = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(405);
  const [drag, setDrag] = useState<{ x:number; width:number }>();
  const [busy, setBusy] = useState(false);
  const project = side.projectId === standaloneDraft.projectId ? standaloneDraft : s.projects.find(p => p.projectId === side.projectId);
  const session = project?.sessions?.find(v => v.id === side.id);
  const title = session ? sessionTitle(session) : '侧边对话';
  useEffect(() => {
    const token = requestAnimationFrame(() => pane.current?.querySelector('textarea')?.focus({preventScroll:true}));
    return () => cancelAnimationFrame(token);
  }, [side.parent, side.seed?.id]);
  useEffect(() => {
    if (!drag) return;
    const move = (e: PointerEvent) => setWidth(Math.max(305, Math.min(820, drag.width + drag.x - e.clientX)));
    const stop = () => setDrag(undefined);
    window.addEventListener('pointermove',move);
    window.addEventListener('pointerup',stop);
    window.addEventListener('blur',stop);
    return () => {
      window.removeEventListener('pointermove',move);
      window.removeEventListener('pointerup',stop);
      window.removeEventListener('blur',stop);
    };
  }, [drag]);
  if (!project || (side.id && side.id === s.currentId)) return null;
  const openMain = () => {
    if (!side.id) return;
    s.closeSide();
    s.openThread(project.projectId, side.id);
  };
  return <>
    <button aria-label="收起侧边对话" className="st-side-shade" onClick={s.closeSide} tabIndex={-1}/>
    <aside ref={pane} aria-label="侧边对话" className="st-side-chat" style={{ '--st-chat-width': width + 'px' } as CSSProperties}>
      <div role="separator" aria-label="调整侧边对话宽度" className="st-chat-divider" aria-orientation="vertical" onDoubleClick={() => setWidth(405)}
        onPointerDown={e => { e.preventDefault(); setDrag({x:e.clientX,width:pane.current?.offsetWidth ?? width}); }}/>
      <div className="st-side-title">
        <MessageSquarePlus size={15}/><span className="st-cut" title={title}>{title}</span>
        {busy && <span className="st-side-running" aria-label="运行中"/>}
        <div className="st-flex"/>
        {side.id && <><ToolButton tip="新建侧边对话" onClick={() => s.openSide(true)}><SquarePen size={15}/></ToolButton>
          <ToolButton tip="在主窗口中打开" onClick={openMain}><ArrowUpRight size={17}/></ToolButton></>}
        <ToolButton tip="关闭侧边对话" shortcut="Ctrl+Alt+S" onClick={s.closeSide}><X size={16}/></ToolButton>
      </div>
      <ChatView side needTitle={!!session && sessionTitle(session) === '新对话'} onFirstPrompt={s.onFirstPrompt} persistentMode={s.settings.persistentMode} draftId={side.draftId} chooseLocalAccess={s.chooseLocalAccess}
        projectAccess={s.projectAccess} rememberAccess={s.rememberAccess} project={project} sessionId={side.id} conn={s.conn} shortcuts={s.settings.shortcuts}
        followUp={s.settings.followUp} providerReady={s.provider?.ready} onChanged={s.refresh}
        createStandalone={project === standaloneDraft ? s.createStandalone : undefined}
        onCreated={s.sideCreated} onRunningChange={setBusy} onNew={() => s.openSide(true)}
        onSkills={() => s.open('skills')} onMcp={s.capabilities?.mcpStatus && window.claudefans.platform !== 'mobile' ? () => s.setSetting('mcp') : undefined} onSettings={() => s.setSetting('general')} onUsage={() => s.setSetting('usage')}
        onConnect={() => s.online ? s.setSetting('connection') : s.manageKeys()} onSelectProject={s.closeSide}
        onReview={ws.ref ? ws.openReview : undefined} onOpenTerminal={ws.ref ? ws.openTerminal : undefined}
        onSessionAction={(action,anchor) => {
          if (side.id) void s.sessionAction(action,{ project, session:session ?? { id:side.id, provider:'codex' } },anchor);
        }}
        capabilities={s.capabilities} skills={s.skills.filter(v => v.enabled)} seed={side.seed}/>
    </aside>
  </>;
}

/** Only explicit selections in the transcript can be quoted into a side chat. */
export function AskInSideChat() {
  const s = useStudio();
  const [selection,setSelection] = useState<{ x:number; y:number; text:string }>();
  useEffect(() => {
    if (!s.online || !s.currentId || s.sideChat) { setSelection(undefined); return; }
    const inspect = () => {
      const value = window.getSelection();
      const root = document.querySelector('.st-conversations > .cx-chat');
      const text = value?.toString().trim();
      if (!value || value.isCollapsed || value.rangeCount !== 1 || !text || text.length > 12000 ||
        !root?.contains(value.anchorNode) || !root.contains(value.focusNode) ||
        (document.activeElement instanceof HTMLTextAreaElement && document.activeElement.selectionStart !== document.activeElement.selectionEnd)) {
        setSelection(undefined); return;
      }
      const rect = value.getRangeAt(0).getBoundingClientRect();
      setSelection({ x:Math.max(8, Math.min(window.innerWidth-166, rect.left)), y:Math.max(42, rect.top-41), text });
    };
    const clear = () => setSelection(undefined);
    document.addEventListener('selectionchange',inspect);
    window.addEventListener('scroll',clear,true);
    window.addEventListener('resize',clear);
    return () => {
      document.removeEventListener('selectionchange',inspect);
      window.removeEventListener('scroll',clear,true);
      window.removeEventListener('resize',clear);
    };
  },[s.online,s.currentId,s.sideChat]);
  if (!selection) return null;
  return <button className="st-ask-side" style={{left:selection.x,top:selection.y}}
    onMouseDown={e => e.preventDefault()} onClick={() => {
      window.getSelection()?.removeAllRanges();
      s.openSide(true,selection.text.split('\n').map(line => '> '+line).join('\n')+'\n\n');
      setSelection(undefined);
    }}><MessageSquarePlus size={15}/>在侧边对话中提问</button>;
}

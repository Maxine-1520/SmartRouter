import { Dropdown } from 'antd';
import { ArrowUpFromLine, ChevronDown, History, CodeXml, FileDiff, FileSearch, FolderOpen, GitCommitHorizontal, Maximize2, Minimize2, PanelRight, RefreshCw, SquareTerminal, WrapText, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { Editor } from '@shared/workspace';
import { totals } from '@shared/workspaceReview';
import { useWorkspace, useWorkspaceKeys } from './context';
import { Counts, Tool, Wait } from './parts';
import { GitDialog } from './GitDialogs';
import { FilePanel, QuickOpen } from './Files';
import { ReviewPanel } from './Review';
import { HistoryPanel, PublishDialog } from './History';
import './workspace.css';

export { WorkspaceProvider, useWorkspace } from './context';
export { WorkspaceBranch } from './GitDialogs';
const TerminalPanel = lazy(() => import('./Terminal'));
const editorName: Record<Editor, string> = { vscode: 'Visual Studio Code', cursor: 'Cursor', explorer: '文件资源管理器' };

export function WorkspaceTools() {
  const w = useWorkspace();
  if (!w.ref) return null;
  const { repo, info } = w;
  const editors = info?.editors.length ? info.editors : ['explorer'] as Editor[];
  const primary = editors[0]!;
  const dirty = !!repo?.files.length;
  return <div className="ws-tools">
    <div className="ws-open">
      <button type="button" onClick={() => w.launch(primary)} title={'在' + editorName[primary] + '中打开'} aria-label="打开项目">
        {primary === 'explorer' ? <FolderOpen size={15}/> : <CodeXml size={16}/>}<span>打开</span>
      </button>
      <Dropdown trigger={['click']} overlayClassName="st-dropdown" menu={{
        items: [
          ...editors.map((editor) => ({
            key: editor, label: editorName[editor], icon: editor === 'explorer' ? <FolderOpen size={15}/> : <CodeXml size={15}/>,
            onClick: () => w.launch(editor),
          })),
          { type: 'divider' },
          { key: 'quick', icon: <FileSearch size={15}/>, label: '快速打开文件', extra: 'Ctrl+P', onClick: w.openQuickOpen },
        ],
      }}><button type="button" aria-label="打开方式"><ChevronDown size={13}/></button></Dropdown>
    </div>
    {repo && <div className="ws-open ws-commit-button">
      <button type="button" disabled={w.busy || !dirty || !!repo.operation || repo.truncated}
        onClick={() => w.openDialog('commit')} title={repo.operation ? '有未完成的 Git 操作' : '提交暂存的修改'} aria-label="提交更改">
        <GitCommitHorizontal size={16}/><span>提交</span>
      </button>
      <Dropdown trigger={['click']} overlayClassName="st-dropdown" menu={{ items: [
        { key: 'review', label: '审查更改', extra: 'Ctrl+Shift+G', icon: <FileDiff size={15}/>, onClick: w.openReview },
        { key: 'log', label: '提交历史与分支对比', icon: <History size={15}/>, onClick: w.openHistory },
        { key: 'publish', label: '推送或创建拉取请求', icon: <ArrowUpFromLine size={15}/>,
          disabled: !repo.head || !repo.branch || w.busy || !!repo.operation, onClick: () => w.openDialog('publish') },
      ] }}><button type="button" aria-label="更多 Git 操作"><ChevronDown size={13}/></button></Dropdown>
    </div>}
    <span className="ws-sep"/>
    <Tool tip="终端" shortcut="Ctrl+J" active={w.terminal} onClick={w.toggleTerminal}><SquareTerminal size={17}/></Tool>
    <Tool tip="审查更改" shortcut="Ctrl+Shift+G" active={w.panel === 'review'} className="ws-tool-review"
      onClick={w.panel === 'review' ? w.closePanel : w.openReview}>
      <FileDiff size={16}/>{dirty && <Counts value={totals(repo!.files)}/>}
    </Tool>
    <Tool className="ws-panel-switch" tip={w.panel ? '关闭右侧面板' : '打开右侧面板'} shortcut="Ctrl+Alt+B" active={!!w.panel} onClick={w.togglePanel}>
      <PanelRight size={17}/>{!w.panel && w.pendingEdits > 0 && <span className="ws-unsaved ws-unsaved-hidden" title="有未保存的编辑"/>}
    </Tool>
  </div>;
}

export { WorkspaceChanges } from './WorkspaceChanges';

function ReviewSide({ wrap, toggleWrap }: { wrap: boolean; toggleWrap(): void }) {
  const w = useWorkspace();
  return <>
    <div className="ws-panel-head">
      <button type="button" className="ws-tab" aria-pressed={w.panel === 'review'} onClick={w.openReview}>
        更改 {w.repo?.files.length ? <span className="ws-badge">{w.repo.files.length}</span> : null}
      </button>
      {w.repo && <button type="button" className="ws-tab" aria-pressed={w.panel === 'history'} onClick={w.openHistory}>历史</button>}
      <button type="button" className="ws-tab" aria-pressed={w.panel === 'files'} onClick={w.openFiles}>文件{w.pendingEdits > 0 &&
          <span className="ws-unsaved" title={w.pendingEdits + ' 个文件未保存'} aria-label="有未保存的编辑"/>}</button>
      <span className="ws-spacer"/>
      <Tool tip="快速打开" shortcut="Ctrl+P" onClick={w.openQuickOpen}><FileSearch size={16}/></Tool>
      <Tool tip="自动换行" active={wrap} onClick={toggleWrap}><WrapText size={15}/></Tool>
      <Tool tip="刷新" disabled={w.refreshing} onClick={() => void w.refresh()}><RefreshCw size={14} className={w.refreshing ? 'st-spin' : ''}/></Tool>
      <Tool tip={w.full ? '拆分视图' : '展开工作区'} shortcut="Ctrl+Shift+F" onClick={w.toggleFull}>
        {w.full ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}
      </Tool>
      <Tool tip="关闭右侧面板" onClick={w.closePanel}><X size={16}/></Tool>
    </div>
    {w.panel === 'review' ? <ReviewPanel/> : w.panel === 'history' ? <HistoryPanel/> : <FilePanel wrap={wrap}/>}
  </>;
}

function useSize(key: string, initial: number) {
  const [size, setSize] = useState(() => {
    try {
      const v = Number(localStorage.getItem('smartrouter.layout.' + key));
      return Number.isFinite(v) && v > 0 ? v : initial;
    } catch { return initial; }
  });
  useEffect(() => {
    const timer = setTimeout(() => {
      try { localStorage.setItem('smartrouter.layout.' + key, String(size)); } catch { /* In-memory sizes still work. */ }
    }, 150);
    return () => clearTimeout(timer);
  }, [key, size]);
  return [size, setSize] as const;
}

function Divider({ vertical, size, setSize, reset }: { vertical?: boolean; size: number; setSize(value: number): void; reset: number }) {
  const min = vertical ? 306 : 120;
  const adjust = (element: HTMLElement, next: number) => {
    const parent = element.parentElement?.parentElement;
    const max = vertical ? (parent?.clientWidth || 800) - 335 : (parent?.clientHeight || 600) - 175;
    setSize(Math.max(min, Math.min(max, next)));
  };
  return <div role="separator" aria-label={vertical ? '调整侧面板宽度' : '调整终端高度'} aria-orientation={vertical ? 'vertical' : 'horizontal'}
    className={'ws-divider ' + (vertical ? 'vertical' : 'horizontal')} tabIndex={0}
    onDoubleClick={() => setSize(reset)}
    onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={(event) => {
      const element = event.currentTarget;
      if (!element.hasPointerCapture(event.pointerId)) return;
      const box = element.parentElement!.getBoundingClientRect();
      adjust(element, vertical ? box.right - event.clientX : box.bottom - event.clientY);
    }}
    onKeyDown={(event) => {
      if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const pane = event.currentTarget.parentElement;
      const visible = vertical ? pane?.offsetWidth : pane?.offsetHeight;
      adjust(event.currentTarget, (visible || size) + (['ArrowLeft', 'ArrowUp'].includes(event.key) ? 24 : -24));
    }}/>
}

export function WorkspaceLayout({ children }: { children: ReactNode }) {
  const w = useWorkspace();
  useWorkspaceKeys();
  // A file needs room for both the explorer and the editor. Resizing this
  // pair shouldn't force a wide panel on subsequent Git reviews.
  const review = useSize('review-width', 460);
  const files = useSize('files-width', 580);
  const [width, setWidth] = w.panel === 'files' ? files : review;
  const [height, setHeight] = useSize('terminal-height', 248);
  const [maximized, setMaximized] = useState(false);
  const chat = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!w.activatingChat) return;
    // Measure only after restoring a maximized terminal. A hidden row has
    // no useful width and can incorrectly match the narrow layout rules.
    if (maximized) { setMaximized(false); return; }
    if (w.panel && chat.current && side.current &&
        (!chat.current.getClientRects().length || getComputedStyle(side.current).position === 'absolute')) {
      w.closePanel();
    }
    w.chatRevealed();
  }, [maximized, w.activatingChat, w.chatRevealed, w.panel, w.closePanel]);
  const [wrap, setWrap] = useState(() => {
    try { return localStorage.getItem('smartrouter.layout.wrap') !== 'off'; } catch { return true; }
  });
  const toggleWrap = () => {
    setWrap(!wrap);
    try { localStorage.setItem('smartrouter.layout.wrap', wrap ? 'off' : 'on'); } catch { /* Keep the setting for this view. */ }
  };
  useEffect(() => { if (!w.terminal) setMaximized(false); }, [w.terminal]);
  useEffect(() => { if (w.panel) setMaximized(false); }, [w.panel, w.file, w.change, w.full]);
  if (!w.api) return <>{children}</>;
  return <div className="ws-layout" style={{ '--ws-width': width + 'px', '--ws-height': height + 'px' } as CSSProperties}>
    <div className="ws-row" hidden={w.terminal && maximized}>
      <div className="ws-chat" hidden={w.full} ref={chat}>{children}</div>
      {w.panel && <>
        {!w.full && <button type="button" tabIndex={-1} className="ws-veil" aria-label="关闭面板" onClick={w.closePanel}/>}
        <aside ref={side} className={'ws-side' + (w.full ? ' full' : '') + (wrap ? ' wrapped' : '')} aria-label="本机工作区" key={w.scope}>
          {!w.full && <Divider vertical size={width} setSize={setWidth} reset={w.panel === 'files' ? 580 : 460}/>}
          <ReviewSide wrap={wrap} toggleWrap={toggleWrap}/>
        </aside>
      </>}
    </div>
    {w.started && <section aria-label="本机终端" key={w.scope + ':terminal'} hidden={!w.terminal} className={'ws-bottom' + (maximized ? ' full' : '')}>
      {!maximized && <Divider size={height} setSize={setHeight} reset={248}/>}
      <Suspense fallback={<Wait>正在打开终端</Wait>}>
        <TerminalPanel maximized={maximized} toggleMaximized={() => setMaximized((state) => !state)}/>
      </Suspense>
    </section>}
    {w.quick && <QuickOpen key={w.scope + ':search'}/>}
    {w.dialog === 'publish' ? <PublishDialog key={w.scope + ':publish'}/> : w.dialog && <GitDialog key={w.scope + ':' + w.dialog}/>}
  </div>;
}

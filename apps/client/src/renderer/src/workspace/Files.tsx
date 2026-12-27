import { App, Dropdown, Input, Modal } from 'antd';
import { ArrowUpRight, AtSign, CodeXml, Copy, Ellipsis, Eye, FileQuestion, ListOrdered, MessageSquarePlus, PanelLeftClose, PanelLeftOpen, Pencil, RotateCcw, Search, X } from 'lucide-react';
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Preview } from '@shared/workspace';
import { quickMatches } from '@shared/workspaceReview';
import { cleanError } from '../util';
import { useWorkspace, type FileTarget } from './context';
import { highlightLines } from './Highlight';
import { compose, Empty, LineComment, PathIcon, PathName, Tool, Wait } from './parts';
import { DocumentPreview } from './DocumentPreview';
import { FileSplit } from './FileSplit';
import { FileTree } from './FileTree';
import { FileFind } from './FileFind';

declare const __WINDOWS_EDITOR__: boolean;
const InlineEditor = typeof __WINDOWS_EDITOR__ !== 'undefined' && __WINDOWS_EDITOR__ ? lazy(() => import('./InlineEditor')) : null;

function FileTabs() {
  const w = useWorkspace();
  const selected = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tab = selected.current;
    if (!tab) return;
    const reveal = () => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const observer = new ResizeObserver(reveal);
    observer.observe(tab.parentElement!);
    reveal();
    return () => observer.disconnect();
  }, [w.file]);
  return <div className="ws-tabs">
    <Tool tip={w.treeCollapsed ? '展开文件树' : '收起文件树'} shortcut="Ctrl+Shift+E" aria-expanded={!w.treeCollapsed}
      onClick={w.toggleTree}>{w.treeCollapsed ? <PanelLeftOpen size={15}/> : <PanelLeftClose size={15}/>}</Tool>
    <div className="ws-tab-strip" role="tablist" aria-label="已打开的文件"
      onKeyDown={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
        const index = tabs.indexOf(event.target as HTMLButtonElement);
        if (index < 0) return;
        event.preventDefault();
        const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1)
          : tabs[(index + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length];
        next?.focus();
        next?.click();
      }} onWheel={(event) => {
      if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY;
    }}>
      {w.files.map((file) => {
        const active = w.file?.path === file.path;
        const edit = w.drafts.get(w.scope,file.path);
        const dirty = !!(edit?.dirty || edit?.saving);
        return <div className={'ws-file-tab' + (active ? ' selected' : '') + (dirty ? ' unsaved' : '')} key={file.path} ref={active ? selected : undefined}
          onAuxClick={(event) => { if (event.button === 1) w.closeFile(file.path); }}>
          <button type="button" role="tab" aria-selected={active} tabIndex={active ? 0 : -1} onClick={() => w.openFile(file.path)} title={file.path}
            data-dirty={dirty} aria-description={dirty ? '未保存' : undefined}>
            <PathIcon size={13} path={file.path}/><span>{file.path.split('/').at(-1)}</span>
          </button>
          <button type="button" className="ws-file-close" tabIndex={active ? 0 : -1} aria-label={'关闭 ' + file.path} title="关闭标签 (Ctrl+W)"
            onClick={() => w.closeFile(file.path)}><X size={12}/></button>
        </div>;
      })}
    </div>
    {w.canReopen && <Tool tip="重新打开关闭的标签" shortcut="Ctrl+Shift+T" onClick={w.reopenFile}><RotateCcw size={13}/></Tool>}
  </div>;
}

function SourceFile({ target, locate }: { target: FileTarget; locate(): void }) {
  const w = useWorkspace();
  const { message } = App.useApp();
  const { path, line } = target;
  const [file, setFile] = useState<Preview>();
  const [error, setError] = useState('');
  const [comment, setComment] = useState<number>();
  const { positions } = w.fileView;
  const [limit, setLimit] = useState(() => positions.get(target)?.limit ?? 800);
  const [preview, setPreview] = useState<FileTarget | undefined>(() => positions.get(target)?.preview ? target : undefined);
  const reading = useRef<HTMLDivElement>(null);
  const [jump, setJump] = useState<string>();
  const [find, setFind] = useState<string>();
  const jumpNumber = jump !== undefined && /^\d+$/.test(jump) ? Number(jump) : 0;
  const marked = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => file?.text.split(/\r?\n/) ?? [], [file?.text]);
  const start = line && line <= lines.length ? Math.max(0, line - Math.floor(limit / 2)) : 0;
  const end = start + limit;
  const colored = useMemo(() => highlightLines(path, lines.slice(start, end)), [path, lines, start, end]);
  const validJump = jumpNumber > 0 && jumpNumber <= lines.length;
  const readable = !!file && !file.binary && !file.tooLarge && !error;
  const documentSupported = readable && /\.(md|mdown|markdown|html?)$/i.test(path);
  const showPreview = documentSupported && preview === target;
  useEffect(() => {
    if (!readable) return;
    const show = () => { setFind(undefined); setPreview(undefined); setJump(line ? String(line) : ''); };
    const search = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.altKey || event.shiftKey ||
          !event.ctrlKey || event.key.toLowerCase() !== 'f' || document.querySelector('[role=dialog]')) return;
      const pane = scroll.current?.closest<HTMLElement>('.ws-side');
      const origin = event.target;
      if (!pane?.getClientRects().length || !(origin instanceof Element) ||
          origin.closest('textarea,.xterm,[contenteditable=true]') ||
          (!pane.contains(origin) && !pane.classList.contains('full') && getComputedStyle(pane).position !== 'absolute')) return;
      event.preventDefault();
      event.stopPropagation();
      const input = pane.querySelector<HTMLInputElement>('#ws-file-find-input');
      if (input) { input.focus(); input.select(); return; }
      const selection = window.getSelection();
      const text = selection?.anchorNode && pane.contains(selection.anchorNode) ? selection.toString() : '';
      setPreview(undefined);
      setJump(undefined);
      setFind(text.length <= 512 && !/[\r\n]/.test(text) ? text : '');
    };
    window.addEventListener('workspace:go-to-line', show);
    window.addEventListener('keydown', search, true);
    return () => {
      window.removeEventListener('workspace:go-to-line', show);
      window.removeEventListener('keydown', search, true);
    };
  }, [readable,line]);
  useEffect(() => {
    if (!w.ref || !w.api) return;
    let active = true;
    setError('');
    void w.api.preview(w.ref, path).then((next) => {
      if (!active) return;
      setFile((previous) => previous?.version && previous.version === next.version ? previous : next);
    }, (e) => { if (active) setError(cleanError(e)); });
    return () => { active = false; };
  }, [w.api, w.ref, path, w.revision]);
  useLayoutEffect(() => {
    const pane = scroll.current;
    if (!pane || !readable) return;
    const saved = positions.get(target);
    const point = saved ?? { top: 0, left: 0, limit, preview: showPreview, documentTop: 0 };
    point.preview = showPreview;
    point.limit = limit;
    positions.set(target, point);
    const article = reading.current;
    if (article) article.scrollTop = point.documentTop;
    else if (!saved && line && marked.current) marked.current.scrollIntoView({ block: 'center', inline: 'nearest' });
    else pane.scrollTo(point.left, point.top);
    // Chromium reports scrollTop = 0 after display:none. Remember the last
    // visible offset even while switching between preview and source modes.
    const current = article ?? pane;
    const track = () => {
      if (!current.clientHeight) return;
      if (article) point.documentTop = current.scrollTop;
      else { point.top = current.scrollTop; point.left = current.scrollLeft; }
    };
    current.addEventListener('scroll', track);
    return () => { track(); current.removeEventListener('scroll', track); };
  }, [positions, readable, line, target, showPreview, limit]);

  const sourceLines = useMemo(() => <div className="ws-patch-lines">{colored.map((content, i) => {
    const number = start + i + 1;
    return <Fragment key={number}>
      <div ref={number === line ? marked : undefined} className={'ws-line' + (number === line ? ' targeted' : '')}>
        <span className="ws-line-no">{number}</span>
        <button type="button" className="ws-comment" aria-label={'评论第 ' + number + ' 行'} title="添加行内评论" onClick={() => setComment(number)}><MessageSquarePlus size={13}/></button>
        <span className="ws-code-text">{content}</span>
      </div>
      {number === comment && <LineComment path={path} line={number} onClose={() => setComment(undefined)}/>}
    </Fragment>;
  })}</div>, [colored, start, line, comment, path]);

  const copyPath = () => {
    void navigator.clipboard.writeText(path).then(() => message.success('已复制路径'), () => message.error('无法写入剪贴板'));
  };
  const mention = () => compose(/\s/.test(path) ? '@"' + path + '" ' : '@' + path + ' ');
  const launch = () => w.launch(undefined, path);
  return <>
    <div className="ws-file-bar">
      <button type="button" className="ws-path-full" aria-label="在文件树中定位" title={path + ' · 在文件树中定位'} onClick={locate}>
        <bdi>{path}</bdi>
      </button>
      <span className="ws-spacer"/>
      {documentSupported && <Tool tip={showPreview ? '查看源代码' : '预览文档'} active={showPreview}
        onClick={() => { setFind(undefined); setJump(undefined); setPreview(showPreview ? undefined : target); }}>
        {showPreview ? <CodeXml size={15}/> : <Eye size={15}/>}
      </Tool>}
      {readable && <Tool tip="跳转到行" shortcut="Ctrl+L" onClick={() => { setFind(undefined); setPreview(undefined); setJump(line ? String(line) : ''); }}><ListOrdered size={15}/></Tool>}
      {!error && file?.version && <Tool tip="编辑文件" disabled={w.busy} onClick={() => {
        if (w.ref) w.drafts.start(w.ref,path,file);
      }}><Pencil size={14}/></Tool>}
      <div className="ws-file-actions">
        <Tool tip="复制相对路径" onClick={copyPath}><Copy size={14}/></Tool>
        <Tool tip="引用文件" onClick={mention}><AtSign size={15}/></Tool>
        <Tool tip="在系统中打开" onClick={launch}><ArrowUpRight size={16}/></Tool>
      </div>
      <Dropdown trigger={['click']} overlayClassName="st-dropdown" menu={{ items: [
        { key: 'copy', icon: <Copy size={14}/>, label: '复制相对路径', onClick: copyPath },
        { key: 'mention', icon: <AtSign size={15}/>, label: '引用文件', onClick: mention },
        { key: 'launch', icon: <ArrowUpRight size={16}/>, label: '在系统中打开', onClick: launch },
      ] }}>
        <button type="button" className="ws-tool ws-file-more" aria-label="更多文件操作"><Ellipsis size={15}/></button>
      </Dropdown>
    </div>
    {find !== undefined && readable && <FileFind source={scroll} lines={lines} start={start} end={end} initial={find}
      jump={(value) => w.openFile(path, value)} close={() => { setFind(undefined); scroll.current?.focus({ preventScroll: true }); }}/> }
    {jump !== undefined && <form className="ws-goto" onSubmit={(event) => {
      event.preventDefault();
      if (validJump) { w.openFile(path, jumpNumber); setJump(undefined); scroll.current?.focus(); }
    }}>
      <label htmlFor="ws-go-to-line">跳转到行</label>
      <Input id="ws-go-to-line" autoFocus size="small" placeholder={'1 – ' + lines.length} value={jump} inputMode="numeric"
        onChange={(event) => setJump(event.target.value)} onFocus={(event) => event.target.select()}
        onKeyDown={(event) => { if (event.key === 'Escape') setJump(undefined); }} maxLength={9}/>
      <button type="submit" className="ws-pill strong" disabled={!validJump}>跳转</button>
      <Tool tip="取消跳转" onClick={() => setJump(undefined)}><X size={14}/></Tool>
    </form>}
    {error ? <Empty icon={<FileQuestion size={23}/>} title={error}/>
      : !file ? <Wait>正在读取文件</Wait>
      : file.binary || file.tooLarge ? <Empty icon={<PathIcon path={path} size={24}/>} title={file.binary ? '此文件不是 UTF-8 文本' : '此文件超过 1 MB'}>
          <button className="ws-pill" type="button" onClick={() => w.launch(undefined, path)}>在系统中打开</button>
        </Empty>
      : <>
        {showPreview && <div className="ws-scroll ws-reading" ref={reading} tabIndex={0} aria-label={'文档预览 ' + path}>
          <DocumentPreview path={path} text={file.text}/>
        </div>}
        <div ref={scroll} hidden={showPreview} tabIndex={0} className="ws-scroll-code ws-source" aria-label={'预览 ' + path}>
          {start > 0 && <button type="button" className="ws-more" onClick={() => setLimit((v) => v + 800)}>显示前面的行</button>}
          {sourceLines}
          {end < lines.length && <button type="button" className="ws-more" onClick={() => setLimit((v) => v + 800)}>显示更多 · 剩余 {lines.length - end} 行</button>}
        </div>
      </>}
    {file && !error && <div className="ws-file-status">
      {showPreview && <span title="仅显示文字和排版，脚本、外部资源与链接均已停用">静态预览</span>}
      <span className="ws-bytes">{file.bytes.toLocaleString()} 字节</span><span className="ws-spacer"/>
      {readable && <><span>{lines.length} 行</span><span>UTF-8{file.bom ? ' BOM' : ''}</span><span>{file.eol}</span></>}
      {!file.version && <span title={readable ? '仅支持使用统一换行符的文本' : undefined}>只读</span>}
    </div>}
  </>;
}

export function FilePanel({wrap}:{wrap:boolean}) {
  const w = useWorkspace();
  const [reveal, setReveal] = useState(0);
  const editing = w.file && w.drafts.get(w.scope,w.file.path);
  const locate = () => {
    if (w.treeCollapsed) w.toggleTree();
    setReveal(previous => previous + 1);
  };
  return <FileSplit collapsed={w.treeCollapsed} tree={<FileTree reveal={reveal}/>}>
    {w.file && <>
      <FileTabs/>
      {editing && InlineEditor
        ? <Suspense fallback={<Wait>正在打开编辑器</Wait>}>
            <InlineEditor key={w.file.path} target={w.file} edit={editing} locate={locate} wrap={wrap}/>
          </Suspense>
        : <SourceFile key={w.file.path} target={w.file} locate={locate}/>}
    </>}
  </FileSplit>;
}

export function QuickOpen() {
  const { ref, api, openFile, closeQuickOpen } = useWorkspace();
  const [data, setData] = useState<{ paths: string[]; truncated: boolean }>();
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const [index, setIndex] = useState(0);
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!api || !ref) return;
    let live = true;
    const timer = setTimeout(() => {
      void api.find(ref).then((list) => { if (live) setData(list); }, (e) => { if (live) setError(cleanError(e)); });
    }, 1);
    return () => { clearTimeout(timer); live = false; };
  }, [ref, api]);
  const line = /:(\d+)$/.exec(filter);
  const files = useMemo(() => quickMatches(data?.paths ?? [], filter.replace(/:\d+$/, '')), [data, filter]);
  useEffect(() => active.current?.scrollIntoView({ block: 'nearest' }), [index, files]);
  const choose = (path: string) => openFile(path, line ? Number(line[1]) : undefined);
  return <Modal open className="ws-search" width={552} closable={false} onCancel={closeQuickOpen} footer={null}
    afterOpenChange={(open) => { if (open) document.querySelector<HTMLInputElement>('#ws-search-input')?.focus(); }}>
    <Input id="ws-search-input" variant="borderless" autoFocus aria-label="快速打开文件" value={filter} prefix={<Search size={17}/>}
      placeholder="按文件名搜索，输入 :行号 跳转" suffix={<span className="ws-key">Esc</span>}
      onChange={(event) => { setFilter(event.target.value); setIndex(0); }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || !files.length) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setIndex((old) => (old + files.length + (event.key === 'ArrowDown' ? 1 : -1)) % files.length);
        } else if (event.key === 'Enter' && files[index]) { event.preventDefault(); choose(files[index]!); }
      }}/>
    <div className="ws-results">
      {files.map((path, i) => <button key={path} ref={i === index ? active : undefined} className={i === index ? 'selected' : ''}
        type="button" onClick={() => choose(path)}><PathIcon path={path} size={16}/><PathName path={path}/></button>)}
      {error ? <div className="ws-hint">{error}</div> : !data ? <Wait>正在读取本机项目</Wait> : !files.length ? <div className="ws-hint">没有匹配的文件</div> : null}
    </div>
    {data?.truncated && <div className="ws-hint">部分路径未纳入索引，可以从文件树打开。</div>}
  </Modal>;
}

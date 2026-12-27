import { ChevronRight, ChevronsDownUp, Folder, FolderOpen, RotateCcw } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { FileListing } from '@shared/workspace';
import { cleanError } from '../util';
import { useWorkspace, type FileView } from './context';
import { PathIcon, Tool } from './parts';

type Row =
  | { path: string; depth: number; directory: boolean }
  | { path: string; depth: number; hint: string };

// Only fetch expanded ancestors. A search result several levels down must not
// cause a scan of every folder in the project.
function visibleTree(listings: FileView['listings'], expanded: Set<string>) {
  const rows: Row[] = [];
  let maxDepth = 0;
  const directories = new Set<string>();
  const visit = (path: string, depth: number) => {
    directories.add(path);
    maxDepth = Math.max(maxDepth, depth);
    const data = listings.get(path);
    if (!data || typeof data === 'string' || !data.entries.length) {
      rows.push({ path, depth, hint: typeof data === 'string' ? data : data ? '空文件夹' : '正在读取…' });
      return;
    }
    for (const entry of data.entries) {
      rows.push({ path: entry.path, depth, directory: entry.directory });
      if (entry.directory && expanded.has(entry.path)) visit(entry.path, depth + 1);
    }
    if (data.truncated) rows.push({ path, depth, hint: '仅显示前 2,000 项' });
  };
  visit('', 0);
  return { rows, directories, maxDepth };
}

function useDirectoryRows(view: FileView, expanded: Set<string>) {
  const { api, ref, revision } = useWorkspace();
  const [listings, setListings] = useState(view.listings);
  const requested = useRef(new Map<string, Promise<FileListing>>());
  const { rows, directories, maxDepth } = useMemo(() => visibleTree(listings, expanded), [listings, expanded]);
  useLayoutEffect(() => { view.listings = listings; view.expanded = expanded; }, [view, listings, expanded]);
  useEffect(() => {
    const pending = requested.current;
    return () => pending.clear();
  }, [api, ref, revision]);
  useEffect(() => {
    if (!ref || !api) return;
    const pending = requested.current;
    for (const path of pending.keys()) if (!directories.has(path)) pending.delete(path);
    for (const path of directories) {
      if (pending.has(path)) continue;
      const request = api.list(ref, path);
      pending.set(path, request);
      const loaded = (entry: FileListing | string) => {
        if (pending.get(path) !== request) return;
        setListings((old) => new Map(old).set(path, entry));
      };
      void request.then(loaded, (e) => loaded(cleanError(e)));
    }
    // A collapsed folder keeps its expansion choices, not thousands of rows.
    if (listings.size > directories.size || [...listings.keys()].some((path) => !directories.has(path))) {
      setListings((old) => new Map([...old].filter(([path]) => directories.has(path))));
    }
  }, [api, ref, revision, directories, listings]);
  return { rows, maxDepth };
}

// Distribute the indentation budget over all visible levels. Clamping each
// row separately would align every directory beyond the ninth at one depth.
function indent(depth: number, start = 5) {
  return `min(${start + depth * 12}px, calc(${start}px + (34% - ${start}px) * ${depth} / var(--ws-depth)))`;
}

const TreeRow = memo(function TreeRow({ path, depth, expanded, selected, current }: {
  path: string; depth: number; expanded?: boolean; selected: boolean; current: boolean;
}) {
  const FolderIcon = expanded ? FolderOpen : Folder;
  return <button type="button" className="ws-node" role="treeitem" title={path} aria-level={depth + 1}
    aria-expanded={expanded} aria-selected={selected} tabIndex={current ? 0 : -1}
    style={{ paddingLeft: indent(depth) }}>
    {expanded === undefined ? <PathIcon path={path} size={14}/> :
      <><ChevronRight size={12} className={expanded ? 'ws-rotate' : ''}/><FolderIcon size={14}/></>}
    <span>{path.slice(path.lastIndexOf('/') + 1)}</span>
  </button>;
});

function itemFor(target: EventTarget) {
  return target instanceof Element ? target.closest<HTMLButtonElement>('.ws-node') : null;
}

export function FileTree({ reveal }: { reveal: number }) {
  const w = useWorkspace();
  const { file, fileView: view } = w;
  const [expanded, setExpanded] = useState(view.expanded);
  const [cursor, setCursor] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const pending = useRef<{ path: string; focus: boolean } | null>(null);
  const lastReveal = useRef(0);
  const { rows, maxDepth } = useDirectoryRows(view, expanded);
  const expanding = useRef<HTMLButtonElement | null>(null);
  const toggle = useCallback((item: HTMLButtonElement) => {
    const path = item.title;
    pending.current = null;
    expanding.current = item.getAttribute('aria-expanded') === 'false' ? item : null;
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  const visible = useMemo(() => new Set(rows.filter((row) => !('hint' in row)).map((row) => row.path)), [rows]);
  const tabStop = visible.has(cursor) ? cursor : file && visible.has(file.path) ? file.path : visible.values().next().value;

  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = view.scrollTop;
  }, [view]);
  useLayoutEffect(() => {
    // A folder on the very last row can otherwise open entirely below the
    // viewport. Wait for its listing and leave focus on the folder. Never
    // scroll on background refresh, restoring a panel or changing selection.
    const parent = expanding.current;
    const tree = list.current;
    if (!parent || !tree) return;
    if (document.activeElement !== parent || parent.getAttribute('aria-expanded') !== 'true') {
      expanding.current = null;
      return;
    }
    if (!view.listings.has(parent.title)) return;
    expanding.current = null;
    const first = parent.nextElementSibling;
    if (!first || !tree.clientHeight) return;
    const viewport = tree.getBoundingClientRect();
    const folder = parent.getBoundingClientRect();
    const overflow = first.getBoundingClientRect().bottom - viewport.bottom;
    if (folder.top >= viewport.top && folder.top < viewport.bottom && overflow > 0) {
      tree.scrollTop += Math.min(overflow + 4, folder.top - viewport.top);
    }
  }, [rows, view]);
  useLayoutEffect(() => {
    const focus = reveal !== lastReveal.current;
    lastReveal.current = reveal;
    // Re-selecting the same file after manually collapsing its parents should
    // reveal it too. A plain Git/Files panel switch should not move the tree.
    if (file && (view.revealed !== w.fileOpenId || focus)) {
      pending.current = { path: file.path, focus };
      setCursor(file.path);
      setExpanded((old) => {
        const next = new Set(old);
        for (let index = file.path.indexOf('/'); index >= 0; index = file.path.indexOf('/', index + 1)) {
          next.add(file.path.slice(0, index));
        }
        return next.size === old.size ? old : next;
      });
    }
    view.revealed = w.fileOpenId;
  }, [file, view, reveal, w.fileOpenId]);
  useLayoutEffect(() => {
    const current = pending.current;
    if (!current || w.treeCollapsed || !visible.has(current.path)) return;
    const item = list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (!item || item.title !== current.path) return;
    // Don't move the tree when clicking a visible sibling. For a distant
    // search or chat link leave enough room above the result for its parents.
    const viewport = list.current!.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    const distant = row.bottom < viewport.top || row.top > viewport.bottom;
    item.scrollIntoView({ block: distant ? 'center' : 'nearest', inline: 'nearest' });
    if (current.focus) item.focus({ preventScroll: true });
    pending.current = null;
  }, [file, visible, w.treeCollapsed, reveal, w.fileOpenId]);

  useLayoutEffect(() => {
    const tree = list.current!;
    const focus = () => {
      if (tree.clientHeight) {
        (tree.querySelector<HTMLElement>('.ws-node[tabindex="0"]') ?? tree).focus({ preventScroll: true });
      } else {
        const pane = tree.closest('.ws-file-split');
        const content = pane?.querySelector<HTMLElement>('.ws-edit .cm-content[contenteditable="true"]')
          ?? pane?.querySelector<HTMLElement>('.ws-source:not([hidden]), .ws-reading');
        content?.focus({ preventScroll: true });
      }
    };
    // The first Ctrl+Shift+E can arrive before the asynchronous root listing.
    // Transfer focus once it is ready, unless the user has already moved on.
    if (document.activeElement === tree && tabStop) focus();
    window.addEventListener('workspace:focus-files', focus);
    return () => window.removeEventListener('workspace:focus-files', focus);
  }, [tabStop]);

  const nodes = useMemo(() => rows.map((row) => 'hint' in row
    ? <div key={'hint:' + row.path} role="presentation" className="ws-hint" style={{ paddingLeft: indent(row.depth, 10) }}>{row.hint}</div>
    : <TreeRow key={row.path} path={row.path} depth={row.depth} selected={file?.path === row.path}
      current={tabStop === row.path} expanded={row.directory ? expanded.has(row.path) : undefined}/>), [rows, expanded, file, tabStop]);

  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
    const item = itemFor(event.target);
    if (!item || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.ws-node'));
    const index = items.indexOf(item);
    const opened = item.getAttribute('aria-expanded');
    let next: HTMLButtonElement | undefined;
    if (event.key === 'ArrowLeft') {
      if (opened === 'true') toggle(item);
      else next = items.find((other) => other.title === item.title.substring(0, item.title.lastIndexOf('/')));
    } else if (event.key === 'ArrowRight') {
      if (opened === 'false') toggle(item);
      else if (items[index + 1]?.title.startsWith(item.title + '/')) next = items[index + 1];
    } else if (event.key === 'Home') next = items[0];
    else if (event.key === 'End') next = items.at(-1);
    else next = items[index + (event.key === 'ArrowUp' ? -1 : 1)];
    next?.focus({ preventScroll: true });
    next?.scrollIntoView({ block: 'nearest' });
  };

  return <div className="ws-explorer" hidden={!!file && w.treeCollapsed}>
    <div className="ws-folder-bar">
      <FolderOpen size={14}/>
      <span className="ws-path-full" title={w.ref?.folder}>{w.project?.displayName}</span>
      <span className="ws-spacer"/>
      {!file && <button type="button" className="ws-key" onClick={w.openQuickOpen}>Ctrl+P</button>}
      {!file && w.canReopen && <Tool tip="重新打开关闭的标签" shortcut="Ctrl+Shift+T" onClick={w.reopenFile}><RotateCcw size={13}/></Tool>}
      <Tool tip="全部折叠" disabled={!expanded.size} onClick={() => { pending.current = null; setExpanded(new Set()); }}>
        <ChevronsDownUp size={14}/>
      </Tool>
    </div>
    <div className="ws-scroll ws-tree" role="tree" tabIndex={-1} aria-label="项目文件" ref={list}
      style={{ '--ws-depth': Math.max(9, maxDepth) } as CSSProperties}
      onScroll={(event) => { if (event.currentTarget.clientHeight) view.scrollTop = event.currentTarget.scrollTop; }}
      onFocus={(event) => { const item = itemFor(event.target); if (item) setCursor(item.title); }}
      onKeyDown={navigate} onClick={(event) => {
        const item = itemFor(event.target);
        if (!item) return;
        if (item.hasAttribute('aria-expanded')) toggle(item);
        else w.openFile(item.title);
      }}>
      {nodes}
    </div>
  </div>;
}

import { App, Button } from 'antd';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { FileDrafts, filePending, fileScope, mountDrafts, type FileEdit } from './fileDrafts';
import type { ConnState, Project } from '@shared/types';
import type { Editor, FileListing, GitAction, GitResult, Repository, WorkspaceApi, WorkspaceInfo, WorkspaceRef } from '@shared/workspace';
import { cleanError } from '../util';

type Panel = 'review' | 'files' | 'history';
type Dialog = 'createBranch' | 'worktree' | 'commit' | 'publish';
export interface FileTarget { path: string; line?: number }
// Reading positions and the last visible tree live only for this trusted binding.
// Dropping a tab (including the bounded undo stack) also frees its position.
export interface FileView {
  expanded: Set<string>;
  listings: Map<string, FileListing | string>;
  scrollTop: number;
  revealed?: number;
  positions: WeakMap<FileTarget, { top: number; left: number; limit: number; preview: boolean; documentTop: number }>;
}
interface Props {
  children: ReactNode;
  project?: Project | null;
  conn: ConnState;
  sessionId?: string | null;
  onProjectCreated?: (project: Project) => void;
}
interface WorkspaceState {
  project?: Project | null;
  api?: WorkspaceApi;
  ref?: WorkspaceRef;
  scope: string;
  info?: WorkspaceInfo;
  repo?: Repository;
  error?: string;
  refreshing: boolean;
  busy: boolean;
  revision: number;
  panel?: Panel;
  file?: FileTarget;
  files: FileTarget[];
  canReopen: boolean;
  full: boolean;
  change?: FileTarget;
  terminal: boolean;
  started: boolean;
  quick: boolean;
  dialog?: Dialog;
  onProjectCreated?: Props['onProjectCreated'];
  refresh(force?: boolean): Promise<void>;
  action(action: GitAction): Promise<GitResult | null>;
  openTerminal(): void;
  toggleTerminal(): void;
  closeTerminals(): void;
  openReview(): void;
  openHistory(): void;
  openChange(path: string): void;
  openFiles(): void;
  openFile(path: string, line?: number): void;
  fileView: FileView;
  fileOpenId: number;
  drafts: FileDrafts;
  pendingEdits: number;
  finishEditing(path:string): void;
  saveFile(edit:FileEdit):Promise<void>;
  treeCollapsed: boolean;
  toggleTree(): void;
  openQuickOpen(): void;
  closeQuickOpen(): void;
  activatingChat: boolean;
  chatRevealed(): void;
  closePanel(): void;
  closeFile(path: string): void;
  closeOthers(): void;
  reopenFile(): void;
  togglePanel(): void;
  toggleFull(): void;
  cyclePanel(): void;
  openDialog(dialog?: Dialog): void;
  launch(editor?: Editor, path?: string): void;
}

const Context = createContext<WorkspaceState | null>(null);
export function useWorkspace() {
  const value = useContext(Context);
  if (!value) throw new Error('未初始化本机工作区');
  return value;
}

export function WorkspaceProvider({ children, project, conn, sessionId, onProjectCreated }: Props) {
  const { message, modal } = App.useApp();
  const [drafts] = useState(() => new FileDrafts());
  const closingFiles = useRef(false);
  useSyncExternalStore(drafts.subscribe, drafts.snapshot);
  useLayoutEffect(() => mountDrafts(drafts), [drafts]);
  const api = window.smartWorkspace;
  const keyId = conn.keyId;
  const projectId = project?.projectId;
  const folder = project?.serverOnly || project?.standalone ? null : project?.localFolder;
  const ref = useMemo(() => api && keyId && projectId && folder && conn.policy?.host !== false
    ? { keyId, projectId, folder, origin: conn.origin, folderRevision: project?.folderRevision } : undefined,
    [api, keyId, projectId, folder, conn.policy?.host, conn.origin, project?.folderRevision]);
  const scope = ref ? fileScope(ref) : '';
  const current = useRef(ref);
  current.current = ref;

  const [state, setState] = useState<{ ref?: WorkspaceRef; info?: WorkspaceInfo; error?: string }>({});
  const [panel, setPanel] = useState<Panel>();
  // The provider also spans the library and settings pages. Queue explicit
  // navigation until WorkspaceLayout is mounted and its geometry is known.
  // A draft gaining its server ID and background refreshes send no signal.
  const [activatingChat, setActivatingChat] = useState(false);
  const chatRevealed = useCallback(() => setActivatingChat(false), []);
  useLayoutEffect(() => {
    if (!api) return;
    const activate = () => setActivatingChat(true);
    window.addEventListener('codex:activate-chat', activate);
    return () => window.removeEventListener('codex:activate-chat', activate);
  }, [api]);
  const [file, setFile] = useState<FileTarget>();
  const [fileOpenId, setFileOpenId] = useState(0);
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const toggleTree = useCallback(() => setTreeCollapsed((collapsed) => !collapsed), []);
  const fileView = useMemo<FileView>(() => ({
    expanded: new Set(), listings: new Map(), scrollTop: 0, positions: new WeakMap(),
  }), [ref]);
  const [files, setFiles] = useState<FileTarget[]>([]);
  const activeTabs = useRef(files);
  activeTabs.current = files;
  const [closed, setClosed] = useState<FileTarget[]>([]);
  const [full, setFull] = useState(false);
  const previous = useRef<Panel>('files');
  if (panel) previous.current = panel;
  const [change, setChange] = useState<FileTarget>();
  const [terminal, setTerminal] = useState(false);
  const [started, setStarted] = useState(false);
  const [dialog, setDialog] = useState<Dialog>();
  const [quick, setQuick] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshKey = useRef(0);
  const pending = useRef(false);
  const info = state.ref === ref ? state.info : undefined;

  const refresh = useCallback(async (force = true) => {
    if (!api || !ref || current.current !== ref || (pending.current && !force)) return;
    const request = ++refreshKey.current;
    pending.current = true;
    setRefreshing(true);
    try {
      const next = await api.inspect(ref);
      if (request !== refreshKey.current || current.current !== ref) return;
      setState((old) => {
        // Background polling must not interrupt an open review on a transient
        // Git timeout. Mutations always recheck the on-disk state in main.
        if (!force && old.ref === ref && old.info?.repo && next.gitError && !next.canInit) return old;
        return { ref, info: next };
      });
      if (force) setRevision((v) => v + 1);
    } catch (err) {
      if (request === refreshKey.current && current.current === ref) setState({ ref, error: cleanError(err) });
    } finally {
      if (request === refreshKey.current) { setRefreshing(false); pending.current = false; }
    }
  }, [api, ref]);

  useLayoutEffect(() => {
    previous.current = 'files';
    // Switching projects closes ordinary previews. Pending edits stay in
    // memory under the exact binding and reappear only after trust succeeds.
    const restored = drafts.list(scope).map(({path}) => ({path}));
    activeTabs.current = restored;
    setFiles(restored); setClosed([]); setFull(false); setTreeCollapsed(false);
    setPanel(undefined); setFile(restored.at(-1)); setChange(undefined); setDialog(undefined);
    setTerminal(false); setStarted(false); setQuick(false); setBusy(false); setState({});
    setRefreshing(false);
    pending.current = false;
    // Deferring one tick also prevents StrictMode from launching Git twice.
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => { clearTimeout(timer); ++refreshKey.current; drafts.releaseClean(scope); };
  }, [refresh,drafts,scope]);

  useEffect(() => {
    if (!ref) return;
    let timer: number | undefined;
    const update = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 350);
    };
    const unsubscribe = window.claudefans.chat.onFrame((frame) => {
      if (frame.kind === 'complete' && (!sessionId || frame.sessionId === sessionId)) update();
    });
    window.addEventListener('focus', update);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible' && document.hasFocus() && !busy && !dialog && (panel === 'review' || terminal)) void refresh(false);
    }, 12_000);
    return () => { clearTimeout(timer); clearInterval(interval); window.removeEventListener('focus', update); unsubscribe(); };
  }, [busy, dialog, panel, ref, refresh, sessionId, terminal]);

  const withWorkspace = useCallback(async (run: (source: WorkspaceApi, binding: WorkspaceRef) => void | Promise<void>) => {
    if (!api || !ref) {
      message.info('请先打开一个本机项目文件夹');
      return;
    }
    try {
      if (!info?.trusted) {
        if (!await api.trust(ref) || current.current !== ref) return;
        await refresh();
      }
      if (current.current === ref) await run(api, ref);
    } catch (err) { if (current.current === ref) message.error(cleanError(err)); }
  }, [api, info?.trusted, message, ref, refresh]);

  const action = useCallback(async function execute(operation: GitAction): Promise<GitResult | null> {
    if (!api || !ref || current.current !== ref) return null;
    setBusy(true);
    try {
      const result = await api.action(ref, operation);
      if (!result || current.current !== ref) return null;
      const { undo } = result;
      if (undo) {
        const key = 'undo-' + undo;
        message.open({
          key, type: 'success', duration: 10, content: <>{result.message}
            <Button type="link" size="small" onClick={() => {
              message.destroy(key);
              void execute({ kind: 'undoDiscard', token: undo });
            }}>撤回</Button>
          </>,
        });
      } else message.success(result.message);
      return result;
    } catch (err) {
      if (current.current === ref) message.error(cleanError(err));
      return null;
    } finally {
      if (current.current === ref) { setBusy(false); void refresh(); }
    }
  }, [api, message, ref, refresh]);

  const openHistory = useCallback(() => {
    void withWorkspace(() => setPanel('history'));
  }, [withWorkspace]);
  const openReview = useCallback(() => {
    void withWorkspace(() => { setChange(undefined); setPanel('review'); if (info?.trusted) void refresh(false); });
  }, [info?.trusted, refresh, withWorkspace]);
  const openChange = useCallback((path: string) => {
    void withWorkspace(() => { setChange({ path }); setPanel('review'); if (info?.trusted) void refresh(false); });
  }, [info?.trusted, refresh, withWorkspace]);
  const openFiles = useCallback(() => {
    void withWorkspace(() => { setTreeCollapsed(false); setPanel('files'); });
  }, [withWorkspace]);
  const selectFile = useCallback((target: FileTarget) => {
    if (!ref || ref !== current.current) return;
    const list = activeTabs.current;
    const previous = list.find((item) => item.path === target.path);
    let next = list;
    if (!previous) {
      if (list.length >= 30) {
        const evict = list.find(item => !filePending(drafts.get(scope,item.path)));
        if (!evict) { message.info('请先保存或关闭一个文件，再打开新标签'); return; }
        const edit = drafts.get(scope,evict.path);
        if (edit) drafts.remove(scope,[edit]);
        next = list.filter(item => item !== evict);
      }
      next = [...next,target];
    } else if (previous !== target) next = list.map(item => item === previous ? target : item);
    activeTabs.current = next;
    setFiles(next);
    setFile(target);
    setFileOpenId((id) => id + 1);
    setClosed((list) => list.some((item) => item.path === target.path)
      ? list.filter((item) => item.path !== target.path) : list);
    setPanel('files'); setQuick(false);
  }, [drafts,scope,ref,message]);
  const openFile = useCallback((path: string, line?: number) => {
    if (typeof path !== 'string') return;
    const relative = path.replaceAll('\\', '/').replace(/^\.\//, '');
    // The main process independently validates all components and real paths.
    if (!relative || relative.startsWith('/') || relative.includes(':') || relative.split('/').includes('..')) {
      message.info('仅能打开当前项目内的相对路径');
      return;
    }
    void withWorkspace(() => {
      // A fresh line link is a navigation request. Switching tabs should instead
      // return to the position the reader left, even after a previous line jump.
      const retained = line === undefined && files.find((item) => item.path === relative);
      selectFile(retained || { path: relative, line: line && Number.isSafeInteger(line) && line > 0 ? line : undefined });
    });
  }, [files, message, selectFile, withWorkspace]);
  const saveFile = useCallback(async (edit:FileEdit) => {
    if (!ref || current.current !== ref || !api || edit.scope !== scope || busy) return;
    try {
      const next = await drafts.save(edit,(text,version) => api.save(ref,edit.path,text,version));
      if (!next || current.current !== ref) return;
      if (!edit.dirty) message.success('已保存到本机');
      void refresh();
    } catch (error) {
      if (current.current === ref) message.error(cleanError(error));
    }
  },[api,ref,scope,drafts,busy,message,refresh]);
  const closeItems = useCallback((items: FileTarget[], tabs = true) => {
    if (!ref || current.current !== ref || !items.length || closingFiles.current) return;
    const affected = new Set(items.map(item => item.path));
    const changes = drafts.list(scope).filter(edit => affected.has(edit.path));
    if (changes.some(edit => edit.saving)) { message.info('文件仍在保存，请稍后再关'); return; }
    const unsaved = changes.filter(edit => edit.dirty);
    const apply = (discard:boolean) => {
      if (current.current !== ref || activeTabs.current !== files || !drafts.remove(scope,changes,discard)) return;
      if (!tabs) return;
      const rest = files.filter(item => !affected.has(item.path));
      activeTabs.current = rest;
      setClosed(list => [...list.filter(item => !affected.has(item.path)), ...items].slice(-20));
      setFiles(rest);
      if (!rest.length) setTreeCollapsed(false);
      if (file && affected.has(file.path)) {
        setFile(rest[files.indexOf(file)] ?? rest.at(-1));
        setFileOpenId(id => id + 1);
      }
    };
    if (!unsaved.length) { apply(false); return; }
    const docs = unsaved.map(edit => edit.state?.doc);
    closingFiles.current = true;
    void (async () => {
      try {
        const yes = await modal.confirm({
          title: unsaved.length === 1 ? '放弃未保存的编辑？' : '放弃 ' + unsaved.length + ' 个文件的未保存编辑？',
          content:<div className="ws-discard-list">{unsaved.map(edit => <div key={edit.path}>{edit.path}</div>)}</div>,
          cancelText:'继续编辑', okText:'放弃编辑', autoFocusButton:'cancel', okButtonProps:{danger:true},
        });
        if (yes && unsaved.every((edit,i) => edit.state?.doc === docs[i])) apply(true);
      } finally { closingFiles.current = false; }
    })();
  },[ref,files,file,drafts,scope,message,modal]);
  const closeFile = useCallback((path: string) => closeItems(files.filter(item => item.path === path)),[files,closeItems]);
  const closeOthers = useCallback(() => {
    if (file) closeItems(files.filter(item => item.path !== file.path));
  }, [files,file,closeItems]);
  const finishEditing = useCallback((path:string) => {
    closeItems(files.filter(item => item.path === path),false);
  },[files,closeItems]);
  const reopenFile = useCallback(() => {
    const last = closed.at(-1);
    if (last) void withWorkspace(() => selectFile(last));
  }, [closed, selectFile, withWorkspace]);
  const closePanel = useCallback(() => { setPanel(undefined); setFull(false); }, []);
  const showPanel = useCallback((expand: boolean) => {
    void withWorkspace(() => { setPanel(previous.current); setFull(expand); });
  }, [withWorkspace]);
  const togglePanel = useCallback(() => {
    if (panel) closePanel(); else showPanel(false);
  }, [closePanel, panel, showPanel]);
  const toggleFull = useCallback(() => {
    if (panel) setFull((current) => !current); else showPanel(true);
  }, [panel, showPanel]);
  const cyclePanel = useCallback(() => {
    if (!panel) showPanel(false);
    else if (!full) setFull(true);
    else closePanel();
  }, [panel, full, showPanel, closePanel]);
  const openTerminal = useCallback(() => {
    void withWorkspace(() => {
      setStarted(true); setTerminal(true);
      requestAnimationFrame(() => window.dispatchEvent(new Event('workspace:focus-terminal')));
    });
  }, [withWorkspace]);
  const toggleTerminal = useCallback(() => { if (terminal) setTerminal(false); else openTerminal(); }, [openTerminal, terminal]);
  const openQuickOpen = useCallback(() => { void withWorkspace(() => setQuick(true)); }, [withWorkspace]);
  const launch = useCallback((editor?: Editor, path?: string) => {
    void withWorkspace((source, binding) => source.open(binding, editor ?? info?.editors[0] ?? 'explorer', path));
  }, [info, withWorkspace]);
  const openDialog = useCallback((target?: Dialog) => {
    if (target === 'commit' && !info?.repo?.files.some((item) => item.staged)) {
      message.info('请先在更改面板中暂存要提交的文件');
      openReview();
      return;
    }
    setDialog(target);
  }, [info, message, openReview]);

  const ready = !!ref && state.ref === ref && !!info?.trusted;
  return <Context.Provider value={{
    api, ref, scope, project, info, repo: info?.repo, refreshing, busy, revision, onProjectCreated,
    error: state.ref === ref ? state.error : undefined,
    panel: ready ? panel : undefined, file, change, terminal: ready && terminal, started: ready && started,
    quick: ready && quick, dialog: ready ? dialog : undefined, refresh, action, launch, openReview, openHistory, openChange,
    openFiles, openFile, openQuickOpen, openTerminal, toggleTerminal, openDialog, activatingChat, chatRevealed,
    files, full: ready && !!panel && full, canReopen: !!closed.length, closeFile, closeOthers, reopenFile, closePanel, togglePanel, toggleFull, cyclePanel,
    closeQuickOpen: () => setQuick(false), fileView, fileOpenId, treeCollapsed, toggleTree,
    drafts, pendingEdits:drafts.list(scope).filter(filePending).length, saveFile, finishEditing,
    closeTerminals: () => { setTerminal(false); setStarted(false); },
  }}>{children}</Context.Provider>;
}

export function useWorkspaceKeys() {
  const { panel, file, files, drafts, scope, saveFile, canReopen, openReview, openFiles, openFile, openQuickOpen, toggleTerminal, closePanel,
    togglePanel, toggleFull, cyclePanel, toggleTree, closeFile, closeOthers, reopenFile } = useWorkspace();
  useEffect(() => {
    if (window.claudefans.platform !== 'desktop') return;
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || !event.ctrlKey || event.metaKey) return;
      if (document.querySelector('.ant-modal-wrap:not([style*="display: none"]) .ant-modal')) return;
      const name = event.key.toLowerCase();
      const inTerminal = event.target instanceof Element && !!event.target.closest('.ws-screen');
      let command: (() => void) | undefined;
      if (event.altKey) {
        if (!event.shiftKey && name === 'b') command = togglePanel;
        if (!event.shiftKey && name === 'w' && panel === 'files' && file && !inTerminal) command = closeOthers;
      } else if (event.shiftKey) {
        if (name === 'g') command = openReview;
        if (name === 'e') command = () => {
          if (panel !== 'files') openFiles();
          else if (file) toggleTree();
          else { closePanel(); return; }
          requestAnimationFrame(() => window.dispatchEvent(new Event('workspace:focus-files')));
        };
        if (name === 'b') command = cyclePanel;
        if (name === 'f') command = toggleFull;
        if (name === 't' && canReopen && !inTerminal) command = reopenFile;
      } else {
        if (name === 'j' || event.code === 'Backquote' || name === '`') command = toggleTerminal;
        if (name === 'p') command = openQuickOpen;
        if (!inTerminal && panel === 'files' && file) {
          if (name === 's' && event.target instanceof Element && event.target.closest('.ws-file-split')) {
            const edit = drafts.get(scope,file.path);
            if (edit) command = () => void saveFile(edit);
          }
          // Elsewhere Ctrl+PageUp/Down belongs to conversation navigation.
          if ((name === 'pageup' || name === 'pagedown') && files.length > 1 &&
              event.target instanceof Element && event.target.closest('.ws-file-split')) {
            const index = files.indexOf(file);
            const next = files[(index + files.length + (name === 'pageup' ? -1 : 1)) % files.length]!;
            command = () => openFile(next.path);
          }
          if (name === 'l') command = () => window.dispatchEvent(new Event('workspace:go-to-line'));
          // Let the shell close a focused secondary conversation before
          // considering an unrelated file in the adjacent workspace.
          const inSideChat = event.target instanceof Element && event.target.closest('.st-side-chat');
          if ((name === 'w' || name === 'f4') && !inSideChat) command = () => closeFile(file.path);
        }
      }
      if (command) { event.preventDefault(); event.stopPropagation(); command(); }
    };
    const target = (event: Event) => {
      const detail = (event as CustomEvent<FileTarget>).detail;
      if (detail?.path) openFile(detail.path, detail.line);
    };
    window.addEventListener('keydown', key, true);
    window.addEventListener('codex:open-file', target);
    return () => { window.removeEventListener('keydown', key, true); window.removeEventListener('codex:open-file', target); };
  }, [panel, file, files, drafts, scope, saveFile, canReopen, openReview, openFiles, openFile, openQuickOpen, toggleTerminal, closePanel,
    togglePanel, toggleFull, cyclePanel, toggleTree, closeFile, closeOthers, reopenFile]);
}

import { pendingFileEdits } from '../workspace/fileDrafts';
import { App as AntApp } from 'antd';
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { AppSettings, ConnState, Project, ProviderOption, RunningSession, SavedKey, Skill } from '@shared/types';
import { DEFAULT_SETTINGS } from '@shared/settings';
import { makeChatLink } from '@shared/chatLink';
import { cleanError } from '../util';
import { applyFontSettings } from '../settings';
import { editLayout, initialLayout, orderProjects, type ItemMove } from './sidebarLayout';
import { hasDrafts } from '../conversation/thread';
import { followUps } from '../conversation/useSession';
import { useProjectAccess } from './ProjectAccess';
import {
  promptTitle, withThreadTitles, addPage, loadLocal, mergeRefresh, navigate, recentThreads, saveLocal, sessionTitle, toggle,
  resolveSelection, standaloneDraft, type SideChat, type Location, type Page, type Thread,
} from './model';

export type SettingsTab = 'general' | 'appearance' | 'shortcuts' | 'connection' | 'usage' | 'context' | 'mcp' | 'about';
export type SessionAction = 'rename' | 'archive' | 'pin' | 'fork' | 'unread';
export type InputDialog = { title: string; label: string; initial: string; ok: string; hint?: string; save(v: string): Promise<void> };
export const bridge = window.claudefans;
export const mobile = bridge.platform === 'mobile';

function usePref<T>(name: string, value: T) {
  const [state, set] = useState<T>(() => loadLocal(name, value));
  useEffect(() => saveLocal(name, state), [name, state]);
  return [state, set] as const;
}

/** One controller per gateway key. The parent unmounts it on identity changes. */
export function useController(conn: ConnState, manageKeys: () => void) {
  const { message, modal } = AntApp.useApp();
  const online = conn.status === 'connected';
  const prefix = 'smartrouter.desktop.' + (conn.keyId ?? 'offline') + '.';
  const [selected, setSelected] = usePref(prefix + 'folder', '');
  const [sidebarHistory, changeLayout] = useReducer(editLayout, prefix, initialLayout);
  const { layout } = sidebarHistory;
  const { pins:pinned, favorites, sort } = layout;
  useEffect(() => {
    for (const [name,value] of Object.entries(layout)) saveLocal(prefix + name, value);
  }, [prefix,layout]);
  const [collapsed, setCollapsed] = usePref<string[]>(prefix + 'closed', []);
  const [unread, setUnread] = usePref<string[]>(prefix + 'unread', []);
  const [showRecent, setShowRecent] = usePref('smartrouter.recents', true);
  const [sidebar, setSidebar] = usePref('smartrouter.sidebar', true);
  const [sideWidth, setSideWidth] = usePref('smartrouter.sideWidth', 250);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState<'command' | 'search' | 'project' | null>(null);
  const [setting, setSetting] = useState<SettingsTab | null>(null);
  const [input, setInput] = useState<InputDialog | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [provider, setProvider] = useState<ProviderOption>();
  const [account, setAccount] = useState<SavedKey | null>(null);
  const [history, dispatch] = useReducer(navigate, { at: 0, entries: [{ page: 'chat' }] });
  const location = history.entries[history.at]!;
  const [rawProjects, setProjects] = useState<Project[]>([]);
  const [titles, setTitles] = useState(() => new Map<string,string>());
  const projects = useMemo(() => withThreadTitles(rawProjects, titles), [rawProjects, titles]);
  const onFirstPrompt = useCallback((id: string, text: string) => {
    const label = promptTitle(text);
    if (!id || !label) return;
    setTitles((old) => {
      if (old.get(id) === label) return old;
      const next = new Map(old);
      if (next.size >= 500) next.delete(next.keys().next().value!);
      next.set(id, label);
      return next;
    });
  }, []);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [running, setRunning] = useState<RunningSession[]>([]);
  const [busy, setBusy] = useState(false);
  const [paging, setPaging] = useState<string[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [skillsError, setSkillsError] = useState('');
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [seed, setSeed] = useState<{id:string; text:string}>();
  const standalone = !mobile && !!provider?.capabilities?.standalone && !!bridge.api.createStandalone;
  const project = resolveSelection(projects, location.projectId, selected, standalone);
  const access = useProjectAccess(conn.keyId,project);
  const folders = useMemo(() => orderProjects(projects.filter((p) => !p.standalone), layout), [projects,layout]);
  const moveItem = (move:ItemMove) => changeLayout({type:'move', move, ids:folders.map(p=>p.projectId)});
  const currentId = location.sessionId && project?.projectId === location.projectId ? location.sessionId : undefined;
  const current = project?.sessions?.find((s) => s.id === currentId);
  const recent = useMemo(() => recentThreads(projects), [projects]);
  const folderId = project?.projectId;
  const page = location.page;
  // Resolve the initial route exactly once. Otherwise Back from the first
  // project switch looks up the new selection again and appears to do nothing.
  useEffect(() => {
    if (folderId && projects.length && !location.projectId && history.entries.length === 1) {
      dispatch({ type:'open', replace:true, to:{ ...location, projectId:folderId } });
    }
  }, [folderId, projects.length, location, history.entries.length]);
  const [activation, setActivation] = useState<{ side:boolean }>();
  const activateChat = useCallback(() => setActivation({ side:false }), []);
  const parent = currentId ?? 'draft:' + (folderId ?? '');
  const [side, setSide] = useState<SideChat>();
  const [preview, setPreview] = useState(false);
  useEffect(() => { setPreview(false); }, [folderId, page]);
  const closePreview = useCallback(() => setPreview(false), []);
  const togglePreview = () => {
    if (mobile || !window.localPreview) return;
    if (!preview) window.dispatchEvent(new Event('codex:activate-chat'));
    setSide(undefined);
    setPreview((open) => !open);
  };
  const sideChat = page === 'chat' && side?.parent === parent && (!side.id || side.id !== currentId) ? side : undefined;
  const savedSides = useRef(new Map<string, SideChat>());
  useEffect(() => {
    if (!sideChat) return;
    // A reference or review comment appends to the main draft. If the
    // narrower side chat covers that draft, focus alone isn't visible.
    const appended = (event: Event) => {
      const detail = (event as CustomEvent<{ text?:string; side?:boolean }>).detail;
      if (detail?.text && !detail.side) activateChat();
    };
    window.addEventListener('codex:compose', appended);
    return () => window.removeEventListener('codex:compose', appended);
  }, [sideChat, activateChat]);
  const closeSide = () => { setSide(undefined); activateChat(); };
  const openSide = (fresh = false, text = '') => {
    if (!project || !online || mobile) return;
    setPreview(false);
    if (sideChat && !fresh && !text) return closeSide();
    if (project.standalone && !standalone) return;
    const previous = savedSides.current.get(parent);
    const next: SideChat = !fresh && previous && !text ? previous : {
      parent, draftId: crypto.randomUUID(), projectId: project.standalone ? standaloneDraft.projectId : project.projectId,
      ...(text ? { seed: { id: crypto.randomUUID(), text } } : {}),
    };
    savedSides.current.set(parent, next);
    setSide(next);
    setActivation({ side:true });
  };
  const sideCreated = (id: string, projectId?: string) => {
    if (!sideChat || !alive.current) return;
    const next = { parent: sideChat.parent, draftId:sideChat.draftId, projectId: projectId ?? sideChat.projectId, id };
    savedSides.current.set(next.parent, next);
    setSide((current) => current === sideChat ? next : current);
    void refresh();
  };
  const alive = useRef(true);
  const version = useRef(0);
  const skillsVersion = useRef(0);
  const showError = useCallback((e: unknown) => { if (alive.current) message.error(cleanError(e)); }, [message]);
  const capabilities = provider?.capabilities;
  const go = useCallback((to: Location, replace = false) => {
    setSeed(undefined);
    setSetting(null);
    setPalette(null);
    setDrawer(false);
    if (to.projectId) setSelected(to.projectId);
    if (to.sessionId && to.page === 'chat') setUnread((old) => old.includes(to.sessionId!) ? old.filter((id) => id !== to.sessionId) : old);
    dispatch({ type: 'open', to, replace });
  }, []);
  useEffect(() => {
    if (!activation || mobile) return;
    // Only explicit navigation reveals a composer. Refreshes and the first
    // message receiving a session ID must leave the current layout alone.
    window.dispatchEvent(new Event('codex:activate-chat'));
    let frame = requestAnimationFrame(() => {
      if (!activation.side) {
        // Check after restoring the workspace, since its width determines
        // whether a side conversation is actually covering the main input.
        const overlay = (selector:string) => {
          const pane = document.querySelector(selector);
          return pane?.getClientRects().length && getComputedStyle(pane).position === 'absolute';
        };
        if (overlay('.st-side-chat')) setSide(undefined);
        if (overlay('.bp-pane')) setPreview(false);
      }
      frame = requestAnimationFrame(() => {
        const composer = document.querySelector<HTMLTextAreaElement>('.cx-chat[data-cx-side="' + activation.side + '"] .cx-edit textarea');
        if (!composer?.getClientRects().length || document.querySelector('[role="dialog"]:not([aria-hidden="true"])')) return;
        const active = document.activeElement;
        if (active?.matches('textarea,input,[contenteditable=true]') && !active.closest('.cx-edit') && active.getClientRects().length) return;
        composer.focus({ preventScroll:true });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [activation]);
  const open = (target: Page) => {
    go({ page: target, projectId: folderId, sessionId: currentId });
    if (target === 'chat') activateChat();
  };
  const newChat = (id = folderId) => {
    const fresh = standalone && (id === standaloneDraft.projectId || projects.some((p) => p.projectId === id && p.standalone));
    go({ page: 'chat', projectId: fresh ? standaloneDraft.projectId : id });
    activateChat();
  };
  const newStandalone = () => {
    if (!online) return manageKeys();
    if (!standalone) { message.info('请更新网关后使用独立对话'); return; }
    newChat(standaloneDraft.projectId);
  };
  const createStandalone = async () => {
    if (!standalone || !bridge.api.createStandalone) throw new Error('请更新网关后使用独立对话');
    const created = await bridge.api.createStandalone();
    if (!alive.current) throw new Error('连接已切换');
    setProjects((old) => [created, ...old.filter((p) => p.projectId !== created.projectId)]);
    return created;
  };
  const openThread = (projectId: string, sessionId: string) => {
    go({ page: 'chat', projectId, sessionId });
    activateChat();
  };
  const step = (delta: number) => {
    setSeed(undefined);
    setPalette(null);
    setSetting(null);
    const target = history.entries[history.at + delta];
    if (target?.projectId) setSelected(target.projectId);
    if (target?.page === 'chat') activateChat();
    dispatch({ type: 'step', delta });
  };
  const toggleSidebar = () => mobile ? setDrawer((v) => !v) : setSidebar((v) => !v);
  useEffect(() => {
    alive.current = true;
    void bridge.settings.get().then((value) => { if (alive.current) setSettings(value); }, showError);
    return () => { alive.current = false; version.current++; skillsVersion.current++; };
  }, [showError]);
  useEffect(() => { void bridge.keys.current().then((key) => alive.current && setAccount(key), showError); }, [conn.keyId, online, showError]);
  useEffect(() => applyFontSettings(settings), [settings]);
  const saveSettings = async (patch: Partial<AppSettings>) => {
    try { setSettings(await bridge.settings.set(patch)); } catch (e) { showError(e); }
  };
  const refresh = useCallback(async (reset = false) => {
    if (!online) return;
    const id = ++version.current;
    if (reset) setLoading(true);
    try {
      const data = await bridge.api.projects();
      if (id !== version.current) return;
      setProjects((prev) => reset ? data : mergeRefresh(prev, data));
      setListError('');
    } catch (e) {
      if (id === version.current) setListError(cleanError(e));
    } finally {
      if (id === version.current) setLoading(false);
    }
  }, [online]);

  useEffect(() => {
    if (!online) { setRunning([]); return; }
    let stopped = false;
    const loadProvider = () => {
      void bridge.api.providers().then((list) => {
        if (stopped) return;
        setProvider(list.find((item) => item.id === 'codex') ??
          { id: 'codex', label: 'Codex', ready: false, reason: '网关尚未启用 Codex' });
      }, (e) => {
        if (!stopped) setProvider({ id: 'codex', label: 'Codex', ready: false, reason: cleanError(e) });
      });
    };
    loadProvider();
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') { loadProvider(); void refresh(); }
    }, 60_000);
    return () => { stopped = true; clearInterval(timer); version.current++; };
  }, [online, refresh]);

  const loadNext = async (p: Project) => {
    if (paging.includes(p.projectId)) return;
    setPaging((old) => [...old, p.projectId]);
    try {
      const offset = p.sessionMeta?.nextOffset ?? p.sessions?.length ?? 0;
      const next = await bridge.api.sessions(p.projectId, offset);
      setProjects((data) => data.map((item) => item.projectId === p.projectId ? addPage(item, next) : item));
    } catch (e) { showError(e); }
    finally { setPaging((old) => old.filter((id) => id !== p.projectId)); }
  };

  const visibleChat = useRef<string | undefined>(undefined);
  visibleChat.current = page === 'chat' ? currentId : undefined;
  const visibleSide = useRef<string | undefined>(undefined);
  visibleSide.current = sideChat?.id;
  useEffect(() => {
    const id = sideChat?.id;
    if (id) setUnread((old) => old.includes(id) ? old.filter((x) => x !== id) : old);
  }, [sideChat?.id]);
  useEffect(() => {
    if (currentId && page === 'chat') setUnread((old) => old.includes(currentId) ? old.filter((id) => id !== currentId) : old);
    setBusy(false);
  }, [currentId, page]);
  useEffect(() => {
    if (!online) return;
    let stopped = false, pending = false;
    let previous: Set<string> | undefined;
    let updateTimer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (pending || stopped) return;
      pending = true;
      try {
        const list = await bridge.api.running();
        if (stopped) return;
        const now = new Set(list.map((item) => item.sessionId));
        const ended = [...(previous ?? [])].filter((id) => !now.has(id) && id !== visibleChat.current && id !== visibleSide.current);
        if (ended.length) void refresh();
        if (ended.length || now.size) setUnread((old) => !ended.length && !old.some((id) => now.has(id)) ? old :
          [...new Set([...ended, ...old.filter((id) => !now.has(id))])].slice(0, 500));
        previous = now;
        setRunning((previous) => previous.length === list.length &&
          (!list.length || JSON.stringify(previous) === JSON.stringify(list)) ? previous : list);
      } catch { /* A lost connection is not a completed task. */ }
      finally { pending = false; }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') void poll(); };
    const off = bridge.chat.onFrame((f) => {
      if (f.kind === 'complete' && f.sessionId && !f.aborted && f.sessionId !== visibleChat.current && f.sessionId !== visibleSide.current) {
        const id = f.sessionId;
        setUnread((old) => [id, ...old.filter((s) => s !== id)].slice(0, 500));
      }
      if (!['session_upserted','complete','cf_dispatched','cf_canceled','history_truncated'].includes(f.kind ?? '')) return;
      clearTimeout(updateTimer);
      updateTimer = setTimeout(() => { void poll(); void refresh(); }, 450);
    });
    void poll();
    const timer = setInterval(onVisible, 6500);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      off();
      clearTimeout(updateTimer);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [online, refresh]);

  useEffect(() => {
    bridge.app.setTitles(recent.map(({ project: p, session: s }) => [s.id, p.displayName + ' · ' + sessionTitle(s)]));
    return bridge.app.onOpenSession((id) => {
      const match = recent.find((item) => item.session.id === id);
      if (match) { go({ page:'chat', projectId: match.project.projectId, sessionId: id }); activateChat(); }
      else void refresh();
    });
  }, [recent, go, refresh, activateChat]);

  const copyLink = async (projectId?: string, sessionId?: string) => {
    if (!projectId || !sessionId || !conn.keyId) return;
    try {
      await navigator.clipboard.writeText(makeChatLink({ keyId: conn.keyId, projectId, sessionId }));
      message.success('已复制对话链接');
    } catch (error) { showError(error); }
  };
  useEffect(() => {
    if (!online || !bridge.app.takeChatLink) return;
    let stopped = false;
    const openPending = async () => {
      try {
        const link = await bridge.app.takeChatLink?.();
        if (!link || stopped || link.keyId !== conn.keyId) return;
        // A link can only navigate to an existing chat on this connection.
        // Resolve actual ownership in the gateway's current list before displaying it.
        const list = await bridge.api.projects();
        let owner = list.find((p) => p.projectId === link.projectId);
        while (!stopped && owner && !owner.sessions?.some((t) => t.id === link.sessionId) && owner.sessionMeta?.hasMore) {
          const page = await bridge.api.sessions(owner.projectId, owner.sessionMeta.nextOffset ?? owner.sessions?.length ?? 0);
          owner = addPage(owner, page);
        }
        if (stopped) return;
        if (!owner?.sessions?.some((t) => t.id === link.sessionId)) throw new Error('找不到这段对话。请检查当前连接或已归档列表。');
        setProjects((old) => mergeRefresh(old, list.map((p) => p.projectId === owner!.projectId ? owner! : p)));
        go({page:'chat', projectId:link.projectId, sessionId:link.sessionId});
        activateChat();
      } catch(error) { if (!stopped) showError(error); }
    };
    const timer = setTimeout(() => void openPending(), 0);
    const off = bridge.app.onChatLink?.(() => void openPending());
    return () => { clearTimeout(timer); stopped = true; off?.(); };
  },[online,conn.keyId,go,showError,activateChat]);

  const closing = useRef(false);
  const requestClose = async (quit:boolean|'restart'|'toggleGpu' = false) => {
    const restarting = typeof quit === 'string';
    if (closing.current) return;
    closing.current = true;
    try {
      const warnings: string[] = [];
      if (busy || running.length > 0) warnings.push('会请求停止当前连接正在执行的任务。');
      if (conn.outbox > 0 || followUps.hasPending()) warnings.push('本机排队和等待发送的消息将被清空。');
      if (hasDrafts()) warnings.push('尚未发送的对话草稿将丢失。');
      const edits = pendingFileEdits();
      if (edits.some(edit => edit.saving)) { message.info('本机文件正在保存，请稍后重试'); return; }
      if (edits.length) warnings.push(edits.length + ' 个本机文件有未保存的修改。可在「设置 → 常规 → 未保存的文件」查看。');
      if (document.querySelector('.ws-term-host')) warnings.push('将关闭本机终端会话。');
      if (restarting) warnings.unshift('当前连接将断开。请在重启前保存工作。');
      if (warnings.length && !(await modal.confirm({
        title:quit === 'toggleGpu' ? '切换硬件加速并重启？' : restarting ? '重启客户端？' : '要退出 SmartRouter 吗？',
        content:<>{warnings.map((line) => <div key={line}>{line}</div>)}
          {edits.length > 0 && <p>继续后，未保存的文件编辑将丢失。</p>}
          {!restarting && <p>要保留工作进度，可从账户菜单最小化到托盘。</p>}</>,
        okText:restarting ? '重启' : '退出', cancelText:restarting ? '稍后' : '继续使用',
        autoFocusButton:'cancel', okButtonProps:{ danger:true },
      }))) return;
      if (!alive.current) return;
      if (restarting) await bridge.app.relaunch?.(quit === 'toggleGpu' ? 'toggleGpu' : undefined);
      else await bridge.app.windowAction?.(quit ? 'quit' : 'close');
    } catch (e) { showError(e); } finally { closing.current = false; }
  };
  const closeRequest = useRef(requestClose);
  closeRequest.current = requestClose;
  useEffect(() => bridge.app.onCloseRequest?.((quit) => void closeRequest.current(quit)), []);
  const reloadSkills = useCallback(async () => {
    const id = ++skillsVersion.current;
    setSkillsError('');
    setSkillsLoading(false);
    if (!online || !capabilities?.skills || !bridge.api.skills) { setSkills([]); return; }
    setSkillsLoading(true);
    try {
      const list = await bridge.api.skills(folderId === standaloneDraft.projectId ? undefined : folderId);
      if (id === skillsVersion.current) setSkills(list);
    } catch (e) {
      if (id === skillsVersion.current) setSkillsError(cleanError(e));
    } finally {
      if (id === skillsVersion.current) setSkillsLoading(false);
    }
  }, [folderId, online, capabilities?.skills]);
  useEffect(() => {
    setSkills([]);
    void reloadSkills();
    return () => { skillsVersion.current++; };
  }, [reloadSkills]);

  const addProject = (p: Project) => {
    if (!alive.current) return;
    setProjects((old) => [p, ...old.filter((q) => q.projectId !== p.projectId)]);
    setCollapsed((old) => old.filter((id) => id !== p.projectId));
    newChat(p.projectId);
    void refresh();
  };
  const createProject = async (serverOnly = false) => {
    if (!online) return manageKeys();
    setPalette(null);
    if (!serverOnly && !mobile) {
      try {
        const folder = await bridge.api.pickFolder(conn.keyId);
        if (!folder || !alive.current) return;
        const duplicate = projects.find((p) => p.localFolder?.toLowerCase() === folder.toLowerCase());
        if (duplicate) { newChat(duplicate.projectId); message.info('已切换到绑定此目录的项目'); return; }
        const name = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '新项目';
        setInput({
          title: '添加项目', label: '项目名称', initial: name.slice(0, 64), hint: folder, ok: '添加',
          save: async (value) => addProject(await bridge.api.createProject(value, folder)),
        });
      } catch (e) { showError(e); }
      return;
    }
    setInput({ title: '新建远程项目', label:'项目名称', initial:'', ok:'创建', hint:'文件保存在 VPS 上，不会访问本机目录。',
      save: async (name) => addProject(await (serverOnly && bridge.api.createServerProject ? bridge.api.createServerProject(name) : bridge.api.createProject(name))) });
  };
  const protectEdits = (p:Project) => {
    if (!pendingFileEdits(p.projectId).length) return false;
    message.warning('请先保存或放弃「' + p.displayName + '」里的文件编辑，可在「设置 → 常规 → 未保存的文件」查看');
    return true;
  };
  const bindFolder = async (p: Project) => {
    if (protectEdits(p)) return;
    try {
      const folder = await bridge.api.pickFolder(conn.keyId);
      if (!folder || !alive.current) return;
      const ok = await modal.confirm({ title: '绑定本机文件夹？', content: p.displayName + ' 将通过 VPS 访问 ' + folder, okText:'绑定', cancelText:'取消' });
      if (!ok || !alive.current || protectEdits(p)) return;
      await bridge.api.setFolder(p.projectId, folder);
      await refresh();
    } catch (e) { showError(e); }
  };
  const editProject = (p: Project) => setInput({
    title:'重命名项目', label:'项目名称', initial:p.displayName, ok:'保存',
    save: async (name) => { await bridge.api.renameProject(p.projectId, name); await refresh(); },
  });
  const archiveProject = async (p: Project) => {
    if (protectEdits(p)) return;
    const ok = await modal.confirm({
      title:'归档项目“' + p.displayName + '”？', content:'从项目列表移除并归档到服务器。本机文件与已有记录会保留。', okText:'归档', cancelText:'取消',
    });
    if (!ok || !alive.current || protectEdits(p)) return;
    try {
      await bridge.api.deleteProject(p.projectId);
      dispatch({ type:'forget', projectId:p.projectId });
      if (folderId === p.projectId) newChat(projects.find((q) => q.projectId !== p.projectId)?.projectId ?? '');
      setProjects((old) => old.filter((q) => q.projectId !== p.projectId));
      await refresh(true);
    } catch (e) { showError(e); }
  };
  const sessionAction = async (action: SessionAction, thread?: Thread, anchorId?: string) => {
    const p = thread?.project ?? project;
    const s = thread?.session ?? current;
    const id = s?.id ?? currentId;
    if (!id || !p) return;
    const title = s ? sessionTitle(s) : '当前对话';
    switch (action) {
      case 'pin': changeLayout({type:'pin',id}); return;
      case 'unread': setUnread((old) => toggle(old, id)); return;
      case 'rename':
        setInput({ title:'重命名对话', label:'对话标题', initial:title, ok:'保存',
          save: async (v) => { await bridge.api.renameSession(id, v); await refresh(); } });
        return;
      case 'archive':
        if (!(await modal.confirm({ title:'归档这段对话？', content:title, okText:'归档', cancelText:'取消' })) || !alive.current) return;
        try {
          await bridge.api.archiveSession(id);
          dispatch({ type:'forget', sessionId:id });
          if (side?.id === id) closeSide();
          for (const [key, value] of savedSides.current) if (value.id === id || key === id) savedSides.current.delete(key);
          if (id === currentId) newChat(p.projectId);
          setProjects((old) => old.map((q) => ({ ...q, sessions:q.sessions?.filter((item) => item.id !== id) })));
          await refresh();
          message.success('已归档对话');
        } catch (e) { showError(e); }
        return;
      case 'fork':
        if (!bridge.api.fork || !capabilities?.fork) { message.info('此网关尚未支持会话分支'); return; }
        try {
          const copy = await bridge.api.fork(id, anchorId);
          if (!alive.current) return;
          openThread(p.projectId, copy.sessionId);
          void refresh();
          message.success('已创建对话分支');
        } catch (e) { showError(e); }
    }
  };
  const compose = (text: string) => {
    go({ page:'chat', projectId: folderId, sessionId:currentId });
    setSeed({id: crypto.randomUUID(), text});
    activateChat();
  };
  const installControl = async () => {
    try { await bridge.conn.installHostControl(); message.success('已安装本机远程控制'); } catch(e) { showError(e); }
  };
  return {
    ...access, onFirstPrompt, conn, online, account, manageKeys, input, setInput, history, step, go, open, openThread, newChat, location, page, settings,
    saveSettings, setting, setSetting, palette, setPalette, sidebar, setSidebar, drawer, setDrawer, toggleSidebar, sideWidth,
    setSideWidth, projects, recent, project, currentId, current, loading, listError, refresh, running, busy, setBusy, paging,
    loadNext, skills, skillsLoading, skillsError, reloadSkills, provider, capabilities, selected, pinned, unread, favorites,
    changeLayout, moveItem, sort, canUndo:!!sidebarHistory.undo.length, canRedo:!!sidebarHistory.redo.length, collapsed, setCollapsed, showRecent, setShowRecent, addProject, createProject, bindFolder, editProject,
    archiveProject, sessionAction, seed, compose, installControl, showError, folders, standalone, newStandalone, createStandalone,
    preview, togglePreview, closePreview, sideChat, sideCreated, openSide, closeSide, copyLink, requestClose, clearUnread: () => setUnread([]),
  };
}
export type Controller = ReturnType<typeof useController>;
export const Studio = createContext<Controller | null>(null);
export function useStudio(): Controller {
  const ctx = useContext(Studio);
  if (!ctx) throw new Error('工作区尚未初始化');
  return ctx;
}

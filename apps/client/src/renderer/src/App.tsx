import { FolderOutlined, KeyOutlined, MenuFoldOutlined, MenuUnfoldOutlined } from '@ant-design/icons';
import { App as AntApp, Button } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, ConnState, KeyPolicy, Project, ProjectPins } from '@shared/types';
import { Desktop, LocalChanges } from './workspace/Desktop';
import { identity, useSessions } from './sessions';
import { clearThumbs } from './components/AttachmentThumb';
import { ChatView } from './components/ChatView';
import { KeyManager } from './components/KeyManager';
import { ScheduledOverview } from './components/Schedule';
import { ProjectSettings } from './components/ProjectSettings';
import { pendingFileEdits } from './workspace/fileDrafts';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar, sessionTitle } from './components/Sidebar';
import { UsagePanel } from './components/UsagePanel';
import { installChatCopyHandler } from './rich/copyAsWord';
import { applyFontSettings } from './settings';
import { applyPins, upsertSession } from './projects';
import { cleanError } from './util';

const DEFAULT_SHORTCUTS: AppSettings['shortcuts'] = { send: 'Enter', newline: 'Shift+Enter' };
/** 手机：侧栏是从左侧拉出的抽屉，打开对话后自动收起 */
const mobile = window.claudefans.platform === 'mobile';

const cf = window.claudefans;

export function App() {
  const { message } = AntApp.useApp();
  /** 最近连的是哪把 Key：请求回来时 Key 已经换了，就不能再用它的结果 */
  const keyNow = useRef<string | null>(null);
  const [connection, setConn] = useState<ConnState>({ status: 'disconnected', keyId: null, attempts: 0, outbox: 0 });
  const scopeId = identity(connection);
  const [access, setAccess] = useState<{ scopeId: string | null; policy?: KeyPolicy }>();
  const conn = { ...connection, policy: connection.policy ?? (access?.scopeId === scopeId ? access?.policy : undefined) };
  useEffect(() => {
    if (conn.status !== 'connected' || !conn.keyId) return;
    let current = true;
    let received = false;
    const keyId = conn.keyId;
    const off = cf.chat.onFrame((frame) => {
      if (frame.kind === 'cf_policy' && frame.policy) {
        received = true;
        setAccess({ scopeId, policy: frame.policy as KeyPolicy });
      }
    });
    void cf.api.me().then((me) => {
      if (current && !received && me.keyId === keyId) setAccess({ scopeId, policy: me.policy });
    }).catch(() => undefined);
    return () => { current = false; off(); };
  }, [conn.status, conn.keyId, scopeId]);
  const [projects, setProjects] = useState<Project[]>([]);
  const pinSnapshot = useRef<{ key: string; pins: ProjectPins }>(undefined);
  const updatePins = useCallback((key: string | null, pins: ProjectPins) => {
    if (!key || key !== keyNow.current) return;
    const previous = pinSnapshot.current;
    if (previous?.key === key && previous.pins.pinRevision >= pins.pinRevision) return;
    pinSnapshot.current = { key, pins };
    setProjects(list => applyPins(list, pins));
  }, []);
  const [active, setActive] = useState<{ projectId: string; sessionId: string } | null>(null);
  const [keysOpen, setKeysOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<{ id: string; identity: string | null; tab: 'folder' | 'prompt' }>();
  const showProject = (p: Project, tab: 'folder' | 'prompt' = 'folder') => setEditingProject({ id: p.projectId, identity: scopeId, tab });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(mobile);
  // 窄窗口分屏时把项目列表改为抽屉，不覆盖用户手动收起侧栏的偏好。
  const [compact, setCompact] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const hidden = compact ? !drawer : sidebarCollapsed;
  const showSidebar = (show: boolean) => compact ? setDrawer(show) : setSidebarCollapsed(!show);
  const setSplitMode = useCallback((narrow: boolean) => {
    setCompact(narrow);
    setDrawer(false);
  }, []);
  const open = useCallback((target: { projectId: string; sessionId: string } | null) => {
    setActive(target);
    setDrawer(false);
    if (mobile && target) setSidebarCollapsed(true);
  }, []);
  const [shortcuts, setShortcuts] = useState(DEFAULT_SHORTCUTS);

  // 启动时恢复字号与快捷键；选中消息后 Ctrl+C 与右键复制相同（Markdown + Word 富文本）
  useEffect(() => {
    void cf.settings.get().then((s) => {
      applyFontSettings(s);
      setShortcuts(s.shortcuts);
    });
    return installChatCopyHandler();
  }, []);

  // 把对话标题告诉主进程（完成通知里显示）
  useEffect(() => {
    cf.app.setTitles(projects.flatMap((p) => (p.sessions ?? []).map((x) => [x.id, `${p.displayName} · ${sessionTitle(x)}`] as [string, string])));
  }, [projects]);

  // 点击完成通知：打开对应的对话
  useEffect(
    () =>
      cf.app.onOpenSession((sessionId) => {
        const project = projects.find((p) => p.sessions?.some((x) => x.id === sessionId));
        if (project) open({ projectId: project.projectId, sessionId });
      }),
    [projects],
  );

  useEffect(() => {
    const update = (s: ConnState) => {
      keyNow.current = identity(s);
      setConn(s);
    };
    let current = true;
    const off = cf.conn.onState(s => { current = false; update(s); });
    void cf.conn.state().then(s => { if (current) update(s); });
    return () => { current = false; off(); };
  }, []);

  /** 每次重新读取列表加一：侧栏据此清空另外加载的较早对话 */
  const [listVersion, setListVersion] = useState(0);
  const refreshing = useRef(0);
  const soon = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sessionState = useRef<ReturnType<typeof useSessions>>(undefined);
  const refresh = useCallback(async () => {
    const key = keyNow.current;
    const turn = ++refreshing.current;
    clearTimeout(soon.current);
    try {
      const list = await cf.api.projects();
      // 同时读了几次时只用最后一次的
      if (keyNow.current !== key || turn !== refreshing.current) return;
      // 同一 Key 断线期间项目也可能被移交。只有完整项目列表可用于复核归属，不能用分页会话列表。
      const allowed = new Set(list.map(p => p.projectId));
      const state = sessionState.current;
      if (state?.cache.authorize(allowed)) clearThumbs();
      for (const entry of state?.followUps.keys() ?? []) {
        if (!allowed.has(JSON.parse(entry)[0])) state!.followUps.delete(entry);
      }
      setActive(old => old && !allowed.has(old.projectId) ? null : old);
      setEditingProject(old => old && !allowed.has(old.id) ? undefined : old);
      setProjects(applyPins(list, pinSnapshot.current?.key === key ? pinSnapshot.current.pins : undefined));
      setListVersion((v) => v + 1);
      return list;
    } catch (e) {
      if (keyNow.current === key && turn === refreshing.current) message.error(cleanError(e));
    }
  }, [message]);

  const closeDenied = useCallback((id: string) => {
    setActive(old => old?.sessionId === id ? null : old);
  }, []);
  const sessions = useSessions(conn, refresh, closeDenied);
  sessionState.current = sessions;
  const { scope, cache, followUps, running } = sessions;

  // 同一把 Key 的另一台设备（手机或电脑）新建、改名、删除了项目或对话，或在某个对话里发了消息：这边的列表跟着变
  const now = useRef({ projects, active });
  now.current = { projects, active };
  useEffect(() => {
    const later = (ms: number) => {
      clearTimeout(soon.current);
      soon.current = setTimeout(() => void refresh(), ms);
    };
    /** 列表里没有的对话问过一次就先不再问；同一个对话一分钟内最多往前挪一次，免得列表一直跳 */
    const asked = new Map<string, number>();
    const moved = new Map<string, number>();
    const due = (map: Map<string, number>, id: string, ms: number) => {
      if (Date.now() - (map.get(id) ?? 0) < ms) return false;
      map.set(id, Date.now());
      return true;
    };
    const off = cf.chat.onFrame((f) => {
      if (f.kind === 'cf_projects_changed') {
        if (typeof f.pinRevision === 'number' && Array.isArray(f.pinnedProjectIds) && f.pinnedProjectIds.every(x => typeof x === 'string')) {
          updatePins(keyNow.current, { pinRevision: f.pinRevision, pinnedProjectIds: f.pinnedProjectIds, orderedProjectIds: Array.isArray(f.orderedProjectIds) ? f.orderedProjectIds : undefined });
          return;
        }
        if (typeof f.folderProject === 'string') {
          if (pendingFileEdits(f.folderProject).length) message.warning('项目绑定已更改。请在项目设置中复制原目录未保存的文本。');
          void refresh();
        } else if (!f.removed) later(500);
        const gone = () => {
          const a = now.current.active;
          return Boolean(a) && (a!.sessionId === f.removedSession || a!.projectId === f.removedProject);
        };
        if (gone() || f.removed) setActive(null);
        if (f.removed) setProjects([]);
        return;
      }
      if (f.kind !== 'session_upserted' || typeof f.sessionId !== 'string') return;
      const id = f.sessionId;
      const known = now.current.projects.some((p) => p.sessions?.some((x) => x.id === id));
      if (!known) return void (due(asked, id, 30_000) && later(800));
      const info = f.session as { summary?: unknown } | undefined;
      // Antigravity 的通知不带标题，重新读一次（只在开始、出标题和结束时有）
      if (!info) return later(800);
      const summary = typeof info.summary === 'string' ? info.summary : undefined;
      const front = due(moved, id, 60_000);
      setProjects((list) => upsertSession(list, id, summary, front));
    });
    return () => {
      off();
      clearTimeout(soon.current);
    };
  }, [refresh, message, updatePins]);

  // 换了一把 Key：清掉上一把 Key 的项目列表和打开的对话
  const [shownKey, setShownKey] = useState<string | null>(null);
  useEffect(() => {
    if (scopeId === shownKey) return;
    refreshing.current++;
    pinSnapshot.current = undefined;
    if (shownKey) {
      setProjects([]);
      setActive(null);
      setScheduledOpen(false);
      setUsageOpen(false);
    }
    setEditingProject(undefined);
    setShownKey(scopeId);
  }, [scopeId, shownKey]);
  // 侧栏和用量等窗口按 Key 重建（key=…），上一把 Key 的额度、用量、AI 列表不会留到下一把；
  // 上一把 Key 还没建完的对话，切换后也不再打开
  const keyed = shownKey ?? '';
  const openHere = (target: { projectId: string; sessionId: string } | null) => {
    if (keyNow.current === shownKey) open(target);
  };

  useEffect(() => cf.chat.onFrame((frame) => {
    if (frame.kind !== 'cf_projects_changed') return;
    if (frame.removed) {
      setScheduledOpen(false);
      void refresh().then((next) => {
        if (next) setActive((old) => old && next.some((p) => p.projectId === old.projectId) ? old : null);
      });
    }
  }), [refresh]);

  useEffect(() => {
    if (conn.policy?.nativeOnly && active && !active.sessionId.startsWith('cx-')) setActive(null);
  }, [active, conn.policy?.nativeOnly]);

  // 连上（含重连）后刷新项目列表
  useEffect(() => {
    if (conn.status === 'connected') void refresh();
    if (conn.status === 'disconnected') {
      refreshing.current++;
      setAccess(undefined);
      setScheduledOpen(false);
      setUsageOpen(false);
      setProjects([]);
      setActive(null);
    }
  }, [conn.status, scopeId, refresh]);

  const visibleProjects = scopeId === shownKey ? projects : [];
  const project = active ? visibleProjects.find(p => p.projectId === active.projectId) : undefined;
  const edited = editingProject?.identity === scopeId ? visibleProjects.find(p => p.projectId === editingProject?.id) : undefined;
  const session = project?.sessions?.find(s => s.id === active?.sessionId);
  const projectName = project?.displayName.replace(/\s+/g, ' ').trim();
  const sessionId = active?.sessionId;
  useEffect(() => {
    const show = cf.app.setTabTitle;
    if (!show) return;
    if (!scopeId || !projectName || !sessionId) return show('SmartRouter');
    const prefix = projectName + ' · ';
    if (session) return show(prefix + sessionTitle(session));
    // 历史分页属于侧栏，收起抽屉后也要能更新标签页。换 Key、项目或对话时丢弃迟到的结果。
    let current = true;
    show(prefix + '新对话');
    void cf.api.sessionSummary?.(sessionId).then(info => {
      if (current) show(prefix + sessionTitle(info));
    }).catch(() => { if (current) show('SmartRouter'); });
    return () => { current = false; };
  }, [scopeId, projectName, session, sessionId, listVersion]);
  const toggleLabel = hidden ? '展开侧栏' : '收起侧栏';
  return (
    <div className="app-root">
    {mobile ? (
      <div className="mobile-bar">
        <Button type="text" aria-label="打开侧栏" icon={<MenuUnfoldOutlined />} onClick={() => setSidebarCollapsed(false)} />
        <span className="mobile-title">{session ? sessionTitle(session) : 'SmartRouter'}</span>
      </div>
    ) : (
      <div className="titlebar">
        <Button className="titlebar-toggle" type="text" size="small" aria-expanded={!hidden}
          title={toggleLabel} aria-label={toggleLabel} icon={hidden ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
          onClick={() => showSidebar(hidden)} />
        <span className="titlebar-name">{project ? <><FolderOutlined /> {project.displayName}</> : 'SmartRouter'}</span>
        <span style={{ flex: 1 }} />
        <Button type="text" size="small" className="titlebar-btn" aria-label="隐藏到托盘" title="隐藏到托盘"
          onClick={async () => {
            if (!(await cf.app.hideToTray())) message.warning('当前桌面没有托盘图标，无法隐藏窗口');
          }}>
          隐藏到托盘
        </Button>
      </div>
    )}
    <div className={compact ? 'layout compact-split' : 'layout'}>
      {(mobile || compact) && !hidden && <div className="sidebar-backdrop" onClick={() => showSidebar(false)} />}
      <Sidebar key={scope} inbox={cache.inbox}
        running={running}
        conn={conn}
        projects={visibleProjects}
        listVersion={listVersion}
        active={scopeId === shownKey ? active : null}
        onPins={pins => updatePins(shownKey, pins)}
        onOpen={openHere}
        onJump={(projectId,sessionId) => {
          if (!scopeId || scopeId !== shownKey || shownKey !== keyNow.current) return;
          const target = cache.get(projectId,sessionId);
          target.reading = {stick:true,top:0};
          target.revealLatest?.();
          openHere({projectId,sessionId});
        }}
        onRefresh={() => void refresh()}
        onManageKeys={() => setKeysOpen(true)}
        onUsage={() => setUsageOpen(true)}
        onSettings={() => setSettingsOpen(true)}
        onProjectSettings={showProject}
        hidden={hidden}
        onShow={() => showSidebar(true)}
        onCollapse={() => showSidebar(false)}
        onScheduled={() => setScheduledOpen(true)}
      />
      <div className="main">
        <Desktop key={keyed} conn={conn} sessionId={active?.sessionId}
          project={project} title={session ? sessionTitle(session) : '对话'} onSplitMode={setSplitMode}
          refresh={() => void refresh()}>
        {active && conn.keyId && scopeId === shownKey ? (
          <ChatView session={cache.get(active.projectId, active.sessionId)} localChanges={<LocalChanges />} followUps={followUps} key={JSON.stringify([scope, active.projectId, active.sessionId])} sessionId={active.sessionId} project={project} conn={conn} shortcuts={shortcuts} onProjectSettings={showProject}
            onFork={(sessionId) => { open({ projectId: active.projectId, sessionId }); void refresh(); }} />
        ) : (
          <div className="empty-hint">
            <div className="big">SmartRouter</div>
            {mobile ? <div>{conn.status === 'connected' ? '在左侧选择一个对话，或新建项目开始。' : '点左上角的按钮打开侧栏，再点左下角的“Key”，粘贴管理端签发的 Key 连接服务器。'}</div>
              : conn.status !== 'connected' ? <>
                <div>使用管理端签发的 Key 连接服务器。</div>
                <Button icon={<KeyOutlined />} onClick={() => setKeysOpen(true)}>管理 Key</Button>
              </> : <>
                <div>{visibleProjects.length ? '选择一个对话，或在项目中发起新对话。' : '新建项目，开始第一段对话。'}</div>
                {hidden && <Button onClick={() => showSidebar(true)}>展开项目列表</Button>}
                <div className="start-sessions">
                  {visibleProjects.flatMap(p => (p.sessions ?? []).slice(0, 2).map(s =>
                    <button key={s.id} onClick={() => openHere({ projectId: p.projectId, sessionId: s.id })}>
                      <span>{sessionTitle(s)}</span><small>{p.displayName}</small>
                    </button>)).slice(0, 4)}
                </div>
              </>}
          </div>
        )}
        </Desktop>
      </div>
      <KeyManager open={keysOpen} conn={conn} onClose={() => setKeysOpen(false)} />
      <UsagePanel key={`usage-${keyed}`} open={usageOpen} onClose={() => setUsageOpen(false)} />
      <ScheduledOverview online={conn.status === 'connected'} key={`scheduled-${keyed}`} open={scheduledOpen} projects={projects} onClose={() => setScheduledOpen(false)} onOpenSession={openHere} />
      {edited && editingProject && <ProjectSettings key={JSON.stringify([scope, edited.projectId])}
        conn={conn} project={edited} running={running} followUps={followUps} initial={editingProject.tab}
        close={() => setEditingProject(undefined)}
        refresh={result => {
          if (scopeId !== keyNow.current) return;
          if (result) setProjects(list => list.map(p => p.projectId === result.projectId && (p.folderRevision ?? 0) <= (result.folderRevision ?? 0)
            ? { ...p, localFolder: result.localFolder, folderRevision: result.folderRevision } : p));
          void refresh();
        }}/>}
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} onSaved={(s) => setShortcuts(s.shortcuts)} />
    </div>
    </div>
  );
}

import { App as AntApp, Dropdown, Tooltip } from 'antd';
import {
  Archive, ArrowRight, Bell, Check, ChevronDown, ChevronRight, CircleAlert, CircleDashed, CircleHelp, Clock3, Cloud,
  Compass, Copy, Ellipsis, Folder, FolderOpen, FolderPlus, Gauge, GitFork, House, KeyRound, LibraryBig, ListFilter,
  LoaderCircle, Monitor, PanelLeft, Pencil, Pin, PinOff, Plus, RefreshCw, Search, Server, Settings, SlidersHorizontal,
  SquarePen, Unplug,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { Project } from '@shared/types';
import { bridge, mobile, useStudio, type Controller } from '../shell/controller';
import { useSidebarMove } from '../shell/useSidebarMove';
import { relativeTime, sessionTitle, toggle, type Page, type Thread } from '../shell/model';
import { divider, item, ToolButton, type Entries } from '../shell/ui';
import { confirmLeave } from './KeyManager';
export { sessionTitle } from '../shell/model';

export function threadMenu(s: Controller, t: Thread): Entries {
  const id = t.session.id;
  const pinned = s.pinned.includes(id);
  return [
    item('pin', pinned ? <PinOff size={16}/> : <Pin size={16}/>, pinned ? '取消置顶' : '置顶', () => void s.sessionAction('pin', t), 'Ctrl+Alt+P'),
    item('read', <CircleDashed size={16}/>, s.unread.includes(id) ? '标为已读' : '标为未读', () => void s.sessionAction('unread', t), 'Ctrl+Shift+U'),
    item('name', <Pencil size={16}/>, '重命名', () => void s.sessionAction('rename', t), 'Ctrl+Alt+R'),
    ...(s.capabilities?.fork && bridge.api.fork ? [item('fork', <GitFork size={16}/>, '创建对话分支', () => void s.sessionAction('fork', t))] : []),
    ...(!mobile ? [item('link', <Copy size={16}/>, '复制对话链接', () => void s.copyLink(t.project.projectId,id), 'Ctrl+Alt+L')] : []),
    item('copy', <Copy size={16}/>, '复制对话 ID', () => void navigator.clipboard.writeText(id).catch(s.showError)),
    divider,
    item('archive', <Archive size={16}/>, '归档', () => void s.sessionAction('archive', t), 'Ctrl+Shift+A'),
  ];
}

export function projectMenu(s: Controller, p: Project): Entries {
  const fav = s.favorites.includes(p.projectId);
  return [
    item('new', <SquarePen size={16}/>, '新对话', () => s.newChat(p.projectId)),
    item('pin', fav ? <PinOff size={16}/> : <Pin size={16}/>, fav ? '取消置顶项目' : '置顶项目', () => s.changeLayout({type:'favorite',id:p.projectId})),
    item('rename', <Pencil size={16}/>, '重命名', () => s.editProject(p)),
    ...(!mobile ? [item('folder', <FolderOpen size={16}/>, p.localFolder ? '更换本机文件夹' : '绑定本机文件夹', () => void s.bindFolder(p))] : []),
    ...(p.localFolder ? [item('path', <Copy size={16}/>, '复制路径', () => void navigator.clipboard.writeText(p.localFolder!).catch(s.showError))] : []),
    divider,
    item('archive', <Archive size={16}/>, '归档项目', () => void s.archiveProject(p)),
  ];
}

export function Account() {
  const s = useStudio();
  const { message, modal } = AntApp.useApp();
  const label = s.account?.name || 'SmartRouter';
  const entries: Entries = [
    { key:'name', disabled:true, label:<div className="st-account-text"><b>{label}</b><span>{s.online ? '已连接到 VPS' : '未连接'}</span></div> },
    divider,
    item('keys', <KeyRound size={16}/>, '管理连接', s.manageKeys),
    item('usage', <Gauge size={16}/>, '用量与限额', () => s.setSetting('usage')),
    item('settings', <Settings size={16}/>, '设置', () => s.setSetting('general'), 'Ctrl+,'),
    item('shortcuts', <CircleHelp size={16}/>, '键盘快捷键', () => s.setSetting('shortcuts'), 'Ctrl+/'),
    ...(!mobile ? [item('tray', <Monitor size={16}/>, '隐藏到托盘', () => void bridge.app.hideToTray().then((ok) => { if (!ok) message.info('当前桌面没有托盘图标'); }, s.showError))] : []),
    ...(s.account ? [divider, s.online ? item('off', <Unplug size={16}/>, '断开连接', () => {
      void (async () => {
        if (!(await confirmLeave(modal, s.conn, { title:'断开当前连接？', action:'仍然断开', knownRunning:s.running.length }))) return;
        await bridge.conn.disconnect();
      })().catch(s.showError);
    }) : item('connect', <RefreshCw size={16}/>, '重新连接', () => void bridge.conn.connect().catch(s.showError))] : []),
  ];
  return <Dropdown menu={{ items:entries }} trigger={['click']} overlayClassName="st-dropdown" placement="topLeft">
    <button aria-label="账户和设置" className="st-account" title={label}>
      <span className="st-avatar">{Array.from(s.account?.name || 'S')[0]?.toUpperCase()}</span>
      <i className={'st-conn-dot ' + s.conn.status}/>
    </button>
  </Dropdown>;
}

export function Rail() {
  const s = useStudio();
  const nav = (page:Page, label:string, icon:React.ReactNode) =>
    <ToolButton tip={label} active={s.page === page} placement="right" onClick={() => s.page === page && page === 'chat' ? s.toggleSidebar() : s.open(page)}>{icon}</ToolButton>;
  return <nav className="st-rail" aria-label="主导航">
    {nav('chat', '主页', <House size={20} fill={s.page === 'chat' ? 'currentColor' : 'none'}/>)}
    {nav('scheduled', '定时任务', <Clock3 size={20}/>)}
    {nav('library', '项目库', <LibraryBig size={20}/>)}
    {nav('skills', '自定义 · 技能', <SlidersHorizontal size={20}/>)}
    <ToolButton tip="探索命令" shortcut="Ctrl+K" placement="right" onClick={() => s.setPalette('command')}><Compass size={20}/></ToolButton>
    <div className="st-flex"/>
    {nav('activity', '活动', <><Bell size={19}/>{s.unread.length > 0 && <i className="st-new-dot"/>}</>)}
    <Account/>
  </nav>;
}

function ThreadRow({ t, top = false }: { t:Thread; top?:boolean }) {
  const s = useStudio();
  const id = t.session.id;
  const title = sessionTitle(t.session);
  const running = (id === s.currentId && s.busy) || s.running.some((item) => item.sessionId === id);
  const isActive = s.currentId === id && s.page === 'chat';
  const entries = threadMenu(s, t);
  const move = useSidebarMove('pins', id, top && s.pinned.includes(id));
  return <Dropdown trigger={['contextMenu']} menu={{ items:entries }} overlayClassName="st-dropdown">
    <div {...move} className={'st-row st-thread' + (isActive ? ' selected' : '') + (top ? ' top' : '')}>
      <button className="st-row-target" aria-current={isActive ? 'page' : undefined}
        onClick={() => s.openThread(t.project.projectId, id)} title={t.project.displayName + ' · ' + title}>
        {running ? <LoaderCircle size={13} className="st-spin st-thread-mark"/> : s.unread.includes(id) ? <i className="st-unread st-thread-mark"/> : null}
        <span className="st-cut">{title}</span>
        <time className="st-time" title={t.session.lastActivity ? new Date(t.session.lastActivity).toLocaleString() : undefined}
          dateTime={t.session.lastActivity ?? undefined}>{relativeTime(t.session.lastActivity)}</time>
      </button>
      <Dropdown trigger={['click']} menu={{ items: entries }} overlayClassName="st-dropdown">
        <button className="st-row-tool" aria-label={'对话选项 · ' + title}><Ellipsis size={16}/></button>
      </Dropdown>
    </div>
  </Dropdown>;
}

function FolderRow({ project:p }: {project:Project}) {
  const s = useStudio();
  const [visible, setVisible] = useState(5);
  const closed = s.collapsed.includes(p.projectId);
  const entries = projectMenu(s, p);
  const move = useSidebarMove(s.favorites.includes(p.projectId) ? 'favorite' : 'project', p.projectId);
  const sessions = (p.sessions ?? []).filter((v) => !s.pinned.includes(v.id));
  const extraIndex = sessions.findIndex((session) => session.id === s.currentId);
  const count = extraIndex >= visible ? extraIndex + 1 : visible;
  const shown = sessions.slice(0, count);
  const more = sessions.length > count || p.sessionMeta?.hasMore;
  const isNew = s.page === 'chat' && s.project?.projectId === p.projectId && !s.currentId;
  const badge = s.running.some((r) => r.projectId === p.projectId);
  const showMore = async () => {
    if (sessions.length <= count && p.sessionMeta?.hasMore) await s.loadNext(p);
    setVisible(count + 20);
  };
  return <div className="st-folder">
    <Dropdown trigger={['contextMenu']} menu={{ items:entries }} overlayClassName="st-dropdown">
      <div {...move} className={'st-row st-project-row' + (isNew ? ' current' : '')}>
        <button className="st-row-target" title={p.localFolder ?? p.displayName} aria-expanded={!closed}
          onClick={() => {
            if (!sessions.length && !p.sessionMeta?.hasMore) s.newChat(p.projectId);
            else s.setCollapsed((prev) => toggle(prev, p.projectId));
          }}>
          <span className="st-folder-icon">
            {p.serverOnly ? <Cloud size={17}/> : closed ? <Folder size={17}/> : <FolderOpen size={17}/>}
            {closed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
          </span>
          <span className="st-cut">{p.displayName}</span>
          {s.favorites.includes(p.projectId) && <Pin size={12} className="st-project-pin"/>}
          {closed && badge && <LoaderCircle size={14} className="st-spin"/>}
        </button>
        <div className="st-project-tools">
          <Dropdown trigger={['click']} menu={{ items:entries }} overlayClassName="st-dropdown">
            <button className="st-row-tool" aria-label={'项目选项 · ' + p.displayName}><Ellipsis size={15}/></button>
          </Dropdown>
          <button className="st-row-tool" aria-label={'新对话 · ' + p.displayName} title="新对话" onClick={() => s.newChat(p.projectId)}><SquarePen size={15}/></button>
        </div>
      </div>
    </Dropdown>
    {!closed && <>
      {shown.map((session) => <ThreadRow key={session.id} t={{ project:p, session }}/>)}
      {more && <button disabled={s.paging.includes(p.projectId)} className="st-expand" onClick={() => void showMore()}>{s.paging.includes(p.projectId) ? '加载中…' : '显示更多'}</button>}
      {visible > 5 && extraIndex < 5 && <button className="st-expand" onClick={() => setVisible(5)}>收起</button>}
    </>}
  </div>;
}

function HostState() {
  const s = useStudio();
  const host = s.conn.host;
  const vpsOnly = s.project?.serverOnly;
  if (!s.online) {
    const loading = ['connecting','reconnecting'].includes(s.conn.status);
    return <button className="st-connection" onClick={s.manageKeys} title={s.conn.error ?? ''}>
      {loading ? <LoaderCircle className="st-spin" size={16}/> : <Server size={16}/>}
      <span className="st-cut">{loading ? '正在连接…' : s.account ? '未连接 · 管理连接' : '连接服务器'}</span>
      <ArrowRight size={14}/>
    </button>;
  }
  if (s.provider && !s.provider.ready) return <button className="st-connection warning" onClick={() => s.setSetting('connection')} title={s.provider.reason}><CircleAlert size={16}/><span className="st-cut">{s.provider.reason || 'Codex 不可用'}</span></button>;
  if (!mobile && !vpsOnly && host && host.state !== 'ready') {
    const install = host.state === 'needs-install';
    return <button className="st-connection" onClick={() => install ? void s.installControl() : s.setSetting('connection')} title={host.message}>
      {host.state === 'preparing' || host.state === 'installing' ? <LoaderCircle className="st-spin" size={16}/> : <Monitor size={16}/>}
      <span className="st-cut">{install ? '安装本机远程控制' : host.state === 'failed' ? '本机连接失败' : host.state === 'installing' ? '正在安装…' : '本机连接准备中'}</span>
    </button>;
  }
  if (!vpsOnly && !mobile && s.project && !s.project.localFolder) return <button className="st-connection" onClick={() => void s.bindFolder(s.project!)}><FolderPlus size={16}/>绑定本机文件夹</button>;
  return null;
}

// Keep the navigation mounted so expanding the sidebar restores both scroll and pagination.
export function DesktopSidebar() {
  const { sidebar, sideWidth } = useStudio();
  return <div className="st-sidebar-pane" data-open={sidebar} inert={!sidebar} aria-hidden={!sidebar}
    style={{ '--st-pane-width':Math.min(420, Math.max(204, sideWidth)) + 'px' } as CSSProperties}>
    <Sidebar/>
  </div>;
}

export function Sidebar() {
  const s = useStudio();
  const [recentLimit, setRecentLimit] = useState(8);
  const {sort, folders}=s;
  const [moving, setMoving] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const located = useRef<string | undefined>(undefined);
  const selectedId = s.page === 'chat' ? s.currentId : undefined;
  useLayoutEffect(() => {
    const root = scroll.current;
    if (!selectedId) { located.current = undefined; return; }
    if (!root || mobile || !s.sidebar || selectedId === located.current) return;
    const current = root.querySelector<HTMLElement>('.st-row-target[aria-current="page"]');
    if (!current) return;
    located.current = selectedId;
    const bounds = root.getBoundingClientRect(), row = current.getBoundingClientRect();
    if (row.top < bounds.top || row.bottom > bounds.bottom) current.scrollIntoView({ block:'nearest' });
  }, [selectedId, s.sidebar, s.recent]);
  const adjust = (width: number) => s.setSideWidth(Math.max(204, Math.min(420, Math.floor(window.innerWidth * .42), width)));
  const pinned = s.pinned.map((id) => s.recent.find((t) => t.session.id === id)).filter((t): t is Thread => Boolean(t));
  const recents = s.recent.filter((t) => !s.pinned.includes(t.session.id) && (t.project.standalone || s.collapsed.includes(t.project.projectId)));

  const menu: Entries = [
    item('home', <House size={16}/>, 'Codex', () => s.open('chat')),
    item('projects', <LibraryBig size={16}/>, '项目库', () => s.open('library')),
    item('skills', <SlidersHorizontal size={16}/>, '技能', () => s.open('skills')),
    item('scheduled', <Clock3 size={16}/>, '定时任务', () => s.open('scheduled')),
    item('archive', <Archive size={16}/>, '已归档', () => s.open('archive')),
    divider,
    item('settings', <Settings size={16}/>, '设置', () => s.setSetting('general'), 'Ctrl+,'),
  ];
  const sortMenu: Entries = [
    item('collapse', <ChevronRight size={16}/>, '折叠所有项目', () => s.setCollapsed(s.folders.map((p) => p.projectId))),
    item('expand', <ChevronDown size={16}/>, '展开所有项目', () => s.setCollapsed([])),
    item('abc', sort === 'name' ? <Check size={16}/> : null, '按名称排序', () => s.changeLayout({type:'sort',sort:'name'})),
    item('server', sort === 'server' ? <Check size={16}/> : null, '按服务器顺序', () => s.changeLayout({type:'sort',sort:'server'})),
    ...(!mobile ? [item('manual', sort === 'manual' ? <Check size={16}/> : null, '自定义排序', () => s.changeLayout({type:'sort',sort:'manual'}), '拖动项目')] : []),
    item('recent', s.showRecent ? <Check size={16}/> : null, '显示最近对话', () => s.setShowRecent((v) => !v)),
    divider,
    item('refresh', <RefreshCw size={16}/>, '刷新项目', () => void s.refresh(true)),
  ];
  const addMenu: Entries = [
    item('file', <FolderPlus size={16}/>, '打开本机文件夹', () => void s.createProject(), 'Ctrl+O'),
    item('remote', <Cloud size={16}/>, '新建远程项目', () => void s.createProject(true)),
  ];
  useEffect(() => {
    if (!moving) return;
    let frame = 0;
    const move = (e: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => adjust(e.clientX - 52));
    };
    const end = (e: Event) => {
      cancelAnimationFrame(frame);
      if (e.type === 'pointerup' && e instanceof PointerEvent) adjust(e.clientX - 52);
      setMoving(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end, { once: true });
    window.addEventListener('blur', end);
    window.addEventListener('pointercancel', end);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('pointercancel', end); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('blur', end); };
  }, [moving]);
  return <aside className={'st-sidebar' + (moving ? ' dragging' : '')} style={{ '--st-rail-width':s.sideWidth + 'px' } as CSSProperties} aria-label="项目和对话">
    <div className="st-sidebar-heading">
      <Dropdown trigger={['click']} menu={{ items:menu }} overlayClassName="st-dropdown">
        <button className="st-product">Codex <ChevronDown size={13}/></button>
      </Dropdown>
      <div className="st-flex"/>
      <ToolButton tip="搜索对话" shortcut={s.settings.searchShortcut} onClick={() => s.setPalette('search')}><Search size={18}/></ToolButton>
      {mobile && <ToolButton tip="收起侧栏" onClick={s.toggleSidebar}><PanelLeft size={17}/></ToolButton>}
    </div>
    <button className={'st-new' + (!s.currentId && s.page === 'chat' ? ' selected' : '')} onClick={() => s.newChat()}><SquarePen size={18}/><span>新对话</span><kbd>Ctrl N</kbd></button>
    <div className="st-side-scroll" ref={scroll}>
      {!!pinned.length && <section><div className="st-section">已置顶</div>{pinned.map((t) => <ThreadRow key={t.session.id} t={t} top/>)}</section>}
      <section>
        <div className="st-section"><span>项目</span><div className="st-flex"/>
          {!mobile && s.capabilities?.serverOnly ? <Dropdown trigger={['click']} menu={{ items:addMenu }} overlayClassName="st-dropdown">
            <button className="st-row-tool" aria-label="添加项目" title="添加项目"><FolderPlus size={15}/></button>
          </Dropdown> :
            <button className="st-row-tool" aria-label="添加项目" title="添加项目" onClick={() => void s.createProject()}><FolderPlus size={15}/></button>}
          <Dropdown trigger={['click']} menu={{ items:sortMenu }} overlayClassName="st-dropdown"><button className="st-row-tool" aria-label="项目显示选项"><ListFilter size={15}/></button></Dropdown>
        </div>
        {folders.map((p) => <FolderRow project={p} key={p.projectId}/>)}
        {s.loading && !folders.length && <div className="st-loading"><LoaderCircle size={15} className="st-spin"/>正在读取项目</div>}
        {s.listError && <Tooltip title={s.listError}><button className="st-add" onClick={() => void s.refresh(true)}><RefreshCw size={15}/>读取失败，重试</button></Tooltip>}
        {!s.loading && !folders.length && !s.listError && <button className="st-add" onClick={() => void s.createProject()}><Plus size={17}/>添加项目</button>}
      </section>
      {s.showRecent && (recents.length > 0 || s.standalone) && <section>
        <div className="st-section">最近<div className="st-flex"/>
          {s.standalone && <button className="st-row-tool" aria-label="新建独立对话" title="新建独立对话 (Ctrl+Alt+O)" onClick={s.newStandalone}><SquarePen size={15}/></button>}</div>
        {!recents.length && s.standalone && <button className="st-add" onClick={s.newStandalone}><Plus size={16}/>无项目对话</button>}
        {recents.slice(0,recentLimit).map((t) => <ThreadRow key={t.session.id} t={t} top/>)}
        {recents.length > recentLimit && <button className="st-expand no-indent" onClick={() => setRecentLimit((v) => v + 20)}>显示更多</button>}
      </section>}
    </div>
    <HostState/>
    {!mobile && <div role="separator" aria-orientation="vertical" aria-label="调整侧栏宽度" className="st-side-handle" onDoubleClick={() => s.setSideWidth(250)}
      tabIndex={0} aria-valuemin={204} aria-valuemax={420} aria-valuenow={Math.max(204,Math.min(420,s.sideWidth))}
      onKeyDown={(e) => {
        if (!['ArrowLeft','ArrowRight','Home','End','Enter'].includes(e.key)) return;
        e.preventDefault();
        const step = (e.shiftKey ? 32 : 8) * (e.key === 'ArrowLeft' ? -1 : 1);
        adjust(e.key === 'Home' ? 204 : e.key === 'End' ? 420 : e.key === 'Enter' ? 250 : s.sideWidth + step);
      }}
      onPointerDown={(e) => { if (e.button === 0) { e.preventDefault(); setMoving(true); } }}/>}
  </aside>;
}

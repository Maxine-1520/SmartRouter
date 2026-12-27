import { App as AntApp, Button, DatePicker, Dropdown, Input, Modal, Select, Spin, Tooltip } from 'antd';
import {
  Archive, ArchiveRestore, ArrowLeft, Bell, CalendarClock, CheckCircle2, CircleAlert, Clock3, Cloud, Ellipsis,
  Folder, FolderOpen, FolderPlus, LoaderCircle, MessageSquare, PanelLeft, Plus, RefreshCw, Search, Server, Trash2,
} from 'lucide-react';
import dayjs, { type Dayjs } from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import type { ArchivedSession, Project, ScheduledMessage } from '@shared/types';
import { bridge, mobile, useStudio } from './controller';
import { projectMenu, threadMenu } from '../components/Sidebar';
import { relativeTime, sessionTitle } from './model';
import { Skills } from './Skills';
import { Placeholder, ToolButton } from './ui';
import { cleanError } from '../util';

export function FeaturePage() {
  const s = useStudio();
  return <>
    <header className="st-main-head">
      {mobile && <ToolButton tip="展开侧栏" onClick={s.toggleSidebar}><PanelLeft size={18}/></ToolButton>}
      <button className="st-back" onClick={() => s.open('chat')}><ArrowLeft size={16}/>返回对话</button>
    </header>
    <div className="st-page-scroll" key={s.page}>
      <div className="st-page">
        {!s.online ? <Placeholder icon={<Server size={30}/>} title="连接你的服务器" description={s.conn.error || '连接 SmartRouter 网关后即可查看项目和任务。'}>
          <Button type="primary" onClick={s.manageKeys}>管理连接</Button>
        </Placeholder>
        : s.page === 'skills' ? <Skills/> : s.page === 'library' ? <Library/> : s.page === 'scheduled' ? <Scheduled/> :
          s.page === 'activity' ? <Activity/> : <ArchivePage/>}
      </div>
    </div>
  </>;
}

function Library() {
  const s = useStudio();
  const [query, setQuery] = useState('');
  const list = s.folders.filter((p) => (p.displayName + ' ' + (p.localFolder ?? '')).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <>
    <div className="st-page-heading"><h1>项目</h1>
      <div className="st-actions">
        {!mobile && s.capabilities?.serverOnly && <Button icon={<Cloud size={15}/>} onClick={() => void s.createProject(true)}>新建远程项目</Button>}
        <Button type="primary" icon={<FolderPlus size={15}/>} onClick={() => void s.createProject()}>{mobile ? '新建项目' : '打开文件夹'}</Button>
      </div>
    </div>
    <div className="st-filters">
      <Input allowClear value={query} onChange={(e) => setQuery(e.target.value)} prefix={<Search size={15}/>} placeholder="搜索名称或文件夹"/>
      <button className="st-inline" onClick={() => s.open('archive')}><Archive size={15}/>已归档</button>
    </div>
    {s.loading && !list.length ? <Spin/> : !list.length ? <Placeholder icon={<FolderOpen size={28}/>} title={query ? '没有匹配的项目' : '还没有项目'}
      description={query ? undefined : '打开文件夹，在一个项目里处理多段对话。'}/> :
      <div className="st-grid-list">{list.map((p) => <div className="st-list-row" key={p.projectId}>
        <button className="st-list-target" onClick={() => s.newChat(p.projectId)}>
          {p.serverOnly ? <Cloud size={20}/> : <Folder size={20}/>}
          <span><b>{p.displayName}</b><small>{p.localFolder ?? (p.serverOnly ? 'VPS' : '未绑定本机文件夹')}</small></span>
        </button>
        {p.projectId === s.project?.projectId && <span className="st-current">当前项目</span>}
        <ToolButton tip="新对话" onClick={() => s.newChat(p.projectId)}><Plus size={17}/></ToolButton>
        <Dropdown menu={{ items:projectMenu(s,p) }} trigger={['click']} overlayClassName="st-dropdown">
          <button className="st-icon" aria-label={'项目选项 · ' + p.displayName}><Ellipsis size={18}/></button>
        </Dropdown>
      </div>)}</div>}
  </>;
}

function Activity() {
  const s = useStudio();
  const [show, setShow] = useState<'all'|'active'|'unread'>('all');
  const active = new Set(s.running.map((r) => r.sessionId));
  const list = s.recent.filter((t) => show === 'all' || (show === 'active' ? active.has(t.session.id) : s.unread.includes(t.session.id)));
  return <>
    <div className="st-page-heading"><div><h1>活动</h1><p>{active.size} 个正在运行 · {s.unread.length} 个未读</p></div>
      <ToolButton tip="刷新" onClick={() => void s.refresh(true)}><RefreshCw size={17}/></ToolButton></div>
    <div className="st-filters"><div className="st-filter-group">
      {(['all','active','unread'] as const).map((v) => <button key={v} aria-pressed={v === show} onClick={() => setShow(v)}>{{all:'全部',active:'运行中',unread:'未读'}[v]}</button>)}
    </div></div>
    {list.length ? <div className="st-grid-list">{list.map((t) => <div className="st-list-row" key={t.session.id}>
      <button className="st-list-target" onClick={() => s.openThread(t.project.projectId,t.session.id)}>
        {active.has(t.session.id) ? <LoaderCircle className="st-spin" size={17}/> : s.unread.includes(t.session.id) ? <CheckCircle2 size={18} color="var(--green)"/> : <MessageSquare size={17}/>}
        <span><b>{sessionTitle(t.session)}</b><small>{t.project.displayName}
          {active.has(t.session.id) ? ' · 运行中' : s.unread.includes(t.session.id) ? ' · 未读' : ''}</small></span>
      </button>
      <time>{relativeTime(t.session.lastActivity)}</time>
      <Dropdown menu={{ items:threadMenu(s,t) }} trigger={['click']} overlayClassName="st-dropdown">
        <button className="st-icon" aria-label="对话选项"><Ellipsis size={17}/></button>
      </Dropdown>
    </div>)}</div> : <Placeholder icon={<Bell size={26}/>} title={show === 'active' ? '没有正在运行的任务' : show === 'unread' ? '没有未读对话' : '还没有活动'}/>}
  </>;
}

function Scheduled() {
  const s = useStudio();
  const { message, modal } = AntApp.useApp();
  const [scheduled, setList] = useState<ScheduledMessage[]>();
  const [error,setError] = useState('');
  const [create,setCreate] = useState(false);
  const [saving,setSaving] = useState(false);
  const [text,setText] = useState('');
  const [date,setDate] = useState<Dayjs | null>(null);
  const [target,setTarget] = useState<string | undefined>(s.currentId);
  const load = useCallback(async () => {
    setError('');
    try { setList(await bridge.api.scheduled()); } catch(e) { setError(cleanError(e)); }
  },[]);
  useEffect(() => {
    void load();
    const off = bridge.chat.onFrame((f) => { if (f.kind === 'scheduled_messages_changed') void load(); });
    const timer = setInterval(() => void load(),60_000);
    return () => { off(); clearInterval(timer); };
  }, [load]);
  const submit = async () => {
    if (!target || !text.trim() || !date || saving) return;
    if (date.isBefore(dayjs().add(30,'second')) || date.isAfter(dayjs().add(365,'day'))) { message.warning('请选择 30 秒后、365 天以内的时间'); return; }
    setSaving(true);
    try {
      await bridge.api.schedule(target,text.trim(),date.toISOString(),{ permissionMode:'acceptEdits' });
      setCreate(false); setText(''); setDate(null); message.success('已创建定时任务'); await load();
    } catch (e) { s.showError(e); } finally { setSaving(false); }
  };
  const cancel = async (m:ScheduledMessage) => {
    const ok = await modal.confirm({ title: m.status === 'failed' ? '清除失败提醒？' : '取消这条定时消息？', content:m.content.slice(0,120), okText:'确认', cancelText:'返回' });
    if (!ok) return;
    try { await bridge.api.cancelScheduled(m.sessionId,m.id); await load(); } catch (e) { s.showError(e); }
  };
  const tasks = (scheduled ?? []).filter((m) => m.status === 'pending' || m.status === 'failed').sort((a,b) => a.scheduledFor.localeCompare(b.scheduledFor));
  return <>
    <div className="st-page-heading">
      <div><h1>定时任务</h1><p>由 VPS 在指定时间向对话发送一次消息</p></div>
      <div className="st-actions"><ToolButton tip="刷新" onClick={() => void load()}><RefreshCw size={16}/></ToolButton>
        <Button type="primary" icon={<Plus size={15}/>} onClick={() => setCreate(true)} disabled={!s.recent.length}>新建任务</Button></div>
    </div>
    {error ? <Placeholder icon={<CircleAlert size={25}/>} title="暂时无法读取任务" description={error}><Button onClick={() => void load()}>重试</Button></Placeholder> :
      !scheduled ? <Spin/> : tasks.length === 0 ? <Placeholder icon={<CalendarClock size={28}/>} title="暂无定时任务" description="可以在已有对话中安排代码检查、生成摘要或跟进工作。">
        {!s.recent.length && <Button onClick={() => s.newChat()}>新对话</Button>}</Placeholder> :
      <div className="st-grid-list">{tasks.map((m) => {
        const t = s.recent.find((v) => v.session.id === m.sessionId);
        return <div key={m.id} className="st-list-row">
          <Tooltip title={m.content}>
            <button className="st-list-target" disabled={!t} onClick={() => t && s.openThread(t.project.projectId,m.sessionId)}>
              {m.status === 'failed' ? <CircleAlert size={18} color="var(--danger)"/> : <Clock3 size={18}/>}
              <span><b>{m.content}</b>{m.fullAccess && <small>旧版完全访问，建议取消后重新安排</small>}<small>{m.status === 'failed' ? '发送失败 · ' + (m.failureReason || '') : dayjs(m.scheduledFor).format('YYYY年M月D日 HH:mm')} {t && ' · ' + t.project.displayName + ' / ' + sessionTitle(t.session)}</small></span>
            </button>
          </Tooltip>
          <ToolButton tip={m.status === 'failed' ? '清除提醒' : '取消任务'} onClick={() => void cancel(m)}><Trash2 size={15}/></ToolButton>
        </div>;
      })}</div>}
    <Modal open={create} title="新建定时任务" okText="创建" cancelText="取消" onOk={() => void submit()} onCancel={() => !saving && setCreate(false)} confirmLoading={saving}
      okButtonProps={{ disabled:!target || !text.trim() || !date }}>
      <div className="st-field"><label>对话</label><Select showSearch optionFilterProp="label" placeholder="选择对话" value={target} onChange={setTarget}
        options={s.recent.map((t) => ({ value:t.session.id, label:t.project.displayName + ' / ' + sessionTitle(t.session) }))}/></div>
      <div className="st-field"><label>发送时间</label><DatePicker showTime={{format:'HH:mm'}} value={date} onChange={setDate}
        format="YYYY-MM-DD HH:mm" disabledDate={(v) => v.isBefore(dayjs(),'day') || v.isAfter(dayjs().add(365,'day'),'day')}/></div>
      <div className="st-field"><label>消息</label><Input.TextArea value={text} onChange={(e) => setText(e.target.value)} autoSize={{minRows:4,maxRows:10}} maxLength={90000} placeholder="希望 Codex 完成什么任务？"/></div>
      <p className="st-hint">按本机时间发送，到点会中断此对话正在执行的任务。此处创建的任务使用 VPS 工作区写入权限。</p>
    </Modal>
  </>;
}

function ArchivePage() {
  const s = useStudio();
  const [data,setData] = useState<{sessions:ArchivedSession[];projects:Project[]}>();
  const [error,setError] = useState('');
  const [working,setWorking] = useState('');
  const supported = !!(s.capabilities?.archiveRestore && bridge.api.archivedSessions && bridge.api.archivedProjects);
  const load = useCallback(async () => {
    if (!supported) return;
    setError('');
    try {
      const [sessions,projects] = await Promise.all([bridge.api.archivedSessions!(),bridge.api.archivedProjects!()]);
      setData({ sessions,projects });
    } catch (e) { setError(cleanError(e)); }
  },[supported]);
  useEffect(() => { void load(); },[load]);
  const restore = async (id:string,type:'project'|'session') => {
    if (working) return;
    setWorking(id);
    try {
      if (type === 'project') await bridge.api.restoreProject!(id);
      else await bridge.api.restoreSession!(id);
      await Promise.all([load(),s.refresh(true)]);
    } catch(e) { s.showError(e); }
    finally { setWorking(''); }
  };
  return <>
    <div className="st-page-heading"><h1>已归档</h1>{supported && <ToolButton tip="刷新" onClick={() => void load()}><RefreshCw size={17}/></ToolButton>}</div>
    {!supported ? <Placeholder icon={<Archive size={26}/>} title="当前网关未提供归档恢复" description="更新至 SmartRouter 网关 0.40.0 或更高版本后，可在这里恢复项目和对话。"/> :
      error ? <Placeholder icon={<CircleAlert size={25}/>} title="读取归档失败" description={error}><Button onClick={() => void load()}>重试</Button></Placeholder> :
      !data ? <Spin/> : !data.projects.length && !data.sessions.length ? <Placeholder icon={<Archive size={25}/>} title="没有已归档的内容"/> : <>
        {!!data.projects.length && <h2>项目</h2>}
        {data.projects.map((p) => <div key={p.projectId} className="st-list-row">
          <Folder size={18}/><span className="st-flex st-cut">{p.displayName}</span>
          <Button loading={working === p.projectId} disabled={!!working} onClick={() => void restore(p.projectId,'project')} icon={<ArchiveRestore size={16}/>}>恢复项目</Button>
        </div>)}
        {!!data.sessions.length && <h2>对话</h2>}
        {data.sessions.map((v) => <div key={v.sessionId} className="st-list-row">
          <MessageSquare size={16}/><span className="st-flex st-cut">{v.sessionTitle || '新对话'}<small>{v.projectDisplayName}</small></span>
          <Button loading={working === v.sessionId} disabled={v.isProjectArchived || !!working} onClick={() => void restore(v.sessionId,'session')}>{v.isProjectArchived ? '请先恢复项目' : '恢复对话'}</Button>
        </div>)}
      </>}
  </>;
}

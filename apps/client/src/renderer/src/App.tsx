import { App as AntApp, Dropdown } from 'antd';
import { ArrowLeft, ArrowRight, ChevronLeft, Ellipsis, Globe, LoaderCircle, MessageSquarePlus, PanelLeft, Search, SquarePen } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { ConnState } from '@shared/types';
import { ContextPolicy } from './context/ContextPolicy';
import { ChatView } from './components/ChatView';
import { KeyManager } from './components/KeyManager';
import { DesktopSidebar, Rail, Sidebar, threadMenu } from './components/Sidebar';
import { SettingsModal } from './components/SettingsModal';
import { installChatCopyHandler } from './rich/copyAsWord';
import { bridge, mobile, Studio, useController, useStudio } from './shell/controller';
import { sessionTitle, standaloneDraft } from './shell/model';
import { SideConversation, AskInSideChat } from './shell/SideConversation';
import { BrowserPreview } from './browserPreview';
import { ProjectPicker, TextDialog, ToolButton } from './shell/ui';
import { CommandMenu } from './shell/CommandMenu';
import { FeaturePage } from './shell/FeaturePage';
import { WorkspaceProvider, WorkspaceLayout, WorkspaceTools, WorkspaceBranch, WorkspaceChanges, useWorkspace } from './workspace';
import { cleanError } from './util';

const empty: ConnState = { status:'disconnected', keyId:null, attempts:0, outbox:0 };

export function App() {
  const { message } = AntApp.useApp();
  const [conn, setConn] = useState<ConnState>(empty);
  const [keys, setKeys] = useState(false);
  const manageKeys = useCallback(() => setKeys(true), []);
  useEffect(() => {
    let touched = false;
    const off = bridge.conn.onState((state) => { touched = true; setConn(state); });
    void bridge.conn.state().then((state) => { if (!touched) setConn(state); }, (e) => message.error(cleanError(e)));
    const uninstall = installChatCopyHandler();
    return () => { touched = true; off(); uninstall?.(); };
  }, [message]);
  return <>
    <Desktop key={JSON.stringify([conn.keyId,conn.gatewayOrigin])} conn={conn} manageKeys={manageKeys}/>
    <KeyManager open={keys} conn={conn} onClose={() => setKeys(false)}/>
  </>;
}

function Desktop({ conn, manageKeys }: { conn:ConnState; manageKeys():void }) {
  const s = useController(conn, manageKeys);
  return <Studio.Provider value={s}>
    <ContextPolicy owner={conn.keyId} supported={!mobile && !!s.capabilities?.contextWindow}
      show={mobile ? undefined : () => s.setSetting('context')} visible={s.setting === 'context'}>
    <WorkspaceProvider project={s.project} conn={conn} sessionId={s.currentId} onProjectCreated={s.addProject}>
      <div className={'st-app' + (mobile ? ' st-mobile' : '')}>
        <WindowBar/>
        <div className="st-root">
          {!mobile && <Rail/>}
          {!mobile && <DesktopSidebar/>}
          {mobile && s.drawer && <>
            <button aria-label="关闭侧栏" className="st-drawer-mask" onClick={s.toggleSidebar}/>
            <div className="st-drawer"><Rail/><Sidebar/></div>
          </>}
          <main className="st-main">
            {s.page === 'chat' ? <ChatWorkspace/> : <FeaturePage/>}
          </main>
        </div>
        {s.accessDialog}
        <SettingsModal/>
        <CommandMenu/>
        <TextDialog/>
      </div>
    </WorkspaceProvider>
    </ContextPolicy>
  </Studio.Provider>;
}

function WindowBar() {
  const s = useStudio();
  if (mobile) return null;
  return <div className="st-window">
    <ToolButton tip={s.sidebar ? '收起侧栏' : '展开侧栏'} shortcut="Ctrl+B" onClick={s.toggleSidebar}><PanelLeft size={17}/></ToolButton>
    <ToolButton tip="后退" shortcut="Ctrl+[" disabled={s.history.at <= 0} onClick={() => s.step(-1)}><ArrowLeft size={16}/></ToolButton>
    <ToolButton tip="前进" shortcut="Ctrl+]" disabled={s.history.at === s.history.entries.length - 1} onClick={() => s.step(1)}><ArrowRight size={16}/></ToolButton>
    {!s.sidebar && <><ToolButton tip="新对话" shortcut="Ctrl+N" onClick={() => s.newChat()}><SquarePen size={16}/></ToolButton>
      <ToolButton tip="搜索对话" shortcut={s.settings.searchShortcut} onClick={() => s.setPalette('search')}><Search size={16}/></ToolButton></>}
    <span className="st-flex"/>
    {(s.conn.status === 'reconnecting' || s.conn.outbox > 0) && <button className="st-window-connection" onClick={() => s.setSetting('connection')}>
      <LoaderCircle size={13} className="st-spin"/>{s.conn.status === 'reconnecting' ? '正在重新连接' : s.conn.outbox + ' 条待发送'}
    </button>}
  </div>;
}

export function MobileMenu() {
  const s = useStudio();
  return mobile ? <ToolButton tip="展开侧栏" onClick={s.toggleSidebar}><PanelLeft size={19}/></ToolButton> : null;
}

function ChatWorkspace() {
  const s = useStudio();
  const ws = useWorkspace();
  const id = s.currentId;
  const previewWasOpen = s.preview;
  useEffect(() => {
    if (ws.panel && previewWasOpen) s.closePreview();
  }, [ws.panel]);
  useEffect(() => {
    if (s.preview && ws.panel) ws.closePanel();
  }, [s.preview]);
  const projectId = s.project?.projectId;
  const thread = s.current && s.project ? { project:s.project, session:s.current } : undefined;
  return <>
    <header className="st-main-head">
      <MobileMenu/>
      {id && <>
        {mobile && <ToolButton tip="返回" onClick={() => s.history.at ? s.step(-1) : s.newChat()}><ChevronLeft size={18}/></ToolButton>}
        {thread ? <button type="button" className="st-main-title st-cut" title={sessionTitle(thread.session) + ' · 重命名'}
          aria-label={'重命名对话 · ' + sessionTitle(thread.session)} onClick={() => void s.sessionAction('rename', thread)}>
          {sessionTitle(thread.session)}</button> : <span className="st-main-title st-cut">新对话</span>}
        <span className="st-head-project st-cut" title={s.project?.localFolder ?? ''}>{s.project?.displayName}</span>
        {thread && <Dropdown menu={{ items:threadMenu(s,thread) }} trigger={['click']} overlayClassName="st-dropdown">
          <button className="st-icon" aria-label="对话选项"><Ellipsis size={17}/></button>
        </Dropdown>}
      </>}
      <div className="st-flex"/>
      {!mobile && window.localPreview && <ToolButton tip={s.preview ? '关闭浏览器' : '打开浏览器'} shortcut="Ctrl+T" active={s.preview} onClick={s.togglePreview}><Globe size={16}/></ToolButton>}
      {!mobile && id && s.online && <ToolButton tip={s.sideChat ? '关闭侧边对话' : '打开侧边对话'} active={!!s.sideChat}
        shortcut="Ctrl+Alt+S" onClick={() => s.openSide()}><MessageSquarePlus size={16}/></ToolButton>}
      {!mobile && <WorkspaceTools/>}
    </header>
    <WorkspaceLayout>
      <div className="st-conversations">
      <ChatView needTitle={!!thread && sessionTitle(thread.session) === '新对话'} onFirstPrompt={s.onFirstPrompt} persistentMode={s.settings.persistentMode} chooseLocalAccess={s.chooseLocalAccess}
        projectAccess={s.projectAccess} rememberAccess={s.rememberAccess} draftId={projectId} project={s.project} sessionId={id} conn={s.conn} shortcuts={s.settings.shortcuts} followUp={s.settings.followUp}
        changes={!mobile && <WorkspaceChanges/>} providerReady={s.provider?.ready} onChanged={s.refresh} createStandalone={projectId === standaloneDraft.projectId ? s.createStandalone : undefined}
        onCreated={(newId, actual = projectId) => { if (actual) s.go({page:'chat',projectId:actual,sessionId:newId}); void s.refresh(); }}
        projectPicker={<ProjectPicker/>} footerExtra={!mobile && <WorkspaceBranch/>} onRunningChange={s.setBusy}
        onNew={() => s.newChat()} onStandalone={s.standalone ? s.newStandalone : undefined}
        onSide={!mobile && s.online && s.project ? (text) => s.openSide(true, text) : undefined} onSkills={() => s.open('skills')} onMcp={s.capabilities?.mcpStatus && window.claudefans.platform !== 'mobile' ? () => s.setSetting('mcp') : undefined} onSettings={() => s.setSetting('general')}
        onConnect={() => s.online ? s.setSetting('connection') : s.manageKeys()} onSelectProject={() => s.projects.length ? s.setPalette('project') : void s.createProject()}
        onFiles={ws.ref ? ws.openFiles : undefined} onQuickOpen={ws.ref ? ws.openQuickOpen : undefined}
        onGitHistory={ws.repo?.head ? ws.openHistory : undefined}
        onBranch={ws.repo?.head ? () => ws.openDialog('createBranch') : undefined}
        onCommit={ws.repo ? () => ws.openDialog('commit') : undefined}
        onWorktree={ws.repo?.head ? () => ws.openDialog('worktree') : undefined}
        onBrowser={!mobile && window.localPreview ? () => { if (!s.preview) s.togglePreview(); } : undefined}
        onReview={ws.ref ? ws.openReview : undefined} onOpenTerminal={ws.ref ? ws.openTerminal : undefined} onSessionAction={(action,anchor) => void s.sessionAction(action, undefined, anchor)}
        onUsage={() => s.setSetting('usage')} capabilities={s.capabilities} seed={s.seed} skills={s.skills.filter((v) => v.enabled)}/>
      {!mobile && s.preview && <BrowserPreview contextId={JSON.stringify([s.conn.keyId, s.project?.projectId, id])} onClose={s.closePreview}/>}
      {!mobile && !s.preview && <AskInSideChat/>}
      {!mobile && s.sideChat && <SideConversation key={s.sideChat.parent} side={s.sideChat}/>}
      </div>
    </WorkspaceLayout>
  </>;
}

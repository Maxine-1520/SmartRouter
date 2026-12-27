import { Modal } from 'antd';
import {
  Archive, ArrowDown, ArrowUp, Bell, BookOpen, CircleCheck, Clock3, Command, CornerDownLeft, FileCode2,
  Files, Folder, FolderOpen, Gauge, GitCompareArrows, KeyRound, Keyboard, LoaderCircle, MessageCircle,
  PanelLeft, Search, Server, Settings, SquarePen, Terminal, type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { SearchResult } from '@shared/types';
import { bridge, mobile, useStudio } from './controller';
import { sessionTitle } from './model';
import { useWorkspace } from '../workspace';
import { searchShortcut } from '@shared/searchShortcut';
import { cleanError } from '../util';

export const shortcuts = [
  ['撤销或重做侧栏更改','Ctrl+Z  /  Ctrl+Y'], ['移动项目或置顶对话','Alt+Shift+↑↓'], ['关闭其他文件标签','Ctrl+Alt+W'],
  ['打开命令菜单', 'Ctrl+K  /  Ctrl+Shift+P'], ['打开设置', 'Ctrl+,'], ['显示键盘快捷键', 'Ctrl+/'],
  ['打开文件夹','Ctrl+O'], ['新对话','Ctrl+N'], ['切换侧栏','Ctrl+B'], ['后退 / 前进','Ctrl+[  /  Ctrl+]'],
  ['打开本机浏览器','Ctrl+T'], ['聚焦地址栏或跳转行','Ctrl+L'], ['刷新预览','Ctrl+R'], ['切换浏览器评论模式','Ctrl+Shift+.'],
  ['切换全屏','F11'], ['关闭标签页或窗口','Ctrl+W  /  Ctrl+F4'], ['重新打开已关闭文件','Ctrl+Shift+T'], ['退出','Ctrl+Q'],
  ['复制对话链接','Ctrl+Alt+L'], ['最近对话 1–6','Ctrl+Alt+1–6'], ['切换至 Codex','Alt+3'],
  ['新建独立对话','Ctrl+Alt+O'], ['侧边对话','Ctrl+Alt+S'], ['项目选择器','Ctrl+Alt+Shift+O'],
  ['清除全部未读','Shift+Esc'], ['切换计划模式','Shift+Tab'], ['打开最近模型','Alt+M'], ['复制工作目录','Ctrl+Shift+C'],
  ['切换工作区布局','Ctrl+Shift+B'], ['切换工作区全屏','Ctrl+Shift+F'], ['显示或隐藏工作区','Ctrl+Alt+B'],
  ['切换最近对话','Ctrl+Tab  /  Ctrl+Shift+Tab'], ['跳至对话 1–9','Ctrl+1–9'], ['活动','Ctrl+Alt+U'],
  ['置顶或取消置顶','Ctrl+Alt+P'], ['重命名对话','Ctrl+Alt+R'], ['归档对话','Ctrl+Shift+A'],
  ['标为未读','Ctrl+Shift+U'], ['在对话或当前文件中查找','Ctrl+F'], ['选择推理强度','Ctrl+Shift+M'],
  ['搜索文件','Ctrl+P'], ['切换文件树','Ctrl+Shift+E'], ['审查更改','Ctrl+Shift+G'],
  ['切换终端','Ctrl+`'], ['切换底部面板','Ctrl+J'], ['增大 / 减小字号','Ctrl++  /  Ctrl+-'], ['恢复字号','Ctrl+0'],
] as const;

function useShortcuts() {
  const s = useStudio();
  const workspace = useWorkspace();
  useEffect(() => {
    if (mobile) return;
    const modalOpen = () => !!document.querySelector('.ant-modal-wrap:not([style*="display: none"])');
    const keyDown = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || (e.target as HTMLElement)?.closest?.('.xterm, .ws-term-host')) return;
      if (modalOpen()) return;
      const key = e.key.toLowerCase();
      if (key === 'f11') { e.preventDefault(); if (!e.repeat) void bridge.app.windowAction?.('fullscreen'); return; }
      if (!e.ctrlKey && e.altKey && key === '3') { e.preventDefault(); s.open('chat'); return; }
      if (s.setting && key === 'escape') { s.setSetting(null); return; }
      if (!s.palette && !s.input && !s.setting && e.shiftKey && key === 'escape') {
        e.preventDefault(); s.clearUnread(); return;
      }
      if (!e.ctrlKey && !e.metaKey) return;
      const run = (fn: () => void) => { e.preventDefault(); if (!e.repeat) fn(); };
      if (key === ',' && !e.altKey) return run(() => s.setSetting('general'));
      if (key === '/' && !e.altKey) return run(() => s.setSetting('shortcuts'));
      if (s.setting || s.input || s.palette) return;
      if (s.settings.searchShortcut && searchShortcut(e) === s.settings.searchShortcut) return run(() => s.setPalette('search'));
      if (!e.altKey && (key === 'z' || key === 'y') &&
          !(e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"], [role="textbox"]'))) {
        const redo = key === 'y' || e.shiftKey;
        if (redo ? s.canRedo : s.canUndo) return run(() => s.changeLayout({type:redo ? 'redo' : 'undo'}));
      }
      if ((key === 'k' && !e.altKey) || (e.shiftKey && key === 'p')) return run(() => s.setPalette('command'));
      if (key === 'l' && e.altKey && !e.shiftKey && s.currentId) return run(() => void s.copyLink(s.project?.projectId,s.currentId));
      if (key === 't' && !e.shiftKey && !e.altKey && s.page === 'chat' && window.localPreview) return run(s.togglePreview);
      if (key === 'q' && !e.altKey) return run(() => void s.requestClose(true));
      if (!e.altKey && !e.shiftKey && (key === 'w' || key === 'f4')) {
        if (workspace.quick || workspace.dialog || (e.target as HTMLElement)?.closest?.('.ws-editor')) return;
        if (s.preview) return run(s.closePreview);
        if (s.sideChat) return run(s.closeSide);
        if (workspace.panel && s.page === 'chat') return run(workspace.closePanel);
        if (s.page !== 'chat') return run(() => s.open('chat'));
        return run(() => void s.requestClose(false));
      }
      if (key === 'o' && e.altKey && e.shiftKey) return run(() => s.setPalette('project'));
      if (key === 'o' && e.altKey && !e.shiftKey) return run(s.newStandalone);
      if (key === 's' && e.altKey && !e.shiftKey && s.page === 'chat') return run(() => s.openSide());
      if (key === 'c' && e.shiftKey && !e.altKey && s.project) {
        const path = s.project.localFolder || s.project.path;
        if (path) return run(() => void navigator.clipboard.writeText(path).catch(s.showError));
      }
      if ((key === 'n' && !e.shiftKey) || (key === 'o' && e.shiftKey)) return run(() => s.newChat());
      if (key === 'o' && !e.altKey) return run(() => void s.createProject());
      if ((key === 'b' && !e.altKey && !e.shiftKey) || (key === 's' && e.shiftKey)) return run(s.toggleSidebar);
      if (!e.shiftKey && (key === '[' || key === ']')) return run(() => s.step(key === '[' ? -1 : 1));
      if (key === 'u' && e.altKey) return run(() => s.open(s.page === 'activity' ? 'chat' : 'activity'));
      if (s.currentId && s.page === 'chat') {
        if (key === 'p' && e.altKey) return run(() => void s.sessionAction('pin'));
        if (key === 'r' && e.altKey) return run(() => void s.sessionAction('rename'));
        if (key === 'a' && e.shiftKey) return run(() => void s.sessionAction('archive'));
        if (key === 'u' && e.shiftKey) return run(() => void s.sessionAction('unread'));
      }
      if (['+', '=', '-', '0'].includes(key)) {
        const size = key === '0' ? 15 : s.settings.fontSize + (key === '-' ? -1 : 1);
        return run(() => void s.saveSettings({ fontSize:size }));
      }
      if (!s.recent.length) return;
      const n = s.recent.length;
      const move = (index:number) => {
        const t = s.recent[index];
        if (t) run(() => s.openThread(t.project.projectId, t.session.id));
      };
      if (/^[1-9]$/.test(key)) return move(Number(key) - 1);
      if (key === 'a' && e.altKey) return move(s.recent.findIndex((t) => s.unread.includes(t.session.id)));
      if (key === 'tab' || key === 'pageup' || key === 'pagedown' || (e.shiftKey && ['BracketLeft','BracketRight'].includes(e.code))) {
        const prev = key === 'pageup' || (key === 'tab' && e.shiftKey) || e.code === 'BracketLeft';
        const index = s.recent.findIndex((t) => t.session.id === s.currentId);
        move((index < 0 ? prev ? n - 1 : 0 : index + (prev ? -1 : 1) + n) % n);
      }
    };
    const mouse = (e: MouseEvent) => {
      if (e.defaultPrevented || (e.button !== 3 && e.button !== 4)) return;
      // Back/Forward must not unmount a project or discard unsaved edits
      // underneath an editor, access prompt or confirmation dialog.
      e.preventDefault();
      if (!s.setting && !s.palette && !s.input && !modalOpen() && !document.querySelector('.ws-edit')) s.step(e.button === 3 ? -1 : 1);
    };
    window.addEventListener('keydown', keyDown);
    window.addEventListener('mouseup', mouse);
    return () => { window.removeEventListener('keydown', keyDown); window.removeEventListener('mouseup', mouse); };
  }, [s, workspace]);
}

type Row = { id:string; title:string; group:string; detail?:string; icon:LucideIcon; keys?:string; keywords?:string; action():void };

export function CommandMenu() {
  const s = useStudio();
  const ws = useWorkspace();
  const mode = s.palette;
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [remote, setRemote] = useState<SearchResult[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  useShortcuts();
  useEffect(() => {
    setQuery(''); setIndex(0);
    if (mode) { const id = requestAnimationFrame(() => input.current?.focus()); return () => cancelAnimationFrame(id); }
  }, [mode]);
  useEffect(() => {
    setRemote([]); setPending(false); setError('');
    if (mode !== 'search' || q.length < 2 || !s.online) return;
    let stale = false;
    setPending(true);
    const timer = setTimeout(() => {
      void bridge.api.search(q).then((data) => { if (!stale) setRemote(data); }, (e) => { if (!stale) setError(cleanError(e)); })
        .finally(() => { if (!stale) setPending(false); });
    }, 270);
    return () => { stale = true; clearTimeout(timer); };
  }, [mode, q, s.online]);
  useEffect(() => {
    results.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block:'nearest' });
  }, [index, q]);
  if (!mode) return null;
  const close = () => s.setPalette(null);
  const rows: Row[] = [];
  const add = (row:Row) => {
    if (!q || (row.title + ' ' + (row.detail || '') + ' ' + (row.keywords || '')).toLowerCase().includes(q)) rows.push(row);
  };
  const command = (id:string, title:string, icon:LucideIcon, action:() => void, keys?:string, keywords?:string) =>
    add({id, title, icon, group:'命令', action, keys, keywords});
  if (mode === 'command') {
    command('new','新对话', SquarePen, () => s.newChat(), 'Ctrl+N', 'new chat');
    command('search','搜索对话', Search, () => s.setPalette('search'), s.settings.searchShortcut, 'search');
    if (!mobile && s.page === 'chat' && window.localPreview) command('browser',s.preview?'关闭浏览器':'打开浏览器',PanelLeft,s.togglePreview,'Ctrl+T','web preview localhost');
    if (s.standalone) command('standalone','新建独立对话', MessageCircle, s.newStandalone, 'Ctrl+Alt+O', 'standalone no project');
    if (!mobile && s.page === 'chat' && s.online && s.project) command('side',s.sideChat?'关闭侧边对话':'打开侧边对话', MessageCircle, () => s.openSide(), 'Ctrl+Alt+S', 'side chat');
    if (s.currentId && !mobile) command('link','复制对话链接', MessageCircle, () => void s.copyLink(s.project?.projectId,s.currentId),'Ctrl+Alt+L');
    if (s.unread.length) command('clear-read','清除全部未读', CircleCheck, s.clearUnread,'Shift+Esc');
    command('sidebar', s.sidebar ? '收起侧栏' : '展开侧栏', PanelLeft, s.toggleSidebar, 'Ctrl+B');
    if (!mobile) command('folder','打开文件夹',FolderOpen,() => void s.createProject(),'Ctrl+O','project open folder');
    command('skill','技能',BookOpen,() => s.open('skills'), undefined,'skills');
    command('schedule','定时任务',Clock3,() => s.open('scheduled'),undefined,'automations scheduled');
    command('activity','活动',Bell,() => s.open('activity'),'Ctrl+Alt+U');
    if (s.page === 'chat' && !mobile && s.project?.localFolder) {
      command('review','审查更改',GitCompareArrows,ws.openReview,'Ctrl+Shift+G','git review diff');
      command('files','文件树',Files,ws.openFiles,'Ctrl+Shift+E','files');
      command('quick','搜索文件',FileCode2,ws.openQuickOpen,'Ctrl+P','files quick');
      if (ws.repo?.head) {
        command('history','查看提交历史',GitCompareArrows,ws.openHistory,undefined,'history git log');
        command('branch','新建分支',GitCompareArrows,() => ws.openDialog('createBranch'),undefined,'git branch');
        command('worktree','创建工作树',GitCompareArrows,() => ws.openDialog('worktree'),undefined,'git worktree');
      }
      if (ws.repo) command('commit','检查并提交更改',GitCompareArrows,() => ws.openDialog('commit'),undefined,'commit git');
      command('terminal','打开终端',Terminal,ws.openTerminal,'Ctrl+`','terminal powershell');
    }
    command('settings','设置',Settings,() => s.setSetting('general'),'Ctrl+,','settings');
    command('keyboard','键盘快捷键',Keyboard,() => s.setSetting('shortcuts'),'Ctrl+/');
    if (!mobile) command('context','模型与上下文',Gauge,() => s.setSetting('context'),undefined,'context window tokens compact model 压缩');
    if (!mobile && s.capabilities?.mcpStatus) command('mcp','MCP 服务器',Server,() => s.setSetting('mcp'),undefined,'tools 工具');
    command('usage','用量与限额',Gauge,() => s.setSetting('usage'),undefined,'quota');
    command('archive','已归档',Archive,() => s.open('archive'));
    command('key','管理连接',KeyRound,s.manageKeys,undefined,'VPS Key');
  }
  if (mode === 'project') {
    command('add',mobile ? '新建项目' : '打开本机文件夹',FolderOpen,() => void s.createProject(),mobile ? undefined : 'Ctrl+O');
    if (!mobile && s.capabilities?.serverOnly) command('cloud','新建远程项目',Server,() => void s.createProject(true));
  }
  const addProjects = () => {
    for (const p of s.folders) add({ id:'p-'+p.projectId, title:p.displayName, detail:p.localFolder || 'VPS', group:'项目', icon:Folder,
      action:() => s.newChat(p.projectId) });
  };
  if (mode !== 'search') addProjects();
  if (mode !== 'project') {
    for (const { project:p, session } of s.recent) {
      if (rows.length >= 150) break;
      add({ id:'s-'+session.id, group:'最近对话', icon:MessageCircle, title:sessionTitle(session), detail:p.displayName, action:() => s.openThread(p.projectId,session.id) });
    }
  }
  const seen = new Set(rows.map((r) => r.id));
  for (const result of remote) {
    const project = s.projects.find((p) => p.projectId === result.projectId);
    if (!project) continue;
    for (const hit of result.sessions) {
      if (seen.has('s-'+hit.sessionId)) continue;
      const found = project.sessions?.find((v) => v.id === hit.sessionId);
      rows.push({ id:'s-'+hit.sessionId, group:'匹配的消息', icon:MessageCircle,
        title:found ? sessionTitle(found) : (hit.snippet || project.displayName),
        detail:found ? hit.snippet || project.displayName : project.displayName, action:() => s.openThread(project.projectId,hit.sessionId) });
      seen.add('s-'+hit.sessionId);
    }
  }
  if (mode === 'search' && q) addProjects();
  const choose = (row?:Row) => { if (row) { close(); row.action(); } };
  const current = Math.min(index, Math.max(0, rows.length - 1));
  const onKey = (e:KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || !rows.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex((current + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
    }
    if (e.key === 'Enter') { e.preventDefault(); choose(rows[current]); }
  };
  const placeholder = mode === 'project' ? '选择项目' : mode === 'search' ? '搜索对话和消息' : '输入命令或搜索…';
  return <Modal open title={null} closable={false} width={610} onCancel={close} footer={null} className="st-palette" afterOpenChange={(v) => v && input.current?.focus()}>
    <div className="st-palette-field">
      {mode === 'command' ? <Command size={19}/> : <Search size={19}/>}
      <input ref={input} autoFocus value={query} placeholder={placeholder} onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
        onKeyDown={onKey} role="combobox" aria-label={placeholder} aria-expanded aria-controls="st-results" aria-activedescendant={rows.length ? 'st-option-' + current : undefined}/>
      {pending ? <LoaderCircle size={17} className="st-spin"/> : <kbd>Esc</kbd>}
    </div>
    <div className="st-palette-rows" ref={results} id="st-results" role="listbox">
      {rows.map((row, i) => <div key={row.id}>
        {rows[i-1]?.group !== row.group && <div className="st-group-label">{row.group}</div>}
        <button tabIndex={-1} id={'st-option-'+i} type="button" role="option" aria-selected={i === current} className="st-option" onMouseMove={() => index !== i && setIndex(i)} onClick={() => choose(row)}>
          <row.icon size={17}/><span className="st-cut">{row.title}</span>
          {row.detail && <small className="st-cut">{row.detail}</small>}
          {row.keys && <kbd>{row.keys}</kbd>}{mode === 'project' && s.project?.projectId && row.id === 'p-'+s.project.projectId && <CircleCheck size={16}/>}
        </button>
      </div>)}
      {error && <div className="st-no-results">{error}</div>}
      {!rows.length && !error && <div className="st-no-results">{pending ? '搜索中…' : '没有匹配结果'}</div>}
    </div>
    <div className="st-palette-help"><ArrowUp size={12}/><ArrowDown size={12}/> 选择 <CornerDownLeft size={13}/> 打开</div>
  </Modal>;
}

import { PendingFiles } from '../workspace/PendingFiles';
import { App as AntApp, Button, Modal, Select, Slider, Switch } from 'antd';
import { Plug, ScanLine, Check, ChevronRight, CircleHelp, Gauge, Keyboard, Laptop, Monitor, Moon, Palette, Server, Settings2, Sun, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { bridge, mobile, useStudio, type SettingsTab } from '../shell/controller';
import { KeyBindings } from '../shell/KeyBindings';
import { alternateShortcut } from '../conversation/thread';
import { useTheme, type ThemeMode } from '../theme';
import { McpPanel } from './McpPanel';
import { ContextSettings } from '../context/ContextSettings';
import { UsagePanel } from './UsagePanel';

declare const __APP_VERSION__: string;
const categories = [
  { id:'general', icon:Settings2, label:'常规' },
  { id:'appearance', icon:Palette, label:'外观' },
  { id:'shortcuts', icon:Keyboard, label:'键盘快捷键' },
  { id:'connection', icon:Server, label:'远程连接' },
  { id:'context', icon:ScanLine, label:'模型与上下文' },
  { id:'mcp', icon:Plug, label:'MCP 服务器' },
  { id:'usage', icon:Gauge, label:'用量与限额' },
  { id:'about', icon:CircleHelp, label:'关于' },
] as const;
export function SettingsModal() {
  const s = useStudio();
  const tab = s.setting;
  if (!tab) return null;
  const close = () => s.setSetting(null);
  return <Modal open title={null} footer={null} width={865} className="st-settings" centered closable={false} onCancel={close}>
    <div className="st-settings-layout">
      <aside className="st-settings-list"><h2>设置</h2>
        {categories.filter(item => (!mobile || item.id !== 'context') && (item.id !== 'mcp' || !mobile && (s.capabilities?.mcpStatus || tab === 'mcp'))).map(({ id,label,icon:Icon }) => <button className="st-settings-link" key={id} aria-current={id === tab ? 'page' : undefined}
          onClick={() => s.setSetting(id)}><Icon size={17}/>{label}</button>)}
      </aside>
      <div className="st-settings-main">
        <div className="st-settings-title"><h2>{categories.find((c) => c.id === tab)?.label}</h2>
          <button aria-label="关闭设置" onClick={close} className="st-icon"><X size={19}/></button></div>
        <div key={tab} className="st-settings-scroll">
          <Panel tab={tab}/>
        </div>
      </div>
    </div>
  </Modal>;
}

function Row({ label, hint, children }: { label:string; hint?:ReactNode; children?:ReactNode }) {
  return <div className="st-setting-row">
    <div><div className="st-setting-name">{label}</div>{hint && <div className="st-hint">{hint}</div>}</div>
    <div className="st-setting-control">{children}</div>
  </div>;
}
function Panel({tab}: {tab:SettingsTab}) {
  const s = useStudio();
  const { message } = AntApp.useApp();
  const v = s.settings;
  const save = s.saveSettings;
  const [initialGpu] = useState(v.hardwareAcceleration);
  switch(tab) {
    case 'general': return <>
      <Row label="工作时发送消息" hint={<>{v.shortcuts.send} 默认{v.followUp === 'queue' ? '加入队列' : '补充到当前任务'}。按 {alternateShortcut(v.shortcuts)} 可仅将这条消息{v.followUp === 'queue' ? '补充到当前任务' : '留到下一轮发送'}。</>}>
        <Select aria-label="工作时发送消息" value={v.followUp || 'steer'} onChange={(followUp) => void save({followUp})}
          options={[{value:'steer',label:'补充当前任务'},{value:'queue',label:'下一轮发送'}]}/>
      </Row>
      {!mobile && <Row label="持续模式" hint="在支持的模型旁显示 ∞ 按钮。持续工作可能消耗更多用量。已开启的对话可在推理滑杆旁退出。">
        <Switch aria-label="持续模式" checked={v.persistentMode ?? false} onChange={(persistentMode) => void save({persistentMode})}/>
      </Row>}
      {!mobile && s.project?.localFolder && <Row label="此项目的访问权限"
        hint={<>{s.project.displayName} · {s.projectAccess === 'bypassPermissions' ? '完全访问' :
          s.projectAccess === 'acceptEdits' ? '工作区写入' : s.projectAccess === 'default' ? '默认权限' : '首次发送时选择'}。在输入框下方切换权限。重置或降低权限后，需要完全访问的待发消息将暂停。</>}>
        <Button disabled={!s.projectAccess} onClick={() => void s.rememberAccess(s.project!,null).catch(s.showError)}>重置选择</Button>
      </Row>}
      {!mobile && <PendingFiles/>}
      <Row label="任务完成通知" hint="窗口在后台时发送系统通知。"><Switch aria-label="任务完成通知" checked={v.notifyOnDone} onChange={(notifyOnDone) => void save({notifyOnDone})}/></Row>
      <Row label="在侧栏显示最近对话"><Switch aria-label="显示最近对话" checked={s.showRecent} onChange={s.setShowRecent}/></Row>
      <Row label="已归档的对话和项目"><Button onClick={() => s.open('archive')}>管理 <ChevronRight size={14}/></Button></Row>
      {!mobile && <Row label="硬件加速" hint="使用显卡渲染界面。更改将在下次启动时生效。">
        {initialGpu !== v.hardwareAcceleration && bridge.app.relaunch && <Button onClick={() => void s.requestClose('restart')}>重启</Button>}
        <Switch aria-label="硬件加速" checked={v.hardwareAcceleration} onChange={(hardwareAcceleration) => void save({hardwareAcceleration})}/>
      </Row>}
      {bridge.app.openDiagnostics && <Row label="诊断记录" hint="查看应用错误和远程连接的诊断记录。">
        <Button onClick={() => void bridge.app.openDiagnostics?.().catch(s.showError)}>打开文件夹</Button>
      </Row>}
    </>;
    case 'appearance': return <Appearance/>;
    case 'shortcuts': return <KeyBindings/>;
    case 'connection': return <Connection/>;
    case 'context': return <ContextSettings/>;
    case 'mcp': return <McpPanel/>;
    case 'usage': return <UsagePanel/>;
    case 'about': return <>
      <div className="st-about"><Monitor size={28}/><div><b>SmartRouter</b><p>版本 {typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '3.1.0'}</p></div></div>
      <Row label="远程 Codex 工作区" hint="由 SmartRouter 网关连接 VPS 上的 Codex。项目目录、Git 和集成终端保留在你的电脑上。"/>
      <Row label="开源许可" hint="GNU AGPL-3.0 · 基于云居一号的 SmartRouter 开发。第三方许可见仓库 NOTICE.md。"/>
      <Row label="产品说明" hint="SmartRouter 是独立客户端。ChatGPT 和 Codex 是 OpenAI 的商标，本软件与 OpenAI 没有关联。"/>
      <Button onClick={() => void navigator.clipboard.writeText('https://github.com/Maxine-1520/SmartRouter').then(() => message.success('已复制仓库地址'),s.showError)}>复制仓库地址</Button>
    </>;
  }
}

function Connection() {
  const s = useStudio();
  const { conn, account } = s;
  const state = { connecting:'连接中',reconnecting:'正在重连',connected:'已连接',disconnected:'未连接' }[conn.status];
  const host = conn.host?.state;
  const hostText = host ? { ready:'已就绪',preparing:'准备中',installing:'正在安装',failed:'连接失败','needs-install':'等待安装',offline:'未连接' }[host] : '未连接';
  return <>
    <Row label={account?.name || '未添加服务器'} hint={account ? account.origin + ' · ' + state : '使用 SmartRouter 管理端签发的 Key 连接 VPS。'}>
      <Button onClick={s.manageKeys}>{account ? '管理连接' : '添加连接'}</Button>
    </Row>
    {conn.error && <p role="alert" className="st-hint">{conn.error}</p>}
    {account && !s.online && <Row label="连接状态" hint={state}><Button onClick={() => void bridge.conn.connect().catch(s.showError)}>重新连接</Button></Row>}
    <Row label="Codex 运行环境" hint={s.online ? s.provider?.reason || (s.provider?.ready ? '已在 VPS 登录。模型和工具由服务器提供。' : '正在检查服务器…') : '连接服务器后检查登录状态。'}>
      <span>{s.online && s.provider?.ready ? '已就绪' : s.online ? '检查连接' : '离线'}</span>
    </Row>
    {!mobile && <Row label="本机远程控制" hint={conn.host?.message || 'SSH 使用当前 Windows 账户的权限，能访问项目目录外的文件。首次安装需要管理员确认。'}>
      {s.online && host === 'needs-install' ? <Button onClick={() => void s.installControl()}>安装</Button> :
        s.online && host === 'failed' && conn.keyId && bridge.conn.retryHost ?
          <Button onClick={() => void bridge.conn.retryHost?.(conn.keyId!).catch(s.showError)}>重试本机连接</Button> : <span>{hostText}</span>}
    </Row>}
    {s.project && <Row label={s.project.displayName} hint={s.project.localFolder || (s.project.serverOnly ? '仅使用 VPS' : '尚未绑定本机文件夹')}>
      {!mobile && !s.project.standalone && <Button onClick={() => void s.bindFolder(s.project!)}>{s.project.localFolder ? '更换文件夹' : '绑定文件夹'}</Button>}
    </Row>}
    <Row label="服务器能力" hint={s.capabilities ? '支持的功能会根据网关版本自动显示。' : '更新网关和 CloudCLI 组件后重新连接，即可检查服务器支持的功能。'}/>
    <div className="st-capabilities">{[
      [s.capabilities?.skills,'技能'], [s.capabilities?.fork,'对话分支'], [s.capabilities?.edit,'编辑消息'],
      [s.capabilities?.archiveRestore,'归档恢复'], [s.capabilities?.serverOnly,'远程项目'], [s.capabilities?.contextWindow,'自定义上下文'], [s.capabilities?.goals,'目标模式'],
      [s.capabilities?.nativeSteer,'原生补充'], [s.capabilities?.nativeSteer,'交互式计划'], [s.capabilities?.compact,'手动压缩'], [s.capabilities?.mcpStatus,'MCP 状态'],
    ].map(([enabled,label]) => <span key={String(label)} data-enabled={!!enabled}>{enabled ? <Check size={14}/> : '—'}{label}</span>)}</div>
  </>;
}

function Appearance() {
  const { mode, setMode } = useTheme();
  const s = useStudio();
  const styles: Array<{ id:ThemeMode; icon:typeof Sun; name:string }> = [
    { id:'system', icon:Laptop, name:'跟随系统' },{ id:'light', icon:Sun, name:'浅色' },{ id:'dark', icon:Moon, name:'深色' },
  ];
  return <>
    <h3>主题</h3>
    <div className="st-themes">{styles.map(({ id, icon:Icon, name }) =>
      <button key={id} className="st-theme-button" aria-pressed={id === mode} onClick={() => setMode(id)}>
        <div className={'st-theme-sample ' + id}><i/><b/><b/><b/><span/></div><span><Icon size={14}/>{name}</span>
      </button>)}</div>
    <Row label="对话字号"><FontSlider setting="fontSize" min={11} max={20}/></Row>
    <Row label="代码字号"><FontSlider setting="codeFontSize" min={10} max={18}/></Row>
    <div className="st-preview"><p>查看项目更改并运行测试。</p><code>git diff --stat</code></div>
    <Button onClick={() => void s.saveSettings({fontSize:15,codeFontSize:13})}>恢复默认字号</Button>
  </>;
}

function FontSlider({ setting,min,max }: {setting:'fontSize'|'codeFontSize';min:number;max:number}) {
  const s = useStudio();
  const [draft,setDraft] = useState<number>();
  const value = draft ?? s.settings[setting];
  return <><Slider min={min} max={max} value={value} onChange={setDraft} onChangeComplete={(v) => void s.saveSettings({[setting]:v}).finally(() => setDraft(undefined))}/><span>{value} px</span></>;
}

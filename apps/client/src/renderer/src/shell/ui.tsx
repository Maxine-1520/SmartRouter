import { App as AntApp, Dropdown, Input, Modal, Tooltip, type MenuProps } from 'antd';
import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Check, ChevronDown, Cloud, Folder, FolderPlus, Plus, Server } from 'lucide-react';
import { cleanError } from '../util';
import { mobile, useStudio } from './controller';

export function ToolButton({ tip, shortcut, active, placement = 'bottom', children, ...props }: {
  tip:string; shortcut?:string; active?:boolean; placement?: 'right' | 'left' | 'top' | 'bottom';
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <Tooltip title={<>{tip}{shortcut && <span className="st-tooltip-key">{shortcut}</span>}</>} mouseEnterDelay={0.45} placement={placement} arrow={false}>
    <button type="button" aria-label={tip} aria-pressed={active} {...props} className={'st-icon' + (active ? ' is-active' : '') + (props.className ? ' ' + props.className : '')}>{children}</button>
  </Tooltip>;
}

export type Entries = NonNullable<MenuProps['items']>;
export const item = (key: string, icon: ReactNode, label: string, act: () => void, shortcut?: string) => ({
  key, icon, onClick: act, label:<span className="st-menu-label">{label}{shortcut && <span className="st-keyhint">{shortcut}</span>}</span>,
});
export const divider = { type: 'divider' as const };

export function ProjectPicker({ compact = false }: { compact?: boolean }) {
  const { online, project, folders:projects, createProject, newChat, manageKeys, capabilities, setPalette, standalone, newStandalone } = useStudio();
  const options: Entries = [
    ...projects.slice(0, 18).map((p) => ({
      key: p.projectId,
      icon: p.serverOnly ? <Cloud size={16}/> : <Folder size={16}/>,
      label: <div className="st-menu-label"><span title={p.localFolder ?? p.displayName}>{p.displayName}</span>{project?.projectId === p.projectId && <Check size={15}/>}</div>,
      onClick: () => newChat(p.projectId),
    })),
    ...(projects.length > 18 ? [item('all', <Folder size={16}/>, '所有项目', () => setPalette('project'))] : []),
    ...(projects.length ? [divider] : []),
    ...(standalone ? [item('standalone', <Cloud size={16}/>, '无项目', newStandalone, 'Ctrl+Alt+O')] : []),
    item('add', <FolderPlus size={16}/>, mobile ? '新建项目' : '打开文件夹', () => void createProject(), mobile ? undefined : 'Ctrl+O'),
    ...(!mobile && capabilities?.serverOnly ? [item('vps', <Server size={16}/>, '新建远程项目', () => void createProject(true))] : []),
  ];
  if (!online && !project) return <button className="st-project-picker" onClick={manageKeys}><Server size={16}/>连接服务器<ChevronDown size={15}/></button>;
  return <Dropdown menu={{ items:options }} trigger={['click']} disabled={!online} placement="bottom" overlayClassName="st-dropdown">
    <button className={'st-project-picker' + (compact ? ' compact' : '')} title={project?.localFolder ?? project?.displayName ?? '选择项目'}>
      {project ? project.serverOnly ? <Cloud size={17}/> : <Folder size={17}/> : <Plus size={16}/>}<span>{project?.displayName ?? '选择项目'}</span><ChevronDown size={15}/>
    </button>
  </Dropdown>;
}

export function TextDialog() {
  const { input, setInput } = useStudio();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const { message } = AntApp.useApp();
  useEffect(() => { setValue(input?.initial ?? ''); }, [input]);
  if (!input) return null;
  const submit = async () => {
    if (busy || !value.trim()) return;
    setBusy(true);
    try { await input.save(value.trim()); setInput(null); }
    catch (error) { message.error(cleanError(error)); }
    finally { setBusy(false); }
  };
  return <Modal open width={430} title={input.title} okText={input.ok} cancelText="取消" confirmLoading={busy}
    okButtonProps={{ disabled:!value.trim() }} maskClosable={!busy} onCancel={() => !busy && setInput(null)}
    afterOpenChange={(open) => { if (open) document.querySelector<HTMLInputElement>('#st-edit-value')?.select(); }} onOk={() => void submit()}>
    <div className="st-field"><label htmlFor="st-edit-value">{input.label}</label>
      <Input id="st-edit-value" maxLength={input.label === '项目名称' ? 64 : 150} value={value} autoFocus
        onChange={(e) => setValue(e.target.value)} onPressEnter={(e) => { if (!e.nativeEvent.isComposing) void submit(); }}/>
      {input.hint && <div className="st-hint">{input.hint}</div>}
    </div>
  </Modal>;
}

export function Placeholder({ icon, title, description, children }: { icon: ReactNode; title:string; description?:string; children?:ReactNode }) {
  return <div className="st-placeholder"><div>{icon}</div><strong>{title}</strong>{description && <p>{description}</p>}{children}</div>;
}

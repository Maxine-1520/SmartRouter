import { App, Button, Modal } from 'antd';
import { Monitor, Server } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Project, ProjectAccessMode } from '@shared/types';
import { cleanError } from '../util';

type AccessChoice = ProjectAccessMode | undefined;
const client = window.claudefans;

/** Main and side chats share one decision for the current Windows project.
 * The native store rechecks the real directory on each full-access send.
 * Decision prompts are always explicit and cancellation never stores a mode. */
export function useProjectAccess(owner:string|null, current?:Project) {
  const { message } = App.useApp();
  const id = current?.projectId;
  const folder = current?.localFolder;
  const scope = !owner || !id || !folder || current?.serverOnly || current?.standalone || client.platform === 'mobile'
    ? '' : JSON.stringify([owner,id,folder]);
  const [selection,setSelection] = useState<{ scope:string; mode:AccessChoice }>();
  const [target,setTarget] = useState<Project>();
  const [saving,setSaving] = useState(false);
  const pending = useRef<((choice:AccessChoice) => void) | undefined>(undefined);
  const revision = useRef(0);
  const live = useRef(scope);
  live.current = scope;

  const finish = useCallback((choice?:AccessChoice) => {
    const resolve = pending.current;
    pending.current = undefined;
    setTarget(undefined);
    resolve?.(choice);
  },[]);
  const read = useCallback(async () => {
    if (!scope || !owner || !id || !folder) return;
    const ticket = ++revision.current;
    const mode = await client.api.projectAccess?.(owner,id,folder) ?? undefined;
    if (live.current !== scope || revision.current !== ticket) return;
    setSelection(old => old?.scope === scope && old.mode === mode ? old : { scope,mode });
    return mode;
  },[scope,owner,id,folder]);
  useEffect(() => {
    finish();
    setSaving(false);
    if (scope) void read().catch(() => { /* surface lookup errors on send */ });
    return () => {
      ++revision.current;
      pending.current?.(undefined);
      pending.current = undefined;
    };
  }, [scope,read,finish]);
  const rememberAccess = useCallback(async (project:Project, mode:ProjectAccessMode|null) => {
    if (!owner || !folder || !id || !scope || scope !== live.current ||
        id !== project.projectId || folder !== project.localFolder || !client.api.setProjectAccess) {
      throw new Error('项目或连接已切换，请重试');
    }
    ++revision.current;
    await client.api.setProjectAccess(owner,id,folder,mode);
    if (scope !== live.current) return;
    ++revision.current;
    setSelection({scope,mode:mode ?? undefined});
  },[folder,id,owner,scope]);
  const chooseLocalAccess = useCallback(async (project:Project):Promise<AccessChoice> => {
    if (!scope || pending.current || project.projectId !== id || project.localFolder !== folder) return;
    const ticket = revision.current + 1;
    const previous = await read();
    if (scope !== live.current || pending.current || ticket !== revision.current) return;
    if (previous) return previous;
    return new Promise<AccessChoice>(resolve => {
      pending.current = resolve;
      setTarget(project);
    });
  },[scope,id,folder,read]);
  const choose = async (mode:ProjectAccessMode) => {
    if (!target || saving) return;
    setSaving(true);
    try {
      await rememberAccess(target,mode);
      if (scope === live.current) finish(mode);
    } catch (error) {
      if (scope === live.current) message.error(cleanError(error));
    } finally { if (scope === live.current) setSaving(false); }
  };
  const accessDialog = target && <Modal open centered width={510} footer={null} title="选择此项目的访问权限"
      onCancel={() => { if (!saving) finish(); }} className="st-access" closable={!saving}>
    <p>项目「{target.displayName}」绑定了本机文件夹。</p>
    <code className="st-access-path">{target.localFolder}</code>
    <button type="button" className="st-access-choice" disabled={saving} onClick={() => void choose('acceptEdits')}>
      <Server size={19}/><span><b>仅在 VPS 工作区运行</b>
        <small>保留沙箱限制。适合讨论和规划，通常无法通过 SSH 读写这台电脑。</small></span>
    </button>
    <button type="button" className="st-access-choice" disabled={saving} onClick={() => void choose('bypassPermissions')}>
      <Monitor size={19}/><span><b>允许完全访问</b>
        <small>关闭 VPS 沙箱。Codex 可通过 SSH 使用 Windows 账户操作本机，范围可能超出此文件夹。仅用于可信项目。</small></span>
    </button>
    <div className="st-access-end"><span>此连接会记住该项目的选择。可随时在输入框下方更改。</span>
      <Button disabled={saving} onClick={() => finish()} autoFocus>取消</Button></div>
  </Modal>;
  const projectAccess = scope && selection?.scope === scope ? selection.mode : undefined;
  return { projectAccess, chooseLocalAccess, rememberAccess, accessDialog };
}

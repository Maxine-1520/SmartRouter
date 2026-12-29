import { CopyOutlined, DesktopOutlined, FolderOpenOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App, Button, Input, Modal, Popconfirm, Space, Tabs, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { ConnState, Project, RunningSession, ScheduledMessage } from '@shared/types';
import type { FollowUpQueue } from '@shared/follow-ups';
import { bindingMatches, folderSnapshot, folderTasks, folderUnavailable, projectQueues } from '@shared/project-binding';
import { discardDetachedEdit, fileScope, pendingFileEdits } from '../workspace/fileDrafts';
import { cleanError } from '../util';

const cf = window.claudefans;
const mobile = cf.platform === 'mobile';
const hostLabel = {
  ready: '本机回连已就绪', preparing: '正在准备回连', 'needs-install': '等待安装回连工具',
  installing: '正在安装回连工具', failed: '本机回连不可用', offline: '本机回连未连接',
};
type Tab = 'folder' | 'prompt';
interface Props {
  conn: ConnState;
  project: Project;
  initial: Tab;
  running: RunningSession[];
  followUps: Map<string, FollowUpQueue>;
  close(): void;
  refresh(next?: Project): void;
}

export function ProjectSettings({ conn, project, initial, running, followUps, close, refresh }: Props) {
  const { message } = App.useApp();
  const [tab, setTab] = useState<Tab>(initial);
  const [start, setStart] = useState(project);
  const [folder, setFolder] = useState(start.localFolder ?? '');
  const [before, setBefore] = useState(project.projectPrompt?.before ?? '');
  const [after, setAfter] = useState(project.projectPrompt?.after ?? '');
  const [computer, setComputer] = useState('');
  const [scheduled, setScheduled] = useState<ScheduledMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [version, setVersion] = useState(0);
  const alive = useRef(false);
  const expected = folderSnapshot(conn, start);
  const stale = !!expected && !bindingMatches(expected, conn, project);
  const unavailable = folderUnavailable(conn, project, mobile);
  const online = conn.status === 'connected';
  const current = project.localFolder && conn.keyId ? fileScope({
    keyId: conn.keyId, origin: conn.origin, projectId: project.projectId,
    folder: project.localFolder, folderRevision: project.folderRevision,
  }) : undefined;
  const edits = pendingFileEdits(project.projectId);
  const queues = projectQueues(project.projectId, followUps);
  const active = folderTasks(project, running, scheduled);
  const blocked = !!(edits.length || queues.length || active.length);
  const canEdit = !!expected && !stale && !unavailable && !busy;
  const changed = folder.trim() !== (start.localFolder ?? '');

  useEffect(() => {
    alive.current = true;
    if (!mobile) void cf.api.computerName().then(name => { if (alive.current) setComputer(name); }, () => undefined);
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (unavailable) return;
    let epoch = 0;
    const load = () => {
      const n = ++epoch;
      void cf.api.scheduled().then(list => { if (epoch === n) setScheduled(list); }, () => undefined);
    };
    load();
    const off = cf.chat.onFrame(f => { if (f.kind === 'scheduled_messages_changed') load(); });
    return () => { epoch++; off(); };
  }, [unavailable, version]);

  const perform = async (task: () => Promise<void>) => {
    if (busy) return;
    setFailure('');
    setBusy(true);
    try { await task(); }
    catch (error) { if (alive.current) setFailure(cleanError(error)); }
    finally { if (alive.current) setBusy(false); }
  };
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); message.success('已复制'); }
    catch { message.warning('复制失败，请手动选择并复制文本'); }
  };
  const bind = (next: string | null) => perform(async () => {
    if (!expected || !canEdit || (next != null && !next.trim())) return;
    if (pendingFileEdits(project.projectId).length || projectQueues(project.projectId, followUps).length || active.length) {
      throw new Error('请先处理下方列出的文件和任务。');
    }
    const result = await cf.api.changeFolder(expected, next).catch(error => {
      if (alive.current) refresh();
      throw error;
    });
    if (!alive.current || !result) return;
    refresh(result);
    close();
    message.success(result.localFolder ? '已更新本机文件夹' : '已解除绑定，本机文件保持不变');
  });
  const promptTab = <div className="project-prompt">
    <Typography.Paragraph type="secondary">后续普通消息会带上这些内容。同一把 Key 的设备共享设置。请勿填写密码，留空并保存即可清除。</Typography.Paragraph>
    <label>前置 · 用户消息前
      <Input.TextArea aria-label="前置提示词" rows={4} showCount maxLength={4000} value={before} disabled={busy} onChange={e => setBefore(e.target.value)} />
    </label>
    <label>后置 · 消息和附加说明后
      <Input.TextArea aria-label="后置提示词" rows={4} showCount maxLength={4000} value={after} disabled={busy} onChange={e => setAfter(e.target.value)} />
    </label>
    <Button type="primary" loading={busy} disabled={!online} onClick={() => void perform(async () => {
      await cf.api.setPrompt(project.projectId, before, after);
      if (!alive.current) return;
      message.success('已保存项目提示词');
      refresh();
      close();
    })}>保存提示词</Button>
  </div>;

  const folderTab = <div className="project-binding">
    <div>
      <Typography.Text strong>VPS 目录</Typography.Text>
      <div className="project-location">
        <span dir="ltr">{project.path}</span>
        <Button type="text" aria-label="复制 VPS 路径" title="复制 VPS 路径" icon={<CopyOutlined/>} onClick={() => void copy(project.path)} />
      </div>
      <Typography.Text type="secondary">原生会话在此目录执行。更换电脑上的文件夹不会迁移 VPS 文件。</Typography.Text>
    </div>
    {!mobile && <div>
      <Typography.Text strong><DesktopOutlined/> {computer || '当前电脑'}</Typography.Text>
      <span className="project-host">{conn.policy?.host === false ? '未授权回连' : hostLabel[conn.host?.state ?? 'offline']}</span>
    </div>}
    {unavailable && <Alert type="info" showIcon title={unavailable} />}
    {mobile && conn.policy?.host !== false && project.localFolder && <div>
      <Typography.Text strong>Windows 绑定（只读）</Typography.Text>
      <div className="project-location"><span dir="ltr">{project.localFolder}</span></div>
    </div>}
    {!mobile && conn.policy?.host !== false && <>
      <div>
        <div className="project-path-label">
          <Typography.Text strong>当前绑定</Typography.Text>
          {project.localFolder && <Button size="small" type="link" icon={<FolderOpenOutlined/>} disabled={!canEdit}
            onClick={() => void perform(async () => { if (expected) await cf.api.openFolder(expected); })}>打开目录</Button>}
        </div>
        <div className="project-location"><span dir="ltr">{project.localFolder || '尚未绑定'}</span></div>
      </div>
      {stale && <Alert showIcon type="warning" title="绑定已在其他设备上更改" description="请查看最新位置，再决定是否重新编辑。"
        action={<Button size="small" onClick={() => { setStart(project); setFolder(project.localFolder ?? ''); setFailure(''); }}>使用最新绑定</Button>}/>}
      {!unavailable && <>
        <div>
          <label htmlFor="project-folder"><Typography.Text strong>本机文件夹</Typography.Text></label>
          <div className="project-folder-field">
            <Input id="project-folder" aria-label="本机文件夹" value={folder} placeholder="粘贴 Windows 绝对路径" disabled={!canEdit}
              onChange={e => { setFolder(e.target.value); setFailure(''); }} onPressEnter={() => { if (changed && !blocked) void bind(folder.trim()); }} />
            <Button disabled={!canEdit} onClick={() => void perform(async () => {
              const path = await cf.api.pickFolder();
              if (path && alive.current) setFolder(path);
            })}>{folder ? '重新选择' : '浏览'}</Button>
          </div>
          <Typography.Text type="secondary">保存时请在系统窗口核对实际路径。解除绑定会关闭旧工作区，保留本机文件。</Typography.Text>
        </div>
        {blocked && <Alert type="warning" showIcon title="请先保存文件、结束任务或取消待发消息" description={<>
          <ul className="binding-blockers">
            {edits.map(edit => <li key={edit.scope + '/' + edit.path}>
              {edit.path} · {edit.saving ? '正在保存' : '未保存'}
              {edit.scope !== current && !edit.saving && <>
                <div>旧绑定 {edit.folder} 已失效，请先复制文本。</div>
                <Space wrap>
                  <Button size="small" onClick={() => void copy(edit.state?.doc.toString() ?? edit.source.text)}>复制未保存文本</Button>
                  <Popconfirm title="丢弃这份未保存的编辑？" okText="丢弃" cancelText="取消" onConfirm={() => {
                    discardDetachedEdit(edit);
                    setVersion(n => n + 1);
                  }}><Button size="small" danger>丢弃旧编辑</Button></Popconfirm>
                </Space>
              </>}
            </li>)}
            {queues.map(({ id, folder, revision, queue }) => <li key={JSON.stringify([id, folder, revision])}>
              {project.sessions?.find(s => s.id === id)?.summary || id} · 后续消息 {queue.items.length} 条
              {(folder !== project.localFolder || revision !== project.folderRevision) && <Space wrap>
                <Button size="small" onClick={() => void copy(queue.items.map(i => i.text).join('\n\n'))}>复制旧队列</Button>
                <Popconfirm title="移除旧目录的后续消息？" okText="移除" cancelText="取消" onConfirm={() => {
                  for (const item of [...queue.items]) queue.remove(item);
                  setVersion(n => n + 1);
                }}><Button danger size="small" disabled={!!queue.sending}>移除旧队列</Button></Popconfirm>
              </Space>}
            </li>)}
            {active.map((label, i) => <li key={i}>{label}</li>)}
          </ul>
          <Button size="small" icon={<ReloadOutlined/>} onClick={() => { refresh(); setVersion(n => n + 1); }}>重新检查</Button>
        </>}/>}
        <Space wrap>
          <Button type="primary" disabled={!canEdit || !changed || !folder.trim() || blocked} loading={busy}
            onClick={() => void bind(folder.trim())}>保存绑定</Button>
          {!!project.localFolder && <Button danger disabled={!canEdit || blocked} onClick={() => void bind(null)}>解除绑定</Button>}
        </Space>
      </>}
    </>}
  </div>;

  return <Modal open className="project-settings" title={'项目设置 · ' + project.displayName} onCancel={close}
    footer={null} width={570} mask={{ closable: false }} closable={!busy} keyboard={!busy}>
    <Tabs activeKey={tab} onChange={key => { setTab(key as Tab); setFailure(''); }} items={[
      { key: 'folder', label: '目录与连接', children: folderTab, disabled: busy },
      { key: 'prompt', label: '项目提示词', children: promptTab, disabled: busy },
    ]}/>
    {failure && <Alert showIcon style={{ marginTop: 16 }} type="error" title={failure}/>}
  </Modal>;
}

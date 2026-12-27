import { App, Checkbox, Input, Modal, Popover } from 'antd';
import { Check, ChevronDown, FolderGit2, GitBranch, GitBranchPlus, GitCommitHorizontal, GitFork, Search } from 'lucide-react';
import { useState } from 'react';
import { totals } from '@shared/workspaceReview';
import { cleanError } from '../util';
import { useWorkspace } from './context';
import { Counts, PathIcon, PathName } from './parts';

export function WorkspaceBranch() {
  const w = useWorkspace();
  const { repo, info } = w;
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  if (!w.ref) return null;
  if (!repo) {
    if (!w.error && !info) return null;
    const label = w.error ? '工作区不可用' : !info?.trusted ? '启用本机工作区' : info.canInit ? '创建 Git 仓库' : 'Git 不可用';
    return <button type="button" className="ws-branch" onClick={w.openReview} title={w.error ?? info?.gitError ?? label}>
      <FolderGit2 size={14}/><span>{label}</span>
    </button>;
  }
  const name = repo.branch || repo.head.slice(0, 8);
  const branches = repo.branches.filter((branch) => branch.toLowerCase().includes(filter.toLowerCase()));
  const content = <div className="ws-branches">
    <Input variant="borderless" autoFocus prefix={<Search size={14}/>} placeholder="查找分支" value={filter} onChange={(e) => setFilter(e.target.value)}/>
    <div className="ws-branch-list">
      {branches.map((branch) => <button type="button" key={branch} disabled={w.busy || !!repo.operation} title={branch}
        onClick={() => { setOpen(false); if (branch !== repo.branch) void w.action({ kind: 'switch', branch, head: repo.head }); }}>
        <GitBranch size={15}/><span>{branch}</span>{branch === repo.branch && <Check size={15}/>}
      </button>)}
      {!branches.length && <small>{repo.head ? '没有匹配的分支' : '首次提交后即可创建分支'}</small>}
    </div>
    <div className="ws-branch-actions">
      <button type="button" disabled={!repo.head || w.busy || !!repo.operation} onClick={() => { setOpen(false); w.openDialog('createBranch'); }}><GitBranchPlus size={15}/>新建分支</button>
      <button type="button" disabled={!repo.head || w.busy || !!repo.operation} onClick={() => { setOpen(false); w.openDialog('worktree'); }}><GitFork size={15}/>新建工作树</button>
    </div>
  </div>;
  return <Popover arrow={false} placement="topRight" trigger="click" open={open}
    onOpenChange={(value) => { setOpen(value); if (value) { setFilter(''); void w.refresh(false); } }} content={content}>
    <button className="ws-branch" type="button" aria-label="切换 Git 分支" title={name + (repo.upstream ? ' → ' + repo.upstream : '')}>
      <GitBranch size={14}/><span>{name}</span>
      {repo.ahead > 0 && <small>↑{repo.ahead}</small>}{repo.behind > 0 && <small>↓{repo.behind}</small>}<ChevronDown size={13}/>
    </button>
  </Popover>;
}

export function GitDialog() {
  const w = useWorkspace();
  const { message } = App.useApp();
  const [repo] = useState(w.repo);
  const [text, setText] = useState('');
  const [bind, setBind] = useState(true);
  const [sending, setSending] = useState(false);
  if (!w.dialog || w.dialog === 'publish' || !repo) return null;
  const commit = w.dialog === 'commit';
  const worktree = w.dialog === 'worktree';
  const staged = repo.files.filter((file) => file.staged).map((file) => ({ ...file, working: undefined }));
  const branch = repo.branch || repo.head.slice(0, 8);
  const close = () => w.openDialog();
  const submit = async () => {
    if (sending || w.busy || !text.trim() || !w.dialog || w.dialog === 'publish') return;
    setSending(true);
    try {
      const result = await w.action(w.dialog === 'commit'
        ? { kind: 'commit', message: text, stageVersion: repo.stageVersion }
        : { kind: w.dialog, branch: text.trim(), head: repo.head });
      if (!result) return;
      if (result.folder && bind && w.onProjectCreated) {
        try {
          const name = ((w.project?.displayName ?? '项目') + ' · ' + text.trim().replace(/[\\/]/g, '-')).slice(0, 64);
          const project = await window.claudefans.api.createProject(name, result.folder);
          w.onProjectCreated(project);
        } catch (err) {
          message.warning({ content: '工作树已创建在 ' + result.folder + '。绑定项目失败，请手动打开该文件夹。' + cleanError(err), duration: 10 });
        }
      }
      close();
    } finally { setSending(false); }
  };
  return <Modal open centered width={440} title={commit ? '提交更改' : worktree ? '新建工作树' : '新建分支'}
    onCancel={close} onOk={() => void submit()} maskClosable={!sending} closable={!sending} keyboard={!sending}
    okText={commit ? '提交' : worktree ? '选择位置并创建' : '创建并切换'} cancelText="取消" cancelButtonProps={{ disabled: sending }}
    okButtonProps={{ disabled: !text.trim(), loading: sending }}>
    <div className="ws-git-dialog">
      <div className="ws-from"><GitBranch size={15}/>{branch}<span className="ws-spacer"/>
        {commit && <><small>{staged.length} 个文件已暂存</small><Counts value={totals(staged)}/></>}
      </div>
      {commit ? <>
        <div className="ws-staged-list">{staged.map((file) => <div key={file.path}><PathIcon path={file.path}/><PathName path={file.path}/></div>)}</div>
        <label><GitCommitHorizontal size={16}/>提交说明</label>
        <Input.TextArea value={text} autoFocus disabled={sending} maxLength={4096} onChange={(e) => setText(e.target.value)}
          autoSize={{ minRows: 3, maxRows: 8 }} placeholder="简要描述这些更改" onKeyDown={(e) => { if (e.ctrlKey && e.key === 'Enter') void submit(); }}/>
        <small>只提交上述暂存的更改，保留工作区中的其他修改。</small>
      </> : <>
        <label>新分支名称</label>
        <Input autoFocus value={text} disabled={sending} placeholder="例如 feature/add-search" maxLength={180}
          onChange={(e) => setText(e.target.value)} onPressEnter={() => void submit()}/>
        {worktree ? <>
          <small>将从当前提交创建一份独立的工作副本。请选择当前项目外的空文件夹。</small>
          {w.onProjectCreated && <Checkbox checked={bind} disabled={sending} onChange={(e) => setBind(e.target.checked)}>创建后将工作树作为新项目打开</Checkbox>}
        </> : <small>将以当前提交为起点，保留未提交的更改。</small>}
      </>}
    </div>
  </Modal>;
}

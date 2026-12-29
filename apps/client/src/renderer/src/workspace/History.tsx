import { App, Input, Modal, Select } from 'antd';
import { ArrowLeft, ArrowUpFromLine, ChevronRight, Copy, ExternalLink, GitBranch, GitCommitHorizontal, GitCompareArrows, GitPullRequest, History, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Change, Comparison, CompareTarget, Destination, GitCommit, GitHistory, Patch, PublishKind } from '@shared/workspace';
import { totals } from '@shared/workspaceReview';
import { cleanError } from '../util';
import { useWorkspace } from './context';
import { Counts, Empty, PathIcon, PathName, Tool, Wait } from './parts';
import { PatchView } from './Review';

const short = (value: string) => value.slice(0, 8);
const pretty = (value: string) => value.replace(/^refs\/(?:heads|remotes)\//, '');
const time = (value: number) => new Date(value).toLocaleString('zh-CN', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

type Selection = { target: CompareTarget; title: string; subtitle: string };

function FileAtRevision({ file, target, version, snapshot, open, toggle }: {
  file: Change; target: CompareTarget; version: string; snapshot: string; open: boolean; toggle(): void;
}) {
  const { api, ref } = useWorkspace();
  const [data, setData] = useState<Patch>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!api || !ref || !open) return;
    let active = true;
    setError('');
    void api.historicalPatch(ref, target, version, file.path).then((next) => {
      if (active) setData(next);
    }, (e) => { if (active) setError(cleanError(e)); });
    return () => { active = false; };
  }, [api, ref, target, version, file.path, open]);
  return <div className="ws-change">
    <div className="ws-change-head">
      <button type="button" className="ws-change-path" onClick={toggle} aria-expanded={open}>
        <ChevronRight size={14} className={open ? 'ws-rotate' : ''}/><PathIcon path={file.path}/><PathName path={file.path}/>
        {file.tree === 'D' ? <small>已删除</small> : file.tree === 'A' ? <small>已添加</small> : null}
        <Counts value={file.working!}/>
      </button>
    </div>
    {open && (error ? <div className="ws-hint">{error}</div> : !data ? <Wait>正在读取差异</Wait>
      : <PatchView data={data} file={file} snapshot={snapshot}/>)}
  </div>;
}

function ComparisonView({ selection, back }: { selection: Selection; back(): void }) {
  const { message } = App.useApp();
  const { api, ref, revision, repo } = useWorkspace();
  const [open, setOpen] = useState('');
  const [details, setDetails] = useState<Comparison>();
  const [error, setError] = useState('');
  const { target } = selection;
  useEffect(() => {
    if (!api || !ref) return;
    let active = true;
    setError('');
    void api.compare(ref, target).then((result) => {
      if (!active) return;
      setDetails((previous) => previous?.version === result.version ? previous : result);
      setOpen((path) => result.files.some((item) => item.path === path) ? path : result.files[0]?.path ?? '');
    }, (e) => { if (active) setError(cleanError(e)); });
    return () => { active = false; };
  }, [api, ref, target, revision, repo?.head]);
  return <>
    <div className="ws-folder-bar">
      <Tool tip="返回提交历史" onClick={back}><ArrowLeft size={15}/></Tool>
      <span className="ws-path-full" title={selection.title}>{selection.title}</span>
      <span className="ws-spacer"/>
      {details && <Tool tip="复制提交哈希" onClick={() => {
        void navigator.clipboard.writeText(details.to).then(() => message.success('已复制提交哈希'), () => message.error('无法写入剪贴板'));
      }}><Copy size={14}/></Tool>}
    </div>
    {error ? <div className="ws-hint">{error}</div> : !details ? <Wait>正在计算差异</Wait>
      : <div className="ws-scroll ws-review ws-comparison">
        <div className="ws-commit-desc">
          <span>{selection.subtitle}</span>
          <div><GitCompareArrows size={14}/>{details.from ? short(details.from) : '空目录'} → {short(details.to)}
            <span className="ws-spacer"/>{details.files.length} 个文件 <Counts value={totals(details.files)}/>
          </div>
        </div>
        {details.truncated && <div className="ws-hint">仅显示前 {details.files.length} 个文件。</div>}
        {details.files.map((item) => <FileAtRevision key={details.version + item.path} file={item} target={target} version={details.version} snapshot={short(details.to)}
          open={open === item.path} toggle={() => setOpen(open === item.path ? '' : item.path)}/>)}
        {!details.files.length && <div className="ws-hint">这两个版本的内容相同。</div>}
      </div>}
  </>;
}

function CommitItem({ commit, choose }: { commit: GitCommit; choose(item: Selection): void }) {
  const date = time(commit.time);
  return <button type="button" className="ws-commit-item" title={commit.title} onClick={() => choose({
    target: { kind: 'commit', id: commit.id }, title: commit.title, subtitle: commit.author + ' · ' + date,
  })}>
    <GitCommitHorizontal size={16}/>
    <span><strong>{commit.title || '无提交说明'}</strong><small>{commit.author} · {date}</small></span>
    <code>{short(commit.id)}</code>
  </button>;
}

export function HistoryPanel() {
  const { api, ref, revision, repo, openDialog } = useWorkspace();
  const [selection, setSelection] = useState<Selection>();
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const [log, setLog] = useState<GitHistory>();
  const [more, setMore] = useState(false);
  const sequence = useRef(0);
  const head = repo?.head;
  useEffect(() => {
    if (!api || !ref || !head) return;
    const request = ++sequence.current;
    setMore(false);
    setError('');
    void api.history(ref, head, 0).then((page) => {
      if (request !== sequence.current) return;
      setLog((previous) => previous?.commits[0]?.id === page.commits[0]?.id && previous
        ? { ...previous, refs: page.refs } : page);
    }, (e) => { if (request === sequence.current) setError(cleanError(e)); });
    return () => { sequence.current++; };
  }, [api, ref, head, revision]);

  const load = async () => {
    if (!api || !ref || !head || !log?.more || more) return;
    const request = ++sequence.current;
    setMore(true);
    try {
      const next = await api.history(ref, head, log.commits.length);
      if (request === sequence.current) setLog({ ...log, commits: [...log.commits, ...next.commits], more: next.more });
    } catch (e) {
      if (request === sequence.current) setError(cleanError(e));
    } finally { if (request === sequence.current) setMore(false); }
  };
  if (!repo || !head) return <Empty icon={<History size={22}/>} title="暂无提交历史"/>;
  if (selection) return <ComparisonView selection={selection} back={() => setSelection(undefined)}/>;
  if (error) return <div className="ws-hint">{error}</div>;
  if (!log) return <Wait>正在读取提交历史</Wait>;
  const options = log.refs.filter((item) => item !== 'refs/heads/' + repo.branch).map((item) => ({ value: item, label: pretty(item) }));
  const query = filter.trim().toLowerCase();
  const matches = log.commits.filter((commit) => [commit.author, commit.title, commit.id].some((value) => value.toLowerCase().includes(query)));
  return <>
    <div className="ws-folder-bar">
      <GitBranch size={14}/><span className="ws-path-full">{repo.branch || short(head)}</span>
      <span className="ws-spacer"/>
      {!!options.length && <Select className="ws-base" size="small" aria-label="对比分支" placeholder="对比分支"
        showSearch={{ optionFilterProp: 'label' }} options={options} popupMatchSelectWidth={246}
        onChange={(value: string) => setSelection({
          title: pretty(value) + ' → ' + (repo.branch || 'HEAD'), subtitle: '仅显示当前分支自共同祖先以来已提交的更改',
          target: { kind: 'branch', ref: value },
        })}/>}
      <Tool tip="推送或创建拉取请求" onClick={() => openDialog('publish')} disabled={!repo.branch || !!repo.operation}><ArrowUpFromLine size={14}/></Tool>
    </div>
    <div className="ws-log-filter">
      <Input variant="borderless" size="small" allowClear prefix={<Search size={14}/>} placeholder="在已加载的提交中搜索" value={filter}
        onChange={(e) => setFilter(e.target.value)}/>
    </div>
    <div className="ws-scroll ws-history">
      {matches.map((commit) => <CommitItem key={commit.id} commit={commit} choose={setSelection}/>)}
      {!matches.length && <div className="ws-hint">没有匹配的提交。</div>}
      {log.more && <button type="button" className="ws-more" disabled={more} onClick={() => void load()}>{more ? '正在加载' : '加载更早的提交'}</button>}
    </div>
  </>;
}

export function PublishDialog() {
  const { message } = App.useApp();
  const { api, ref, openDialog, refresh } = useWorkspace();
  const [names, setNames] = useState<string[]>();
  const [remote, setRemote] = useState('');
  const [target, setTarget] = useState<Destination>();
  const [error, setError] = useState('');
  const [running, setRunning] = useState<PublishKind>();
  const [revision, setRevision] = useState(0);
  const close = () => { if (!running) openDialog(); };
  useEffect(() => {
    if (!api || !ref) return;
    let active = true;
    void api.remotes(ref).then((list) => {
      if (!active) return;
      setNames(list);
      setRemote(list.includes('origin') ? 'origin' : list[0] ?? '');
    }, (e) => { if (active) setError(cleanError(e)); });
    return () => { active = false; };
  }, [api, ref]);
  useEffect(() => {
    if (!api || !ref || !remote) return;
    let active = true;
    setTarget(undefined);
    setError('');
    void api.destination(ref, remote).then((result) => {
      if (active) setTarget(result);
    }, (e) => { if (active) setError(cleanError(e)); });
    return () => { active = false; };
  }, [api, ref, remote, revision]);
  const run = async (kind: PublishKind) => {
    if (!api || !ref || !target || target.remote !== remote || running) return;
    setRunning(kind);
    try {
      const result = await api.publish(ref, kind, remote, target.version);
      if (!result) return;
      message.success(result.message);
      void refresh();
      if (kind === 'push') setRevision((value) => value + 1);
      else openDialog();
    } catch (e) {
      message.error(cleanError(e));
      setRevision((value) => value + 1);
    } finally { setRunning(undefined); }
  };
  return <Modal open title="推送与拉取请求" width={436} centered onCancel={close} keyboard={!running}
      closable={!running} mask={{ closable: !running }} footer={null}>
    <div className="ws-git-dialog">
      {names && names.length > 0 && <Select aria-label="远端" disabled={!!running} value={remote} onChange={setRemote}
        options={names.map((value) => ({ value, label: value }))}/>}
      {error ? <div className="ws-edit-error" role="alert">{error}</div>
        : names && !names.length ? <div className="ws-hint">没有可用的 Git 远端。请先在终端中配置远端仓库。</div>
        : !target || remote !== target.remote ? <Wait>正在读取推送目标</Wait> : <>
          <div className="ws-destination">
            <div><GitBranch size={15}/>{target.branch}<code>{short(target.head)}</code></div>
            <span>{target.description}</span>
            <div><ArrowUpFromLine size={14}/>{target.remote}/{target.branch}</div>
          </div>
          <small>{target.tracked ? '本机记录显示远端分支与当前提交一致。' : '仅推送已提交的内容到远端同名分支，保留本机未提交的修改。'}</small>
          <div className="ws-publish-buttons">
            {target.githubBase && <button className="ws-pill" type="button" disabled={!!running} onClick={() => void run('pullRequest')}
              title={target.branch + ' → ' + target.githubBase}><GitPullRequest size={15}/>创建拉取请求<ExternalLink size={13}/></button>}
            <span className="ws-spacer"/>
            <button type="button" className="ws-pill strong" disabled={!!running} onClick={() => void run('push')}>
              <ArrowUpFromLine size={15}/>{running === 'push' ? '正在推送' : '推送'}
            </button>
          </div>
        </>}
    </div>
  </Modal>;
}

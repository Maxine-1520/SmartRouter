import { Check, ChevronRight, Ellipsis, FileDiff, FileWarning, GitCommitHorizontal, MessageSquarePlus, Minus, Plus, Undo2 } from 'lucide-react';
import { Dropdown } from 'antd';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { Change, FileLayer, Patch } from '@shared/workspace';
import { diffRows } from '@shared/workspaceReview';
import { cleanError } from '../util';
import { useWorkspace } from './context';
import { highlightLines } from './Highlight';
import { Counts, Empty, LineComment, PathIcon, PathName, Tool, Wait } from './parts';

export function PatchView({ data, file, snapshot, layer, loading }: {
  data: Patch; file: Change; snapshot?: string; layer?: FileLayer; loading?: boolean;
}) {
  const { action, busy, refreshing } = useWorkspace();
  const [comment, setComment] = useState<number>();
  const [limit, setLimit] = useState(500);
  const rows = useMemo(() => diffRows(data.patch), [data.patch]);
  const partial = useMemo(() => {
    if (limit >= rows.length || rows[limit]?.hunk !== undefined) return undefined;
    // Never offer a hunk action before its last line has been rendered.
    for (let i = limit - 1; i >= 0; i--) if (rows[i]?.hunk !== undefined) return rows[i]!.hunk;
    return undefined;
  }, [limit, rows]);
  const colored = useMemo(() => highlightLines(file.path, rows.slice(0, limit).map((row) => row.content)), [file.path, rows, limit]);
  if (data.tooLarge) return <div className="ws-hint">此文件的差异过大，请在编辑器中审查。</div>;
  if (data.binary) return <div className="ws-hint">二进制文件，无法显示文本差异。</div>;
  if (file.conflict) return <div className="ws-hint">此文件存在合并冲突，请在编辑器中处理。</div>;
  if (!rows.length) return <div className="ws-hint">没有可显示的文本差异。</div>;
  return <>
    <div className="ws-scroll-code" tabIndex={0} aria-label={file.path + ' 的差异'}>
      <div className="ws-patch-lines">{rows.slice(0, limit).map((row, index) => {
        if (row.kind === 'marker') {
          const hunk = row.hunk;
          if (!layer || hunk === undefined) return <div key={index} className="ws-marker">{row.content}</div>;
          const working = layer === 'working';
          const verb = working ? '暂存' : '取消暂存';
          return <div key={index} className="ws-marker ws-hunk">
            <span className="ws-hunk-layer">{working ? '未暂存' : '已暂存'}</span>
            <span className="ws-hunk-range" title={row.content}>{row.content}</span>
            {!data.hunkCount ? <span className="ws-hunk-info" title="此文件无法安全拆分，可以用文件标题栏中的按钮操作整个文件">仅整文件</span>
              : hunk === partial ? <button type="button" onClick={() => setLimit((v) => v + 500)}>显示更多</button>
              : <button type="button" className="ws-hunk-action" aria-label={verb + '第 ' + (hunk + 1) + ' 块'}
                  disabled={busy || refreshing || loading}
                  title={verb + '第 ' + (hunk + 1) + ' 块，共 ' + data.hunkCount + ' 块。只更新暂存区，保留文件内容。'}
                  onClick={() => void action({ kind: working ? 'stageHunk' : 'unstageHunk', path: file.path, version: data.version, hunk })}>
                  {working ? <Plus size={12}/> : <Minus size={12}/>}{verb}此块
                </button>}
          </div>;
        }
        const line = row.after ?? row.before!;
        return <Fragment key={index}>
          <div className={'ws-line ' + row.kind}>
            <span className="ws-line-no">{row.before}</span><span className="ws-line-no">{row.after}</span>
            <button type="button" aria-label={'评论第 ' + line + ' 行'} title="添加行内评论" className="ws-comment" onClick={() => setComment(index)}>
              <MessageSquarePlus size={13}/>
            </button>
            <span className="ws-line-sigil">{row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ''}</span>
            <span>{colored[index]}</span>
          </div>
          {comment === index && <LineComment path={file.path} line={line} snapshot={snapshot} removed={row.kind === 'remove'} onClose={() => setComment(undefined)}/>}
        </Fragment>;
      })}</div>
    </div>
    {limit < rows.length && <button type="button" className="ws-more" onClick={() => setLimit((v) => v + 500)}>显示更多 · 剩余 {rows.length - limit} 行</button>}
  </>;
}

function ChangeRow({ file, layer, initial }: { file: Change; layer: FileLayer; initial: boolean }) {
  const { ref, api, action, launch, busy, revision, openFile, change } = useWorkspace();
  const [open, setOpen] = useState(initial);
  const [patch, setPatch] = useState<Patch>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const container = useRef<HTMLDivElement>(null);
  const working = layer === 'working';
  const marked = change?.path === file.path && (working || !file.working);
  const path = file.path;
  const removed = file.tree === 'D' || file.index === 'D';
  const delta = file[layer]!;
  const state = working ? file.tree : file.index;
  const label = file.conflict ? '冲突' : state === 'D' ? '已删除' : state === '?' ? '未跟踪' : state === 'A' ? '已添加' : '';
  useEffect(() => {
    if (!marked) return;
    setOpen(true);
    const handle = requestAnimationFrame(() => container.current?.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(handle);
  }, [change, marked]);
  useEffect(() => {
    if (!open || !api || !ref || file.conflict) return;
    let active = true;
    setError('');
    setLoading(true);
    void api.patch(ref, path, layer).then((value) => {
      if (active) { setPatch(value); setLoading(false); }
    }, (e) => {
      if (active) { setPatch(undefined); setError(cleanError(e)); setLoading(false); }
    });
    return () => { active = false; };
  }, [api, ref, open, path, layer, revision, state, file.conflict, delta.added, delta.removed]);
  return <div ref={container} className={'ws-change' + (marked ? ' targeted' : '')}>
    <div className="ws-change-head">
      <button type="button" className="ws-change-path" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <ChevronRight size={14} className={open ? 'ws-rotate' : ''}/><PathIcon path={path}/><PathName path={path}/>
        {label && <small title={label}>{label}</small>}<Counts value={delta}/>
      </button>
      <div className="ws-row-actions">
        {working && open && patch?.canDiscard &&
          <Tool tip="放弃此文件的未暂存修改" disabled={busy} onClick={() => void action({ kind: 'discard', path, version: patch.version })}><Undo2 size={14}/></Tool>}
        <Tool tip={working ? '暂存文件' : '取消暂存'} disabled={busy || file.conflict}
          onClick={() => void action({ kind: working ? 'stage' : 'unstage', paths: [path] })}>
          {working ? <Plus size={15}/> : <Minus size={15}/>}
        </Tool>
        {!removed && <Dropdown trigger={['click']} overlayClassName="st-dropdown" menu={{ items: [
          { key: 'preview', label: '查看文件', onClick: () => openFile(path) },
          { key: 'open', label: '在系统中打开', onClick: () => launch(undefined, path) },
          { key: 'reveal', label: '在资源管理器中显示', onClick: () => launch('explorer', path) },
        ] }}>
          <button type="button" className="ws-tool" aria-label="文件选项"><Ellipsis size={15}/></button>
        </Dropdown>}
      </div>
    </div>
    {open && (file.conflict ? <div className="ws-hint">此文件存在合并冲突，请在编辑器中处理。</div>
      : error ? <div className="ws-hint">{error}</div>
      : patch ? <PatchView data={patch} file={file} layer={layer} loading={loading} key={patch.version}/>
      : <Wait>正在读取差异</Wait>)}
  </div>;
}

function ChangeGroup({ layer }: { layer: FileLayer }) {
  const { repo, action, busy } = useWorkspace();
  const [collapsed, setCollapsed] = useState(false);
  const files = repo!.files.filter((file) => !!file[layer]);
  if (!files.length) return null;
  const working = layer === 'working';
  const title = working ? '未暂存' : '已暂存';
  const paths = files.filter((file) => !file.conflict).map((file) => file.path);
  return <section className="ws-change-group" data-layer={layer} aria-label={title}>
    <div className="ws-section-head">
      <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed((v) => !v)}>
        <ChevronRight size={14} className={!collapsed ? 'ws-rotate' : ''}/>{title}<small>{files.length}</small>
      </button>
      <span className="ws-spacer"/>
      <button type="button" disabled={busy || paths.length === 0 || repo!.truncated || paths.length !== files.length}
        onClick={() => void action({ kind: working ? 'stage' : 'unstage', paths })}>
        {working ? <Plus size={13}/> : <Minus size={13}/>}{working ? '全部暂存' : '全部取消暂存'}
      </button>
    </div>
    {!collapsed && files.map((file, index) => <ChangeRow file={file} key={file.path} layer={layer} initial={index === 0}/>)}
  </section>;
}

export function ReviewPanel() {
  const { repo, info, error, busy, openDialog, action, change } = useWorkspace();
  if (!repo) return <Empty icon={<FolderIcon init={!!info?.canInit}/>} title={error ?? info?.gitError ?? '暂时无法读取 Git 状态'}>
    {info?.canInit && <button type="button" className="ws-pill" onClick={() => void action({ kind: 'init' })} disabled={busy}>创建 Git 仓库</button>}
  </Empty>;
  const staged = repo.files.filter((file) => file.staged);
  if (!repo.files.length) return <Empty icon={<Check size={22}/>} title="工作区没有未提交的更改"><span>{repo.branch || repo.head.slice(0, 8)}</span></Empty>;
  return <>
    <div className="ws-scroll ws-review" key={change?.path}>
      {repo.operation && <div className="ws-hint">仓库有未完成的 Git 操作，请先在终端中处理。</div>}
      {repo.truncated && <div className="ws-hint">更改过多，当前仅显示前 {repo.files.length} 个文件。请在终端中审查完整列表。</div>}
      <ChangeGroup layer="staged"/>
      <ChangeGroup layer="working"/>
    </div>
    {staged.length > 0 && <div className="ws-panel-footer">
      <span>{staged.length} 个文件已暂存</span><span className="ws-spacer"/>
      <button type="button" className="ws-pill strong" onClick={() => openDialog('commit')} disabled={busy || repo.truncated || !!repo.operation}>
        <GitCommitHorizontal size={15}/>提交
      </button>
    </div>}
  </>;
}

function FolderIcon({ init }: { init: boolean }) {
  return init ? <FileDiff size={22}/> : <FileWarning size={22}/>;
}

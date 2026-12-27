import { ChevronRight, FileDiff } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { totals } from '@shared/workspaceReview';
import { useWorkspace } from './context';
import { Counts, PathIcon, PathName } from './parts';
import './changes.css';

const pref = 'smartrouter.layout.expandChanges';
const count = 5;

/** Local Git can include edits made outside this conversation. Never attribute the full diff to Codex. */
export function WorkspaceChanges() {
  const w = useWorkspace();
  const id = useId();
  const files = w.repo?.files;
  const stats = useMemo(() => files && totals(files), [files]);
  const [expanded, setExpanded] = useState(() => {
    try { return localStorage.getItem(pref) === '1'; } catch { return false; }
  });
  if (!stats || !files?.length) return null;
  const toggle = () => {
    setExpanded(!expanded);
    try { localStorage.setItem(pref, expanded ? '0' : '1'); } catch { /* memory only */ }
  };
  const summary = files.length + (w.repo?.truncated ? '+' : '') + ' 个文件';
  return <section className="ws-inline" aria-label="本机未提交更改">
    <div className="ws-inline-bar">
      <button type="button" className="ws-inline-head" aria-controls={id} aria-expanded={expanded}
        onClick={toggle} title={(expanded ? '收起' : '展开') + '本机未提交更改 · ' + summary}>
        <ChevronRight size={14}/><span><span className="ws-inline-local">本机更改 · </span>{summary}</span>
        <Counts value={stats}/>
      </button>
      <button type="button" className="ws-inline-review" onClick={w.openReview} title="审查本机未提交更改 (Ctrl+Shift+G)" aria-label="审查本机更改">
        <span>审查</span><FileDiff size={14}/>
      </button>
    </div>
    <div id={id} className="ws-inline-disclosure" aria-hidden={!expanded} inert={!expanded}>
      <div>
        {files.slice(0, count).map((file) => <button type="button" key={file.path} className="ws-inline-file" onClick={() => w.openChange(file.path)}>
          <PathIcon path={file.path}/><PathName path={file.path}/><span className="ws-spacer"/><Counts value={totals([file])}/>
        </button>)}
        {(files.length > count || w.repo?.truncated) && <button type="button" className="ws-inline-more" onClick={w.openReview}>
          在审查中查看全部<ChevronRight size={13}/>
        </button>}
      </div>
    </div>
  </section>;
}

import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { Button } from 'antd';
import { Files, Globe2 } from 'lucide-react';
import type { ConnState, Project } from '@shared/types';
import { BrowserPreview } from '../browserPreview';
import { WorkspaceProvider, WorkspaceChanges, WorkspaceLayout, WorkspaceBranch, WorkspaceTools, useWorkspace } from './index';
import { pendingFileEdits } from './fileDrafts';
import { ProjectSkills } from './ProjectSkills';

interface Props {
  children: ReactNode;
  conn: ConnState;
  project?: Project;
  sessionId?: string;
  title: string;
  onSplitMode(narrow: boolean): void;
  refresh(): void;
}

export function Desktop(props: Props) {
  const { project, conn, sessionId, refresh } = props;
  if (!window.smartWorkspace) return <>{props.children}</>;
  return <WorkspaceProvider project={project} conn={conn} sessionId={sessionId} onProjectCreated={refresh}>
    <Desk {...props}/>
  </WorkspaceProvider>;
}

export function LocalChanges() {
  return window.smartWorkspace ? <WorkspaceChanges/> : null;
}

function Desk({ project, conn, sessionId, children, title, onSplitMode }: Props) {
  const w = useWorkspace();
  const [preview, showPreview] = useState(false);
  const split = !!w.panel || preview;
  useLayoutEffect(() => {
    if (!split) return;
    const narrow = window.matchMedia('(max-width: 1119px)');
    const update = () => onSplitMode(narrow.matches);
    update();
    narrow.addEventListener('change', update);
    return () => {
      narrow.removeEventListener('change', update);
      onSplitMode(false);
    };
  }, [split, onSplitMode]);
  const context = JSON.stringify([conn.origin, conn.keyId, project?.projectId, project?.folderRevision, project?.localFolder, sessionId]);
  useEffect(() => { if (w.panel) showPreview(false); }, [w.panel]);
  useEffect(() => { showPreview(false); }, [context]);
  useEffect(() => {
    const guard = (e: Event) => {
      if (pendingFileEdits().length && !window.confirm('工作区有未保存的文件，确定丢弃更改并离开吗？')) e.preventDefault();
    };
    window.addEventListener('workspace:leave', guard);
    window.addEventListener('beforeunload', guard);
    return () => {
      window.removeEventListener('workspace:leave', guard);
      window.removeEventListener('beforeunload', guard);
    };
  }, []);
  return <>
    {project && <div className="desktop-tools">
      <strong className="desktop-title" title={title}>{title}</strong>
      {w.ref && <WorkspaceBranch/>}
      <span className="ws-spacer"/>
      {w.ref &&
        <Button type="text" size="small" className="desk-action" aria-label="项目文件" aria-pressed={w.panel === 'files'} title="项目文件 (Ctrl+Shift+E)" icon={<Files size={15}/>}
          onClick={w.panel === 'files' ? w.closePanel : w.openFiles}><span className="desk-caption">文件</span>{w.pendingEdits ? ' · ' + w.pendingEdits : ''}</Button>}
      {sessionId && conn.policy?.projectSkills && <ProjectSkills key={context} projectId={project.projectId}/>}
      {sessionId && window.localPreview && <Button className="desk-action" title="本地网页预览" aria-label="预览" aria-pressed={preview} type="text" size="small" icon={<Globe2 size={15}/>}
        onClick={() => { w.closePanel(); showPreview(!preview); }}><span className="desk-caption">预览</span></Button>}
      <WorkspaceTools/>
    </div>}
    <WorkspaceLayout>
      <div className="desktop-body">
        <div className="desktop-conversation">{children}</div>
        {preview && project && sessionId && <BrowserPreview key={context} contextId={context} onClose={() => showPreview(false)}/>}
      </div>
    </WorkspaceLayout>
  </>;
}

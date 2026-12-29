import { useEffect, useState, type ReactNode } from 'react';
import { Button } from 'antd';
import { Files, Globe2 } from 'lucide-react';
import type { ConnState, Project } from '@shared/types';
import { BrowserPreview } from '../browserPreview';
import { WorkspaceProvider, WorkspaceLayout, WorkspaceBranch, WorkspaceTools, useWorkspace } from './index';
import { pendingFileEdits } from './fileDrafts';
import { ProjectSkills } from './ProjectSkills';
import './desktop.css';

interface Props {
  children: ReactNode;
  conn: ConnState;
  project?: Project;
  sessionId?: string;
  refresh(): void;
}

export function Desktop(props: Props) {
  const { project, conn, sessionId, refresh } = props;
  if (!window.smartWorkspace) return <>{props.children}</>;
  return <WorkspaceProvider project={project} conn={conn} sessionId={sessionId} onProjectCreated={refresh}>
    <Desk {...props}/>
  </WorkspaceProvider>;
}

function Desk({ project, conn, sessionId, children }: Props) {
  const w = useWorkspace();
  const [preview, showPreview] = useState(false);
  const context = JSON.stringify([conn.keyId, project?.projectId, sessionId]);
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
      {w.ref && <>
        <Button type="text" size="small" title="项目文件 (Ctrl+Shift+E)" icon={<Files size={15}/>}
          onClick={w.panel === 'files' ? w.closePanel : w.openFiles}>文件{w.pendingEdits ? ' · ' + w.pendingEdits : ''}</Button>
        <WorkspaceBranch/>
      </>}
      {sessionId && conn.policy?.projectSkills && <ProjectSkills key={context} projectId={project.projectId}/>}
      {sessionId && window.localPreview && <Button type={preview ? 'primary' : 'text'} size="small" icon={<Globe2 size={15}/>}
        onClick={() => { w.closePanel(); showPreview(!preview); }}>预览</Button>}
      <span className="ws-spacer"/>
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

import { CopyOutlined, DownloadOutlined, EyeOutlined, FileOutlined, FolderOpenOutlined, ShareAltOutlined } from '@ant-design/icons';
import { Alert, App, Button, Checkbox, Modal, Progress, Spin, Tag } from 'antd';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { artifactSize, type ArtifactAction, type ArtifactInfo, type ArtifactResult } from '@shared/artifacts';
import type { ConnState } from '@shared/types';
import { cleanError } from '../util';

const cf = window.claudefans;
const kinds = { image: '图片', pdf: 'PDF', office: 'Office 文档', text: '文本', csv: 'CSV', archive: '压缩包', binary: '普通文件' };
export interface ArtifactLink { path: string; original: string }

export function clickedArtifact(event: MouseEvent): ArtifactLink | undefined {
  if (event.button !== 0 || !(event.target instanceof Element)) return;
  const el = event.target.closest<HTMLButtonElement>('button.sr-artifact');
  if (!el?.dataset.file || !el.dataset.original) return;
  event.preventDefault();
  return { path: el.dataset.file, original: el.dataset.original };
}

interface Props {
  link: ArtifactLink;
  sessionId: string;
  projectId?: string;
  conn: ConnState;
  onClose(): void;
}

function unavailable({ conn, projectId }: Props) {
  if (!projectId) return '会话所属项目暂不可用，请刷新项目后重试。';
  if (conn.status !== 'connected') return '网关已断开连接，恢复后可重新获取。';
  if (!conn.artifacts) return '此网关尚不支持文件成果，请升级至 0.53 或更高版本。';
  if (!cf.artifacts) return '当前客户端不支持文件传输，请升级工作台。';
  const p = conn.policy;
  if (!p?.files || !(p.artifactDownload || p.artifactPreview)) return '管理员未授权此 Key 下载或预览文件成果。';
}

export function ArtifactDialog(props: Props) {
  const { link, projectId, sessionId, onClose, conn } = props;
  const { message } = App.useApp();
  const api = cf.artifacts;
  const problem = unavailable(props);
  const [info, setInfo] = useState<ArtifactInfo>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [confirmed, confirm] = useState(false);
  const [action, setAction] = useState<ArtifactAction>();
  const [file, setFile] = useState<ArtifactResult>();
  const [preview, setPreview] = useState<ArtifactResult>();
  const [received, setReceived] = useState(0);
  const active = useRef('');
  const viewing = useRef('');
  const scope = JSON.stringify([conn.origin, conn.keyId, conn.policy, sessionId, projectId, link.path, problem]);
  useEffect(() => {
    setInfo(undefined);
    setPreview(undefined);
    setFile(undefined);
    setAction(undefined);
    confirm(false);
    setError('');
    if (!api || problem || !projectId) return;
    let live = true;
    const off = api.onProgress(p => { if (p.transferId === active.current) setReceived(p.received); });
    void api.resolve({ projectId, sessionId, path: link.path }).then(value => {
      if (live) setInfo(value);
    }).catch(e => { if (live) setError(cleanError(e)); });
    return () => {
      live = false;
      off();
      if (active.current) api.cancel(active.current);
      if (viewing.current) api.release(viewing.current);
      viewing.current = active.current = '';
    };
  }, [scope, api, problem, projectId, sessionId, link.path, attempt]);

  const copy = (text: string) => navigator.clipboard.writeText(text).then(
    () => message.success('已复制'), () => message.error('请检查剪贴板权限'));
  const closePreview = () => {
    if (viewing.current) api?.release(viewing.current);
    viewing.current = '';
    setPreview(undefined);
  };
  const transfer = async (next: ArtifactAction) => {
    if (!info || !api || active.current || problem || !projectId || (info.crossProject && !confirmed)) return;
    closePreview();
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    active.current = id;
    setReceived(0);
    setError('');
    setAction(next);
    try {
      const result = await api.transfer({ action: next, fileId: info.fileId, transferId: id, projectId,
        ...(info.crossProject && { confirmedProjectId: info.sourceProjectId }) });
      if (active.current !== id) return api.release(id);
      if (next === 'preview') {
        viewing.current = id;
        if (result.previewUrl || result.text !== undefined) setPreview(result);
      } else {
        if (next !== 'share') setFile(result);
        message.success(next === 'share' ? '已交给系统分享' : cf.platform === 'desktop' ? '已保存到本机' : '已交给系统保存');
      }
    } catch (e) {
      if (active.current === id) setError(cleanError(e));
    } finally {
      if (active.current === id) {
        active.current = '';
        setAction(undefined);
      }
    }
  };
  const pending = !!action;
  const disabled = pending || !!(info?.crossProject && !confirmed);
  const hint = problem || error;
  const blob = preview?.previewUrl?.startsWith('blob:') ? preview.previewUrl : undefined;
  return <Modal open centered title="文件成果" onCancel={onClose} footer={null} width={preview ? 860 : 510}
    styles={{ body: { maxHeight: 'calc(100dvh - 118px)', overflowY: 'auto' } }}>
    <div className="artifact-dialog">
      <div className="artifact-heading">
        <FileOutlined />
        <div><strong>{info?.name ?? link.path.split('/').at(-1)}</strong>
          {info && <div className="artifact-type">{kinds[info.kind]} · {artifactSize(info.size)} · {info.mime}</div>}
        </div>
      </div>
      {info && <div>来源项目　<strong>{info.sourceProject}</strong> {info.crossProject && <Tag color="orange">跨项目</Tag>}</div>}
      <div className="artifact-ref"><code>{link.path}</code>
        <Button size="small" type="text" icon={<CopyOutlined />} aria-label="复制文件引用" onClick={() => void copy(link.original)}>复制引用</Button>
      </div>
      {hint && <Alert type="warning" showIcon message={hint}
        description={!info && !problem ? '模型私有沙箱中的文件须先保存到网关可访问的 VPS 项目。' : undefined}
        action={!problem && <Button size="small" onClick={() => retry(n => n + 1)}>重新获取</Button>} />}
      {!hint && !info && <Spin tip="正在核对文件和项目权限"><div style={{ height: 76 }} /></Spin>}
      {info && !problem && <>
        {info.crossProject && <Checkbox checked={confirmed} disabled={pending} onChange={e => confirm(e.target.checked)}>
          确认从同一 Key 的另一个项目“{info.sourceProject}”获取此文件
        </Checkbox>}
        {pending ? <div className="artifact-progress">
          <span>{artifactSize(received)} / {artifactSize(info.size)}</span>
          <Button onClick={() => api?.cancel(active.current)} size="small">取消传输</Button>
          <Progress percent={info.size ? Math.min(100, Math.floor(100 * received / info.size)) : 0} />
        </div> : <div className="artifact-actions">
          {info.download && <Button type="primary" icon={<DownloadOutlined />} disabled={disabled} onClick={() => void transfer('save')}>下载</Button>}
          {info.preview && <Button icon={<EyeOutlined />} disabled={disabled} onClick={() => void transfer('preview')}>预览</Button>}
          {info.download && api?.saveAs && <Button disabled={disabled} onClick={() => void transfer('saveAs')}>另存为</Button>}
          {info.download && api?.share && <Button icon={<ShareAltOutlined />} disabled={disabled} onClick={() => void transfer('share')}>分享</Button>}
        </div>}
        {!info.preview && <small>此文件未开放预览或超出预览范围。下载后请先确认来源可信。</small>}
        {file && <div className="artifact-saved">
          <strong>{file.name}</strong>
          {file.path && <code>{file.path}</code>}
          <div className="artifact-actions">
            {file.localId && info.canOpen && api?.open && <Button size="small" onClick={() =>
              void api.open!(file.localId!).catch(e => message.error(cleanError(e)))}>在本机打开</Button>}
            {file.localId && api?.reveal && <Button size="small" icon={<FolderOpenOutlined />} onClick={() =>
              void api.reveal!(file.localId!).catch(e => message.error(cleanError(e)))}>打开所在目录</Button>}
            {file.path && <Button size="small" icon={<CopyOutlined />} onClick={() => void copy(file.path!)}>复制本机路径</Button>}
          </div>
        </div>}
        {preview && <div className="artifact-view">
          <Button size="small" onClick={closePreview}>关闭预览</Button>
          {preview.text !== undefined ? <pre>{preview.text}</pre> :
            blob && info.kind === 'image' ? <img src={blob} alt={info.name} /> :
            blob && info.kind === 'pdf' ? <iframe title="PDF 文件预览" referrerPolicy="no-referrer" src={blob} /> :
            <span>当前设备无法显示预览。</span>}
        </div>}
      </>}
    </div>
  </Modal>;
}

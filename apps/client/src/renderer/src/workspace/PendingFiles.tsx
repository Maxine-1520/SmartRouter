import { App, Button, Modal } from 'antd';
import { Copy, FileCode2 } from 'lucide-react';
import { useState } from 'react';
import { useStudio } from '../shell/controller';
import { useWorkspace } from './context';
import type { FileEdit } from './fileDrafts';

/** A folder can be moved or unbound by a different client. Recovery never
 * writes the previous draft to a new binding and requires no filesystem access.
 */
export function PendingFiles() {
  const s = useStudio();
  const { modal,message } = App.useApp();
  const { drafts,scope,openFile,info } = useWorkspace();
  const items = drafts.pending();
  const [open,setOpen] = useState(false);
  const [expanded,setExpanded] = useState<FileEdit>();
  if (!items.length && !open) return null;
  const copy = async (edit:FileEdit) => {
    if (!edit.state || drafts.get(edit.scope,edit.path) !== edit) return;
    try {
      await navigator.clipboard.writeText(edit.state.doc.toString());
      message.success('已复制编辑内容');
    } catch { message.error('无法写入剪贴板，请展开文本后手动复制'); }
  };
  const discard = async (edit:FileEdit) => {
    const doc = edit.state?.doc;
    if (!doc || edit.saving) return;
    const ok = await modal.confirm({
      title:'放弃未保存的编辑？',
      content:<div className="ws-discard-list"><bdi>{edit.folder}</bdi><br/><bdi>{edit.path}</bdi></div>,
      autoFocusButton:'cancel',cancelText:'继续编辑',okText:'放弃编辑',okButtonProps:{ danger:true },
    });
    if (!ok) return;
    if (edit.state?.doc !== doc || !drafts.remove(edit.scope,[edit],true)) message.info('文件状态已变化，请重新核对');
  };
  return <>
    {!!items.length && <div className="st-setting-row">
      <div><div className="st-setting-name">未保存的文件</div>
        <div className="st-hint">此连接有 {items.length} 个文件尚未保存，包括其他项目和隐藏标签。</div>
      </div>
      <div className="st-setting-control">
        <Button aria-label="查看未保存的文件" onClick={() => setOpen(true)}>查看</Button>
      </div>
    </div>}
    <Modal title="未保存的文件" className="st-pending-files" open={open} centered width={610}
      onCancel={() => setOpen(false)} footer={<Button onClick={() => setOpen(false)}>关闭列表</Button>}>
      {!items.length ? <p>没有未保存的文件。</p> : <>
        <p>草稿只保留在本次连接的内存中。即使原文件夹已更改，也可以在这里复制内容。</p>
        <div className="st-pending-list">
          {items.map(edit => <article key={JSON.stringify([edit.scope,edit.path])} className="st-pending-file">
            <h4><FileCode2 size={15}/><bdi>{edit.path}</bdi></h4>
            <div><bdi>{edit.folder}</bdi>{edit.saving ? ' · 保存中' : ''}</div>
            <div className="st-pending-actions">
              {s.page === 'chat' && edit.scope === scope && info?.trusted && <Button onClick={() => {
                setOpen(false); s.setSetting(null); openFile(edit.path);
              }}>返回文件</Button>}
              <Button onClick={() => void copy(edit)} icon={<Copy size={13}/>}>复制编辑内容</Button>
              <Button type="text" danger disabled={edit.saving} onClick={() => void discard(edit)}>放弃编辑</Button>
            </div>
            <details open={expanded === edit}
              onToggle={event => {
                const visible = event.currentTarget.open;
                setExpanded(old => visible ? edit : old === edit ? undefined : old);
              }}><summary>查看文本</summary>
              {expanded === edit && <pre tabIndex={0}>{edit.state?.doc.toString()}</pre>}
            </details>
          </article>)}
        </div>
      </>}
    </Modal>
  </>;
}

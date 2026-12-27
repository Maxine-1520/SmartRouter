import { App } from 'antd';
import { FileText, LoaderCircle, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { Attachment } from '@shared/types';
import { AttachmentThumb } from '../components/AttachmentThumb';
import { cleanError } from '../util';
import type { EditedPrompt, PendingAttachment } from './thread';

const client = window.claudefans;
type Pick = (onUpload: () => void) => Promise<PendingAttachment[]>;

/** Small pasted images can be drawn immediately. Large images use the existing lazy preview API. */
function preview(file: File): Promise<string | undefined> {
  if (!file.type.startsWith('image/') || file.size > 512 * 1024) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
    reader.onerror = reader.onabort = () => resolve(undefined);
    reader.readAsDataURL(file);
  });
}

export function useUploads(change: Dispatch<SetStateAction<EditedPrompt>>, online: boolean, sending: boolean, owner: string | null) {
  const { message } = App.useApp();
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const add = (files: PendingAttachment[]) => {
    if (!mounted.current || !files.length) return;
    change((prompt) => ({ ...prompt, files: [...prompt.files, ...files] }));
  };

  const pick = async (picker?: Pick) => {
    if (sending) return;
    if (!online) return message.info('请先连接服务器，再上传文件');
    let started = false;
    const begin = () => {
      if (started) return;
      started = true;
      setUploading((n) => n + 1);
    };
    if (client.platform !== 'mobile') begin();
    try {
      add(await (picker ? picker(begin) : client.api.pickAndUpload(begin, owner)));
    } catch (error) {
      if (!mounted.current) return;
      add((error as { attachments?: Attachment[] })?.attachments ?? []);
      message.error(cleanError(error));
    } finally {
      if (mounted.current && started) setUploading((n) => n - 1);
    }
  };
  const upload = async (files: File[]) => {
    if (sending) return;
    if (!online) return message.info('请先连接服务器，再上传文件');
    if (files.length > 10) message.warning('本次仅上传前 10 个文件');
    setUploading((n) => n + 1);
    try {
      for (const file of files.slice(0, 10)) {
        if (!mounted.current) return;
        const name = file.name || `图片-${Date.now()}.png`;
        if (file.size > 10 * 1024 * 1024) {
          message.warning(`文件“${name}”超过 10 MB，无法上传`);
          continue;
        }
        try {
          const data = new Uint8Array(await file.arrayBuffer());
          if (!mounted.current) return;
          const received = await client.api.uploadBytes(name, file.type || 'application/octet-stream', data, owner);
          if (!mounted.current) return;
          add([{ ...received, preview: received.kind === 'image' ? await preview(file) : undefined }]);
        } catch (error) {
          if (mounted.current) message.error(cleanError(error));
        }
      }
    } finally {
      if (mounted.current) setUploading((n) => n - 1);
    }
  };
  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');
  const handlers = {
    onDragEnter(e: React.DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current++;
      setDragging(true);
    },
    onDragOver(e: React.DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = !online || sending ? 'none' : 'copy';
    },
    onDragLeave(e: React.DragEvent) {
      if (!hasFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setDragging(false);
    },
    onDrop(e: React.DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setDragging(false);
      void upload(Array.from(e.dataTransfer.files));
    },
  };
  const paste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (!mounted.current || !files.length) return;
    e.preventDefault();
    void upload(files);
  };
  return { pick, uploading, dragging, handlers, paste };
}

export function PendingFiles({ files, uploading, remove, disabled, owner }: {
  owner: string | null;
  files: PendingAttachment[];
  uploading: number;
  remove(index: number): void;
  disabled: boolean;
}) {
  if (!files.length && !uploading) return null;
  return (
    <div className="cx-drops">
      {files.map((file, index) => (
        <div key={`${index}:${file.path}`} className={`cx-drop${file.kind === 'image' ? ' cx-drop-image' : ''}`} title={file.name}>
          {file.kind === 'image' ? <AttachmentThumb owner={owner} attachment={file} /> : (
            <><FileText size={20} /><span><b>{file.name}</b><small>{file.size < 1024 ? `${file.size} B` :
              file.size < 1024 * 1024 ? `${Math.ceil(file.size / 1024)} KB` : `${(file.size / 1024 / 1024).toFixed(1)} MB`}</small></span></>
          )}
          <button type="button" aria-label={`移除 ${file.name}`} title="移除" disabled={disabled} onClick={() => remove(index)}><X size={12} /></button>
        </div>
      ))}
      {uploading > 0 && <div role="status" className="cx-drop"><LoaderCircle className="cx-spin" size={17} />上传中…</div>}
    </div>
  );
}

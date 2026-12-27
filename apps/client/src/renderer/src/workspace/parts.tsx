import { App, Input, Tooltip } from 'antd';
import { ArrowUp, File, FileCode2, FileImage, FileJson, FileText, LoaderCircle, MessageSquarePlus, X } from 'lucide-react';
import { useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import type { Delta } from '@shared/workspace';

export function Tool({ tip, shortcut, active, children, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  tip: string; shortcut?: string; active?: boolean;
}) {
  return <Tooltip arrow={false} mouseEnterDelay={0.45} title={<>{tip}{shortcut && <span className="st-tooltip-key">{shortcut}</span>}</>}>
    <button type="button" aria-label={tip} aria-pressed={active} className={'ws-tool' + (active ? ' selected' : '') + (className ? ' ' + className : '')} {...props}>{children}</button>
  </Tooltip>;
}

export function Counts({ value }: { value: Delta }) {
  if (value.binary) return <small>二进制</small>;
  if (value.unknown && !value.added && !value.removed) return null;
  return <span className="ws-counts" title={value.unknown ? '仅统计可读取的文本行' : undefined}>
    <span className="ws-added">+{value.added}</span><span className="ws-removed">−{value.removed}</span>
  </span>;
}

export function Wait({ children }: { children?: ReactNode }) {
  return <div className="ws-wait" role="status"><LoaderCircle className="st-spin" size={15}/>{children}</div>;
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return <div className="ws-empty">{icon}<strong>{title}</strong>{children}</div>;
}

export function PathIcon({ path, size = 15 }: { path: string; size?: number }) {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const FileIcon = /^(ts|tsx|jsx?|css|scss|py|c|cpp|rs|rb|java|kt|go|sh|vue|php|html|ps1)$/.test(ext) ? FileCode2
    : /^(json|jsonl|yml|yaml|toml)$/.test(ext) ? FileJson
    : /^(png|jpe?g|gif|webp|ico|svg)$/.test(ext) ? FileImage : /^(mdx?|txt|log)$/.test(ext) ? FileText : File;
  return <FileIcon size={size} className="ws-fileicon"/>;
}

export function PathName({ path }: { path: string }) {
  const i = path.lastIndexOf('/');
  return <span className="ws-path" title={path}><span>{path.slice(i + 1)}</span>{i >= 0 && <small>{path.slice(0, i)}</small>}</span>;
}

export function compose(text: string) {
  // Leave a normal split intact. In a maximized or narrow panel, reveal the
  // draft before ChatView focuses it on the next frame.
  window.dispatchEvent(new Event('codex:activate-chat'));
  window.dispatchEvent(new CustomEvent('codex:compose', { detail: { text } }));
}

/** A reviewer can draft feedback on a line. Never send automatically. */
export function LineComment({ path, line, removed, snapshot, onClose }: {
  path: string; line: number; removed?: boolean; snapshot?: string; onClose(): void;
}) {
  const [draft, setDraft] = useState('');
  const { message } = App.useApp();
  const submit = () => {
    if (!draft.trim()) return;
    compose(`${path}:${line}${snapshot ? '（历史版本 ' + snapshot + '）' : ''}${removed ? '（原文件）' : ''}\n${draft.trim()}`);
    message.success('已将评论添加到输入框');
    onClose();
  };
  return <div className="ws-feedback">
    <div><MessageSquarePlus size={14}/><span>{path}:{line}</span><Tool tip="取消评论" onClick={onClose}><X size={14}/></Tool></div>
    <Input.TextArea autoFocus variant="borderless" value={draft} autoSize={{ minRows: 2, maxRows: 6 }} placeholder="写下给 Codex 的意见…"
      onChange={(event) => setDraft(event.target.value)} maxLength={4000}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
        if (event.key === 'Enter' && event.ctrlKey) { event.preventDefault(); event.stopPropagation(); submit(); }
      }}/>
    <div><small>Ctrl+Enter</small><button type="button" className="ws-pill strong" onClick={submit} disabled={!draft.trim()}>添加到对话 <ArrowUp size={13}/></button></div>
  </div>;
}

import { closeSearchPanel, openSearchPanel, searchPanelOpen } from '@codemirror/search';
import { EditorView } from '@codemirror/view';
import { App } from 'antd';
import { Check, Copy, ListOrdered, LoaderCircle, Save, Search, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cleanError } from '../util';
import { type FileTarget, useWorkspace } from './context';
import { createEditorState, wrapping, wrapExtension } from './editorSetup';
import type { FileEdit } from './fileDrafts';
import { Tool } from './parts';
import './inlineEditor.css';

function placeOnLine(view:EditorView, line:number, column = 1) {
  if (line < 1 || line > view.state.doc.lines) return;
  const row = view.state.doc.line(line);
  const anchor = Math.min(row.to,row.from + Math.max(0,column - 1));
  view.dispatch({selection:{anchor},effects:EditorView.scrollIntoView(anchor,{y:'center'})});
}

export default function InlineEditor({ edit, target, wrap, locate }: {
  edit:FileEdit; target:FileTarget; wrap:boolean; locate():void;
}) {
  const {message} = App.useApp();
  const { drafts, finishEditing, saveFile, busy, api, ref, revision } = useWorkspace();
  const mount = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const editor = useRef<EditorView | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const [jump,setJump] = useState<string>();
  const [conflict,setConflict] = useState('');
  const {path,source} = edit;
  const match = /^(\d+)(?::(\d+))?$/.exec(jump ?? '');
  const goLine = Number(match?.[1]);
  const goColumn = Number(match?.[2] ?? 1);
  const valid = !!(goLine >= 1 && goLine <= (edit.state?.doc.lines ?? 0) && goColumn > 0);

  useLayoutEffect(() => {
    if (!mount.current) return;
    let alive = true;
    const state = edit.state ?? createEditorState(path,source.text,wrap);
    drafts.update(edit,state);
    const position = (view:EditorView) => {
      const head = view.state.selection.main.head;
      const row = view.state.doc.lineAt(head);
      if (label.current) label.current.textContent = '行 ' + row.number + '，列 ' + (head - row.from + 1);
    };
    const view = editor.current = new EditorView({
      parent:mount.current, state,
      dispatchTransactions(trs,current) {
        if (!alive) return;
        current.update(trs);
        drafts.update(edit,current.state);
        if (trs.some(tr => tr.selection || tr.docChanged)) position(current);
      },
    });
    position(view);
    if (edit.left || edit.top) {
      const {top,left} = edit;
      view.requestMeasure({read:() => ({top,left}), write: point => view.scrollDOM.scrollTo(point.left,point.top)});
    }
    if (edit.focus) view.focus();
    const frame = requestAnimationFrame(() => { edit.focus = false; });
    return () => {
      cancelAnimationFrame(frame);
      if (view.scrollDOM.clientHeight) {
        edit.top = view.scrollDOM.scrollTop;
        edit.left = view.scrollDOM.scrollLeft;
      }
      alive = false;
      view.destroy();
      editor.current = undefined;
    };
    // Only switching to a different edit should replace the view. Saving,
    // resizing or changing syntax preferences must preserve the undo stack.
  },[drafts,edit,path]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    if (view.lineWrapping !== wrap) view.dispatch({effects:wrapping.reconfigure(wrapExtension(wrap))});
  },[wrap,edit]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (view && edit.lastTarget !== target && target.line) placeOnLine(view,target.line);
    edit.lastTarget = target;
  },[edit,target]);
  useEffect(() => {
    if (!api || !ref) return;
    let alive = true;
    // Check changes outside the app. Never reload over an open document.
    void api.preview(ref,path).then(next => {
      if (alive && edit.source === source)
        setConflict(next.version === source.version ? '' : '磁盘上的文件已改变。请先复制需要保留的内容，退出编辑后重新打开文件。');
    },err => { if (alive) setConflict(cleanError(err)); });
    return () => { alive = false; };
  },[api,ref,edit,source,path,revision]);
  const showJump = () => {
    const view = editor.current;
    if (!view) return;
    if (searchPanelOpen(view.state)) closeSearchPanel(view);
    setJump(String(view.state.doc.lineAt(view.state.selection.main.head).number));
    input.current?.select();
  };
  const search = () => {
    setJump(undefined);
    const view = editor.current;
    if (view) openSearchPanel(view);
  };
  useEffect(() => {
    const handle = (e:KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
          e.key.toLowerCase() !== 'f' || document.querySelector('[role=dialog]')) return;
      const side = mount.current?.closest('.ws-side');
      if (!(e.target instanceof Element) || !side?.contains(e.target)) return;
      e.preventDefault(); e.stopPropagation(); search();
    };
    window.addEventListener('workspace:go-to-line',showJump);
    window.addEventListener('keydown',handle,true);
    return () => {
      window.removeEventListener('workspace:go-to-line',showJump);
      window.removeEventListener('keydown',handle,true);
    };
  },[edit]);
  const closeJump = () => {
    setJump(undefined);
    editor.current?.focus();
  };
  const copyDraft = async () => {
    const view = editor.current;
    if (!view) return;
    try {
      await navigator.clipboard.writeText(view.state.doc.toString());
      message.success('已复制编辑内容');
    } catch { message.error('无法写入剪贴板，请选中内容后手动复制'); }
  };
  return <section className="ws-edit" aria-label={'正在编辑 ' + path} onKeyDownCapture={event => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Escape' && !event.ctrlKey) {
      event.preventDefault(); event.stopPropagation();
      if (event.repeat) return;
      const view = editor.current;
      if (jump !== undefined) closeJump();
      else if (view && searchPanelOpen(view.state)) closeSearchPanel(view);
      else finishEditing(path);
    }
  }}>
    <div className="ws-file-bar">
      <button type="button" className="ws-path-full" title={path + ' · 在文件树中定位'} aria-label="在文件树中定位" onClick={locate}><bdi>{path}</bdi></button>
      <span className="ws-spacer"/>
      <Tool tip="在文件中查找" shortcut="Ctrl+F" onClick={search}><Search size={14}/></Tool>
      <Tool tip="跳转到行" shortcut="Ctrl+L" onClick={showJump}><ListOrdered size={15}/></Tool>
      <Tool tip="保存文件" shortcut="Ctrl+S" disabled={!edit.dirty || edit.saving || busy}
        className="ws-save-file" onClick={() => void saveFile(edit)}>
        {edit.saving ? <LoaderCircle size={14} className="st-spin"/> : <Save size={14}/>}
      </Tool>
      <Tool tip="退出编辑" shortcut="Esc" disabled={edit.saving} onClick={() => finishEditing(path)}><Check size={16}/></Tool>
    </div>
    {jump !== undefined && <form className="ws-goto cm-panel" onSubmit={event => {
      event.preventDefault();
      if (!valid || !editor.current) return;
      placeOnLine(editor.current,goLine,goColumn); closeJump();
    }}>
      <label htmlFor="ws-edit-line">跳转到行</label>
      <input id="ws-edit-line" name="line" aria-label="行号或行号和列号" value={jump} maxLength={20}
        ref={input} autoFocus autoComplete="off" onFocus={e => e.currentTarget.select()}
        onChange={e => setJump(e.target.value)} placeholder={'1 – ' + edit.state?.doc.lines}/>
      <button type="submit" className="ws-pill strong" disabled={!valid}>跳转</button>
      <Tool tip="取消跳转" onClick={closeJump}><X size={14}/></Tool>
    </form>}
    <div className="ws-cm-host" ref={mount}/>
    {(edit.error || conflict) && <div className="ws-edit-error" role="alert">
      <span>{edit.error ? cleanError(new Error(edit.error)) : conflict}</span>
      <Tool tip="复制编辑内容" onClick={() => void copyDraft()}><Copy size={14}/></Tool>
    </div>}
    <div className="ws-file-status">
      <span className={edit.dirty ? 'ws-dirty-text' : ''}>{edit.saving ? '保存中' : edit.dirty ? '未保存' : '编辑中'}</span>
      <span className="ws-spacer"/>
      <span ref={label}/>
      <span className="ws-encoding">UTF-8{source.bom ? ' BOM' : ''}</span><span>{source.eol}</span>
    </div>
  </section>;
}

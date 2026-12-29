import type { EditorState, Text } from '@codemirror/state';
import type { Preview, WorkspaceRef } from '@shared/workspace';

/**
 * The renderer owns one store per connection. Only a live tab can create an
 * edit. The editor state, undo history and cursor never go to localStorage,
 * the VPS, or another Windows project.
 */
export interface FileEdit {
  readonly scope: string;
  readonly projectId: string;
  readonly folder: string;
  readonly path: string;
  source: Preview;
  state?: EditorState;
  clean?: Text;
  dirty: boolean;
  saving: boolean;
  top: number;
  left: number;
  error?: string;
  lastTarget?: { path: string; line?: number };
  focus?: boolean;
}

export const fileScope = ({ origin, keyId, projectId, folder, folderRevision }: WorkspaceRef) =>
  JSON.stringify([origin, keyId, projectId, folder, folderRevision]);
export const filePending = (edit?: FileEdit) => !!(edit && (edit.dirty || edit.saving));

export class FileDrafts {
  private edits = new Map<string, Map<string, FileEdit>>();
  private listeners = new Set<() => void>();
  private revision = 0;
  snapshot = () => this.revision;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  private changed() {
    this.revision++;
    for (const notify of this.listeners) notify();
  }
  get(scope:string, path:string) { return this.edits.get(scope)?.get(path); }
  list(scope:string) { return Array.from(this.edits.get(scope)?.values() ?? []); }
  pending(projectId?:string) {
    const pending:FileEdit[] = [];
    for (const group of this.edits.values()) {
      for (const edit of group.values()) {
        if ((!projectId || edit.projectId === projectId) && filePending(edit)) pending.push(edit);
      }
    }
    return pending;
  }
  start(ref:WorkspaceRef, path:string, source:Preview):FileEdit {
    if (!source.version || source.binary || source.tooLarge) throw new Error('此文件只能预览');
    const scope = fileScope(ref);
    const existing = this.get(scope,path);
    if (existing) return existing;
    const group = this.edits.get(scope) ?? new Map<string, FileEdit>();
    const edit: FileEdit = { scope, projectId:ref.projectId, folder:ref.folder, path, source, dirty:false, saving:false, top:0, left:0, focus:true };
    group.set(path,edit);
    this.edits.set(scope,group);
    this.changed();
    return edit;
  }
  // EditorState is immutable. Preserve selection and undo on every transaction,
  // but only notify React when a visible tab indicator changes.
  update(edit:FileEdit, state:EditorState) {
    if (this.get(edit.scope,edit.path) !== edit) return;
    const previous = edit.state?.doc;
    edit.state = state;
    edit.clean ??= state.doc;
    if (previous === state.doc) return;
    const dirty = !state.doc.eq(edit.clean);
    if (edit.dirty !== dirty) {
      edit.dirty = dirty;
      this.changed();
    }
  }
  async save(edit:FileEdit, write:(text:string, version:string) => Promise<Preview>) {
    const doc = edit.state?.doc;
    const version = edit.source.version;
    if (!doc || !version || !edit.dirty || edit.saving || this.get(edit.scope,edit.path) !== edit) return;
    edit.error = undefined;
    edit.saving = true;
    this.changed();
    try {
      const body = doc.toString();
      const source = await write(body,version);
      if (!source.version || source.binary || source.tooLarge || source.text.replace(/\r\n/g,'\n') !== body) {
        throw new Error('文件已被其他程序修改。请复制保留你的编辑，重新打开文件后再试。');
      }
      if (this.get(edit.scope,edit.path) !== edit) return;
      // Only the captured revision reached disk. A later keystroke, even an
      // undo during the write, must remain editable and marked as unsaved.
      edit.source = source;
      edit.clean = doc;
      edit.dirty = !edit.state!.doc.eq(doc);
      return source;
    } catch (error) {
      edit.error = error instanceof Error ? error.message.replace(/^Error: /,'') : String(error);
      throw error;
    } finally {
      edit.saving = false;
      this.changed();
    }
  }
  // Never drop an edit that is in flight, or one created after the prompt.
  remove(scope:string, candidates:FileEdit[], discard = false) {
    const group = this.edits.get(scope);
    if (!candidates.length) return true;
    if (!group || candidates.some(entry => group.get(entry.path) !== entry ||
      entry.saving || (!discard && entry.dirty))) return false;
    for (const entry of candidates) group.delete(entry.path);
    if (!group.size) this.edits.delete(scope);
    this.changed();
    return true;
  }
  releaseClean(scope:string) {
    this.remove(scope,this.list(scope).filter(edit => !filePending(edit)));
  }
}

// The shell and Key manager live outside WorkspaceProvider. They must guard
// dirty documents even when the file panel is hidden or another project is open.
const mounted = new Set<FileDrafts>();
export function mountDrafts(store:FileDrafts) {
  mounted.add(store);
  return () => { mounted.delete(store); };
}
export function pendingFileEdits(projectId?:string) {
  return Array.from(mounted).flatMap(store => store.pending(projectId));
}

/** 另一台设备更换绑定后，旧缓冲区只允许用户手工复制或明确丢弃，不能写到新目录。 */
export function discardDetachedEdit(edit: FileEdit) {
  for (const store of mounted) {
    if (store.get(edit.scope, edit.path) === edit) return store.remove(edit.scope, [edit], true);
  }
  return false;
}

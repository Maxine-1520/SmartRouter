import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { FileDrafts, filePending, fileScope, mountDrafts, pendingFileEdits, type FileEdit } from '../src/renderer/src/workspace/fileDrafts';
import { createEditorState } from '../src/renderer/src/workspace/editorSetup';
import type { Preview } from '../src/shared/workspace';

const binding = { keyId:'test-key', projectId:'local', folder:'D:\\demo' };
const scope = fileScope(binding);
const preview = (text = '初稿\r\n', version = '1'):Preview => ({
  text,version,bytes:Buffer.byteLength(text),eol:'CRLF',
});
function open(store:FileDrafts,name = 'src/hello.ts') {
  const edit = store.start(binding,name,preview());
  store.update(edit,EditorState.create({doc:edit.source.text}));
  return edit;
}
function replace(store:FileDrafts,edit:FileEdit,text:string) {
  const state = edit.state!;
  store.update(edit,state.update({changes:{from:0,to:state.doc.length,insert:text}}).state);
}

describe('desktop file tabs', () => {
  it('isolates bindings by Key, folder, project and exact relative path', () => {
    const store = new FileDrafts();
    const first = open(store);
    replace(store,first,'one');
    expect(store.get(scope,first.path)).toBe(first);
    expect(store.start(binding,first.path,preview('reopened'))).toBe(first);
    for (const next of [{keyId:'k2'},{projectId:'alt'},{folder:'D:\\renamed'}]) {
      expect(store.get(fileScope({...binding,...next}),first.path)).toBeUndefined();
    }
    expect(store.get(scope,'other/hello.ts')).toBeUndefined();
    expect(first.state?.doc.toString()).toBe('one');
  });
  it('returns to clean state on undo and does not rerender unrelated tabs for each key', () => {
    const store = new FileDrafts();
    const first = open(store);
    const listener = vi.fn();
    const off = store.subscribe(listener);
    replace(store,first,'一');
    replace(store,first,'二');
    replace(store,first,'三');
    expect(listener).toHaveBeenCalledTimes(1);
    replace(store,first,'初稿\n');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(first.dirty).toBe(false);
    off();
  });
  it('saves only the captured document, retains later keys, coalesces repeats and uses the new revision', async () => {
    const store = new FileDrafts();
    const a = open(store);
    const b = open(store,'docs/readme.md');
    replace(store,a,'one');
    replace(store,b,'other');
    let finish!:(p:Preview)=>void;
    const wait = new Promise<Preview>(resolve => { finish = resolve; });
    const write = vi.fn(() => wait);
    const saving = store.save(a,write);
    expect(a.saving).toBe(true);
    expect(store.remove(scope,[a,b],true)).toBe(false);
    expect(store.list(scope)).toHaveLength(2);
    await store.save(a,write);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('one','1');
    replace(store,a,'two');
    finish(preview('one','2'));
    await saving;
    expect(a.dirty).toBe(true);
    expect(a.state?.doc.toString()).toBe('two');
    expect(b.state?.doc.toString()).toBe('other');
    const second = vi.fn(async()=>preview('two','3'));
    await store.save(a,second);
    expect(second).toHaveBeenCalledWith('two','2');
    expect(filePending(a)).toBe(false);
    expect(b.dirty).toBe(true);
    replace(store,a,'one');
    expect(a.dirty).toBe(true);
    replace(store,a,'two');
    expect(a.dirty).toBe(false);
  });
  it('does not forget an undo that lands during a save', async () => {
    const store = new FileDrafts();
    const edit = open(store);
    replace(store,edit,'new');
    const done = store.save(edit,async () => preview('new','2'));
    replace(store,edit,'初稿\n');
    expect(edit.dirty).toBe(false);
    expect(filePending(edit)).toBe(true);
    await done;
    expect(edit.dirty).toBe(true);
    expect(edit.state!.doc.toString()).toBe('初稿\n');
  });
  it('reports external conflicts and retains the original disk revision', async () => {
    const store = new FileDrafts();
    const a = open(store);
    replace(store,a,'draft');
    await expect(store.save(a,async () => { throw new Error('conflict'); })).rejects.toThrow('conflict');
    expect(a).toMatchObject({dirty:true,saving:false,error:'conflict'});
    expect(a.source.version).toBe('1');
    expect(a.state!.doc.toString()).toBe('draft');
    expect(store.remove(scope,[a])).toBe(false);
    expect(store.remove(scope,[a],true)).toBe(true);
    const b = open(store);
    expect(store.remove(scope,[a],true)).toBe(false);
    expect(store.get(scope,a.path)).toBe(b);
    const stale = vi.fn();
    await store.save(a,stale);
    expect(stale).not.toHaveBeenCalled();
  });
  it('rejects an unrelated readback after saving and never adopts another writer’s revision', async () => {
    const store = new FileDrafts();
    const edit = open(store);
    replace(store,edit,'mine\n');
    for (const receipt of [preview('someone else','3'), {text:'mine\n',bytes:5}]) {
      await expect(store.save(edit,async () => receipt)).rejects.toThrow('其他程序修改');
      expect(edit.source.version).toBe('1');
      expect(edit.state?.doc.toString()).toBe('mine\n');
      expect(edit.dirty).toBe(true);
    }
    await store.save(edit,async () => preview('mine\r\n','4'));
    expect(edit.source.version).toBe('4');
    expect(edit.dirty).toBe(false);
  });
  it('allows an inaccessible folder’s pending work to be recovered without applying it to a new binding', () => {
    const store = new FileDrafts();
    const edit = open(store);
    replace(store,edit,'unsaved');
    const other = {...binding,folder:'D:\\changed'};
    const current = store.start(other,edit.path,preview('other contents'));
    expect(store.pending(binding.projectId).map(e => [e.folder,e.path,e.state?.doc.toString()]))
      .toEqual([[binding.folder,edit.path,'unsaved']]);
    expect(store.remove(fileScope(other),[edit],true)).toBe(false);
    expect(store.remove(edit.scope,[edit],true)).toBe(true);
    expect(store.get(fileScope(other),edit.path)).toBe(current);
    expect(current.source.text).toBe('other contents');
  });
  it('protects hidden edits during close and releases clean tabs while switching projects', () => {
    const store = new FileDrafts();
    const unmount = mountDrafts(store);
    try {
      const a = open(store);
      const b = open(store,'README.md');
      replace(store,b,'pending');
      expect(store.remove(scope,[a,b])).toBe(false);
      expect(store.list(scope)).toHaveLength(2);
      store.releaseClean(scope);
      expect(store.list(scope)).toEqual([b]);
      expect(pendingFileEdits('other')).toHaveLength(0);
      expect(pendingFileEdits(binding.projectId)).toEqual([b]);
      expect(pendingFileEdits()).toEqual([b]);
    } finally { unmount(); }
    expect(pendingFileEdits()).toHaveLength(0);
  });
  it('does not edit large, binary or unversioned previews', () => {
    const store = new FileDrafts();
    for (const flags of [{tooLarge:true},{binary:true},{version:undefined}]) {
      expect(() => store.start(binding,'data',{...preview(),...flags})).toThrow();
    }
    expect(store.list(scope)).toHaveLength(0);
  });
  it('preserves Unicode and prepares language extensions without changing the file', () => {
    for (const ext of ['tsx','mjs','py','json','html','css','md','ps1','sh','go','rs','sql','xml','kts','java','toml','cpp','yaml','txt']) {
      const state = createEditorState('src/demo.'+ext,'你好 🙂\r\n中间\r\n',true);
      expect(state.doc.toString()).toBe('你好 🙂\n中间\n');
      expect(state.doc.lines).toBe(3);
    }
  });
});

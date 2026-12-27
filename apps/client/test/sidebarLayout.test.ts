import { describe,it,expect } from 'vitest';
import { editLayout,orderProjects,type SidebarHistory } from '../src/renderer/src/shell/sidebarLayout';
const folders=['c','a','b'].map(projectId=>({projectId,displayName:projectId,path:'/'+projectId}));
const initial:SidebarHistory={layout:{pins:['q','r'],favorites:['a'],order:[],sort:'server'},undo:[],redo:[]};
const ids=(state:SidebarHistory)=>orderProjects(folders,state.layout).map(p=>p.projectId);
describe('Sidebar ordering',()=>{
  it('sorts pinned folders first, allows manual ordering and supports undo/redo',()=>{
    expect(ids(initial)).toEqual(['a','c','b']);
    const named=editLayout(initial,{type:'sort',sort:'name'});
    expect(ids(named)).toEqual(['a','b','c']);
    const dragged=editLayout(named,{type:'move',ids:ids(named),move:{section:'project',id:'b',to:'c',after:true}});
    expect(dragged.layout.sort).toBe('manual');
    expect(ids(dragged)).toEqual(['a','c','b']);
    const undo=editLayout(dragged,{type:'undo'});
    expect(undo.layout).toEqual(named.layout);
    expect(editLayout(undo,{type:'redo'}).layout).toEqual(dragged.layout);
    expect(editLayout(undo,{type:'favorite',id:'b'}).redo).toEqual([]);
    expect(folders[0]!.projectId).toBe('c');
  });
  it('ignores foreign ids, no-op drops and moves between pinned and unpinned groups',()=>{
    for(const id of ['missing','a','c','b']){
      expect(editLayout(initial,{type:'move',ids:ids(initial),move:{section:'project',id,to:'b',after:false}})).toBe(initial);
    }
  });
  it('reorders chat pins without touching projects or sharing a long history',()=>{
    const next=editLayout(initial,{type:'move',ids:[],move:{section:'pins',id:'q',to:'r',after:true}});
    expect(next.layout.pins).toEqual(['r','q']);
    expect(ids(next)).toEqual(ids(initial));
    let changed=next;
    for(let i=0;i<51;i++) changed=editLayout(changed,{type:'pin',id:'test-'+i});
    expect(changed.undo).toHaveLength(40);
  });
});

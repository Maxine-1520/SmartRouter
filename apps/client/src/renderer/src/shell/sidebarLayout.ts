import type { Project } from '@shared/types';
import { loadLocal, toggle } from './model';

/** Only display preferences are undoable. No request to a VPS is made during undo. */
export type Shelf = 'pins' | 'project' | 'favorite';
export type ItemMove = { section:Shelf; id:string; to:string; after:boolean };
export type SidebarOrder = 'server' | 'manual' | 'name';
export type SidebarLayout = { pins:string[]; favorites:string[]; order:string[]; sort:SidebarOrder };
export type SidebarHistory = { layout:SidebarLayout; undo:SidebarLayout[]; redo:SidebarLayout[] };
export type SidebarChange =
  | { type:'pin' | 'favorite'; id:string }
  | { type:'sort'; sort:SidebarOrder }
  | { type:'move'; ids:string[]; move:ItemMove }
  | { type:'undo' | 'redo' };

export function initialLayout(prefix:string): SidebarHistory {
  const ids=(key:string)=>[...new Set(loadLocal<string[]>(prefix+key, []))];
  const sort = loadLocal<string>(prefix+'sort', 'server');
  return {layout:{ pins:ids('pins'), favorites:ids('favorites'), order:ids('order'),
    sort:sort === 'name' || sort === 'manual' ? sort : 'server' }, undo:[], redo:[]};
}

export function orderProjects(projects:Project[], layout:SidebarLayout) {
  const favored = new Set(layout.favorites);
  const order = new Map(layout.order.map((id,i)=>[id,i]));
  const position = (id:string) => order.get(id) ?? order.size;
  return [...projects].sort((a,b) => {
    const priority = Number(favored.has(b.projectId)) - Number(favored.has(a.projectId));
    if (priority) return priority;
    if (layout.sort === 'name') return a.displayName.localeCompare(b.displayName, 'zh-CN');
    if (layout.sort === 'manual') return position(a.projectId) - position(b.projectId);
    return 0;
  });
}

export function editLayout(state:SidebarHistory, change:SidebarChange): SidebarHistory {
  const {layout, undo, redo} = state;
  const push = (items:SidebarLayout[]) => [...items.slice(-39),layout];
  if (change.type==='undo') return !undo.length ? state : {layout:undo.at(-1)!,undo:undo.slice(0,-1),redo:push(redo)};
  if (change.type==='redo') return !redo.length ? state : {layout:redo.at(-1)!,undo:push(undo),redo:redo.slice(0,-1)};
  let next:SidebarLayout;
  switch (change.type) {
    case 'pin': next = {...layout,pins:toggle(layout.pins,change.id)}; break;
    case 'favorite': next = {...layout,favorites:toggle(layout.favorites,change.id)}; break;
    case 'sort':
      if (change.sort===layout.sort) return state;
      next = {...layout,sort:change.sort}; break;
    case 'move': {
      const {section,id,to,after} = change.move;
      const visible = section==='pins' ? layout.pins : change.ids;
      if (id===to || !visible.includes(id) || !visible.includes(to)) return state;
      if (section!=='pins' && [id,to].some(x=>layout.favorites.includes(x)!==(section==='favorite'))) return state;
      const order = visible.filter(x=>x!==id);
      order.splice(order.indexOf(to) + Number(after),0,id);
      if (order.every((x,i)=>x===visible[i])) return state;
      next = section==='pins' ? {...layout,pins:order} : {...layout,order,sort:'manual'};
      break;
    }
    default:return state;
  }
  return {layout:next,undo:push(undo),redo:[]};
}

import { useState, type DragEvent, type KeyboardEvent } from 'react';
import type { Shelf } from './sidebarLayout';
import { mobile, useStudio } from './controller';

export function useSidebarMove(section:Shelf, id:string, enabled = true) {
  const [edge,setEdge] = useState<'top'|'bottom'>();
  const s = useStudio();
  if (mobile || !enabled) return {};
  const mime = 'application/x-smartrouter-' + section;
  const after = (e:DragEvent<HTMLElement>) => {
    const bounds=e.currentTarget.getBoundingClientRect();
    return e.clientY >= bounds.top + bounds.height/2;
  };
  return {
    draggable:true,
    'data-drop-edge':edge,
    onDragStart(e:DragEvent<HTMLElement>) {
      e.dataTransfer.effectAllowed='move';
      // A private format keeps opaque project IDs out of text fields and file drops.
      e.dataTransfer.setData(mime, id);
    },
    onDragOver(e:DragEvent<HTMLElement>) {
      if (!e.dataTransfer.types.includes(mime)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect='move';
      setEdge(after(e)?'bottom':'top');
    },
    onDragLeave() { setEdge(undefined); },
    onDragEnd() { setEdge(undefined); },
    onDrop(e:DragEvent<HTMLElement>) {
      setEdge(undefined);
      if (!e.dataTransfer.types.includes(mime)) return;
      e.preventDefault();
      s.moveItem({section, id:e.dataTransfer.getData(mime), to:id, after:after(e)});
    },
    onKeyDown(e:KeyboardEvent<HTMLElement>) {
      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || (e.key!=='ArrowUp' && e.key!=='ArrowDown')) return;
      const ids=section==='pins' ? s.pinned : s.folders.filter(p=>s.favorites.includes(p.projectId)===(section==='favorite')).map(p=>p.projectId);
      const down=e.key==='ArrowDown';
      const target=ids[ids.indexOf(id)+(down?1:-1)];
      if (!target) return;
      e.stopPropagation();
      e.preventDefault();
      s.moveItem({section,id,to:target,after:down});
    },
  };
}

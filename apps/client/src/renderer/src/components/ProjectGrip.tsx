import { HolderOutlined } from '@ant-design/icons';
import { useEffect, useRef } from 'react';
import type { Project } from '@shared/types';

export function ProjectGrip({ project, move }: {
  project: Project;
  move: (anchorId: string, after: boolean) => void;
}) {
  const dispose = useRef<() => void>(() => {});
  useEffect(() => () => dispose.current(), []);
  return <button type="button" className="project-grip" aria-label={'拖动排序 · ' + project.displayName}
    title="拖动排序，也可使用项目菜单" onClick={e => e.stopPropagation()}
    onPointerDown={e => {
      if (!e.isPrimary || e.button !== 0) return;
      e.stopPropagation();
      const handle = e.currentTarget;
      const body = handle.closest<HTMLElement>('.sidebar-body')!;
      const id = e.pointerId;
      handle.setPointerCapture(id);
      let ready = e.pointerType !== 'touch';
      const hold = setTimeout(() => { ready = true; }, 260);
      let target: HTMLElement | undefined;
      let after = false;
      const clear = () => target?.classList.remove('drop-before','drop-after');
      const drag = (event: PointerEvent) => {
        if (event.pointerId !== id || !ready) return;
        const { clientX: x, clientY: y } = event;
        clear();
        target = undefined;
        const box = body.getBoundingClientRect();
        if (y < box.top + 24) body.scrollTop -= 16;
        if (y > box.bottom - 24) body.scrollTop += 16;
        const row = document.elementFromPoint(x,y)?.closest<HTMLElement>('[data-project-id]');
        if (!row || !body.contains(row) || row.dataset.projectId === project.projectId ||
          row.classList.contains('pinned') !== !!project.pinned) return;
        target = row;
        const rect = row.getBoundingClientRect();
        after = y >= rect.top + rect.height / 2;
        row.classList.add(after ? 'drop-after' : 'drop-before');
      };
      const finish = (event: PointerEvent) => {
        if (event.pointerId !== id) return;
        if (event.type === 'pointerup') drag(event);
        dispose.current();
        if (event.type === 'pointerup' && target?.dataset.projectId) move(target.dataset.projectId, after);
      };
      handle.addEventListener('pointermove', drag);
      handle.addEventListener('pointerup', finish);
      handle.addEventListener('lostpointercapture', finish);
      dispose.current = () => {
        clearTimeout(hold);
        clear();
        handle.removeEventListener('pointermove', drag);
        handle.removeEventListener('pointerup', finish);
        handle.removeEventListener('lostpointercapture', finish);
      };
    }}><HolderOutlined /></button>;
}

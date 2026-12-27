import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const widthKey = 'smartrouter.layout.tree-width';
function preferredWidth() {
  try {
    const value = Number(localStorage.getItem(widthKey));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch { return 0; }
}
function remember(width: number) {
  try { localStorage.setItem(widthKey, String(width)); } catch { /* Layout still works in memory. */ }
}

// The explorer never auto-hides when a file opens. Clamp the *displayed*
// splitter only, so shrinking the window doesn't overwrite the user's width.
export function FileSplit({ tree, children, collapsed }: { tree: ReactNode; children?: ReactNode; collapsed: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const fromTree = useRef(false);
  const [width, setWidth] = useState(preferredWidth);
  const [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    const element = host.current!;
    const measure = () => { if (element.clientWidth) setAvailable(element.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const min = Math.min(112, Math.round(available * .28));
  const max = Math.max(min, Math.min(420, available - 192, Math.round(available * .47)));
  const clamp = (value: number) => Math.min(max, Math.max(min, value));
  const size = clamp(width || Math.min(216, Math.round(available * .33)));
  const adjust = (value: number) => {
    setWidth(value);
    remember(value);
  };
  const split = !!children && !collapsed;
  return <div className="ws-file-split" ref={host} style={{ gridTemplateColumns: split ? size + 'px minmax(0, 1fr)' : 'minmax(0, 1fr)' }}
    onClickCapture={(event) => {
      // The first click opens immediately. The second click can land on an
      // editor control after the tree has narrowed, or undo a folder toggle.
      if (event.detail > 1 && fromTree.current) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      fromTree.current = event.target instanceof Element && !!event.target.closest('.ws-node');
    }}>
    {tree}
    {children && <section className="ws-preview" aria-label="文件内容">
      {split && <div role="separator" tabIndex={0} aria-label="调整文件树宽度" aria-orientation="vertical"
        aria-valuemin={min} aria-valuemax={max} aria-valuenow={size} aria-valuetext={size + ' 像素'}
        title="拖动调整文件树宽度，双击恢复默认" className="ws-tree-divider"
        onDoubleClick={() => adjust(0)}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            setWidth(clamp(Math.round(event.clientX - host.current!.getBoundingClientRect().left)));
          }
        }}
        onLostPointerCapture={() => remember(width)}
        onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter'].includes(event.key)) return;
          event.preventDefault();
          if (event.key === 'Enter') adjust(0);
          else if (event.key === 'Home' || event.key === 'End') adjust(event.key === 'Home' ? min : max);
          else adjust(clamp(size + (event.key === 'ArrowRight' ? 16 : -16)));
        }}/>}
      {children}
    </section>}
  </div>;
}

import { ChevronRight, Infinity as InfinityIcon, RotateCcw, Zap } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { effortLabel, type effortOptions, type SpeedControl } from './thread';
import { usePopover } from './usePopover';
import './effort.css';

interface Props {
  id: string;
  anchor: HTMLElement;
  model: string;
  value: string;
  options: ReturnType<typeof effortOptions>;
  resume?: string;
  speed?: SpeedControl;
  select(value: string): void;
  close(): void;
  showModels(): void;
  done(): void;
  closing?: boolean;
}

/** The control changes width with the translated label. Interpolate that width
 * alongside the crossfade so the model name doesn't jump when changing levels. */
export function EffortLabel({ value }: { value: string }) {
  const element = useRef<HTMLSpanElement>(null);
  const last = useRef<{ label: string; width: number } | null>(null);
  const label = effortLabel(value);
  useLayoutEffect(() => {
    const el = element.current;
    if (!el) return;
    const width = el.querySelector('span')?.offsetWidth ?? 0;
    const before = last.current;
    last.current = { label, width };
    if (!before || !width || before.label === label || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    el.dataset.from = before.label;
    const transition = el.animate([{ width: `${before.width}px` }, { width: `${width}px` }], {
      duration: 165, easing: 'cubic-bezier(.2,.8,.2,1)',
    });
    return () => {
      delete el.dataset.from;
      transition.cancel();
    };
  }, [label]);

  return <span className="cx-effort-value" ref={element}><span key={value}>{label}</span></span>;
}

// The animation lives entirely in the visible popup. Deterministic offsets avoid
// rerandomizing the particle field as new tokens arrive in the conversation.
const sparks = Array.from({ length: 38 }, (_, i) => (
  <i key={i} style={{
    left: `${(i * 41 + 7) % 97}%`, top: `${10 + (i * 17 + i * i) % 76}%`,
    width: 1.25 + (i * 19 % 11) / 5, animationDelay: `-${(i * 71) % 2400}ms`,
    animationDuration: `${1800 + i * 59 % 1700}ms`,
  }} />
));

export function EffortPicker({ id, model, anchor, value, options, select, resume, speed, showModels, closing, close, done }: Props) {
  const { levels, persistent, canPersist, fallback } = options;
  const fixed = persistent ? resume ?? fallback : value;
  const index = Math.max(0, levels.indexOf(fixed ?? ''));
  const [dragging, setDragging] = useState(false);
  const pressX = useRef<number | undefined>(undefined);
  const release = () => { pressX.current = undefined; setDragging(false); };
  const [preview, setPreview] = useState<number>();
  const [warning, setWarning] = useState(false);
  const panel = usePopover({ anchor, align: 'end', closing, close });
  const ratio = (n: number) => levels.length < 2 ? .5 : n / (levels.length - 1);
  const current = (n: number) => `${100 * ratio(n)}%`;
  const slider = levels.length > 0;
  const reset = fallback && (persistent || value !== fallback);

  useEffect(() => {
    if (!warning) return;
    const timer = window.setTimeout(() => setWarning(false), 2000);
    return () => window.clearTimeout(timer);
  }, [warning]);

  const choose = (level: string) => {
    setWarning(level === 'persistent' && !persistent);
    setPreview(undefined);
    select(level);
  };

  return createPortal(
    <div className="cx-popover cx-effort-picker" id={id} ref={panel} role="dialog" tabIndex={-1}
      aria-label="推理强度" inert={!!closing} data-state={closing ? 'closing' : 'open'} data-persistent={persistent}>
      <div className="cx-effort-head">
        {speed ? <button type="button" className="cx-fast-toggle" aria-label="快速模式" aria-pressed={speed.enabled}
          title={speed.enabled ? '恢复标准速度' : '开启快速模式，会消耗更多额度'} onClick={speed.toggle}>
          <Zap aria-hidden size={17} fill={speed.enabled ? 'currentColor' : 'none'} />
        </button> : <span/>}
        <div className="cx-effort-title" aria-live="polite"><EffortLabel value={value} /></div>
        <button type="button" aria-label="恢复默认推理强度" title={fallback ? `恢复默认推理强度（${effortLabel(fallback)}）` : undefined}
          disabled={!reset} onClick={() => fallback && choose(fallback)}><RotateCcw size={14} /></button>
      </div>
      <div className="cx-effort-description" data-warning={warning}>
        <button type="button" aria-label={`选择模型，${model}`} aria-haspopup="listbox" onClick={showModels}>
          <span>{model}</span><ChevronRight size={12} />
        </button>
        {warning && <span role="status">将更快消耗使用额度</span>}
      </div>
      <div className="cx-effort-control" data-dragging={dragging}>
        {slider && <div className="cx-effort-levels" style={{ '--cx-progress': current(index), '--cx-ratio': ratio(index) } as CSSProperties}>
          <div className="cx-effort-track" aria-hidden>
            <div className="cx-effort-fill" />
            {levels.map((level, i) => <i key={level} data-filled={i <= index} style={{ left: `calc(13px + (100% - 26px) * ${ratio(i)})` }} />)}
          </div>
          <span className="cx-effort-thumb" aria-hidden />
          <input type="range" min={0} max={levels.length - 1} step={1} value={index} aria-label="推理强度"
            aria-valuetext={effortLabel(fixed ?? value)} disabled={persistent || levels.length < 2}
            data-autofocus={!persistent && levels.length > 1 ? '' : undefined}
            onChange={(event) => {
              const next = levels[event.currentTarget.valueAsNumber];
              if (next && next !== value) choose(next);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); done(); }
            }}
            onPointerDown={(event) => { if (event.button === 0) pressX.current = event.clientX; }}
            onPointerMove={(event) => {
              // A click on the rail should glide. Once a real drag starts,
              // snap each step to the pointer instead of animating behind it.
              if (pressX.current !== undefined && !event.buttons) release();
              if (pressX.current !== undefined && Math.abs(event.clientX - pressX.current) > 3) setDragging(true);
              const box = event.currentTarget.getBoundingClientRect();
              const ratio = Math.min(1, Math.max(0, (event.clientX - box.left - 13) / Math.max(1, box.width - 26)));
              setPreview(Math.round(ratio * (levels.length - 1)));
            }}
            onPointerLeave={() => setPreview(undefined)}
            onPointerCancel={release} onLostPointerCapture={release} onPointerUp={release} />
          {!persistent && preview !== undefined && levels[preview] && <span aria-hidden className="cx-effort-hint"
            style={{ left: current(preview) }}>{effortLabel(levels[preview]!)}</span>}
        </div>}
        {canPersist && <>
          <div className="cx-effort-cosmos" aria-hidden>{persistent && sparks}</div>
          <button type="button" className="cx-infinity" aria-label="持续模式" aria-pressed={persistent}
            data-autofocus={persistent || levels.length < 2 ? '' : undefined} disabled={persistent && !slider}
            onClick={() => choose(persistent ? resume ?? fallback! : 'persistent')}>
            <InfinityIcon size={17} />
            <span className="cx-effort-hint" aria-hidden>{persistent ? '关闭持续模式' : '持续模式'}</span>
          </button>
        </>}
      </div>
    </div>, document.body,
  );
}

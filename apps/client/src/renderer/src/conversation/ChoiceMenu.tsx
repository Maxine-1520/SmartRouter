import { Check } from 'lucide-react';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePopover } from './usePopover';

export type Choice = {
  key: string;
  label: string;
  detail?: string;
  icon?: ReactNode;
  meta?: string;
  checked?: boolean;
  disabled?: boolean;
  separator?: boolean;
  action(): void;
};

interface Props {
  id: string;
  title: string;
  anchor: HTMLElement;
  choices: Choice[];
  close(): void;
  closing?: boolean;
  align?: 'start' | 'end';
  wide?: boolean;
  typing?: boolean;
}

export function ChoiceMenu({ id, title, choices, anchor, close, wide, typing, closing, align }: Props) {
  const [selected, setSelected] = useState(() => {
    const checked = choices.findIndex((choice) => choice.checked && !choice.disabled);
    return checked >= 0 ? checked : choices.findIndex((choice) => !choice.disabled);
  });
  const active = choices[selected] && !choices[selected]!.disabled ? selected : choices.findIndex((choice) => !choice.disabled);
  const optionId = (index: number) => `${id}-option-${index}`;
  const select = (choice: Choice) => {
    if (choice.disabled || closing) return;
    close();
    choice.action();
  };
  const panel = usePopover({
    anchor, close, closing, typing, align,
    key(event) {
      if (event.key === 'Tab' && (!typing || event.shiftKey)) {
        close();
        anchor.focus({ preventScroll: true });
        return;
      }
      const edge = !typing && (event.key === 'Home' || event.key === 'End');
      if (edge || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === 'ArrowDown' || event.key === 'Home' ? 1 : -1;
        let next = edge ? (step > 0 ? -1 : 0) : active;
        for (let k = 0; k < choices.length; k++) {
          next = (next + step + choices.length) % choices.length;
          if (!choices[next]!.disabled) { setSelected(next); break; }
        }
      } else if (!event.shiftKey && (event.key === 'Enter' || event.key === (typing ? 'Tab' : ' ')) && active >= 0) {
        event.preventDefault();
        event.stopPropagation();
        select(choices[active]!);
      }
    },
  });

  useLayoutEffect(() => {
    const el = panel.current;
    const option = el?.querySelector<HTMLElement>('[data-active=true]');
    if (!el || !option || closing) return;
    option.scrollIntoView({ block: 'nearest' });
    if (typing) {
      anchor.setAttribute('aria-activedescendant', option.id);
      return () => anchor.removeAttribute('aria-activedescendant');
    }
  }, [active, anchor, closing, panel, typing]);

  return createPortal(
    <div className={`cx-popover cx-choice-popup${wide ? ' cx-choice-wide' : ''}`} id={id} ref={panel}
      tabIndex={-1} role="listbox" aria-label={title} aria-activedescendant={active >= 0 ? optionId(active) : undefined}
      data-state={closing ? 'closing' : 'open'} data-typing={!!typing} inert={!!closing}
      onPointerDown={(e) => { if (e.pointerType === 'mouse') e.preventDefault(); }}>
      <div className="cx-choice-title">{title}</div>
      {choices.map((entry, index) => (
        <button type="button" key={entry.key} id={optionId(index)} role="option" tabIndex={-1} aria-selected={entry.checked ?? (index === active)}
          disabled={entry.disabled} className={`cx-choice-row${entry.separator ? ' cx-choice-separate' : ''}`}
          data-active={index === active} onPointerMove={(e) => {
            if (!entry.disabled && index !== active && e.pointerType !== 'touch') setSelected(index);
          }}
          title={entry.detail} onClick={() => select(entry)}>
          {entry.icon && <span className="cx-choice-icon">{entry.icon}</span>}
          <span className="cx-choice-text"><span>{entry.label}</span>{entry.detail && <small>{entry.detail}</small>}</span>
          {entry.meta && <span className="cx-choice-meta">{entry.meta}</span>}
          {entry.checked && <Check className="cx-choice-check" size={16} />}
        </button>
      ))}
    </div>, document.body,
  );
}

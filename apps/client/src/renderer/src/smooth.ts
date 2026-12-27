import { useEffect, useRef, useState } from 'react';

/** Reuse one animation loop across overlapping deltas. Never show a dangling surrogate or stale final text. */
export function useSmoothText(target: string): string {
  const [shown, setShown] = useState(target);
  const previous = useRef(target);
  const goal = useRef(target);
  const frame = useRef(0);
  goal.current = target;
  useEffect(() => {
    if (!target.startsWith(previous.current) || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      previous.current = target;
      setShown(target);
      return;
    }
    if (frame.current) return;
    const step = () => {
      frame.current = 0;
      const remaining = goal.current.length - previous.current.length;
      if (remaining <= 0) return;
      let length = previous.current.length + Math.max(1, Math.ceil(remaining / 13));
      const unit = goal.current.charCodeAt(length - 1);
      if (unit >= 0xd800 && unit <= 0xdbff) length++;
      previous.current = goal.current.slice(0, length);
      setShown(previous.current);
      if (length < goal.current.length) frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  }, [target]);
  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
  }, []);
  return target.startsWith(shown) ? shown : target;
}

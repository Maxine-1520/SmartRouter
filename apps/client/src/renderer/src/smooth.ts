import { useEffect, useRef, useState } from 'react';

/**
 * 流式文字平滑显示：网络到达的片段往往一大块一大块，这里按帧逐步追上目标长度，
 * 积压越多追得越快（约 0.4 秒内追平），既顺滑又不会落后太多。
 */
export function useSmoothText(target: string, direct = false): string {
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target);
  const targetRef = useRef(target);
  targetRef.current = target;

  useEffect(() => {
    if (direct) return;
    // 目标被清空或换成别的文字：直接同步
    if (!target.startsWith(shownRef.current.slice(0, Math.min(shownRef.current.length, target.length)))) {
      shownRef.current = target;
      setShown(target);
    }
    let frame = 0;
    const tick = () => {
      const goal = targetRef.current;
      const cur = shownRef.current;
      if (cur.length >= goal.length) {
        if (cur !== goal) {
          shownRef.current = goal;
          setShown(goal);
        }
        return;
      }
      const backlog = goal.length - cur.length;
      const step = Math.max(1, Math.ceil(backlog / 24));
      shownRef.current = goal.slice(0, cur.length + step);
      setShown(shownRef.current);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, direct]);

  // 网页已由 ChatSession 合并事件。前台立即显示，后台也不依赖暂停的动画帧。
  return direct || !target || !target.startsWith(shown) ? target : shown;
}

import { App } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoalUpdate, ThreadGoal } from '@shared/goal';
import type { ChatProps } from '../conversation/thread';
import type { Session } from '../conversation/useSession';
import { cleanError } from '../util';

const client = window.claudefans;
const delay = (ms:number) => new Promise<void>(resolve => setTimeout(resolve,ms));

/** One instance per mounted thread. Never store the objective in shared browser preferences. */
export function useThreadGoal(view:ChatProps, session:Session) {
  const { message } = App.useApp();
  const { capabilities,conn,sessionId } = view;
  const enabled = !!(capabilities?.goals && client.api.getGoal && client.api.setGoal && client.api.clearGoal);
  const online = conn.status === 'connected';
  const [goal,setGoal] = useState<ThreadGoal|null>(null);
  const [pending,setPending] = useState('');
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const [mutating,setMutating] = useState(false);
  const [editing,setEditing] = useState(false);
  const [expanded,setExpanded] = useState(false);
  const sequence = useRef(0);
  const lock = useRef(false);
  const live = useRef({ session, online });
  live.current = { session, online };

  const inFlight = useRef(0);
  const refresh = useCallback(async (interactive = false) => {
    if (!enabled || !sessionId || !online || lock.current) return;
    if (!interactive && inFlight.current && inFlight.current === sequence.current) return;
    const ticket = ++sequence.current;
    inFlight.current = ticket;
    if (interactive) setLoading(true);
    try {
      const current = await client.api.getGoal!(sessionId);
      if (ticket !== sequence.current || !live.current.session.mounted.current) return;
      setError('');
      // While a successor is starting the server can still report the
      // previous completed goal. Do not mistake it for a confirmation.
      if (pending && current?.status === 'complete' && live.current.session.busy) return;
      setGoal(current);
      if (current || !live.current.session.busy) setPending('');
      if (!current) setEditing(false);
      return current;
    } catch (e) {
      if (ticket === sequence.current && live.current.session.mounted.current) {
        setError(cleanError(e));
        if (interactive) message.error(cleanError(e));
      }
    } finally {
      if (inFlight.current === ticket) inFlight.current = 0;
      if (ticket === sequence.current) setLoading(false);
    }
  }, [sessionId,online,enabled,message,pending]);

  const running = session.busy;
  const queued = session.state.queuePosition != null;
  // A round trip is expensive on the VPS. Refresh on state changes and use a single,
  // non-overlapping timer only while work is active. Never poll hidden windows.
  useEffect(() => {
    setLoading(false);
    if (!enabled || !sessionId || !online || mutating || queued || editing) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (closed) return;
      if (document.visibilityState !== 'hidden') await refresh();
      if (!closed && running) timer = setTimeout(check,pending ? 4000 : 30000);
    };
    const resume = () => {
      if (document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      timer = setTimeout(check,280);
    };
    timer = setTimeout(check,running ? 1100 : 180);
    document.addEventListener('visibilitychange', resume);
    return () => {
      closed = true;
      ++sequence.current;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange',resume);
    };
  }, [enabled,sessionId,online,mutating,running,queued,pending,editing,refresh]);

  const requireOnline = () => {
    if (!enabled || !sessionId || !live.current.online || !live.current.session.mounted.current) {
      throw new Error('当前对话已切换或断开，请重新连接后再试');
    }
  };
  const change = async (patch: GoalUpdate|null, stopToClear = false) => {
    if (lock.current || !sessionId) return;
    requireOnline();
    if (!goal) throw new Error('请先设置目标');
    lock.current = true;
    setMutating(true);
    setLoading(false);
    ++sequence.current;
    try {
      // Codex exec and app-server cannot both write the same rollout. Editing
      // while the turn runs leaves it alone until the user picks Pause & save.
      const checkGoal = async (mayBePaused = false) => {
        const latest = await client.api.getGoal!(sessionId);
        requireOnline();
        if (!latest || latest.objective !== goal.objective || latest.createdAt !== goal.createdAt ||
            (latest.status !== goal.status && !(mayBePaused && latest.status === 'paused')) ||
            (latest.tokenBudget ?? null) !== (goal.tokenBudget ?? null)) {
          setGoal(latest);
          setEditing(false);
          throw new Error('目标已变化，已刷新当前状态，请确认后再试');
        }
        return latest;
      };
      const canInterrupt = patch?.status === 'paused' || (patch === null && stopToClear);
      const stopping = live.current.session.busy;
      if (stopping) {
        if (queued || goal.status !== 'active' || !canInterrupt) {
          throw new Error('请先暂停目标，或等本轮任务结束后再操作');
        }
        if (patch === null || patch.objective !== undefined || patch.tokenBudget !== undefined) await checkGoal();
        if (live.current.session.busy) live.current.session.stop();
        const until = Date.now() + 22000;
        while (live.current.session.busy && Date.now() < until) {
          await delay(220);
          requireOnline();
        }
        if (live.current.session.busy) throw new Error('Codex 仍在停止中，请稍后重试');
      }
      requireOnline();
      const latest = await checkGoal(stopping && canInterrupt);
      if (latest.status === 'paused' && patch?.status === 'paused' && Object.keys(patch).length === 1) {
        setGoal(latest);
        return latest;
      }
      if (live.current.session.busy) throw new Error('新一轮任务已经启动，请等本轮结束后再操作');
      const next = patch === null ? await client.api.clearGoal!(sessionId) : await client.api.setGoal!(sessionId,patch);
      if (live.current.session.mounted.current) {
        setError('');
        setGoal(next);
        setPending('');
        setEditing(false);
      }
      return next;
    } finally {
      lock.current = false;
      if (live.current.session.mounted.current) setMutating(false);
    }
  };
  const run = (patch:GoalUpdate|null, stopToClear = false) => change(patch,stopToClear).catch((err) => {
    if (live.current.session.mounted.current) message.error(cleanError(err));
  });
  const visibleGoal = pending && goal?.status === 'complete' ? null : goal;
  return { goal:visibleGoal, enabled, online, mutating, loading, pending, error, editing, expanded, setExpanded, setEditing,
    run, change, refresh, setPending, running, queued };
}

export type GoalControl = ReturnType<typeof useThreadGoal>;

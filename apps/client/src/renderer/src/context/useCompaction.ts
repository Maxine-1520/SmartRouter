import { App } from 'antd';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { ChatProps } from '../conversation/thread';
import type { Session } from '../conversation/useSession';
import { cleanError } from '../util';
import { useModelContext } from './ContextPolicy';

const client = window.claudefans;
// A manual request belongs to one conversation. Switching tabs must not hide
// its stop control on return, nor disable unrelated composers.
const jobs = new Map<string,'running'|'stopping'>();
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
const update = (scope: string, state?: 'running'|'stopping') => {
  if (state) jobs.set(scope,state);
  else jobs.delete(scope);
  listeners.forEach(notify => notify());
};

export function useCompaction(view:ChatProps, session:Session, model:string|undefined, blocked:boolean, hasGoal:boolean) {
  const { modal,message } = App.useApp();
  const { sessionId,conn } = view;
  const { scope,busy,queue,refresh } = session;
  const job = useSyncExternalStore(subscribe,() => jobs.get(scope));
  const previous = useRef(job);
  const mounted = useRef(false);
  const context = useModelContext(model);
  const enabled = !!(view.capabilities?.compact && client.api.compact && client.api.cancelCompact);
  const reason = !enabled ? '请先在管理端更新 CloudCLI、Codex 和网关，再使用手动压缩' :
    !sessionId ? '请先开始一段对话' :
    conn.status !== 'connected' ? '请重新连接 VPS 后再试' :
    !model ? '请先选择模型' :
    hasGoal ? '请先暂停当前目标再压缩上下文' :
    blocked || busy || queue.items.length ? '请等本轮结束并处理完队列再压缩上下文' : '';
  const live = useRef({reason,model});
  live.current = {reason,model};
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!job && previous.current) void refresh();
    previous.current = job;
  }, [job,refresh]);
  const start = async () => {
    if (jobs.has(scope)) return;
    if (reason || !model || !sessionId) { message.info(reason); return; }
    const params = context.apply({ model, confirmed:true as const });
    const allowed = await modal.confirm({
      title:'压缩这段对话的上下文？', centered:true, okText:'压缩上下文', cancelText:'取消',
      content:`Codex 会使用 ${model} 总结早期内容，可能消耗模型用量。原始消息仍可查看，但后续回答可能遗漏部分细节。`,
    });
    if (!allowed || !mounted.current || jobs.has(scope)) return;
    if (live.current.reason || model !== live.current.model) { message.info(live.current.reason || '模型已切换，请重新确认'); return; }
    update(scope,'running');
    try {
      await client.api.compact!(sessionId,params);
      if (mounted.current) message.success('上下文已压缩');
    } catch (error) {
      if (mounted.current) message.warning(cleanError(error));
    } finally { update(scope); }
  };
  const cancel = async () => {
    if (!sessionId || jobs.get(scope) !== 'running') return;
    update(scope,'stopping');
    try {
      const stopped = await client.api.cancelCompact!(sessionId);
      if (!stopped && jobs.get(scope) === 'stopping') update(scope,'running');
    } catch (error) {
      if (jobs.get(scope) === 'stopping') update(scope,'running');
      if (mounted.current) message.warning(cleanError(error));
    }
  };
  return { running:!!job, stopping:job === 'stopping', enabled, start:() => void start(), cancel:() => void cancel() };
}

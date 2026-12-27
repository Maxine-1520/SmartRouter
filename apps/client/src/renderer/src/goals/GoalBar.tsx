import { App, Input, Modal } from 'antd';
import { CheckCircle2, ChevronDown, CircleAlert, LoaderCircle, Pause, Pencil, Play, RefreshCw, Target, X } from 'lucide-react';
import { useState } from 'react';
import { validateObjective, type ThreadGoal } from '@shared/goal';
import { durationLabel } from '../conversation/thread';
import type { GoalControl } from './useThreadGoal';
import './goal.css';

const labels = {
  active:'当前目标', paused:'已暂停', complete:'目标已完成', blocked:'目标受阻',
  usageLimited:'达到用量限额', budgetLimited:'达到目标预算',
};
const count = (n:number) => n.toLocaleString('en-US');

export function GoalBar({control:c,resume,disabled,hasQueue}:{control:GoalControl;resume:()=>void;disabled:boolean;hasQueue:boolean}) {
  const { modal } = App.useApp();
  const { goal,expanded,running } = c;
  if (!c.enabled || (!goal && !c.pending)) return null;
  const locked = c.mutating || !c.online || disabled;
  const canPause = goal?.status === 'active' && !c.queued;
  const finished = goal?.status === 'complete';
  const title = goal ? labels[goal.status] : '正在确认目标';
  const label = goal?.objective || c.pending;
  const elapsed = goal?.timeUsedSeconds ? durationLabel(goal.timeUsedSeconds*1000) : '';
  const bar = goal?.tokenBudget && goal.tokenBudget > 0 ? Math.min(1,goal.tokensUsed/goal.tokenBudget) : null;
  const clear = async () => {
    if (!goal || locked || (running && !canPause)) return;
    if (!await modal.confirm({ title:'清除这段对话的目标？',
      content:running ? '将先停止本轮工作并暂停队列。对话记录和已完成的更改会保留。' : '对话记录和已完成的更改会保留。',
      okText:running ? '停止并清除' : '清除', cancelText:'取消', centered:true })) return;
    void c.run(null,running);
  };
  return <section className="cg-goal" aria-label="对话目标">
    <div className="cg-line">
      <button type="button" className="cg-expand" title={label} aria-expanded={expanded}
        onClick={() => c.setExpanded(!expanded)}>
        {!goal || c.mutating ? <LoaderCircle className="cx-spin" size={15}/> :
          finished ? <CheckCircle2 size={16} color="var(--green)"/> :
          goal.status === 'blocked' ? <CircleAlert size={16} color="var(--warning)"/> : <Target size={16}/>}
        <b>{title}</b>{!expanded && <span>{label}</span>}<ChevronDown size={13}/>
      </button>
      {elapsed && <time>{elapsed}</time>}
      {goal && !finished && canPause &&
        <button type="button" className="cg-btn" title={running ? '停止本轮并暂停目标' : '暂停目标'} aria-label="暂停目标"
          disabled={locked} onClick={() => void c.run({status:'paused'})}><Pause size={14}/></button>}
      {goal && !finished && !running &&
        <button type="button" className="cg-btn" title={hasQueue ? '请先处理排队的消息' : '继续目标'} aria-label="继续目标"
          disabled={locked || running || hasQueue} onClick={resume}><Play size={14}/></button>}
      {goal && !finished && <button type="button" className="cg-btn" aria-label="编辑目标" title="编辑目标"
        disabled={locked || (running && !canPause)} onClick={() => c.setEditing(true)}><Pencil size={14}/></button>}
      {goal && <button type="button" className="cg-btn" aria-label="清除目标" title="清除目标"
        disabled={locked || (running && !canPause)} onClick={() => void clear()}><X size={15}/></button>}
    </div>
    {expanded && <div className="cg-info">
      <p>{label}</p>
      {bar != null && <div className="cg-budget"><i style={{width:bar*100+'%'}}/></div>}
      <div className="cg-stats">
        {goal && <span>目标用量 {count(goal.tokensUsed)}{goal.tokenBudget ? ' / ' + count(goal.tokenBudget) : ''} tokens</span>}
        {!c.online ? <span>已离线</span> : <button type="button" className="cg-btn" aria-label="刷新目标" title="刷新目标"
          disabled={c.loading || c.mutating} onClick={() => void c.refresh(true)}><RefreshCw size={13} className={c.loading?'cx-spin':''}/></button>}
      </div>
      {c.error && <div role="status">{c.error}</div>}
    </div>}
    {goal && c.editing && <GoalEditor goal={goal} control={c}/>}
  </section>;
}

function GoalEditor({goal,control:c}:{goal:ThreadGoal;control:GoalControl}) {
  const [text,setText] = useState(goal.objective);
  const [budget,setBudget] = useState(goal.tokenBudget?.toString() || '');
  const amount = budget.trim() ? Number(budget.trim()) : null;
  const error = validateObjective(text) || (amount !== null && (!/^\d+$/.test(budget.trim()) || !Number.isSafeInteger(amount) || amount < 1)
    ? '请填入有效的正整数或留空' : '');
  const unchanged = text.trim() === goal.objective && amount === (goal.tokenBudget ?? null);
  const blocked = c.running && (c.queued || goal.status !== 'active');
  return <Modal open title="编辑目标" width={500} centered okText={c.running ? '暂停并保存' : '保存'} cancelText="取消" onCancel={() => !c.mutating && c.setEditing(false)}
    confirmLoading={c.mutating} okButtonProps={{disabled:!!error || unchanged || blocked || !c.online}}
    onOk={() => {
      if (!error && !unchanged && !blocked) void c.run({
        ...(c.running && {status:'paused' as const}),
        ...(text.trim() !== goal.objective && {objective:text.trim()}),
        ...(amount !== (goal.tokenBudget ?? null) && { tokenBudget:amount }),
      });
    }}>
    <div className="cg-editor">
      <label>完成条件<Input.TextArea autoFocus autoSize={{minRows:3,maxRows:8}} value={text} onChange={(e) => setText(e.target.value)}/></label>
      <label>目标预算（可选）<Input inputMode="numeric" placeholder="不限" autoComplete="off" suffix="tokens" value={budget} onChange={(e) => setBudget(e.target.value)}/></label>
      {c.running && <small>保存时暂停当前任务和队列。检查修改后的目标，再点继续。</small>}
      <small>预算用于跟踪整个目标的消耗。每次请求可用的上下文窗口在模型设置中调整。</small>
      {error && <span role="alert">{error}</span>}
    </div>
  </Modal>;
}

import { App, Button, DatePicker, Modal } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { ArrowDown, ArrowUp, Check, ChevronDown, Clock3, CornerDownLeft, GripVertical, ListEnd, Pause, Pencil, Play, X } from 'lucide-react';
import { useState } from 'react';
import { validateObjective } from '@shared/goal';
import { cleanError } from '../util';
import { followUps, type Session } from './useSession';
import { persistentCommand, planCommand, planText, resolveProject, steerable, withoutSpeed, type ChatProps, type EditedPrompt, type Preferences } from './thread';

const client = window.claudefans;

export function ScheduleDialog({ open, close, view, prefs, prompt, setText, scheduled }: {
  open: boolean;
  close(): void;
  view: ChatProps;
  prefs: Preferences;
  prompt: EditedPrompt;
  setText(text: string): void;
  scheduled(sessionId: string, projectId: string): void;
}) {
  const { message } = App.useApp();
  const [saving, setSaving] = useState(false);
  const [time, setTime] = useState<Dayjs | null>(null);
  const submit = async (at: Dayjs) => {
    if (!view.project || !prompt.text.trim() || saving) return;
    if (at.isBefore(dayjs().add(30, 'seconds'))) {
      message.info('请选择至少 30 秒后的时间');
      return;
    }
    setSaving(true);
    try {
      const project = await resolveProject(view);
      const id = view.sessionId || (await client.api.createSession(project.projectId, 'codex', prompt.text.trim().slice(0, 45))).sessionId;
      if (!id || (await client.conn.state()).keyId !== view.conn.keyId) throw new Error('连接已变更，请重新选择对话');
      await client.api.schedule(id, planText(prompt.text.trim(), prompt.plan), at.toISOString(), { ...withoutSpeed(prefs), permissionMode:'acceptEdits' });
      message.success(`已设为 ${at.format('M 月 D 日 HH:mm')} 发送`);
      scheduled(id, project.projectId);
      setTime(null);
      close();
    } catch (error) {
      message.error(cleanError(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal title="定时发送" open={open} centered width={408} footer={null} onCancel={close} closable={!saving} mask={{ closable: !saving }}>
      <div className="cx-schedule">
        <textarea rows={3} className="cx-schedule-preview" aria-label="定时发送的内容" placeholder="要发送的消息" readOnly={saving} value={prompt.text} onChange={(e) => setText(e.currentTarget.value)} />
        {[
          { title: '30 分钟后', time: dayjs().add(30, 'minute') },
          { title: '1 小时后', time: dayjs().add(1, 'hour') },
          { title: '明天上午', time: dayjs().add(1, 'day').startOf('day').hour(9) },
        ].map((entry) => (
          <button type="button" key={entry.title} disabled={saving || !prompt.text.trim()} onClick={() => void submit(entry.time)}>
            <Clock3 size={16} />{entry.title}<span>{entry.time.format('HH:mm')}</span>
          </button>
        ))}
        <div className="cx-schedule-custom">
          <DatePicker showTime={{ format: 'HH:mm' }} format="YYYY-MM-DD HH:mm" placeholder="选择日期和时间"
            value={time} onChange={setTime} disabledDate={(day) => day.isBefore(dayjs(), 'day')} />
          <Button type="primary" disabled={!time || !prompt.text.trim()} loading={saving} onClick={() => time && void submit(time)}>定时发送</Button>
        </div>
        {prompt.plan && <small>定时任务仅添加计划提示词，不启用原生计划模式。</small>}
        <small>按本机时间安排。到点会中断此对话正在执行的任务，以标准速度和 VPS 工作区写入权限发送。</small>
      </div>
    </Modal>
  );
}

export function QueueBar({ session, draft, recover, enabled, nativeSteer }: { nativeSteer: boolean; session: Session; draft: EditedPrompt; recover(prompt: EditedPrompt): void; enabled: boolean }) {
  const [expanded, setExpanded] = useState(true);
  const [dragging, setDragging] = useState<number>();
  const [over, setOver] = useState<number>();
  const { scope, queue, busy, state, sendQueued } = session;
  if (!queue.items.length) return null;
  const locked = !!queue.editing || !!queue.sending;
  const endDrag = () => { setDragging(undefined); setOver(undefined); };
  return (
    <section className="cx-tray" aria-label="待发队列">
      <div className="cx-tray-row cx-tray-heading">
        <button type="button" className="cx-grow" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}
          title="本机队列仅在客户端打开时有效，关闭后未发送的消息不会保存">
          <ListEnd size={16} /><span>{queue.editing ? '正在编辑，暂缓发送' : queue.paused ?? `${queue.items.length} 条待发消息`}</span><ChevronDown size={14} data-open={expanded} />
        </button>
        <button type="button" disabled={!enabled || queue.sending} aria-label={queue.paused ? '继续发送' : '暂停队列'}
          title={queue.paused ? '继续发送' : '暂停队列'} onClick={() => queue.paused ? followUps.resume(scope) : followUps.pause(scope)}>
          {queue.paused ? <Play size={14} /> : <Pause size={14} />}
        </button>
      </div>
      {expanded && queue.items.map((item, index) => {
        const text = item.prompt.text || item.prompt.files.map((file) => file.name).join('、');
        const sending = queue.sendingId === item.id;
        const edit = queue.editing?.id === item.id ? queue.editing : undefined;
        const canSteer = state.running && state.queuePosition == null && steerable(item.prompt, nativeSteer);
        const nativeGoal = !!item.prompt.createGoal;
        const persistent = !nativeGoal && item.prompt.nextTurnOnly && item.prefs.effort === 'persistent';
        const hasDraft = !!(draft.text || draft.files.length || draft.plan || draft.anchorId);
        const conflict = hasDraft && (nativeGoal || persistent || persistentCommand(draft.text) !== undefined || !!draft.anchorId);
        const move = (to: number) => followUps.move(scope, item.id, to);
        if (edit) {
          const issue = persistentCommand(edit.text) !== undefined || planCommand(edit.text) !== undefined ? '请在主输入框使用命令'
            : nativeGoal ? validateObjective(edit.text) : undefined;
          const canSave = !!(edit.text.trim() || item.prompt.files.length) && !issue;
          return <div className="cx-tray-row cx-tray-edit" key={item.id}>
            <textarea autoFocus rows={1} aria-label="编辑待发消息" value={edit.text}
              onChange={(e) => followUps.edit(scope, item.id, e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229 || e.shiftKey) return;
                if (e.key !== 'Escape' && e.key !== 'Enter') return;
                e.preventDefault();
                e.stopPropagation();
                if (e.key === 'Escape' || canSave) followUps.finishEdit(scope, e.key === 'Enter');
              }} />
            {issue && <small role="status">{issue}</small>}
            <button type="button" aria-label="取消编辑待发消息" title="取消 (Esc)" onClick={() => followUps.finishEdit(scope, false)}><X size={15} /></button>
            <button type="button" aria-label="保存待发消息" title="保存 (Enter)" disabled={!canSave} onClick={() => followUps.finishEdit(scope, true)}><Check size={16} /></button>
          </div>;
        }
        return (
          <div className="cx-tray-row cx-tray-item" key={item.id} data-drop={over === item.id} data-drag={dragging === item.id}
            onDragOver={(e) => {
              if (locked || dragging === undefined || dragging === item.id) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              setOver(item.id);
            }}
            onDrop={(e) => {
              if (locked || dragging === undefined) return;
              e.preventDefault();
              followUps.move(scope, dragging, index);
              endDrag();
            }}>
            {queue.items.length > 1 && <button type="button" className="cx-grip" disabled={locked}
              aria-label="调整顺序" title="拖动调整顺序，或按 Alt+↑ / Alt+↓" draggable={!locked}
              onDragStart={(e) => {
                e.dataTransfer.setData('application/x-codex-queue', String(item.id));
                e.dataTransfer.effectAllowed = 'move';
                setDragging(item.id);
              }}
              onDragEnd={endDrag} onKeyDown={(e) => {
                if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                  e.preventDefault();
                  e.stopPropagation();
                  move(index + (e.key === 'ArrowUp' ? -1 : 1));
                }
              }}><GripVertical size={15} /></button>}
            {item.prefs.serviceTier === 'priority' && <small className="cx-speed-tag" title="此条消息将以快速模式发送，可能消耗更多额度">快速</small>}
            {item.prompt.plan && <small className="cx-plan-tag">{item.prompt.nativePlan ? '计划' : '计划提示'}</small>}
            {nativeGoal && <small className="cx-goal-tag">目标</small>}
            {persistent && <small className="cx-goal-tag">持续</small>}
            {item.prefs.permissionMode === 'bypassPermissions' && <small title="此条消息需要完全访问权限，发送前将复核本机项目的权限">完全访问</small>}
            <span className="cx-tray-label" title={text}>{sending ? '发送中…' : text}</span>
            {queue.items.length > 1 && <span className="cx-tray-reorder">
              {index > 0 && <button type="button" title="上移" aria-label="上移" disabled={locked} onClick={() => move(index - 1)}><ArrowUp size={14} /></button>}
              {index < queue.items.length - 1 && <button type="button" title="下移" aria-label="下移" disabled={locked} onClick={() => move(index + 1)}><ArrowDown size={14} /></button>}
            </span>}
            {(canSteer || !busy) && <button type="button" className="cx-tray-send" disabled={!enabled || locked}
              aria-label={busy ? '作为本轮补充指令发送' : '立即发送待发消息'}
              title={busy ? '移出队列，立即补充到本轮' : '只发送这一条，不改变队列暂停状态'}
              onClick={() => void sendQueued(item.id, busy)}>{busy ? '补充' : '发送'}</button>}
            <button type="button" title="编辑待发消息" aria-label="编辑待发消息" disabled={locked}
              onClick={() => followUps.edit(scope, item.id, item.prompt.text)}><Pencil size={14} /></button>
            <button type="button" title={conflict ? '先处理自己的草稿，再移回输入框' : '移回输入框'} aria-label="移回输入框" disabled={locked || conflict}
              onClick={() => {
                followUps.remove(scope, item.id);
                recover(persistent ? { ...item.prompt, text: '/persistent ' + item.prompt.text, nextTurnOnly: undefined } : item.prompt);
              }}><CornerDownLeft size={14} /></button>
            <button type="button" title="移除" aria-label="移除" disabled={sending} onClick={() => followUps.remove(scope, item.id)}><X size={15} /></button>
          </div>
        );
      })}
    </section>
  );
}

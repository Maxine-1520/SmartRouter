import { CircleHelp, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toolInputOf, type PendingPermission } from '@shared/chat';
import { MessageContent } from '../rich/MessageContent';
import { shortJson } from '../util';
import { objectOf, questionsOf } from './SpecialTools';

/** Render only a real request from the server. A plan in the transcript is not an approval request. */
export function PermissionCard({ permission, disabled }: { permission: PendingPermission; disabled: boolean }) {
  const { requestId, toolName } = permission;
  const input = toolInputOf(permission.input);
  const data = objectOf(input);
  const questions = questionsOf(input);
  const [choices, setChoices] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState('');
  const [sent, setSent] = useState(false);
  useEffect(() => { if (disabled) setSent(false); }, [disabled]);
  const answer = (allow: boolean, updated?: unknown, message?: string) => {
    if (disabled || sent) return;
    setSent(true);
    window.claudefans.chat.answer({ requestId, allow, updatedInput: updated, message });
  };
  const asking = questions.length > 0 && ['AskUserQuestion', 'request_user_input'].includes(toolName);
  const planning = toolName === 'ExitPlanMode';
  const ready = !asking || questions.every((q) => choices[q.id]?.length || other[q.id]?.trim());
  const submit = () => {
    if (!asking) return answer(true, input);
    const answers = Object.fromEntries(questions.map((q) => {
      const value = [...(choices[q.id] ?? []), other[q.id]?.trim()].filter(Boolean);
      return toolName === 'request_user_input' ? [q.id, { answers: value }] : [q.question, value.join(', ')];
    }));
    answer(true, toolName === 'request_user_input' ? { answers } : { ...data, answers });
  };
  const decline = () => answer(false, undefined, feedback.trim() || (asking ? '用户跳过了问题' : '用户拒绝了本次请求'));
  return (
    <div className="cx-panel" role="group" tabIndex={disabled || sent ? -1 : 0}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          decline();
        } else if (event.key === 'Enter' && event.target === event.currentTarget && ready) {
          event.preventDefault();
          event.stopPropagation();
          submit();
        }
      }} aria-label={asking ? 'Codex 问题' : '等待确认'}>
      {asking ? <>
        <div className="cx-panel-head"><CircleHelp size={17} />需要你的意见</div>
        {questions.map((q) => <fieldset key={q.id} disabled={disabled || sent}>
          <legend>{q.question}</legend>
          {q.options.map((opt) => (
            <label key={opt.label}>
              <input type={q.multi ? 'checkbox' : 'radio'} name={requestId + q.id} value={opt.label}
                checked={choices[q.id]?.includes(opt.label) ?? false}
                onChange={(event) => {
                  const selected = event.currentTarget.checked;
                  setChoices((prev) => ({
                    ...prev, [q.id]: q.multi ? (selected ? [...(prev[q.id] ?? []), opt.label] : (prev[q.id] ?? []).filter((s) => s !== opt.label)) : [opt.label],
                  }));
                  if (!q.multi) setOther((prev) => ({ ...prev, [q.id]: '' }));
                }} />
              <span>{opt.label}{opt.detail && <small>{opt.detail}</small>}</span>
            </label>
          ))}
          {q.other && <input type="text" value={other[q.id] ?? ''} aria-label={`${q.question}（自填）`} maxLength={4000} placeholder="填写其他答案"
            onChange={(event) => {
              const text = event.currentTarget.value;
              setOther((prev) => ({ ...prev, [q.id]: text }));
              if (!q.multi && text.trim()) setChoices((prev) => ({ ...prev, [q.id]: [] }));
            }} />}
        </fieldset>)}
      </> : <>
        <div className="cx-panel-head"><ShieldCheck size={17} />{planning ? '确认计划' : `允许 Codex 使用 ${toolName || '该工具'}？`}</div>
        {planning ? <MessageContent className="cx-prose" content={typeof data.plan === 'string' ? data.plan : shortJson(data)} /> :
          <pre>{typeof data.command === 'string' ? data.command : shortJson(input, 100_000)}</pre>}
        <textarea value={feedback} rows={2} aria-label="反馈" disabled={disabled || sent} placeholder="如果拒绝，可补充修改意见"
          onChange={(event) => setFeedback(event.currentTarget.value)} />
      </>}
      <div className="cx-panel-controls">
        <button type="button" disabled={disabled || sent} onClick={decline}>
          {asking ? '跳过' : planning ? '修改计划' : '拒绝'}
        </button>
        <button type="button" disabled={disabled || sent || !ready} onClick={submit}>
          {sent ? '已提交' : asking ? '提交回答' : planning ? '批准并执行' : '允许本次操作'}
        </button>
      </div>
    </div>
  );
}

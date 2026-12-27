import {
  CheckCircle2, ChevronRight, Circle, CircleHelp, Clock3, FileText, ListChecks, LoaderCircle, Square,
} from 'lucide-react';
import type { BackgroundTask } from '@shared/chat';
import { MessageContent } from '../rich/MessageContent';
import { shortJson } from '../util';

type Answer = { content: string; isError: boolean };
export const objectOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown) => (Array.isArray(value) ? value : []).map(objectOf);

export function questionsOf(input: unknown) {
  return list(objectOf(input).questions).map((q) => ({
    id: String(q.id ?? q.question ?? ''),
    question: String(q.question ?? ''),
    multi: !!q.multiSelect,
    other: q.isOther !== false || !Array.isArray(q.options) || !q.options.length,
    options: list(q.options).filter((o) => typeof o.label === 'string').map((o) => ({
      label: String(o.label), detail: String(o.description ?? ''),
    })),
  })).filter((q) => q.question);
}

export function QuestionRecord({ input, result }: { input: unknown; result?: Answer }) {
  const questions = questionsOf(input);
  const answers = objectOf(objectOf(input).answers);
  return (
    <div className="cx-panel">
      <div className="cx-panel-head"><CircleHelp size={16} />问题
        <small>{result?.isError ? '未回答' : Object.keys(answers).length || result ? '已回答' : ''}</small>
      </div>
      {questions.map((q, index) => {
        const value = Object.hasOwn(answers, q.id) ? answers[q.id] : Object.hasOwn(answers, q.question) ? answers[q.question] : undefined;
        const row = objectOf(value).answers ?? value;
        const selected = Array.isArray(row) ? row.filter(v => typeof v === 'string').join('、') : typeof row === 'string' ? row : '';
        return <p key={index}>{q.question}{selected && <small>{selected}</small>}</p>;
      })}
      {!Object.keys(answers).length && result?.content && <pre>{result.content}</pre>}
    </div>
  );
}

export function Checklist({ input }: { input: unknown }) {
  const data = objectOf(input);
  const todos = list(data.todos ?? data.plan ?? data.items).map((t) => ({
    status: String(t.status ?? (t.completed ? 'completed' : 'pending')),
    title: String((t.status === 'in_progress' && t.activeForm) || t.content || t.step || t.text || ''),
  })).filter((t) => t.title);
  const done = todos.filter((t) => t.status === 'completed').length;
  if (!todos.length) return null;
  return (
    <details className="cx-panel" open={done < todos.length}>
      <summary className="cx-panel-head"><ListChecks size={16} />任务进度
        <small>{done} / {todos.length}</small><ChevronRight size={14} className="cx-chevron" /></summary>
      <ol className="cx-checklist">
        {todos.map((todo, index) => (
          <li key={index} data-state={todo.status}>
            {todo.status === 'completed' ? <CheckCircle2 size={15} /> :
              todo.status === 'in_progress' ? <LoaderCircle className="cx-spin" size={15} /> : <Circle size={15} />}
            <span>{todo.title}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

export function PlanRecord({ input, result }: { input: unknown; result?: Answer }) {
  const plan = objectOf(input).plan;
  return (
    <details className="cx-panel" open>
      <summary className="cx-panel-head"><FileText size={16} />建议计划
        <small>{result ? (result.isError ? '未批准' : '已确认') : ''}</small><ChevronRight size={14} className="cx-chevron" /></summary>
      <MessageContent className="cx-prose" content={typeof plan === 'string' ? plan : shortJson(input)} />
      {!result && <button type="button" className="cx-onward"
        onClick={(event) => window.dispatchEvent(new CustomEvent('codex:compose', { detail: {
          side:!!event.currentTarget.closest('[data-cx-side=true]'), implementPlan:true, text:'请按照上面的计划实施并验证。',
        } }))}>
        将执行请求填入输入框
      </button>}
    </details>
  );
}

export function BackgroundBar({ tasks, online, onStop }: { tasks: BackgroundTask[]; online: boolean; onStop(taskId?: string): void }) {
  if (!tasks.length) return null;
  return (
    <div className="cx-tray">
      <div className="cx-tray-row">
        <Clock3 size={15} /><span className="cx-tray-label">{tasks.length} 项后台任务</span>
        {tasks.length > 1 && <button type="button" disabled={!online} onClick={() => onStop()}>全部停止</button>}
      </div>
      {tasks.map((task) => (
        <div className="cx-tray-row" key={task.taskId}>
          <LoaderCircle size={14} className="cx-spin" />
          <span className="cx-tray-label" title={task.description}>{task.description || task.workflowName || task.taskId}</span>
          <button type="button" disabled={!online} title="停止这项任务" aria-label="停止这项任务" onClick={() => onStop(task.taskId)}>
            <Square size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

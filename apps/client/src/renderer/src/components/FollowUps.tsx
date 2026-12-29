import { App, Button, Input } from 'antd';
import { useEffect, useLayoutEffect, useReducer, useState } from 'react';
import { FollowUpQueue, followUpError, type FollowUp } from '@shared/follow-ups';
import type { ConnState, SendOptions } from '@shared/types';
import { cleanError } from '../util';

const cf = window.claudefans;
interface Props {
  store: Map<string, FollowUpQueue>;
  scope: string;
  sessionId: string;
  conn: ConnState;
  options: SendOptions;
  busy: boolean;
  canInterject: boolean;
  ready: boolean;
  draft: string;
  hasFiles: boolean;
  clear(): void;
  onSent(id: string, text: string, interject: boolean): void;
}

export function FollowUps({ store, scope, sessionId, conn, options, busy, canInterject, ready, draft, hasFiles, clear, onSent }: Props) {
  const { message } = App.useApp();
  const [queue] = useState(() => store.get(scope) ?? new FollowUpQueue());
  const [, refresh] = useReducer(n => n + 1, 0);
  const [editing, edit] = useState<FollowUp>();
  const [text, setText] = useState('');
  const enabled = ready && !!conn.keyId && conn.status === 'connected' && !options.nativeFullAccess;
  const settings = JSON.stringify([conn.policy, options]);
  useLayoutEffect(() => {
    // 切换会话、离线或修改模型和权限后都需要核对再继续。
    queue.pause();
    refresh();
    return () => queue.pause();
  }, [queue, settings, enabled]);
  useLayoutEffect(() => {
    store.set(scope, queue);
    const off = cf.chat.onFrame(frame => {
      if (!queue.items.length || !(frame.sessionId === sessionId || (frame.sessionId == null && frame.kind === 'protocol_error'))) return;
      queue.observe(frame);
      refresh();
    });
    return () => {
      off();
      if (!queue.items.length) store.delete(scope);
    };
  }, [queue, store, scope, sessionId]);

  const send = async (asInterjection?: FollowUp) => {
    if (!enabled || !conn.keyId || editing || (asInterjection ? !canInterject : busy)) return;
    const item = queue.start(asInterjection);
    if (!item) return;
    refresh();
    try {
      const id = asInterjection ? await cf.chat.interject(sessionId, item.text, options.folderRevision)
        : await cf.chat.send(sessionId, item.text, options, conn.keyId);
      queue.finish(true);
      onSent(id, item.text, !!asInterjection);
    } catch (error) {
      queue.finish(false);
      message.error(cleanError(error));
    }
    refresh();
  };
  useEffect(() => {
    if (queue.ready && !busy && !editing && enabled) void send();
  });

  if (!queue.items.length && !busy) return null;
  const add = () => {
    const issue = followUpError(draft);
    if (issue) return void message.info(issue);
    if (!queue.add(draft, busy)) return void message.warning('最多保留 20 条后续消息');
    clear();
    refresh();
  };
  const locked = !!queue.sending || !!editing;
  return <section className="follow-ups" aria-label="后续消息">
    <div className="follow-actions">
      <Button size="small" disabled={!enabled || hasFiles || !draft.trim() || locked} onClick={add}>加入下轮</Button>
      {!!queue.items.length && <Button size="small" disabled={locked || !enabled}
        onClick={() => { if (queue.paused) queue.resume(busy); else queue.pause(); refresh(); }}>
        {queue.paused ? '继续队列' : '暂停队列'}
      </Button>}
      <small>{options.nativeFullAccess ? '完全放行时暂停队列' : hasFiles ? '队列仅支持文本' :
        queue.items.length ? (queue.paused ? '已暂停' : '完成后依次发送') + ' · 仅本窗口保留' : '本轮完成后发送'}</small>
    </div>
    {!!queue.items.length && <ol>
      {queue.items.map((item, i) => <li key={item.id}>
        {editing === item ? <>
          <Input.TextArea aria-label="编辑后续消息" autoFocus autoSize={{ minRows: 1, maxRows: 4 }} value={text} onChange={e => setText(e.target.value)} />
          <div className="follow-actions">
            <Button size="small" onClick={() => {
              const issue = followUpError(text);
              if (issue) return void message.warning(issue);
              item.text = text.trim();
              edit(undefined);
            }}>保存</Button>
            <Button size="small" onClick={() => edit(undefined)}>取消</Button>
          </div>
        </> : <div className="follow-actions">
          <span title={item.text}>{item.text}</span>
          <Button type="text" size="small" disabled={locked || !i} aria-label="上移" onClick={() => { queue.move(item, -1); refresh(); }}>↑</Button>
          <Button type="text" size="small" disabled={locked || i === queue.items.length - 1} aria-label="下移" onClick={() => { queue.move(item, 1); refresh(); }}>↓</Button>
          <Button size="small" disabled={locked} onClick={() => { queue.pause(); edit(item); setText(item.text); }}>编辑</Button>
          {canInterject && <Button size="small" disabled={locked || !enabled} onClick={() => void send(item)}>插话</Button>}
          <Button size="small" disabled={locked} onClick={() => { queue.remove(item); refresh(); }}>移除</Button>
        </div>}
      </li>)}
    </ol>}
  </section>;
}

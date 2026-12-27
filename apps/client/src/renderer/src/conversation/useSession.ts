import { App } from 'antd';
import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import {
  addUserMessage, applyFrame, emptyChat, fromHistory, historyIdentity, keepPending, mergeInterjections,
  mergeTail, prependOlder, type ChatItem, type ChatState,
} from '@shared/chat';
import type { Frame, Interjection } from '@shared/types';
import { cleanError } from '../util';
import { rememberThumb } from '../components/AttachmentThumb';
import { FollowUpQueue } from './queue';
import { PendingSends } from './pending';
import { chatKey, firstPrompt, isBusy, promptPayload, steerable, withoutSpeed, type ChatProps, type EditedPrompt, type Preferences } from './thread';

const client = window.claudefans;
const pending = new PendingSends(client.chat);
export const followUps = new FollowUpQueue(client, pending.track, pending.waitingForSteer);

const PAGE = 80;
const WINDOW = 60;

type Action =
  | { kind: 'frame'; frame: Frame }
  | { kind: 'reloading' }
  | { kind: 'restore'; items: ChatItem[]; fresh: ReadonlySet<string>; usage?: ChatState['tokenUsage']; older: boolean }
  | { kind: 'sent'; id: string; prompt: EditedPrompt; steer: boolean }
  | { kind: 'tasks'; tasks: ChatState['background']; settle?: boolean };

function lastMatching(items: ChatItem[], test: (item: ChatItem) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) if (test(items[index]!)) return index;
  return -1;
}

function reduceChat(state: ChatState, action: Action): ChatState {
  switch (action.kind) {
    case 'frame': {
      const frame = action.frame;
      if (frame.kind === 'cf_interject_unconfirmed' || frame.kind === 'cf_interject_redirected' ||
          (frame.kind === 'cf_interject_fallback' && typeof frame.fallbackClientMessageId === 'string')) {
        const ids = new Set(Array.isArray(frame.clientMessageIds) ? frame.clientMessageIds : [frame.clientMessageId]);
        const items = state.items.filter((item) => !(item.type === 'user' && item.interject && item.pending && ids.has(item.clientMessageId)));
        if (items.length === state.items.length) return state;
        if (frame.kind === 'cf_interject_fallback' && typeof frame.content === 'string') {
          return addUserMessage({ ...state, items }, frame.content, String(frame.fallbackClientMessageId));
        }
        return { ...state, items };
      }
      const next = applyFrame(state, frame);
      const rejectedSteer = frame.kind === 'protocol_error' && typeof frame.clientMessageId === 'string' &&
        state.items.some((item) => item.type === 'user' && item.interject && item.pending && item.clientMessageId === frame.clientMessageId);
      return rejectedSteer ? { ...next, running: state.running, queuePosition: state.queuePosition } : next;
    }
    case 'reloading': return { ...state, needsReload: false };
    case 'tasks': return action.settle
      ? { ...state, background: action.tasks, running: false, streaming: '', permissions: [], needsReload: true }
      : { ...state, background: action.tasks };
    case 'sent': {
      const { content } = promptPayload(action.prompt, {});
      const attachments = action.prompt.files.map(({ name, kind, preview, path }) => ({
        name, kind, preview, ...(kind === 'image' ? { path } : {}),
      }));
      const sent = addUserMessage(state, content, action.id, attachments, action.steer);
      const row = sent.items.at(-1);
      if (action.prompt.plan && action.prompt.nativePlan && row?.type === 'user') row.planMode = true;
      return sent;
    }
    case 'restore': {
      const stillPending = keepPending(state.items, action.items, action.fresh);
      let items = [...action.items, ...stillPending];
      // A history request can cross a live frame. Preserve the active tail and partial output while
      // loading older pages or reconnecting. The next completed turn refreshes the server snapshot.
      if (isBusy(state)) {
        const user = lastMatching(state.items, (item) => item.type === 'user' && !item.interject);
        const tail = state.items.slice(Math.max(0, user));
        const first = tail[0];
        const matched = first?.type !== 'user' ? -1 : lastMatching(items, (i) =>
          i.type === 'user' && !i.interject && (i.id === first.id || i.text === first.text),
        );
        if (matched >= 0 && tail.length > items.length - matched) {
          items = [...items.slice(0, matched + 1), ...tail.slice(1)];
        } else {
          const seen = new Set(items.map((i) => i.id));
          for (const item of tail) {
            if (seen.has(item.id) || (item.type === 'user' && (matched >= 0 || item.pending))) continue;
            if (item.type === 'tool' && item.toolId && items.some((i) => i.type === 'tool' && i.toolId === item.toolId)) continue;
            if ((item.type === 'assistant' || item.type === 'thinking') && items.some((i) =>
              i.type === item.type && i.text === item.text)) continue;
            items.push(item);
          }
        }
      }
      return { ...state, items, streaming: state.running ? state.streaming : '', tokenUsage: action.usage ?? state.tokenUsage };
    }
  }
}

export function useSession(props: ChatProps, recover: (prompt: EditedPrompt) => void) {
  const { message } = App.useApp();
  const sessionId = props.sessionId || undefined;
  const scope = chatKey(props.conn.keyId, sessionId, props.side, props.draftId, props.conn.gatewayOrigin);
  const [state, dispatch] = useReducer(reduceChat, undefined, emptyChat);
  const [loading, setLoading] = useState(Boolean(sessionId));
  const [loadError, setLoadError] = useState('');
  const [older, setOlder] = useState({ more: false, remaining: 0 });
  // Track how many *older* items are hidden. A fixed tail length evicts the
  // reader's first visible message every time the agent appends another item.
  const [start, setStart] = useState(0);
  const revealLoaded = useCallback(() => setStart(0), []);
  const [paging, setPaging] = useState(false);
  const [goalSent, setGoalSent] = useState<{ id: string; text: string }>();
  const records = useRef<Frame[]>([]);
  const interjections = useRef<Interjection[]>([]);
  const lastActivity = useRef(Date.now());
  const revision = useRef(0);
  const pageLock = useRef(false);
  const titleRequested = useRef(false);
  const titleProvided = useRef(false);
  const mounted = useRef(true);
  const lastState = useRef(state);
  const options = useRef({ props, recover });
  const online = props.conn.status === 'connected';
  const previousOnline = useRef(online);
  const busy = isBusy(state);
  const queue = useSyncExternalStore(followUps.subscribe, () => followUps.snapshot(scope));
  lastState.current = state;
  options.current = { props, recover };

  const record = useCallback((id: string, prompt: EditedPrompt, steer = false, prefs?: Preferences, onFailure?: () => boolean) => {
    const { project, conn } = options.current.props;
    const owner = conn.keyId;
    const projectId = project?.projectId;
    const folder = project?.localFolder ?? null;
    // A rejected steer must not replace a new draft, even after navigation.
    // Keep it paused until the user explicitly chooses how to deliver it.
    let requeue = onFailure;
    if (!requeue && !prompt.anchorId && (steer || prompt.plan || prompt.createGoal || prompt.nextTurnOnly) && owner && sessionId && projectId) {
      requeue = followUps.recovery(owner, sessionId, projectId, folder, prompt,
        steer ? { ...withoutSpeed(prefs), permissionMode: 'acceptEdits' } : prefs ?? {},
        steer ? '补充指令未送达，队列已暂停' : undefined, conn.gatewayOrigin);
    }
    pending.track(scope, id, prompt, requeue, steer);
    if (prompt.createGoal) setGoalSent({ id, text: prompt.text });
    for (const file of prompt.files) if (file.kind === 'image' && file.preview) rememberThumb(file.path, file.preview, options.current.props.conn.keyId);
    lastActivity.current = Date.now();
    dispatch({ kind: 'sent', id, prompt, steer });
  }, [scope, sessionId]);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    const index = ++revision.current;
    setLoadError('');
    try {
      const [page, delivered] = await Promise.all([
        client.api.history(sessionId, { limit: PAGE, offset: 0 }),
        client.api.interjections(sessionId).catch(() => interjections.current),
      ]);
      if (!mounted.current || revision.current !== index) return;
      const before = new Set(records.current.map(historyIdentity));
      const merged = mergeTail(records.current, page.messages ?? []);
      const fresh = new Set(merged.raw.filter((m) => !before.has(historyIdentity(m))).map((m) => String(m.id)));
      records.current = merged.raw;
      interjections.current = delivered;
      pending.delivered(scope, delivered.map((entry) => entry.id));
      const remaining = Math.max(0, page.total - merged.raw.length);
      const more = Boolean(page.hasMore) && (merged.reset || remaining > 0);
      const items = mergeInterjections(fromHistory(merged.raw), delivered);
      setOlder({ more, remaining });
      if (merged.reset) setStart(Math.max(0, items.length - WINDOW));
      dispatch({ kind:'restore', items, fresh, older:false, usage:page.tokenUsage });
      const running = await client.api.running().catch(() => null);
      if (running && mounted.current && revision.current === index) {
        const active = running.find((r) => r.sessionId === sessionId);
        dispatch({ kind: 'tasks', tasks: active?.tasks ?? [] });
      }
    } catch (e) {
      if (mounted.current && revision.current === index) setLoadError(cleanError(e));
    } finally {
      if (mounted.current && revision.current === index) setLoading(false);
    }
  }, [sessionId, scope]);

  // A placeholder title on a long conversation needs only the oldest messages.
  // Keep this read separate from pagination, live frames and the scroll position.
  useEffect(() => {
    if (loading || loadError || !sessionId || !props.needTitle || !props.onFirstPrompt || titleProvided.current) return;
    if (!older.more) {
      // Project metadata can arrive after the transcript itself.
      const text = firstPrompt(state.items);
      if (text) {
        titleProvided.current = true;
        props.onFirstPrompt(sessionId, text);
      }
      return;
    }
    if (titleRequested.current || !online) return;
    const total = older.remaining + records.current.length;
    if (!Number.isSafeInteger(total) || total <= 0) return;
    titleRequested.current = true;
    void client.api.history(sessionId, { limit: 8, offset: Math.max(0, total - 8) }).then((page) => {
      const current = options.current.props;
      if (page.hasMore !== false || !mounted.current || current.sessionId !== sessionId || !current.needTitle) return;
      const text = firstPrompt(fromHistory(page.messages));
      if (text && !titleProvided.current) {
        titleProvided.current = true;
        current.onFirstPrompt?.(sessionId, text);
      }
    }).catch(() => { /* A title hint should never interrupt chat restoration. */ });
  }, [sessionId, loading, loadError, props.needTitle, props.onFirstPrompt, online, older, state.items]);

  const previous = async (beforePaint: () => void) => {
    if (start > 0) {
      beforePaint();
      setStart((n) => Math.max(0, n - WINDOW));
      return;
    }
    if (!older.more || !sessionId || pageLock.current) return;
    const index = revision.current;
    setPaging(true);
    pageLock.current = true;
    try {
      const page = await client.api.history(sessionId, { limit: PAGE, offset: records.current.length });
      if (!mounted.current || revision.current !== index) return;
      const list = prependOlder(records.current, page.messages ?? []);
      const grew = list.length > records.current.length;
      beforePaint();
      records.current = list;
      setOlder({ more: Boolean(page.hasMore) && grew, remaining: Math.max(0, page.total - list.length) });
      dispatch({ kind:'restore', items:mergeInterjections(fromHistory(list), interjections.current), fresh:new Set(), older:true });
    } catch (e) {
      if (mounted.current) message.error('无法载入更早的消息，' + cleanError(e));
    } finally {
      pageLock.current = false;
      if (mounted.current) setPaging(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    if (!sessionId) return () => { mounted.current = false; };
    const off = client.chat.onFrame((frame) => {
      const matches = frame.sessionId === sessionId;
      if (!matches && !(frame.sessionId == null && frame.kind === 'protocol_error' && !frame.clientMessageId && !options.current.props.side)) return;
      if (matches) lastActivity.current = Date.now();
      if (frame.kind === 'history_truncated') { records.current = []; setStart(0); }
      dispatch({ kind: 'frame', frame });
    });
    const offRecovery = pending.listen(scope, (prompt, frame, queued) => {
      if (prompt.createGoal) {
        // An old rejection must not clear a more recent objective.
        setGoalSent((current) => current && (current.id === frame.clientMessageId ||
          (Array.isArray(frame.clientMessageIds) && frame.clientMessageIds.includes(current.id)))
          ? { id: current.id, text: '' } : current);
      }
      if (frame.sessionId == null) dispatch({ kind: 'frame', frame });
      if (queued) return;
      followUps.pause(scope, '任务未发送，队列已暂停');
      options.current.recover(prompt);
      message.warning('未发送的内容已放回输入框');
    });
    const offQueue = followUps.onSent(scope, (id, prompt, requeue) => record(id, prompt, false, undefined, requeue));
    client.chat.watch(sessionId);
    void refresh();
    return () => {
      mounted.current = false;
      revision.current++;
      offQueue();
      offRecovery();
      off();
      client.chat.unwatch(sessionId);
    };
  }, [sessionId, scope, record, refresh, message]);

  useEffect(() => {
    if (state.needsReload) {
      dispatch({ kind: 'reloading' });
      void refresh();
      options.current.props.onChanged();
    }
  }, [state.needsReload, refresh]);

  useEffect(() => {
    if (online && !previousOnline.current && sessionId) void refresh();
    previousOnline.current = online;
  }, [online, sessionId, refresh]);

  useEffect(() => {
    options.current.props.onRunningChange?.(busy);
  }, [busy, sessionId]);

  // Check twice before declaring a missed completion. A queued request is not expected in running().
  useEffect(() => {
    if (!online || !sessionId || !busy || state.queuePosition != null) return;
    let misses = 0;
    let checking = false;
    let dead = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const run = (await client.api.running()).find((r) => r.sessionId === sessionId);
        if (dead) return;
        const now = lastState.current;
        const idle = Date.now() - lastActivity.current > 15_000;
        if (run) {
          misses = 0;
          dispatch({ kind: 'tasks', tasks: run.tasks ?? [], settle: Boolean(run.background && now.running && idle) });
        } else if (++misses >= 2 && idle && now.queuePosition == null) {
          dispatch({ kind: 'tasks', tasks: [], settle: true });
        }
      } catch {
        // Leave the last known state in place while offline.
      } finally {
        checking = false;
      }
    }, 8_000);
    return () => { dead = true; clearInterval(timer); };
  }, [busy, online, sessionId, state.queuePosition]);

  const stopBackground = (id?: string) => {
    if (!sessionId) return;
    const ids = lastState.current.background.filter((t) => !id || id === t.taskId).map((t) => t.taskId);
    for (const taskId of ids) client.chat.stopTask(sessionId, taskId);
    let left = 10;
    const check = async () => {
      if (!mounted.current) return;
      const runs = await client.api.running().catch(() => null);
      if (!mounted.current || !runs) return;
      const tasks = runs.find((r) => r.sessionId === sessionId)?.tasks ?? [];
      dispatch({ kind: 'tasks', tasks });
      if (--left && tasks.some((t) => ids.includes(t.taskId))) setTimeout(() => void check(), 1_000);
    };
    setTimeout(() => void check(), 800);
  };

  const stop = () => {
    if (!sessionId || !online) return;
    followUps.pause(scope, '当前任务已停止，待发消息已暂停');
    if (state.running || state.queuePosition != null) client.chat.abort(sessionId);
    else stopBackground();
  };

  const post = async (prompt: EditedPrompt, prefs: Preferences, mode: 'send' | 'steer' | 'interrupt', onFailure?: () => boolean) => {
    if (!sessionId || !mounted.current) throw new Error('未选择对话');
    if (mode === 'send' && pending.waitingForSteer(scope)) {
      const { project, conn } = options.current.props;
      if (!project || !conn.keyId || prompt.anchorId || onFailure) throw new Error('上一条补充尚未确认送达，请稍后再发送');
      // A turn can finish while an assignment is still crossing the wire.
      // Put the user's next prompt behind that steer, including /goal requests.
      const first = followUps.snapshot(scope).items.length === 0;
      followUps.add(conn.keyId, sessionId, project.projectId, project.localFolder ?? null, prompt, prefs, false, conn.gatewayOrigin);
      if (first) followUps.resume(scope);
      return;
    }
    if (prompt.plan && prompt.nativePlan && !options.current.props.capabilities?.nativeSteer) {
      throw new Error('当前连接已不支持原生计划模式，请确认本轮的计划设置');
    }
    const { content, options: sendOptions } = promptPayload(prompt, prefs);
    let id: string;
    if (prompt.anchorId) {
      if (!props.capabilities?.edit || !client.chat.editSend) throw new Error('当前网关不支持编辑历史消息');
      id = await client.chat.editSend(sessionId, prompt.anchorId, content, sendOptions);
    } else if (mode === 'interrupt') {
      id = await client.chat.sendNow(sessionId, content, sendOptions);
    } else if (mode === 'steer') {
      if (!lastState.current.running || lastState.current.queuePosition != null) throw new Error('本轮已结束，请重新发送');
      if (!steerable(prompt, props.capabilities?.nativeSteer)) throw new Error('此消息需要开启新一轮，请加入队列');
      id = await client.chat.interject(sessionId, content);
    } else {
      id = await client.chat.send(sessionId, content, sendOptions);
    }
    record(id, prompt, mode === 'steer', prefs, onFailure);
  };

  const sendQueued = async (id: number, steer: boolean) => {
    if (!props.project || !online) return;
    try {
      await followUps.take(scope, id, props.project, async (item) => {
        if (!mounted.current) throw new Error('已切换对话，消息仍在队列中');
        if (!steer && isBusy(lastState.current)) {
          throw new Error('本轮正在运行，消息仍在队列中');
        }
        const { conn, project } = options.current.props;
        if (!sessionId || !project || !conn.keyId || !mounted.current) throw new Error('已切换对话，消息仍在队列中');
        const requeue = followUps.recovery(conn.keyId, sessionId, project.projectId, project.localFolder ?? null,
          item.prompt, steer ? { ...withoutSpeed(item.prefs), permissionMode:'acceptEdits' } : item.prefs, undefined, conn.gatewayOrigin);
        await post(item.prompt, item.prefs, steer ? 'steer' : 'send', requeue);
      }, steer);
    } catch (error) { message.error(cleanError(error)); }
  };

  return {
    state, loading, loadError, refresh, post, queue, goalSent, sendQueued, stop, stopBackground, previous, mounted, scope, busy, paging,
    start, revealLoaded, more: start > 0 || older.more, remaining: start + older.remaining,
  };
}

export type Session = ReturnType<typeof useSession>;

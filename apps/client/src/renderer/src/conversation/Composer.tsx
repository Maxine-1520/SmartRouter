import { cleanError } from '../util';
import { App, Modal } from 'antd';
import {
  ArrowUp, ArrowUpRight, Blocks, Camera, ChevronDown, ChevronUp, Clock3, FilePlus2, Folder,
  GitPullRequest, ImagePlus, ListChecks, ListEnd, LoaderCircle, Mic, Monitor, Paperclip, Plus,
  RotateCw, Server, Shield, ShieldCheck, Square, Waypoints, X, Zap,
} from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { matchesShortcut } from '@shared/shortcuts';
import type { ModelOption } from '@shared/types';
import { ScheduleBanner, useScheduled } from '../components/Schedule';
import { BackgroundBar } from '../components/SpecialTools';
import { useModelContext } from '../context/ContextPolicy';
import { UsageRing } from '../components/UsageRing';
import { PendingFiles, useUploads } from './Attachments';
import { ChoiceMenu, type Choice } from './ChoiceMenu';
import { EffortLabel, EffortPicker } from './EffortPicker';
import { useComposerMenu } from './usePopover';
import { QueueBar, ScheduleDialog } from './QueueBar';
import {
  alternateShortcut, blankPrompt, completionAt, deliveryFor, effortLabel, effortOptions, insertCompletion, persistentCommand, planCommand, readPlan, rememberDraft, resolvePreferences, steerable, steerSizeWarning,
  type ChatProps, type Delivery, type EditedPrompt, type Preferences, type SpeedControl,
} from './thread';
import type { Session } from './useSession';
import { handlesChatKey } from './shortcuts';
import { useSuggestions, type MenuName } from './useSuggestions';

import { ConversationQuota } from '../components/QuotaLine';
import { useCompaction } from '../context/useCompaction';
import { GoalBar } from '../goals/GoalBar';
import type { GoalControl } from '../goals/useThreadGoal';

type Props = {
  goalControl:GoalControl;
  resumeGoal():void;
  view: ChatProps;
  session: Session;
  input: RefObject<HTMLTextAreaElement | null>;
  prompt: EditedPrompt;
  setPrompt: Dispatch<SetStateAction<EditedPrompt>>;
  focus(): void;
  models: ModelOption[];
  prefs: Preferences;
  setPrefs: Dispatch<SetStateAction<Preferences>>;
  loadModels(): Promise<void>;
  modelError: string;
  loadingModels: boolean;
  setupLabel?: string;
  setup(): Promise<void>;
  sending: boolean;
  send(mode: Delivery): Promise<void>;
  home: boolean;
  recover(prompt: EditedPrompt): void;
  find(): void;
};

const client = window.claudefans;
const permissions = [
  { key: 'default', label: '默认权限', detail: '在 VPS 工作区内写入。当前远程模式不支持提权弹窗，部分命令可能失败。' },
  { key: 'acceptEdits', label: '工作区写入', detail: '仅允许在 VPS 工作区内写入，不请求额外权限。SSH 和网络访问可能受限。' },
  { key: 'bypassPermissions', label: '完全访问', detail: '不启用 VPS 沙箱，可通过 SSH 操作绑定的电脑。请仅用于可信项目。' },
] as const;
const deliveryLabels: Record<Delivery, string> = {
  send: '发送', steer: '补充指令', queue: '加入队列', interrupt: '停止当前任务并发送',
};
const labels: Record<MenuName, string> = {
  add: '添加', model: '模型', reason: '推理强度', permission: 'VPS 权限', delivery: '工作时发送',
};

export function Composer({
  view, goalControl, resumeGoal, session, input, prompt, setPrompt, focus, models, prefs, setPrefs, loadModels, modelError, loadingModels,
  setupLabel, setup, sending, send, home, recover, find,
}: Props) {
  const { message, modal } = App.useApp();
  const { project, conn, sessionId, shortcuts } = view;
  const { state, queue, busy } = session;
  const context = useModelContext(prefs.model);
  const online = conn.status === 'connected';
  const compaction = useCompaction(view,session,prefs.model,sending,goalControl.goal?.status === 'active' || !!goalControl.pending);
  const mobile = client.platform === 'mobile';
  const id = useId();
  const transfer = useUploads(setPrompt, online, sending, conn.keyId);
  const schedule = useScheduled(sessionId || undefined);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const { menu: surface, open, close: dismiss } = useComposerMenu();
  const menu = surface?.closing ? undefined : surface;
  const [cursor, setCursor] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [hint, setHint] = useState(false);
  const modelButton = useRef<HTMLButtonElement>(null);
  const lastLevel = useRef<{ model?: string; value: string } | null>(null);
  const permissionButton = useRef<HTMLButtonElement>(null);
  const plusButton = useRef<HTMLButtonElement>(null);
  const model = models.find((item) => item.value === prefs.model);
  const rememberPermission = !!project?.localFolder && !mobile && !!view.rememberAccess;
  const permission = permissions.find((item) => item.key === prefs.permissionMode) ?? permissions[1];
  const effort = effortOptions(model, prefs.effort, view.persistentMode);
  const hasEffort = !!effort.levels.length || effort.canPersist;
  const resume = lastLevel.current?.model === prefs.model && effort.levels.includes(lastLevel.current?.value ?? '')
    ? lastLevel.current?.value : effort.fallback;
  const chooseEffort = (value: string) => {
    if (value === 'persistent' && prefs.effort && effort.levels.includes(prefs.effort)) {
      lastLevel.current = { model: prefs.model, value: prefs.effort };
    }
    setPrefs((old) => ({ ...old, effort: value }));
  };
  const resumeDraft = () => input.current?.focus({ preventScroll: true });
  const active = busy || queue.items.length > 0;
  const nativeSteer = !!view.capabilities?.nativeSteer;
  const steerWarning = state.running && !prompt.files.length && !prompt.plan && !prompt.anchorId
    ? steerSizeWarning(prompt.text, nativeSteer) : undefined;
  const allowSteer = online && state.running && state.queuePosition == null && steerable(prompt, nativeSteer);
  const deliver = deliveryFor(active, prompt, allowSteer ? view.followUp : 'queue', nativeSteer);
  const alternate = alternateShortcut(shortcuts);
  const steerKey = deliver === 'steer' ? shortcuts.send : alternate;
  const queueKey = deliver === 'queue' ? shortcuts.send : alternate;
  const hasContent = Boolean(prompt.text.trim() || prompt.files.length);
  const blocked = sending || transfer.uploading > 0 || compaction.running;
  const canSend = hasContent && !blocked && (!prompt.anchorId || (!active && online));
  const placeholder = prompt.anchorId ? '编辑这条消息' : prompt.plan ? '描述目标，让 Codex 先制定计划' : active ? state.running ? '补充本轮指令，或排队到下一轮' : '本轮结束后发送' :
    !home ? '请求进一步更改' : '告诉 Codex 想做什么，输入 / 查看命令';
  const visibleModel = model?.label || prefs.model || 'Codex';
  const token = !menu && cursor !== null ? completionAt(prompt.text, cursor) : null;
  const close = () => { dismiss(); setCursor(null); };
  const popup = (name: MenuName, target?: HTMLElement) => {
    setCursor(null);
    const implicit = name === 'reason' || name === 'model' ? modelButton.current :
      name === 'permission' ? permissionButton.current : plusButton.current;
    const anchor = target ?? implicit;
    if (anchor) open(name, anchor);
  };
  const [confirmSpeed, setConfirmSpeed] = useState<string>();
  const canSpeed = !mobile && nativeSteer && model?.fast === true;
  const fast = canSpeed && prefs.serviceTier === 'priority';
  const applySpeed = (enabled: boolean) => {
    setConfirmSpeed(undefined);
    if (!canSpeed || (enabled && confirmSpeed !== prefs.model)) return;
    setPrefs((old) => old.model === prefs.model ? { ...old, serviceTier:enabled ? 'priority' : 'default' } : old);
    message.success(`新一轮将使用${enabled ? '快速模式' : '标准速度'}`);
    focus();
  };
  const speed: SpeedControl | undefined = canSpeed ? { enabled:fast, toggle() {
    close();
    if (fast) applySpeed(false);
    else setConfirmSpeed(prefs.model);
  }} : undefined;
  useEffect(() => {
    if (!canSpeed || confirmSpeed !== prefs.model) setConfirmSpeed(undefined);
  }, [canSpeed, confirmSpeed, prefs.model]);
  const togglePlan = () => {
    setPrompt((value) => ({ ...value, plan:!value.plan, nativePlan:undefined, nextTurnOnly:undefined }));
    focus();
  };
  const chooseSchedule = () => {
    if (setupLabel) { void setup(); return; }
    if (!online) { message.info('请先连接服务器'); return; }
    if (prompt.files.length || prompt.anchorId) { message.info('定时发送仅支持普通文本消息'); return; }
    const planned = planCommand(prompt.text);
    if (planned !== undefined) setPrompt((old) => ({ ...old, plan:true, text:planned, nativePlan:undefined }));
    const goal = persistentCommand(planned ?? prompt.text);
    if ((planned !== undefined || prompt.plan) && goal !== undefined) {
      message.info('请将计划和目标分别发送');
      return;
    }
    if (goal !== undefined) {
      if (!effort.canPersist) {
        message.warning(view.persistentMode ? '当前模型不支持持续模式，请切换模型' : '请先在设置中开启持续模式');
        return;
      }
      chooseEffort('persistent');
      setPrompt((old) => ({ ...old, text: goal }));
    }
    setScheduleOpen(true);
  };
  const showStatus = () => {
    const usage = state.tokenUsage;
    modal.info({
      title: '对话信息', centered: true, okText: '关闭', width: 440,
      content: <><dl className="cx-status-list">
        <dt>项目</dt><dd>{project?.displayName ?? '未选择'}</dd>
        <dt>执行环境</dt><dd>VPS · {permission.label}</dd>
        {project?.localFolder && <><dt>绑定文件夹</dt><dd>{project.localFolder}{permission.key !== 'bypassPermissions' && '（工作区模式下可能无法访问）'}</dd></>}
        {sessionId && <><dt>对话 ID</dt><dd>{sessionId}</dd></>}
        <dt>模型</dt><dd>{visibleModel}{prefs.effort && ` · ${effortLabel(prefs.effort)}`}</dd>
        {usage?.total && usage.used != null ? <><dt>上下文</dt><dd>{usage.used.toLocaleString('en-US')} / {usage.total.toLocaleString('en-US')} tokens</dd></> : null}
        {goalControl.goal && <><dt>当前目标</dt><dd className="cx-status-goal">{goalControl.goal.objective}</dd></>}
        <dt>连接</dt><dd>{online ? '已连接' : '未连接'}{conn.outbox ? ` · ${conn.outbox} 条待确认` : ''}</dd>
      </dl>{online && view.capabilities?.codexQuota && <ConversationQuota/>}</>,
    });
  };
  const insert = (value: string) => {
    const next = insertCompletion(prompt.text, token, value);
    setPrompt((current) => ({ ...current, text: next.text }));
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(next.cursor, next.cursor);
    });
  };
  // Sending with the mouse dismisses the suggestion list on pointer-down.
  // Keep an exact command available for the click without reopening that list.
  const exact = /^\/([a-z]+)\s*$/i.exec(prompt.text)?.[1]?.toLowerCase();
  const command = exact ? completionAt('/' + exact, exact.length + 1) : null;
  const suggestions = useSuggestions({
    view, plan: prompt.plan, hasEffort, speed, find, status: showStatus, schedule: chooseSchedule,
    goal: goalControl.enabled && !effort.canPersist ? () => {
      if (goalControl.goal && goalControl.goal.status !== 'complete') {
        goalControl.setExpanded(true);
        if (!goalControl.running || (!goalControl.queued && goalControl.goal.status === 'active')) goalControl.setEditing(true);
      } else {
        setPrompt((old) => ({ ...old, text:'/goal ' }));
        focus();
      }
    } : undefined,
    context: context.open ? () => context.open?.({ model: prefs.model, sample:state.tokenUsage?.total && state.tokenUsage.used != null ?
      { used:state.tokenUsage.used, limit:state.tokenUsage.total } : undefined }) : undefined,
    compact: compaction.enabled ? compaction.start : undefined,
    persistent: effort.canPersist ? () => { chooseEffort('persistent'); resumeDraft(); } : undefined, token: token ?? command,
    togglePlan, popup, insert, run: (action) => {
      const next = insertCompletion(prompt.text, token, '');
      setPrompt((current) => ({ ...current, text: next.text }));
      action();
    },
  });

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const resize = () => {
      const previous = el.scrollTop;
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
      el.scrollTop = previous;
    };
    resize();
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      resize();
    });
    let width = el.clientWidth;
    observer.observe(el);
    return () => observer.disconnect();
  }, [prompt.text, input, expanded]);

  useEffect(() => {
    if (mobile || document.querySelector('[role=dialog]')) return;
    const frame = requestAnimationFrame(() => {
      if (view.side || !document.activeElement || document.activeElement === document.body) input.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [input, mobile, view.side]);

  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (sending || e.repeat || e.key.toLowerCase() !== 'm' || e.defaultPrevented || !handlesChatKey(e, input.current)) return;
      const model = !e.shiftKey && e.altKey && !e.ctrlKey;
      const effort = e.ctrlKey && e.shiftKey && !e.altKey;
      if (!model && !effort) return;
      e.preventDefault();
      popup(effort && hasEffort ? 'reason' : 'model');
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [hasEffort, input, sending]);

  const submit = (mode: Delivery) => {
    if (!canSend) return;
    close();
    const action = exact && suggestions.find((item) => item.meta === '/' + exact);
    if (action) return action.action();
    if (/^\s*\/compact\s*$/i.test(prompt.text)) { compaction.start(); return; }
    if (/^\s*\/fast(?=\s|$)/i.test(prompt.text)) {
      if (!speed) message.info('当前模型或 VPS 连接不支持快速模式');
      else if (!/^\s*\/fast\s*$/i.test(prompt.text)) message.info('请单独输入 /fast 切换速度');
      else {
        setPrompt((old) => ({ ...old, text:'' }));
        speed.toggle();
      }
      return;
    }
    const local = /^\s*\/(side|chat|context|compact|mcp|files|history|worktree|commit|browser|branch|open)(?=\s|$)\s*([\s\S]*)$/i.exec(prompt.text);
    if (local) {
      if (local[1]?.toLowerCase() === 'side' && view.onSide) {
        view.onSide(local[2]?.trim() || undefined);
        setPrompt((old) => ({ ...old, text: '' }));
      } else message.info(`当前无法执行 /${local[1]}，请单独输入命令或切换到主对话`);
      return;
    }
    setExpanded(false);
    void send(mode);
  };
  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || mobile) return;
    if (e.key === 'Tab' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !sending) {
      e.preventDefault();
      if (!e.repeat) { close(); togglePlan(); }
      return;
    }
    if (e.key === 'Escape' && !menu && !token) {
      if (expanded) setExpanded(false);
      else if (prompt.anchorId) setPrompt(blankPrompt());
      else if (hint) setHint(false);
      return;
    }
    if (e.key === 'ArrowUp' && !prompt.text && !prompt.files.length && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const previous = [...state.items].reverse().find((item) => item.type === 'user' && item.text);
      if (previous?.type === 'user') {
        e.preventDefault();
        setPrompt({ ...blankPrompt(), ...readPlan(previous.text, previous.planMode) });
        focus();
      }
      return;
    }
    if (active && hasContent && matchesShortcut(e, alternate)) {
      e.preventDefault();
      if (e.repeat) return;
      if (view.followUp === 'queue' && !allowSteer) message.info(steerWarning ?? '当前消息仅能排队，不能补充到本轮');
      else submit(view.followUp === 'queue' ? 'steer' : 'queue');
      return;
    }
    if (matchesShortcut(e, shortcuts.send)) {
      e.preventDefault();
      if (!e.repeat) submit(deliver);
      return;
    }
    if (matchesShortcut(e, shortcuts.newline) && (e.ctrlKey || e.altKey)) {
      e.preventDefault();
      const el = e.currentTarget;
      const target = el.selectionStart;
      const text = prompt.text.slice(0, target) + '\n' + prompt.text.slice(el.selectionEnd);
      setPrompt((old) => ({ ...old, text }));
      setCursor(null);
      requestAnimationFrame(() => el.setSelectionRange(target + 1, target + 1));
    }
  };

  const addOptions: Choice[] = [
    { key: 'files', icon: <Paperclip size={17} />, label: '添加图片和文件', detail: '也可直接粘贴或拖入', action: () => void transfer.pick() },
  ];
  const { pickImages, capturePhoto } = client.api;
  if (pickImages) addOptions.push({ key: 'image', icon: <ImagePlus size={17} />, label: '从相册选图', action: () => void transfer.pick(pickImages) });
  if (capturePhoto) addOptions.push({ key: 'camera', icon: <Camera size={17} />, label: '拍照', action: () => void transfer.pick(capturePhoto) });
  if (window.smartWorkspace && project?.localFolder) addOptions.push({
    key: 'reference', icon: <FilePlus2 size={17} />, label: '引用项目文件', meta: '@',
    action: () => {
      const text = prompt.text ? prompt.text.trimEnd() + ' @' : '@';
      setPrompt({ ...prompt, text }); setCursor(text.length); focus();
    },
  });
  if (view.onSkills) addOptions.push({ key: 'skills', icon: <Blocks size={17} />, label: '技能', meta: '$', action: view.onSkills });
  addOptions.push(
    { key: 'plan', separator: true, icon: <ListChecks size={17} />, label: '计划模式', checked: prompt.plan,
      meta:'Shift+Tab', detail:nativeSteer ? '先了解项目、澄清问题并提出计划，确认后再实施。'
        : '兼容模式会加入先计划的提示词，不限制实际执行权限。', action: togglePlan },
    { key: 'schedule', icon: <Clock3 size={17} />, label: '定时发送', action: chooseSchedule },
  );
  if (view.onReview) addOptions.push({ key: 'review', icon: <GitPullRequest size={17} />, label: '查看代码更改', action: view.onReview });

  const modelChoices: Choice[] = models.map((choice) => ({
    key: choice.value, label: choice.label || choice.value, detail: choice.description, checked: choice.value === model?.value,
    action: () => { setPrefs((old) => resolvePreferences(old, models, choice.value)); resumeDraft(); },
  }));
  if (speed && !hasEffort) modelChoices.push({
    key:'fast', icon:<Zap size={16}/>, separator:true, checked:fast,
    label:fast ? '恢复标准速度' : '开启快速模式', detail:'影响后续新一轮，快速模式消耗更多额度', action:speed.toggle,
  });
  modelChoices.push({
    key: 'reload-catalog', separator: !!models.length, icon: <RotateCw size={16} className={loadingModels ? 'cx-spin' : undefined} />,
    label: online ? (loadingModels ? '获取模型中…' : '刷新模型') : '连接服务器后选择模型',
    detail: modelError || undefined, disabled: loadingModels, action: () => online ? void loadModels() : void setup(),
  });
  const choices: Record<Exclude<MenuName, 'reason'>, Choice[]> = {
    add: addOptions,
    model: modelChoices,
    permission: permissions.map(({ label, detail, key }) => ({
      key, label, detail, checked: permission.key === key,
      icon: key === 'bypassPermissions' ? <Shield size={17} /> : <ShieldCheck size={17} />,
      action: async () => {
        if (key === 'bypassPermissions' && permission.key !== key) {
          const confirmed = await modal.confirm({
            title: '允许 Codex 完全访问？',
            content: rememberPermission
              ? 'Codex 将关闭 VPS 沙箱，并可通过 SSH 使用 Windows 账户操作本机，范围可能超出项目目录。此连接会记住该项目的选择，可在权限菜单中更改。'
              : 'Codex 将在 VPS 上关闭沙箱运行命令，访问范围可能超出项目目录。切换对话后恢复工作区写入。已排队的指令保留原权限。',
            okText: '允许完全访问', cancelText: '取消', centered: true,
          });
          if (!confirmed || !session.mounted.current) return;
        }
        if (rememberPermission && project) {
          try { await view.rememberAccess!(project,key); }
          catch (error) { message.error(cleanError(error)); return; }
          if (!session.mounted.current) return;
        }
        setPrefs((old) => ({ ...old, permissionMode: key }));
        focus();
      },
    })),
    delivery: [
      { key: 'steer', label: '补充指令', meta: steerKey, checked: deliver === 'steer', detail: steerWarning ?? '继续当前任务，在下一步送达纯文本。', icon: <Waypoints size={17} />, disabled: !allowSteer, action: () => submit('steer') },
      { key: 'queue', label: '加入队列', meta: queueKey, checked: deliver === 'queue', detail: '本轮完成后发送，请保持客户端打开。', icon: <ListEnd size={17} />, action: () => submit('queue') },
      { key: 'interrupt', separator: true, label: '停止当前任务并发送', detail: '会同时停止这段对话的后台任务。', icon: <Zap size={17} />, disabled: !busy || !online, action: () => submit('interrupt') },
    ],
  };

  if (rememberPermission && view.projectAccess && project) choices.permission.push({
    key:'forget', icon:<RotateCw size={16}/>, label:'重置项目权限', separator:true,
    detail:'下次发送时重新选择。已开始的任务保留原权限，需要完全访问的本机待发消息将暂停。', action:async () => {
      try {
        await view.rememberAccess!(project,null);
        message.success('已清除选择，下次发送时重新询问');
        focus();
      } catch (error) { message.error(cleanError(error)); }
    },
  });
  const limited = !!project?.localFolder && permission.key !== 'bypassPermissions';
  const endpoint = project?.localFolder ? (limited ? 'VPS 工作区' : '远程') : 'VPS';
  const location = limited ? '当前权限通常无法通过 SSH 访问本机。请在权限菜单中选择访问范围。' : project?.localFolder ? `由 VPS 上的 Codex 通过 SSH 操作 ${project.localFolder}` : '在 VPS 上运行 Codex';
  const endpointAction = setupLabel ? setup : showStatus;
  const tooltips: Record<Delivery, string> = {
    send: online ? '发送' : '连接恢复后发送', queue: '加入本机队列，本轮完成后发送', steer: '补充指令，继续当前任务', interrupt: '停止当前任务并发送',
  };
  const opening = menu ?? (token && suggestions.length && input.current ? { name: 'autocomplete' as const, anchor: input.current } : surface);
  const pickerOpen = menu?.name === 'reason' || menu?.name === 'model';
  const pickerName = hasEffort ? 'reason' : 'model';
  const visibleEffort = prefs.effort ?? effort.fallback ?? 'default';

  return (
    <div className="cx-composer">
      <div className="cx-compose-inner">
        {sessionId && <ScheduleBanner sessionId={sessionId} list={schedule.list} reload={schedule.reload} />}
        <BackgroundBar tasks={state.background} online={online} onStop={session.stopBackground} />
        {compaction.running && <div className="cx-strip" role="status">
          <LoaderCircle size={14} className="cx-spin"/>{compaction.stopping ? '正在停止压缩…' : '正在压缩上下文…'}
          <button type="button" disabled={compaction.stopping} onClick={compaction.cancel} aria-label="停止压缩">停止</button>
        </div>}
        <GoalBar control={goalControl} resume={resumeGoal} disabled={sending || compaction.running} hasQueue={!!queue.items.length}/>
        {goalControl.enabled && !effort.canPersist && /^\s*\/goal(?:\s|$)/i.test(prompt.text) &&
          <div className="cg-goal-hint">目标模式 · 写下可验证的完成条件，发送后可在这里管理目标</div>}
        {steerWarning && <div className="cx-strip" role="status">{steerWarning}</div>}
        <QueueBar nativeSteer={nativeSteer} session={session} draft={prompt} recover={recover} enabled={online && !sending} />
        {state.queuePosition != null && <div className="cx-strip"><LoaderCircle size={14} className="cx-spin" />服务器队列第 {state.queuePosition} 位</div>}
        {prompt.anchorId && <div className="cx-strip">
          正在编辑历史消息，发送前将再次确认
          <button type="button" disabled={sending} onClick={() => setPrompt(blankPrompt())}>取消编辑</button>
        </div>}
        {hint && <div className="cx-strip">
          <Mic size={14} />输入框已聚焦，请按 <kbd>Win</kbd> + <kbd>H</kbd> 开启 Windows 听写。
          <button type="button" aria-label="关闭听写提示" onClick={() => setHint(false)}><X size={14} /></button>
        </div>}
        <div className={`cx-entry${transfer.dragging ? ' cx-dragging' : ''}${expanded ? ' cx-expanded' : ''}`} {...transfer.handlers}>
          <PendingFiles owner={conn.keyId} files={prompt.files} uploading={transfer.uploading} disabled={sending}
            remove={(i) => setPrompt((old) => ({ ...old, files: old.files.filter((_, index) => index !== i) }))} />
          <div className="cx-edit">
            <textarea ref={input} value={prompt.text} aria-label="给 Codex 发送消息" placeholder={placeholder} rows={1} spellCheck={false}
              aria-controls={opening?.name === 'autocomplete' ? id : undefined}
              aria-autocomplete="list" readOnly={sending} autoCapitalize="sentences"
              onPaste={transfer.paste} onKeyDown={onKey}
              onCompositionStart={() => setCursor(null)}
              onCompositionEnd={(e) => setCursor(e.currentTarget.selectionStart)}
              onClick={(e) => setCursor(e.currentTarget.selectionStart)}
              onKeyUp={(e) => {
                if (!e.nativeEvent.isComposing && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) setCursor(e.currentTarget.selectionStart);
              }}
              onChange={(e) => {
                const text = e.currentTarget.value;
                setPrompt((old) => ({ ...old, text, nextTurnOnly:text ? old.nextTurnOnly : undefined }));
                if (hint && text) setHint(false);
                setCursor((e.nativeEvent as InputEvent).isComposing ? null : e.currentTarget.selectionStart);
              }} />
            {(expanded || prompt.text.length > 300 || prompt.text.split('\n').length > 4) && <button type="button" className="cx-expand"
              aria-label={expanded ? '收起输入框' : '展开输入框'} title={expanded ? '收起输入框' : '展开输入框'} aria-pressed={expanded}
              onClick={() => { setExpanded(!expanded); focus(); }}>
              {expanded ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
            </button>}
          </div>
          <div className="cx-tools">
            <button type="button" className="cx-tool cx-plus" aria-label="添加" title="添加图片、文件或技能" ref={plusButton}
              aria-haspopup="listbox" aria-expanded={menu?.name === 'add'} disabled={sending}
              onClick={(e) => popup('add', e.currentTarget)}><Plus size={20} /></button>
            <button type="button" className="cx-tool cx-access" ref={permissionButton} aria-label={`权限模式，${permission.label}`}
              title={permission.detail} aria-haspopup="listbox" aria-expanded={menu?.name === 'permission'} disabled={sending}
              onClick={(e) => popup('permission', e.currentTarget)}>
              {permission.key === 'bypassPermissions' ? <Shield size={15} /> : <ShieldCheck size={15} />}
              <span>{permission.label}</span><ChevronDown size={12} />
            </button>
            {prompt.plan && <button type="button" className="cx-tool cx-mode" title={nativeSteer ? 'Codex 将先澄清问题并制定计划，点击关闭 (Shift+Tab)' : '兼容模式仅加入计划提示词，点击关闭 (Shift+Tab)'}
              aria-label="关闭计划模式" aria-keyshortcuts="Shift+Tab"
              disabled={sending} onClick={togglePlan}><ListChecks size={15} /><span>{nativeSteer ? '计划' : '计划提示'}</span><X size={12} /></button>}
            <span className="cx-space" />
            <button type="button" className="cx-tool cx-options cx-model" ref={modelButton}
              aria-haspopup={hasEffort ? 'dialog' : 'listbox'} aria-expanded={pickerOpen} aria-controls={pickerOpen ? id : undefined}
              aria-label={`选择模型，${visibleModel}${fast ? '，快速模式' : ''}${hasEffort ? `，推理强度，${effortLabel(visibleEffort)}` : ''}`}
              title={hasEffort ? '模型 (Alt+M) 与推理强度 (Ctrl+Shift+M)' : '选择模型 (Alt+M)'} disabled={sending}
              data-persistent={effort.persistent}
              onKeyDown={(e) => {
                if (!pickerOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                  e.preventDefault();
                  popup(pickerName, e.currentTarget);
                }
              }}
              onClick={(e) => pickerOpen ? close() : popup(pickerName, e.currentTarget)}>

              {fast && <Zap className="cx-fast-badge" size={14} aria-hidden fill="currentColor" />}
              <span className="cx-model-name">{visibleModel}</span>
              {hasEffort && <EffortLabel value={visibleEffort} />}
              <ChevronDown size={12} />
            </button>
            {!mobile && !active && <button type="button" className="cx-tool cx-mic" aria-label="Windows 听写快捷键 Win+H"
              title="使用 Windows 听写 (Win+H)" onClick={() => { focus(); setHint(!hint); }}><Mic size={17} /></button>}
            {active && hasContent && !prompt.anchorId && <div className="cx-delivery" role="group" aria-label="运行中发送">
              <button type="button" className="cx-tool cx-deliver" disabled={!canSend || !allowSteer}
                aria-label="补充指令" data-primary={deliver === 'steer'} aria-keyshortcuts={steerKey.replace('Ctrl', 'Control')}
                title={allowSteer ? `补充到当前任务 (${steerKey})` : steerWarning ?? '仅在本轮运行期间可补充纯文本，附件、计划和目标需排队'}
                onClick={() => submit('steer')}><Waypoints size={15} /><span>补充</span></button>
              <button type="button" className="cx-tool cx-deliver" disabled={!canSend}
                aria-label="加入队列" data-primary={deliver === 'queue'} aria-keyshortcuts={queueKey.replace('Ctrl', 'Control')}
                title={`本轮结束后发送 (${queueKey})`} onClick={() => submit('queue')}><ListEnd size={15} /><span>排队</span></button>
              <button type="button" className="cx-tool cx-more-delivery"
                title="选择发送方式" aria-label="选择发送方式" disabled={!canSend}
                aria-haspopup="listbox" aria-expanded={menu?.name === 'delivery'}
                onClick={(e) => popup('delivery', e.currentTarget)}><ChevronDown size={14} /></button>
            </div>}
            {!active && <button type="button" className="cx-round" disabled={!canSend}
              onClick={() => submit(deliver)} aria-label={deliveryLabels[deliver]}
              title={`${tooltips[deliver]} (${shortcuts.send})`}>
              {sending ? <LoaderCircle className="cx-spin" size={17} /> : <ArrowUp size={19} />}
            </button>}
            {busy && <button type="button" className="cx-round cx-stop" title="停止" aria-label="停止" disabled={!online || sending}
              onClick={session.stop}><Square size={12} fill="currentColor" /></button>}
          </div>
          {transfer.dragging && <div className="cx-drop-target"><Paperclip size={20} />松开以上传附件</div>}
        </div>
        <div className="cx-footer">
          <button type="button" className={`cx-foot-button${setupLabel ? ' cx-foot-setup' : ''}`}
            title={setupLabel ?? location} disabled={sending} onClick={() => void endpointAction()}>
            {project?.localFolder ? <Monitor size={14} /> : <Server size={14} />}<span>{setupLabel ?? endpoint}</span>
            {setupLabel ? <ArrowUpRight size={13} /> : <ChevronDown size={12} />}
          </button>
          {project && !!sessionId && !mobile && !setupLabel && <button type="button" className="cx-foot-button cx-foot-project" title={project.localFolder || project.displayName}
            onClick={showStatus}><Folder size={14} /><span>{project.displayName}</span></button>}
          {conn.status === 'reconnecting' && <span className="cx-reconnecting" title="连接恢复后将自动补收消息">正在重新连接…</span>}
          <span className="cx-space" />
          {view.footerExtra}
          {(state.tokenUsage?.total || context.saved) ? <UsageRing
            used={state.tokenUsage?.used} limit={state.tokenUsage?.total} model={prefs.model}
            compact={sessionId && compaction.enabled && !compaction.running ? compaction.start : undefined}
            note="Codex 会在上下文接近上限时自动压缩" /> : null}
        </div>
      </div>
      {opening?.name === 'reason' && hasEffort && <EffortPicker id={id} anchor={opening.anchor} model={visibleModel}
        value={visibleEffort} options={effort} resume={resume} speed={speed} select={chooseEffort}
        showModels={() => popup('model')} closing={surface?.closing} close={close}
        done={() => { close(); resumeDraft(); }} />}
      {opening && opening.name !== 'reason' && <ChoiceMenu key={opening.name + (opening.name === 'autocomplete' ? token?.term || '' : '')}
        id={id} anchor={opening.anchor} close={close} typing={opening.name === 'autocomplete'}
        align={opening.name === 'model' || opening.name === 'delivery' ? 'end' : 'start'}
        closing={opening.name !== 'autocomplete' && surface?.closing}
        wide={opening.name === 'autocomplete' || opening.name === 'permission' || opening.name === 'model'}
        title={opening.name === 'autocomplete' ? token?.kind === '@' ? '引用项目文件' : token?.kind === '$' ? '技能' : '命令' : labels[opening.name]}
        choices={opening.name === 'autocomplete' ? suggestions : choices[opening.name]} />}
      {confirmSpeed && canSpeed && confirmSpeed === prefs.model && <Modal centered open width={410}
        title="开启快速模式？" okText="开启快速模式" cancelText="取消"
        onOk={() => applySpeed(true)} onCancel={() => { setConfirmSpeed(undefined); focus(); }}>
        <p>{visibleModel} 将更快生成内容，也会消耗更多额度。实际速度和费用取决于模型服务商。</p>
        <p>仅影响此对话接下来发送的新一轮。当前任务、已排队消息和定时任务的速度保持不变。</p>
      </Modal>}
      {scheduleOpen && <ScheduleDialog open={scheduleOpen} close={() => setScheduleOpen(false)}
        view={view} prefs={context.apply(prefs)} prompt={prompt} setText={(text) => setPrompt((old) => ({ ...old, text }))}
        scheduled={(id, projectId) => {
          setPrompt(blankPrompt());
          if (sessionId) schedule.reload();
          else { rememberDraft(session.scope, blankPrompt()); view.onCreated?.(id, projectId); view.onChanged(); }
        }} />}
    </div>
  );
}

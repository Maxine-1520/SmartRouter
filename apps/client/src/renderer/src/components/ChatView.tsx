import { ArrowUpOutlined, BulbOutlined, CameraOutlined, ClockCircleOutlined, CloseOutlined, CompressOutlined, ControlOutlined, CopyOutlined, CommentOutlined, EyeInvisibleOutlined, ThunderboltOutlined, FileOutlined, FolderOpenOutlined, LoadingOutlined, PaperClipOutlined, PauseOutlined, PictureOutlined, ToolOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Input, Modal, Select, Spin } from 'antd';
import { memo, useEffect, useLayoutEffect, useSyncExternalStore, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { focusRows, turnStart, showTaskReply } from '@shared/focus';
import { fromHistory, formatTime, queueText, type ChatItem, type UserAttachment } from '@shared/chat';
import type { AppSettings, Attachment, ConnState, ModelOption, Project, Provider, SendOptions } from '@shared/types';
import type { ChatSession } from '@shared/chat-sessions';
import { CopyMenu } from '../rich/CopyMenu';
import { ProjectSkills } from '../workspace/ProjectSkills';
import { ArtifactDialog, clickedArtifact, type ArtifactLink } from './ArtifactDialog';
import { AttachmentThumb, rememberThumb } from './AttachmentThumb';
import { MessageContent, StreamingMarkdown } from '../rich/MessageContent';
import { matchesShortcut } from '@shared/shortcuts';
import { useSmoothText } from '../smooth';
import { cleanError, shortJson, toolSummary } from '../util';
import { IconTip } from './IconTip';
import { PermissionCard } from './PermissionCard';
import { ScheduleBanner, SchedulePicker, useScheduled } from './Schedule';
import { BackgroundBar, Checklist, PlanRecord, QuestionRecord } from './SpecialTools';
import { UsageRing } from './UsageRing';
import type { FollowUpQueue } from '@shared/follow-ups';
import { FollowUps } from './FollowUps';
import { CodexControls } from './CodexControls';
import { useModelContext } from './useModelContext';
import { reasoningLevels } from '@shared/codex-controls';
import { CodexSession } from './CodexSession';
import { canUseNativeFull } from '@shared/key-policy';
import { codexAccess, codexPanelFor, compatibleAction, goalConfirmation, type CodexPanel } from '@shared/codex';

const cf = window.claudefans;
const mobile = cf.platform === 'mobile';

type Pending = Attachment & { preview?: string };

/** 发出的附件在气泡里的样子；图片记下本地预览，换成对话记录里的同一张图时直接用，不必再向网关要 */
function bubbleAttachments(list: Pending[]): UserAttachment[] {
  return list.map((a) => {
    if (a.kind === 'image' && a.preview) rememberThumb(a.path, a.preview);
    return { name: a.name, kind: a.kind, preview: a.preview, ...(a.kind === 'image' ? { path: a.path } : {}) };
  });
}

// v3：默认 Opus · 推理强度 high · 完全放行
const PREFS_KEY = 'claudefans.composer.v3';
const DEFAULT_PREFS: SendOptions = { model: 'opus', effort: 'high', permissionMode: 'bypassPermissions' };
// Codex 的权限与模型偏好在本机按 Key 保存；旧客户端的通用设置仅用于首次迁移。
const CODEX_PREFS_KEY = 'claudefans.composer.codex.v1';
const AGY_PREFS_KEY = 'claudefans.composer.agy.v1';
const CODEX_PREFS: SendOptions = { permissionMode: 'bypassPermissions' };
const prefsKey = (provider: Provider, key: string | null) => (provider === 'codex' ? CODEX_PREFS_KEY + '.' + key : provider === 'agy' ? AGY_PREFS_KEY : PREFS_KEY);
function loadPrefs(provider: Provider, key: string | null): SendOptions {
  const base = provider === 'claude' ? DEFAULT_PREFS : CODEX_PREFS;
  try {
    const stored = localStorage.getItem(prefsKey(provider, key)) ?? (provider === 'codex' ? localStorage.getItem(CODEX_PREFS_KEY) : null);
    const saved = { ...base, ...(JSON.parse(stored ?? '{}') as SendOptions) };
    delete saved.nativeFullAccess;
    delete saved.folderRevision;
    delete saved.contextRevision;
    delete saved.modelContextWindow;
    delete saved.modelAutoCompactTokenLimit;
    if (saved.effort === 'persistent') delete saved.effort;
    if (provider === 'codex') return { ...saved, permissionMode: codexAccess(saved.permissionMode) };
    return provider === 'claude' ? saved : { ...saved, permissionMode: 'bypassPermissions' };
  } catch {
    return provider === 'codex' ? { permissionMode: 'acceptEdits' } : base;
  }
}

/** 模型选择里的名称缩写：Fable→F、Opus→O、Sonnet→S、Haiku→H（后面紧跟版本号时连写，如 Fable 5 → F5） */
const shortModelName = (label: string) =>
  label.replace(/(?<![\w-])(Fable|Opus|Sonnet|Haiku)(?![\w-])(\s+(?=\d))?/gi, (name: string) => name.trim()[0]!.toUpperCase());

const MODES: Array<{ value: NonNullable<SendOptions['permissionMode']>; label: string }> = [
  { value: 'bypassPermissions', label: '完全放行' },
  { value: 'acceptEdits', label: '自动接受编辑' },
  { value: 'default', label: '每次询问' },
  { value: 'plan', label: '计划模式' },
];

type ChatProps = { session: ChatSession; localChanges?: ReactNode; followUps: Map<string, FollowUpQueue>; sessionId: string; project?: Project; conn: ConnState; shortcuts: AppSettings['shortcuts']; onProjectSettings(project: Project): void; onFork(sessionId: string): void };

/** 先弄清这段对话是 Claude、Codex 还是 Antigravity（对话列表里有就直接用，没有再问网关），再显示对话 */
export function ChatView(props: ChatProps) {
  const listed = props.project?.sessions?.find((s) => s.id === props.sessionId)?.provider;
  const [fetched, setFetched] = useState<Provider>();
  const provider: Provider | undefined = listed ? (listed === 'codex' || listed === 'agy' ? listed : 'claude') : fetched;
  const online = props.conn.status === 'connected';
  useEffect(() => {
    if (provider || !online) return;
    let cancelled = false;
    // 问不到（如网关太旧）按 Claude 处理：Codex 支持之前的对话都是 Claude
    cf.api.sessionProvider(props.sessionId).then(
      (p) => !cancelled && setFetched(p),
      () => !cancelled && setFetched('claude'),
    );
    return () => {
      cancelled = true;
    };
  }, [provider, online, props.sessionId]);
  if (!provider) return <Spin style={{ display: 'block', margin: '40px auto' }} />;
  return <ChatBody key={provider} {...props} provider={provider} />;
}

function ChatBody({ session, localChanges, followUps, sessionId, project, conn, shortcuts, onProjectSettings, onFork, provider }: ChatProps & { provider: Provider }) {
  const { message, modal } = AntApp.useApp();
  const codex = provider === 'codex';
  const native = codex && sessionId.startsWith('cx-');
  const { chat: state, loading, draft, attachments, uploading, rawLength, visible, older, loadingOlder, steps, patch, access, runContext } =
    useSyncExternalStore(session.subscribe, session.snapshot);
  const { setDraft, setAttachments, setUploading, remember, dispatch } = session;
  const [focus, toggleFocus] = useFocusMode();
  useLayoutEffect(() => session.setFocus(focus), [session,focus]);
  useLayoutEffect(() => session.owner.open(session), [session]);
  const [artifact, setArtifact] = useState<ArtifactLink>();
  const [showPatch, setShowPatch] = useState(false);
  useEffect(() => setShowPatch(false), [patch, conn.policy?.files]);
  const agy = provider === 'agy';
  /** 不是 Claude：模型表来自对应的 CLI（/compact 只有 Codex 不支持） */
  const other = provider !== 'claude';
  useEffect(() => {
    const read = () => {
      if (!loading && session.reading.stick && document.visibilityState === 'visible' && document.hasFocus() && state.items.some(i => i.type === 'assistant')) {
        session.owner.inbox.update(session.id, session.projectId, { unread: false });
      }
    };
    read();
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', read);
    return () => {
      window.removeEventListener('focus', read);
      document.removeEventListener('visibilitychange', read);
    };
  }, [session, loading, state.running, state.items]);
  const composerInput = useRef<ComponentRef<typeof Input.TextArea>>(null);
  useEffect(() => {
    const compose = (event: Event) => {
      const text = (event as CustomEvent).detail?.text;
      if (typeof text !== 'string' || !text) return;
      setDraft(old => old ? old + '\n' + text : text);
      requestAnimationFrame(() => composerInput.current?.focus({ cursor: 'end' }));
    };
    window.addEventListener('codex:compose', compose);
    return () => window.removeEventListener('codex:compose', compose);
  }, []);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [selected, setPrefs] = useState<SendOptions>(() => loadPrefs(provider, conn.keyId));
  const restricted = codex && !!conn.policy?.codexWorkspaceOnly;
  // 原生完全放行只存在于当前会话视图，绝不写入兼容会话的偏好。
  const [nativeGrant, setNativeGrant] = useState<string>();
  const canFull = native && !!conn.keyId && conn.status === 'connected' && canUseNativeFull(conn.policy);
  const nativeFull = canFull && nativeGrant === conn.keyId;
  useEffect(() => { if (!canFull || nativeGrant !== conn.keyId) setNativeGrant(undefined); }, [canFull, nativeGrant, conn.keyId]);
  const controls = native && conn.nativeControls === true;
  const model = models.find(m => m.value === selected.model);
  const context = useModelContext(conn, native ? 'native' : provider, selected.model);
  const contextNotice = context.problem ?? (context.blocked ? '正在核对上下文策略…' : undefined);
  const { canPersist, levels, fallback } = reasoningLevels(model, controls);
  const [persistent, setPersistent] = useState(false);
  useEffect(() => {
    if (!canPersist || conn.status !== 'connected') setPersistent(false);
  }, [canPersist, conn.status]);
  const fixed = codex && model && !levels.includes(selected.effort ?? '') ? fallback : selected.effort;
  const prefs: SendOptions = {
    ...selected, ...context.options, effort: canPersist && persistent ? 'persistent' : fixed,
    ...(restricted || native ? { permissionMode: 'acceptEdits' } : {}),
    ...(nativeFull ? { nativeFullAccess: true } : {}),
    ...(!native && project?.folderRevision != null ? { folderRevision: project.folderRevision } : {}),
  };
  const [panel, setPanel] = useState<CodexPanel>();
  const pureGoal = native && /^\/goal(?:\s+(?:status|pause|clear))?$/.test(draft.trim());
  const control = codex && !native ? compatibleAction(draft) : undefined;
  const localCommand = control ? 'goal' : codexPanelFor(provider, draft);
  const [dragging, setDragging] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(session.reading.stick);
  /** 用户最近一次主动往上翻（滚轮、触摸、按键）的时间：翻动过程中不能再被"贴底"拉回去 */
  const upAt = useRef(0);
  const touchY = useRef<number | null>(null);
  const goingUp = () => {
    upAt.current = Date.now();
    stick.current = false;
  };
  const online = conn.status === 'connected';
  const streaming = useSmoothText(state.streaming, mobile);
  const schedule = useScheduled(sessionId, online);

  const anchor = useRef<number | null>(null);
  const [turnLimit, setTurnLimit] = useState(10);
  const first = focus ? turnStart(state.items, turnLimit) : Math.max(0, state.items.length - visible);
  const question = focus && state.running ? state.items.slice(first).reverse()
    .find(i => i.type === 'user' && !i.interject && showTaskReply(i,state.tasks) === i) : undefined;
  const loadOlder = () => {
    if (focus && first > 0) {
      if (scroller.current) anchor.current = scroller.current.scrollHeight - scroller.current.scrollTop;
      setTurnLimit(n => n + 10);
      return;
    }
    return session.older(() => {
      if (focus) setTurnLimit(n=>n+10);
      const el = scroller.current;
      if (!el) return;
      stick.current = false;
      anchor.current = el.scrollHeight - el.scrollTop;
    }, focus);
  };

  useEffect(() => {
    let active = true;
    if (online) void cf.api.models(provider, controls).then(list => { if (active) setModels(list); }).catch(() => undefined);
    return () => { active = false; };
  }, [online, provider, controls]);
  // Codex、Antigravity：记住的模型不在列表里（第一次用，或服务器换了模型表）时选第一个
  useEffect(() => {
    const first = models[0];
    if (other && first && !model) {
      setPersistent(false);
      setPrefs(p => ({ ...p, model: first.value, effort: reasoningLevels(first, controls).fallback }));
    }
  }, [models]);

  const stopBackground = (taskId?: string) => {
    const ids = state.background.filter(t => !taskId || t.taskId === taskId).map(t => t.taskId);
    for (const id of ids) cf.chat.stopTask(sessionId, id);
    let n = 0;
    const check = async () => {
      if (session.disposed || !session.owner.online) return;
      await session.owner.running();
      if (++n < 10 && session.snapshot().chat.background.some(t => ids.includes(t.taskId))) setTimeout(() => void check(), 1_000);
    };
    setTimeout(() => void check(), 800);
  };

  useEffect(() => {
    try {
      localStorage.setItem(prefsKey(provider, conn.keyId), JSON.stringify(selected));
    } catch {
      /* 本地偏好保存失败不影响使用 */
    }
  }, [selected, provider, conn.keyId]);

  // 切换前记录第一条可见消息和距窗口上沿的偏移。重新打开时后台可能新增了多条消息。
  const restoreReading = useRef(!session.reading.stick);
  useLayoutEffect(() => {
    session.revealLatest = () => {
      stick.current = true;
      restoreReading.current = false;
      if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    };
    return () => { session.revealLatest = undefined; };
  }, [session]);
  const rememberReading = (el: HTMLDivElement) => {
    const y = el.getBoundingClientRect().top;
    const row = stick.current ? undefined : Array.from(el.querySelectorAll<HTMLElement>('[data-msg-index]')).find(node => node.getBoundingClientRect().bottom > y);
    session.reading = {
      stick: stick.current, top: el.scrollTop,
      id: session.snapshot().chat.items[Number(row?.dataset.msgIndex)]?.id,
      offset: row ? row.getBoundingClientRect().top - y : undefined,
    };
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    return () => { if (el && !restoreReading.current && !session.disposed) rememberReading(el); };
  }, [session]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (restoreReading.current && !loading) {
      const { id, offset, top } = session.reading;
      const index = state.items.findIndex(i => i.id === id);
      const row = index < 0 ? null : el.querySelector<HTMLElement>('[data-msg-index="' + index + '"]');
      el.scrollTop = row && offset != null ? el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - offset : top;
      restoreReading.current = false;
      return;
    }
    if (anchor.current != null) {
      // 往前加载了更早的消息：保持原来看到的位置不跳动
      el.scrollTop = el.scrollHeight - anchor.current;
      anchor.current = null;
      return;
    }
    if (stick.current) el.scrollTop = el.scrollHeight;
  }, [state.items, streaming, state.permissions, state.running, visible, loading, turnLimit, focus]);

  // 消息渲染完后高度还会变（代码高亮、图片加载完）：停在底部时跟着留在底部，不出现"先停在半截再跳下去"
  useEffect(() => {
    const el = scroller.current;
    const column = el?.firstElementChild;
    if (!el || !column || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stick.current && anchor.current == null) el.scrollTop = el.scrollHeight;
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, []);

  const folder = native || conn.policy?.host === false ? null : project?.localFolder ?? null;
  /** 手机没有本机远程控制，不要求绑定文件夹 */
  const ready = native || mobile || conn.policy?.host === false || Boolean(folder);
  const chooseFolder = () => { if (project) onProjectSettings(project); };

  const outsideFilesDisabled = !!conn.policy?.restrictReads;
  /** 上传一组本机文件（粘贴或拖入）。图片在本地生成预览。 */
  const uploadFiles = async (files: File[]) => {
    if (outsideFilesDisabled) { message.warning('已限制项目外读取，请粘贴文本。'); return; }
    for (const file of files.slice(0, 10)) {
      if (file.size > 10 * 1024 * 1024) {
        message.warning(`${file.name || '附件'} 超过 10 MB，无法上传`);
        continue;
      }
      setUploading((n) => n + 1);
      try {
        const name = file.name || `粘贴的图片-${Date.now()}.png`;
        const a = await cf.api.uploadBytes(name, file.type || 'application/octet-stream', new Uint8Array(await file.arrayBuffer()));
        setAttachments((list) => [...list, { ...a, preview: a.kind === 'image' ? URL.createObjectURL(file) : undefined }]);
      } catch (e) {
        message.error(cleanError(e));
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };
  /**
   * 选择并上传附件。手机上只在选好文件、真正开始上传后才显示"上传中"：
   * 在相册或文件选择里直接返回不会留下一个一直转圈的"上传中"。电脑版选文件的对话框本身是模态的，照旧一开始就显示。
   */
  const upload = async (pick: (onUpload: () => void) => Promise<Array<Attachment & { preview?: string }>>) => {
    if (outsideFilesDisabled) { message.warning('已限制项目外读取，请粘贴文本。'); return; }
    let counted = false;
    const begin = () => {
      if (counted) return;
      counted = true;
      setUploading((n) => n + 1);
    };
    if (!mobile) begin();
    try {
      const list = await pick(begin);
      setAttachments((cur) => [...cur, ...list]);
    } catch (e) {
      // 部分文件失败：成功的那些照样加上
      const done = (e as { attachments?: Array<Attachment & { preview?: string }> }).attachments;
      if (done?.length) setAttachments((cur) => [...cur, ...done]);
      message.error(cleanError(e));
    } finally {
      if (counted) setUploading((n) => n - 1);
    }
  };
  /** 手机：拍照或从相册选图作为附件 */
  const addPhotos = (pick?: (onUpload: () => void) => Promise<Array<Attachment & { preview?: string }>>) => (pick ? upload(pick) : Promise.resolve());
  const pickFiles = () => upload((onUpload) => cf.api.pickAndUpload(onUpload));

  // 查询与分叉不能走普通发送、插话、立即发送或定时发送，尤其不能为查询状态而停止当前任务。
  const openCommand = () => {
    if (!localCommand) return false;
    if (attachments.length || uploading) {
      message.warning('会话命令不能附带文件，请先处理附件');
      return true;
    }
    if (control) message.info('请在目标面板核对当前目标，再点击对应操作。');
    setPanel(localCommand);
    setDraft('');
    return true;
  };

  /** 运行中补充信息（插话）：下一次工具调用后送达 Claude；这一轮先结束了就作为下一条消息发出 */
  const interject = async () => {
    const text = draft.trim();
    if (!text || !ready) return;
    if (native && /^\/(goal|plan|review|compact|persistent)(?:\s|$)/.test(text)) {
      message.info('请先停止当前任务或等它结束，再发送原生命令。');
      return;
    }
    try {
      const id = await cf.chat.interject(sessionId, text, prefs.folderRevision);
      remember(id, text);
      dispatch({ type: 'user', text, id, interject: true });
      session.sent(draft);
      stick.current = true;
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  const confirmGoal = (text: string) => {
    const content = native && goalConfirmation(text);
    return !content || modal.confirm({ title: '确认 Goal 操作', content, okText: '确认发送', cancelText: '取消' });
  };
  /** 上一条消息还在排队、没有开始 */
  const queued = state.queuePosition != null;

  /** 立即发送：先停下 Claude 正在做的事（这一轮和后台任务），确认停了再发这条消息。 */
  const persistCommand = native && /^\/persistent(?:\s+([\s\S]+))?$/.exec(draft.trim());
  const sendNow = async () => {
    if (contextNotice && !pureGoal) return void message.warning(contextNotice);
    if (persistCommand) return void message.info('请在空闲时设置持续模式。');
    const text = draft.trim();
    if ((!text && !attachments.length) || !ready || uploading) return;
    if (native && !await confirmGoal(text)) return;
    const plain = ({ path, name, size, mimeType }: Pending) => ({ path, name, size, mimeType });
    const options: SendOptions = {
      ...prefs,
      images: attachments.filter((a) => a.kind === 'image').map(plain),
      files: attachments.filter((a) => a.kind === 'file').map(plain),
    };
    const content = text || '请查看附件。';
    try {
      const id = await cf.chat.sendNow(sessionId, content, options);
      if (session.disposed) return;
      remember(id, text, attachments);
      dispatch({ type: 'user', text: content, id, attachments: bubbleAttachments(attachments) });
      session.sent(draft, attachments);
      stick.current = true;
      message.info('正在停止当前任务，停下后发送这条消息');
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  const send = async () => {
    if (openCommand()) return;
    if (contextNotice && !pureGoal) return void message.warning(contextNotice);
    if (persistCommand) {
      if (!canPersist || !online) return void message.info('此模型或网关未提供持续推理，可用 /goal --budget 30000 目标。');
      if (busy) return void message.info('请等当前任务结束后再设置持续模式。');
      const task = persistCommand[1]?.trim();
      if (task?.startsWith('/')) return void message.info('请分开发送持续模式和其他命令。');
      setPersistent(task !== 'off');
      if (!task || task === 'off' || task === 'on') {
        setDraft('');
        message.info(task === 'off' ? '已关闭持续模式' : '持续模式已开启，可能增加耗时和用量。');
        return;
      }
    }
    if (queued) return void message.info('上一条还在排队，开始后才能再发；想改内容可以先点“取消排队”');
    // Claude 还在工作（包括这一轮结束后只剩后台任务）：作为插话送达，不打断任何任务
    if (state.running || state.background.length > 0) return interject();
    const text = persistCommand && persistCommand[1] ? persistCommand[1].trim() : draft.trim();
    if ((!text && !attachments.length) || !ready || uploading) return;
    if (native && !await confirmGoal(text)) return;
    const plain = ({ path, name, size, mimeType }: Pending) => ({ path, name, size, mimeType });
    const options: SendOptions = {
      ...prefs,
      images: attachments.filter((a) => a.kind === 'image').map(plain),
      files: attachments.filter((a) => a.kind === 'file').map(plain),
    };
    const content = text || '请查看附件。';
    try {
      if (persistCommand) options.effort = 'persistent';
      const id = await cf.chat.send(sessionId, content, options);
      if (session.disposed) return;
      remember(id, text, attachments);
      dispatch({ type: 'user', text: content, id, attachments: bubbleAttachments(attachments) });
      session.sent(draft, attachments);
      stick.current = true;
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  const efforts = model?.effort?.values ?? [];
  const usage = state.tokenUsage;
  const busy = state.running || state.queuePosition != null || state.background.length > 0;
  const compact = () => {
    if (busy || !ready || context.blocked) return;
    void cf.chat.send(sessionId, '/compact', prefs).then((id) => dispatch({ type: 'user', text: '/compact', id }), (e) => message.error(cleanError(e)));
  };
  const last = state.items[state.items.length - 1];
  const scope = JSON.stringify([project?.projectId, sessionId, folder, native ? null : project?.folderRevision]);
  const waiting = state.running && !streaming && state.queuePosition == null && last?.type !== 'tool' && state.permissions.length === 0;

  // 桌面权限放在输入框下方，给分屏时的模型选择与发送操作留出宽度。
  const [taskInfo,setTaskInfo] = useState(false);
  const navigation = <MessageNavigation showTasks={agy ? undefined : () => setTaskInfo(true)} scroller={scroller} onBottom={() => (stick.current = true)} focus={focus} onFocus={toggleFocus} />;
  const variant = mobile ? 'filled' : 'borderless';
  const selects = (
    <>
      <Select className="compose-model" aria-label="模型" size="small" variant={variant} style={{ width: mobile ? 150 : 110 }} popupMatchSelectWidth={mobile ? true : 215} value={prefs.model} options={models.map((m) => ({ value: m.value, label: shortModelName(m.label) }))} onChange={(value) => {
        setPersistent(false);
        const next = reasoningLevels(models.find(m => m.value === value), controls);
        setPrefs(p => ({ ...p, model: value, effort: next.levels.includes(p.effort ?? '') ? p.effort : next.fallback }));
      }} />
      {(!context.legacy || codex && model && (controls || levels.length > 0)) && (
        <CodexControls key={context.id} model={model ?? { value: selected.model ?? '', label: selected.model || '引擎默认模型' }}
          native={controls} effort={prefs.effort} fixed={fixed} context={context} run={state.running ? runContext : undefined}
          reported={usage?.reportedWindow ?? (native ? usage?.total : undefined)}
          onChange={(effort, enabled) => { setPersistent(enabled); setPrefs(p => ({ ...p, effort })); }} />
      )}
      {!codex && efforts.length > 0 && (
        <Select className="compose-effort" aria-label="推理强度" size="small" variant={variant} style={{ width: mobile ? 104 : 94 }} popupMatchSelectWidth={mobile ? true : 130} prefix={<BulbOutlined />} value={prefs.effort} placeholder="推理" options={efforts.map((e) => ({ value: e.value, label: e.value }))} onChange={(value) => setPrefs((p) => ({ ...p, effort: value }))} />
      )}
    </>
  );
  const accessControl = (
    <>
      {!other && <Select aria-label="权限模式" size="small" variant={variant} style={{ width: 124 }} value={prefs.permissionMode} options={MODES} onChange={(value) => setPrefs((p) => ({ ...p, permissionMode: value }))} />}
      {codex && (
        <IconTip title="Codex 会话设置、目标与分叉">
          <Button className="codex-access" danger={nativeFull} size="small" icon={<ControlOutlined />} aria-label="Codex 会话设置、目标与分叉" onClick={() => setPanel('status')}>
            {native ? (nativeFull ? '原生 · 完全放行' : '原生 · VPS') : prefs.permissionMode === 'acceptEdits' ? '工作区' : '全权限'}
          </Button>
        </IconTip>
      )}
    </>
  );
  return (
    <>
      {codex && panel && (
        <CodexSession key={sessionId} native={native} canFull={canFull}
          onNativeFull={(value) => setNativeGrant(value && canFull && conn.keyId ? conn.keyId : undefined)} accessLabel={access} restricted={restricted} sessionId={sessionId} section={panel} busy={busy} online={online} prefs={prefs} usage={usage}
          hasDraft={!!draft.trim() || !!attachments.length || uploading > 0} onClose={() => setPanel(undefined)}
          onDraft={(text) => { setPanel(undefined); setDraft(text); }}
          onAccess={(permissionMode) => setPrefs((p) => ({ ...p, permissionMode }))} onFork={onFork} />
      )}
      <Modal title="后台命令监控" open={taskInfo} footer={null} onCancel={() => setTaskInfo(false)}>
        <p>当前会话 ID</p><Input readOnly value={sessionId} onFocus={e=>e.target.select()} />
        <p>Claude 原生后台任务自动跟踪。独立命令可在执行机通过仓库中的工具登记，运行日志保存在该机项目的 .smartrouter-tasks 目录。</p>
        <p>仅通知用 notify，成功后续聊用 success，结束后分析用 analyze。后两种模式可能产生额外模型用量。</p>
        <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>node tools/smartrouter-task.mjs {sessionId} notify -- 程序 参数</pre>
        <p>请按仓库说明配置执行环境。不要把连接票据写进对话、命令参数或项目文件。</p>
      </Modal>
      {artifact && <ArtifactDialog link={artifact} sessionId={sessionId} projectId={project?.projectId} conn={conn} onClose={() => setArtifact(undefined)} />}
      {question?.type === 'user' && <button className="current-question" onClick={() => {
        goingUp();
        scroller.current?.querySelector<HTMLElement>('[data-msg-index="' + state.items.indexOf(question) + '"]')?.scrollIntoView({block:'start'});
      }}>↑ {question.text || '本轮提问'}</button>}
      <div className="chat-body">
      <div
        className="chat-scroll"
        onClick={event => { const ref = clickedArtifact(event); if (ref) setArtifact(ref); }}
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          // 滚轮是平滑滚动，刚开始上翻的几帧仍离底部不到 80px：这时若算作"贴底"，
          // 内容一变高（输出中、或上方消息刚渲染出真实高度）就会被拉回底部，来回抖动翻不上去
          if (!near) stick.current = false;
          else if (Date.now() - upAt.current > 400) stick.current = true;
          if (!restoreReading.current) session.reading.stick = stick.current;
          if (near && !loading && document.hasFocus() && document.visibilityState === 'visible' &&
              session.owner.inbox.snapshot().some(x=>x.sessionId===sessionId && x.unread)) {
            session.owner.inbox.update(sessionId,session.projectId,{unread:false});
          }
        }}
        onWheel={(e) => {
          if (e.deltaY < 0) goingUp();
        }}
        onKeyDown={(e) => {
          if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) goingUp();
        }}
        onTouchStart={(e) => (touchY.current = e.touches[0]?.clientY ?? null)}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY;
          if (y == null || touchY.current == null) return;
          // 手指往下拖 = 内容往上翻
          if (y > touchY.current + 2) goingUp();
          touchY.current = y;
        }}
      >
        <div className="chat-column">
          {loading && <Spin style={{ display: 'block', margin: '40px auto' }} />}
          {!loading && state.items.length === 0 && !busy && (
            <div className="empty-hint">
              <div className="big">今天想做点什么？</div>
              <div>{project ? `在“${project.displayName}”里开始一段新对话。` : ''}</div>
            </div>
          )}
          {(() => {
            const from = first;
            const remaining = Math.max(0, older.total - rawLength);
            return (
              <>
                {(from > 0 || older.hasMore) && (
                  <div className="load-older">
                    <Button size="small" loading={loadingOlder} onClick={() => void loadOlder()}>
                      {focus ? '加载更早的对话' : from > 0 ? `加载更早的消息（还有 ${from} 条）` : `加载更早的消息${remaining ? `（服务器上还有约 ${remaining} 条记录）` : ''}`}
                    </Button>
                  </div>
                )}
                {focus
                  ? focusRows(state.items, from, state.running).map((row) =>
                      row.kind === 'item' ? row.item.type === 'process'
                          ? <LazyProcess key={row.item.id} session={session} item={row.item} index={row.index} />
                          : <Item key={row.item.id} item={showTaskReply(row.item,state.tasks)} index={row.index} /> : <ProcessGroup key={`g-${row.items[0]!.item.id}`} items={row.items} complete={row.complete} />,
                    )
                  : state.items.slice(from).map((item, i) => <Item key={item.id} item={showTaskReply(item,state.tasks)} index={from + i} />)}
              </>
            );
          })()}
          {streaming && (
            <div className="msg-assistant streaming-caret">
              <StreamingMarkdown text={streaming} />
            </div>
          )}
          {waiting && (
            <div className="typing" aria-label="正在思考">
              <i />
              <i />
              <i />
            </div>
          )}
          {queued && (
            <div className="queue-notice" role="status">
              <ClockCircleOutlined />
              <span className="qn-text">{queueText(state)}</span>
              <Button size="small" disabled={!online} onClick={() => cf.chat.abort(sessionId)}>取消排队</Button>
            </div>
          )}
          {!!state.tasks?.length && <details className="task-results">
            <summary>后台任务 · {state.tasks.length}　{taskLabel(state.tasks[0]!)}</summary>
            {state.tasks.map(task => <article key={task.source + task.id}>
              <strong>{task.description}</strong>
              <div>{task.source === 'host' ? '本机' : task.source === 'server' ? 'VPS' : 'CloudCLI'} · {taskLabel(task)}</div>
              <small>{formatTime(task.started)} {task.ended && ' · ' + Math.max(0,Math.round((task.ended-task.started)/1000))+' 秒'} {task.exitCode != null && ' · 退出码 '+task.exitCode}</small>
              {task.source !== 'cloud' && <div>日志 · .smartrouter-tasks/{task.id}.log</div>}
              {task.summary && <p>{task.summary}</p>}
              {task.source !== 'cloud' && (task.mode === 'success' || task.mode === 'analyze') &&
                (task.status === 'running' || task.follow === 'waiting') && <Button size="small" disabled={!online}
                  onClick={() => void cf.api.cancelTaskReply?.(sessionId,task.id,task.source,conn.keyId!,conn.origin).catch(e => message.error(cleanError(e)))}>
                  取消自动续聊
                </Button>}
            </article>)}
          </details>}
          {!loading && localChanges}
          {state.permissions.map((p) => (
            <PermissionCard key={p.requestId} permission={p} disabled={!online} />
          ))}
          {conn.status === 'reconnecting' && <Alert className="notice" type="warning" showIcon message={mobile ? '与服务器的连接中断，正在重连。正在运行的任务不受影响，连上后自动补上错过的内容。' : '与服务器的连接中断，正在重连。45 秒内连回来，任务照常继续并补上错过的内容；超过 45 秒仍未连上，服务器会停止这把 Key 的任务（手机还连着时不会停）。'} />}
        </div>
      </div>
      {mobile && navigation}
      </div>
      <div className="composer">
        <div className="composer-box">
          <div className="composer-extras">
            {codex && project && <FollowUps key={scope} store={followUps} scope={scope} conn={conn} sessionId={sessionId}
              options={prefs} ready={ready && !loading && !context.blocked} busy={busy} canInterject={state.running && !queued}
              draft={draft} hasFiles={!!attachments.length || !!uploading} clear={() => setDraft('')}
              onSent={(id, text, interject) => {
                remember(id, text);
                dispatch({ type: 'user', text, id, interject });
                stick.current = true;
              }} />}
            {native && <div className="native-codex-strip">
              <span>VPS 项目目录 · {access ? (busy ? '本轮' : '上轮') + access : outsideFilesDisabled ? '限制读取 · 仅文本' : nativeFull ? '下次发送 · 完全放行' : '工作区沙箱'}</span>
              {!busy && !draft && <div className="native-commands">{['/plan ', '/review', '/goal --budget 30000 '].map((cmd) =>
                <button type="button" key={cmd} onClick={() => setDraft(cmd)}>{cmd.trim().split(' ')[0]}</button>)}</div>}
              {conn.policy?.files && !!patch && <>
                <button type="button" onClick={() => setShowPatch(true)}>查看差异</button>
                <Modal title="Codex 最近一轮报告的差异" open={showPatch} onCancel={() => setShowPatch(false)}
                  footer={null} width="min(94vw, 1100px)" destroyOnHidden>
                  <pre style={{ whiteSpace: 'pre', maxHeight: '65vh', overflow: 'auto', fontSize: 13 }} dir="ltr">{patch}</pre>
                </Modal>
              </>}
              {steps.length > 0 && <details><summary>计划 {steps.filter((s) => s.status === 'completed').length}/{steps.length}</summary>
                {steps.map((s, i) => <div key={i}>{s.status === 'completed' ? '✓' : s.status === 'inProgress' ? '→' : '○'} {s.step}</div>)}</details>}
            </div>}
            {context.problem && <Alert type="warning" showIcon message={context.problem}
              action={context.retry && <Button size="small" onClick={context.retry}>重新获取</Button>} />}
            {context.cleared && <Alert type="info" showIcon closable message="已清除不符合当前上下文策略的本机偏好，请核对下轮设置。" />}
            {state.running && runContext && runContext.contextRevision !== conn.contextRevision &&
              <div className="codex-text-note">本轮仍使用策略版本 {runContext.contextRevision}，新设置从下轮生效。</div>}
            {!ready && (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 10, borderRadius: 12 }}
                message="这个项目还没有绑定本机文件夹，绑定后才能发送消息。"
                action={<Button size="small" type="primary" icon={<FolderOpenOutlined />} onClick={() => void chooseFolder()}>选择文件夹</Button>}
              />
            )}
            <BackgroundBar
              tasks={state.background}
              online={online}
              onStop={(taskId) => stopBackground(taskId)}
            />
            <ScheduleBanner sessionId={sessionId} list={schedule.list} reload={schedule.reload} />
          </div>
          <div
            className={`composer-card${dragging ? ' dragging' : ''}`}
            onDragOver={(e) => {
              if (!ready) return;
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              if (ready) void uploadFiles([...e.dataTransfer.files]);
            }}
          >
            {(attachments.length > 0 || uploading > 0) && (
              <div className="attach-row">
                {attachments.map((a, i) => (
                  <div className="attach-chip" key={a.path}>
                    {a.preview ? <img src={a.preview} alt="" /> : <FileOutlined />}
                    <span className="attach-name">{a.name}</span>
                    <CloseOutlined className="attach-x" onClick={() => setAttachments((list) => list.filter((_, n) => n !== i))} />
                  </div>
                ))}
                {uploading > 0 && <div className="attach-chip"><LoadingOutlined /> 上传中…</div>}
              </div>
            )}
            <Input.TextArea
              ref={composerInput}
              onPaste={(e) => {
                const files = [...e.clipboardData.files];
                if (files.length && ready) {
                  e.preventDefault();
                  void uploadFiles(files);
                }
              }}
              aria-label="消息"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              autoSize={{ minRows: 1, maxRows: 10 }}
              disabled={!ready}
              placeholder={!ready ? '请先选择本机文件夹' : !online ? '未连接服务器（断线期间发送的消息会在重连后自动送出）' : queued ? '排队中，轮到后自动开始；可以先写好下一条，开始后再发' : state.running ? '正在工作：输入补充信息，发送后会在下一步时看到（插话）' : busy ? '后台任务运行中：发送的内容会作为插话，等接着工作时送到，不会打断任务' : '发消息…'}
              onKeyDown={(e) => {
                // 手机软键盘：回车就是换行，用发送按钮发送
                if (e.nativeEvent.isComposing || mobile) return;
                if (matchesShortcut(e, shortcuts.send)) {
                  e.preventDefault();
                  void send();
                } else if (matchesShortcut(e, shortcuts.newline) && (e.ctrlKey || e.altKey)) {
                  // Shift+Enter 由输入框自己换行；Ctrl/Alt 组合需要手动插入换行
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const next = draft.slice(0, start) + '\n' + draft.slice(el.selectionEnd);
                  setDraft(next);
                  requestAnimationFrame(() => el.setSelectionRange(start + 1, start + 1));
                }
              }}
            />
            {codex && !native && !localCommand && /^\/(goal|plan|review|compact|fork|status|resume|mcp|skills|permissions)(?:\s|$)/.test(draft.trimStart()) && (
              <div className="codex-text-note">这条内容将作为文字发给 Codex。单独输入 /goal 可查目标，/fork 可分叉，/status 可看设置。</div>
            )}
            {mobile && <div className="composer-selects">{selects}{accessControl}</div>}
            <div className="composer-tools">
              {outsideFilesDisabled ? <IconTip title="已限制项目外读取，附件上传已关闭"><span className="text-only">限文本</span></IconTip> : <>
                <IconTip title={cf.api.pickImages ? '发送文件' : '添加图片或文件（也可以直接粘贴或拖进来）'}>
                  <Button aria-label="添加附件" size="small" type="text" icon={<PaperClipOutlined />} disabled={!ready} onClick={() => void pickFiles()} />
                </IconTip>
                {cf.api.pickImages && (
                  <IconTip title="从相册选图片">
                    <Button size="small" type="text" icon={<PictureOutlined />} disabled={!ready} onClick={() => void addPhotos(cf.api.pickImages)} />
                  </IconTip>
                )}
                {cf.api.capturePhoto && (
                  <IconTip title="拍照">
                    <Button size="small" type="text" icon={<CameraOutlined />} disabled={!ready} onClick={() => void addPhotos(cf.api.capturePhoto)} />
                  </IconTip>
                )}
              </>}
              {mobile && project && codex && <ProjectSkills key={sessionId} projectId={project.projectId} conn={conn}/>}
              {/* Antigravity 对话由网关直接驱动，暂不支持定时消息 */}
              {!agy && !native && (
                <SchedulePicker
                  sessionId={sessionId}
                  draft={draft}
                  options={prefs}
                  disabled={!ready || context.blocked || !online || !!localCommand}
                  onScheduled={() => {
                    session.sent(draft);
                    schedule.reload();
                  }}
                />
              )}
              {mobile ? <span style={{ flex: 1 }} /> : <div className="compose-models">{selects}</div>}
              {usage?.total ? <UsageRing used={usage.used ?? 0} limit={usage.total} onCompact={(codex && !native) || busy || !ready || context.blocked || !online ? undefined : compact} note={codex && !native ? 'Codex 会在上下文快满时自动压缩' : agy ? '按本轮自动压缩阈值显示，模型上报窗口见上下文设置' :
                context.engine === 'claude' && context.effective?.compactSupported ? '用量按历史估算，自动压缩窗口见上下文设置' : undefined} /> : null}
              {queued ? (
                <IconTip title="取消排队，消息放回输入框">
                  <Button className="send-btn" aria-label="取消排队" danger type="primary" icon={<PauseOutlined />} onClick={() => cf.chat.abort(sessionId)} disabled={!online} />
                </IconTip>
               ) : localCommand ? (
                <Button size="small" type="primary" onClick={openCommand}>{localCommand === 'goal' ? '查目标' : localCommand === 'fork' ? '分叉…' : '状态'}</Button>
              ) : busy ? (
                <>
                  <IconTip title="插话：把补充信息交给正在进行的工作，不打断它">
                    <Button className="send-btn" aria-label="插话" icon={<ArrowUpOutlined />} onClick={() => void interject()} disabled={!draft.trim() || !ready} />
                  </IconTip>
                  <IconTip title="立即发送：先停下当前任务（包括后台任务），再发这条消息">
                    <Button className="send-btn" aria-label="立即发送" icon={<ThunderboltOutlined />} onClick={() => void sendNow()} disabled={(!draft.trim() && !attachments.length) || !ready || (context.blocked && !pureGoal) || uploading > 0 || !online} />
                  </IconTip>
                </>
              ) : (
                <Button className="send-btn" aria-label="发送" title={`${shortcuts.send} 发送 · ${shortcuts.newline} 换行`} type="primary" icon={<ArrowUpOutlined />} onClick={() => void send()} disabled={(!draft.trim() && !attachments.length) || uploading > 0 || !conn.keyId || !ready || (context.blocked && !localCommand && !pureGoal)} />
              )}
              {busy && !queued && (
                <IconTip title="停止">
                  <Button className="send-btn" aria-label="停止" danger type="primary" icon={<PauseOutlined />} onClick={() => {
                    // 只剩后台任务时没有"正在运行的一轮"可停：逐个停止后台任务
                    if (state.running || state.queuePosition != null) cf.chat.abort(sessionId);
                    else stopBackground();
                  }} disabled={!online} />
                </IconTip>
              )}
            </div>
          </div>
          {!mobile && (
            <div className="composer-meta">
              {accessControl}
              {folder && <IconTip title={'更换本机文件夹 · ' + folder} placement="top">
                <button className="composer-folder" aria-label="更换本机文件夹" onClick={() => void chooseFolder()}>
                  <FolderOpenOutlined /> <span className="path">{folder}</span>
                </button>
              </IconTip>}
              {navigation}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

const tokens = (n?: number) => (n === undefined ? '' : n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));

function compactText(c: Extract<ChatItem, { type: 'compact' }>): string {
  if (c.phase === 'running') return '正在压缩上下文…';
  if (c.phase === 'failed') return `上下文压缩失败${c.error ? `：${c.error}` : ''}`;
  const parts = [c.trigger === 'auto' ? '已自动压缩上下文' : '已压缩上下文'];
  if (c.preTokens) parts.push(c.postTokens ? `${tokens(c.preTokens)} → ${tokens(c.postTokens)} tokens` : `${tokens(c.preTokens)} tokens`);
  if (c.durationMs) parts.push(`${Math.round(c.durationMs / 1000)} 秒`);
  return parts.join(' · ');
}

const FOCUS_KEY = 'claudefans.focusMode';
/** 专注模式：所有对话共用，记在本机 */
function useFocusMode(): [boolean, () => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(FOCUS_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggle = () =>
    setOn((v) => {
      try {
        localStorage.setItem(FOCUS_KEY, v ? '0' : '1');
      } catch {
        /* 本机存储不可用：只在这次生效 */
      }
      return !v;
    });
  return [on, toggle];
}

/** 执行正文仅在用户展开时请求。关闭 details 后保留已取的页，离开会话即释放。 */
function taskLabel(task: import('@shared/chat').TaskRecord) {
  const status = {running:'运行中',completed:'已完成',stopped:'已停止',failed:'执行失败',unknown:'状态未知'}[task.status];
  const follow = {none:'',waiting:'等待续聊',provider:'等待 Claude 回复',sending:'正在续聊',answered:'已回复',unknown:'续聊未确认',cancelled:'已取消续聊'}[task.follow];
  return [status,follow].filter(Boolean).join(' · ');
}

function LazyProcess({session,item,index}: { session:ChatSession; item:Extract<ChatItem,{type:'process'}>; index:number }) {
  const [open,setOpen] = useState(false);
  const [items,setItems] = useState<ChatItem[]>([]);
  const [more,setMore] = useState(true);
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const cursor = useRef(0);
  const pending = useRef(false);
  const load = async () => {
    if (pending.current || session.disposed || !more) return;
    pending.current = true;
    setLoading(true);
    setError('');
    try {
      const page = await session.owner.cf.api.history(session.id,{process:item.processId,offset:cursor.current,limit:50});
      if (session.disposed) return;
      if (page.processId !== item.processId) throw Error('请刷新会话后再试');
      cursor.current++;
      setItems(prev => prev.concat(fromHistory(page.messages)));
      setMore(page.hasMore);
    } catch(e) { setError(cleanError(e)); }
    finally { pending.current = false; setLoading(false); }
  };
  return <details className="msg tool tool-group" onToggle={e => {
    setOpen(e.currentTarget.open);
    if (e.currentTarget.open && !cursor.current) void load();
  }}>
    <summary><span className={'badge-dot ' + (item.hasErrors ? 'err' : 'ok')} /><ToolOutlined />
      <span className="tool-name">执行过程 · {item.count} 条{item.hasErrors ? ' · 含错误' : ''}</span>
    </summary>
    {open && <div className="tool-group-body">
      {items.map((x,i) => <Item key={x.id+'-'+i} item={x} index={index} />)}
      {error && <Alert message={error} type="warning" action={<Button onClick={() => void session.reload()}>刷新会话</Button>} />}
      {more && <Button size="small" loading={loading} onClick={() => void load()}>{error ? '重试' : '加载更多执行过程'}</Button>}
    </div>}
  </details>;
}

function ProcessGroup({ items, complete }: { items: Array<{ item: ChatItem; index: number }>; complete: boolean }) {
  const [open,setOpen] = useState(false);
  const [limit,setLimit] = useState(50);
  const last = items.at(-1)?.item;
  const error = items.some(x => x.item.type === 'tool' && x.item.result?.isError);
  return <details className="msg tool tool-group" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>
      <span className={'badge-dot ' + (error ? 'err' : complete ? 'ok' : 'run')} /><ToolOutlined />
      <span className="tool-name">{complete ? '执行过程' : '正在执行'} · {items.length} 条{error ? ' · 含错误' : ''}</span>
      {last?.type === 'tool' && <span className="tool-desc">{last.name} {toolSummary(last.name, last.input)}</span>}
    </summary>
    {open && <div className="tool-group-body">
      {items.slice(0,limit).map(x => <Item key={x.item.id} item={x.item} index={x.index} />)}
      {items.length > limit && <Button size="small" onClick={() => setLimit(v => v+50)}>加载更多执行过程</Button>}
    </div>}
  </details>;
}

/** 右侧按钮：专注模式、上一条消息、下一条消息、跳到最下方（后三个照搬 smarttree）。 */
function MessageNavigation({ scroller, onBottom, focus, onFocus, showTasks }: { showTasks?:()=>void; scroller: React.RefObject<HTMLDivElement | null>; onBottom(): void; focus: boolean; onFocus(): void }) {
  const jump = (dir: -1 | 1) => {
    const container = scroller.current;
    if (!container) return;
    const msgs = [...container.querySelectorAll<HTMLElement>('[data-msg-index]')];
    const top = container.scrollTop;
    const target = dir < 0 ? msgs.reverse().find((el) => el.offsetTop < top - 2) : msgs.find((el) => el.offsetTop > top + 2);
    if (target) container.scrollTo({ top: target.offsetTop, behavior: 'instant' });
  };
  return (
    <div className="message-navigation">
      {showTasks && <button type="button" aria-label="后台命令监控" title="后台命令监控" onClick={showTasks}><ClockCircleOutlined /></button>}
      <button
        type="button"
        className={focus ? 'on' : undefined}
        title={focus ? '关闭专注模式，恢复完整时间线' : '专注模式，保留提问和最终回答'}
        aria-label="专注模式"
        aria-pressed={focus}
        onClick={onFocus}
      >
        <EyeInvisibleOutlined style={{ fontSize: 15 }} />
      </button>
      <button type="button" title="上一条消息" aria-label="上一条消息" onClick={() => jump(-1)}>↑</button>
      <button type="button" title="下一条消息" aria-label="下一条消息" onClick={() => jump(1)}>↓</button>
      <button
        type="button"
        title="跳到最下方"
        aria-label="跳到最下方"
        onClick={() => {
          onBottom();
          requestAnimationFrame(() => {
            const container = scroller.current;
            if (container) container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
          });
        }}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M8 2v8M4 7l4 4 4-4M3 14h10" /></svg>
      </button>
    </div>
  );
}

function MessageTime({ at }: { at?: number }) {
  return at === undefined ? null : <time className="message-time" dateTime={new Date(at).toISOString()}>{formatTime(at)}</time>;
}

const Item = memo(function Item({ item, index }: { item: ChatItem; index: number }) {
  switch (item.type) {
    case 'user':
      return (
        <CopyMenu className="msg msg-user" index={index} markdown={item.text}>
          <div className={`bubble${item.pending ? ' pending' : ''}${item.interject ? ' interject' : ''}`}>
            {item.interject && <div className="interject-tag">{item.pending ? '插话 · 等待下一步时送达' : '插话'}</div>}
            {item.attachments && item.attachments.length > 0 && (
              <div className="bubble-attachments">
                {item.attachments.map((a, i) => (
                  <AttachmentThumb key={`${i}:${a.path ?? ''}`} attachment={a} />
                ))}
              </div>
            )}
            <MessageContent copyable content={item.text} />
            <MessageTime at={item.at} />
          </div>
        </CopyMenu>
      );
    case 'assistant':
      return (
        <CopyMenu className="msg" index={index} markdown={item.text} actions={mobile ? undefined : (copyFull) => (
          <div className="reply-actions">
            <button aria-label="复制整条回复" title="复制整条回复" onClick={copyFull}><CopyOutlined /></button>
            <button aria-label="引用到草稿" title="引用到草稿" onClick={() => {
              const text = item.text.replace(/\r\n?/g, '\n').replace(/^/gm, '> ') + '\n\n';
              window.dispatchEvent(new CustomEvent('codex:compose', { detail: { text } }));
            }}><CommentOutlined /></button>
            <MessageTime at={item.at} />
          </div>
        )}>
          <MessageContent copyable className="msg-assistant" content={item.text} />
          {mobile && <MessageTime at={item.at} />}
        </CopyMenu>
      );
    case 'thinking':
      return (
        <details className="msg thinking">
          <summary><BulbOutlined /> 思考过程</summary>
          <div className="thinking-body">{item.text}</div>
        </details>
      );
    case 'tool':
      if (item.name === 'AskUserQuestion') return <QuestionRecord input={item.input} result={item.result} />;
      if (item.name === 'TodoWrite') return <Checklist input={item.input} />;
      if (item.name === 'ExitPlanMode') return <PlanRecord input={item.input} result={item.result} />;
      return (
        <details className="msg tool">
          <summary>
            <span className={`badge-dot ${item.result ? (item.result.isError ? 'err' : 'ok') : 'run'}`} />
            <ToolOutlined />
            <span className="tool-name">{item.name}</span>
            <span className="tool-desc">{toolSummary(item.name, item.input)}</span>
          </summary>
          <pre>{shortJson(item.input)}</pre>
          {item.result && <pre className={item.result.isError ? 'error' : undefined}>{shortJson(item.result.content)}</pre>}
        </details>
      );
    case 'notice':
      return <Alert className="msg notice" type={item.level === 'error' ? 'error' : 'info'} showIcon message={item.text} />;
    case 'compact':
      return (
        <div className={`msg compact-line ${item.phase}`}>
          <span>
            {item.phase === 'running' ? <LoadingOutlined /> : <CompressOutlined />} {compactText(item)}
          </span>
        </div>
      );
    case 'summary':
      return (
        <details className="msg thinking compact-summary">
          <summary><CompressOutlined /> 压缩后的上下文摘要</summary>
          <div className="thinking-body"><MessageContent content={item.text} /></div>
        </details>
      );
  }
});

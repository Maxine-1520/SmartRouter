import { App } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ModelOption } from '@shared/types';
import { Composer } from '../conversation/Composer';
import { Timeline } from '../conversation/Timeline';
import {
  blankPrompt, chatKey, consumeSeed, effortOptions, loadPreferences, persistentCommand, planCommand, readPlan, readDraft, rememberDraft, resolvePreferences, resolveProject, savePreferences, turnSpeed, withoutSpeed,
  type ChatProps, type Delivery, type EditedPrompt, type Preferences,
} from '../conversation/thread';
import { followUps, useSession } from '../conversation/useSession';
import { cleanError } from '../util';
import { markChat } from '../conversation/shortcuts';
import { mergeDraft } from '../conversation/pending';
import { validateObjective } from '@shared/goal';
import { useThreadGoal } from '../goals/useThreadGoal';
import { useModelContext } from '../context/ContextPolicy';
import '../conversation/chat.css';

const client = window.claudefans;

type FirstMessage = { scope: string; prompt: EditedPrompt; prefs: Preferences };

/** A fresh draft does not create a server conversation until its first message is submitted. */
export function ChatView(props: ChatProps) {
  const handoff = useRef<FirstMessage | null>(null);
  const [fallback, setFallback] = useState<{ keyId: string | null; projectId: string; sessionId: string }>();
  const sessionId = props.sessionId || (
    fallback?.keyId === props.conn.keyId && fallback?.projectId === props.project?.projectId ? fallback?.sessionId : undefined
  );
  const scope = chatKey(props.conn.keyId, sessionId, props.side, props.draftId, props.conn.gatewayOrigin);
  return (
    <Thread key={JSON.stringify([scope, props.project?.projectId, props.project?.localFolder])} {...props} sessionId={sessionId}
      created={(id, projectId, prompt, prefs) => {
        handoff.current = { scope: chatKey(props.conn.keyId, id, false, undefined, props.conn.gatewayOrigin), prompt, prefs };
        if (props.onCreated) props.onCreated(id, projectId);
        else if (props.project) {
          setFallback({ keyId: props.conn.keyId, projectId: props.project.projectId, sessionId: id });
          props.onChanged();
        }
      }}
      claimFirst={() => {
        if (handoff.current?.scope !== scope) return null;
        const first = handoff.current;
        handoff.current = null;
        return first;
      }}
      claimSeed={() => consumeSeed(scope, props.seed)}
    />
  );
}

interface ThreadProps extends ChatProps {
  created(id: string, projectId: string, prompt: EditedPrompt, prefs: Preferences): void;
  claimFirst(): FirstMessage | null;
  claimSeed(): string | undefined;
}

function Thread(props: ThreadProps) {
  const { message, modal } = App.useApp();
  const { sessionId, project, conn, onChanged } = props;
  const scope = chatKey(conn.keyId, sessionId, props.side, props.draftId, conn.gatewayOrigin);
  const [prompt, setPrompt] = useState<EditedPrompt>(() => readDraft(scope));
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const [sending, setSending] = useState(false);
  const [prefs, setPrefs] = useState(loadPreferences);
  const context = useModelContext(prefs.model);
  useLayoutEffect(() => {
    if (!props.capabilities?.nativeSteer) setPrefs((old) => old.serviceTier ? withoutSpeed(old) : old);
  }, [props.capabilities?.nativeSteer]);
  useLayoutEffect(() => {
    if (project?.localFolder && props.chooseLocalAccess && client.platform !== 'mobile') {
      const next = props.projectAccess || 'acceptEdits';
      setPrefs(old => old.permissionMode === next ? old : { ...old, permissionMode:next });
    }
  }, [project?.localFolder,props.projectAccess,props.chooseLocalAccess]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelError, setModelError] = useState('');
  const [loadingModels, setLoadingModels] = useState(false);
  const [searchSignal, setSearchSignal] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const sendLock = useRef(false);
  const projectRef = useRef(project);
  const prefsRef = useRef(prefs);
  const online = conn.status === 'connected';
  const mobile = client.platform === 'mobile';
  const revision = useRef(0);
  projectRef.current = project;
  prefsRef.current = prefs;

  const focus = useCallback(() => {
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);
  const recover = useCallback((failed: EditedPrompt) => {
    setPrompt((current) => mergeDraft(failed, current));
    focus();
  }, [focus]);
  const session = useSession(props, recover);
  const sessionMounted = session.mounted;
  const goalControl = useThreadGoal(props,session);
  useEffect(() => {
    goalControl.setPending(session.goalSent?.text || '');
  }, [session.goalSent, goalControl.setPending]);
  const unbound = !mobile && project && !project.localFolder && !project.serverOnly;
  const hostUnavailable = !mobile && !!project?.localFolder && !!conn.host && conn.host.state !== 'ready' && online;
  const unavailable = props.providerReady === false && online;
  const needsSetup = unavailable || !conn.keyId || !project || unbound || hostUnavailable || (!online && !sessionId);

  useLayoutEffect(() => { rememberDraft(scope, prompt); }, [scope, prompt]);

  const loadModels = useCallback(async () => {
    if (!online) return;
    const generation = ++revision.current;
    setLoadingModels(true);
    setModelError('');
    try {
      const raw = await client.api.models('codex');
      if (!sessionMounted.current || generation !== revision.current) return;
      const valid = raw.filter((item) => typeof item?.value === 'string' && item.value);
      if (!valid.length) setModelError('服务器暂未提供可选模型，将使用 Codex 默认模型。');
      setModels(valid);
      setPrefs((current) => resolvePreferences(current, valid));
    } catch (error) {
      if (generation === revision.current) setModelError(cleanError(error));
    } finally {
      if (generation === revision.current) setLoadingModels(false);
    }
  }, [online, sessionMounted]);
  useEffect(() => {
    void loadModels();
    return () => { revision.current++; };
  }, [loadModels]);
  useEffect(() => { savePreferences(prefs); }, [prefs]);

  // Reviews, skill selection and keyboard actions can add context, never auto-submit it.
  const append = useCallback((text: string) => {
    if (!text) return;
    setPrompt((current) => ({ ...current, text: [current.text.trimEnd(), text].filter(Boolean).join('\n\n') }));
    focus();
  }, [focus]);
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string; side?: boolean; implementPlan?: boolean }>).detail;
      if (Boolean(detail?.side) !== Boolean(props.side) || typeof detail?.text !== 'string') return;
      if (!detail.implementPlan) return append(detail.text);
      const text = detail.text;
      const previous = promptRef.current;
      const apply = () => {
        if (!sessionMounted.current) return;
        setPrompt({ ...blankPrompt(), text, nextTurnOnly:true });
        focus();
      };
      if (previous.text || previous.files.length || previous.anchorId || previous.plan) {
        modal.confirm({ title:'将执行请求填入输入框？', content:'这会替换当前草稿和附件。确认内容后再发送，当前任务不会被中断。',
          okText:'替换草稿', cancelText:'取消', centered:true, onOk:apply });
      } else apply();
    };
    window.addEventListener('codex:compose', listener);
    return () => window.removeEventListener('codex:compose', listener);
  }, [append, props.side, focus, modal, sessionMounted]);
  useEffect(() => {
    const text = props.claimSeed();
    if (text) append(text);
  }, [props.seed?.id, append]);

  // Watch the real id before sending. The single-use handoff avoids losing a rapid response
  // between page switches and protects against duplicate sends in React StrictMode.
  useEffect(() => {
    const first = props.claimFirst();
    if (!first) return;
    const firstPrefs = props.capabilities?.nativeSteer ? first.prefs : withoutSpeed(first.prefs);
    setPrefs(firstPrefs);
    sendLock.current = true;
    setSending(true);
    void session.post(first.prompt, firstPrefs, 'send')
      .catch((error) => {
        if (sessionMounted.current) {
          goalControl.setPending('');
          recover(first.prompt);
          message.error(cleanError(error));
        } else rememberDraft(scope, mergeDraft(first.prompt, readDraft(scope)));
      })
      .finally(() => {
        sendLock.current = false;
        if (sessionMounted.current) setSending(false);
      });
  }, [scope]);

  const setupLabel = !conn.keyId ? '连接服务器' : !online ? '重新连接' : unavailable ? 'Codex 当前不可用，检查连接' : !project ? '选择项目' :
    unbound ? '选择本机文件夹' : hostUnavailable ? (conn.host?.state === 'needs-install' ? '启用本机连接' : '检查本机连接') : undefined;

  const setup = async () => {
    try {
      if (!conn.keyId || unavailable) return props.onConnect?.();
      if (!online) return await client.conn.connect();
      if (!project) return props.onSelectProject?.();
      if (unbound) {
        const folder = await client.api.pickFolder(conn.keyId);
        if (folder && sessionMounted.current) {
          await client.api.setFolder(project.projectId, folder);
          onChanged();
        }
      } else if (hostUnavailable) {
        if (conn.host?.state === 'needs-install') return props.onConnect?.();
        if (props.onConnect) return props.onConnect();
        message.warning(conn.host?.message ?? '请等待本机连接就绪');
      }
    } catch (error) {
      message.error(cleanError(error));
    }
  };

  const permissionFor = async (initial: Preferences, mode: Delivery):Promise<Preferences|undefined> => {
    if (mode === 'steer') return withoutSpeed(initial);
    let chosen = initial;
    if (project?.localFolder && props.chooseLocalAccess && !mobile) {
      const permissionMode = await props.chooseLocalAccess(project);
      if (!permissionMode || !sessionMounted.current || projectRef.current?.projectId !== project.projectId ||
          projectRef.current.localFolder !== project.localFolder) return;
      chosen = { ...chosen, permissionMode };
      setPrefs(chosen);
    }
    return context.apply(turnSpeed(chosen, models, props.capabilities?.nativeSteer));
  };

  const resumeGoal = async () => {
    const {goal} = goalControl;
    if (!goal || !sessionId || sendLock.current || session.busy || session.queue.items.length || goalControl.mutating) return;
    if (needsSetup || !online) return setup();
    sendLock.current = true;
    setSending(true);
    try {
      const chosen = await permissionFor(prefsRef.current,'send');
      if (!chosen || !sessionMounted.current) return;
      const next = goal.status === 'active' ? await goalControl.refresh(true) : await goalControl.change({status:'active'});
      if (!sessionMounted.current) return;
      if (next?.status !== 'active' || next.objective !== goal.objective) throw new Error('目标已变化，确认当前状态后再继续');
      await session.post({text:'请继续完成当前目标。', plan:false, files:[], nextTurnOnly:true},chosen,'send');
    } catch (error) {
      if (sessionMounted.current) message.error(cleanError(error));
    } finally {
      sendLock.current = false;
      if (sessionMounted.current) setSending(false);
    }
  };

  const submit = async (mode: Delivery) => {
    if (sendLock.current || goalControl.mutating) return;
    if (needsSetup || !project || !conn.keyId) return setup();
    if (!prompt.text.trim() && !prompt.files.length) return;
    const plannedText = planCommand(prompt.text);
    if (plannedText === '') {
      setPrompt((old) => ({ ...old, plan:!old.plan, text:'', nativePlan:undefined }));
      focus();
      return;
    }
    const plan = prompt.plan || plannedText !== undefined;
    const goal = persistentCommand(plannedText ?? prompt.text);
    if (goal !== undefined && plan) {
      message.info('请先关闭计划模式，再单独发送目标或持续模式命令');
      return;
    }
    if (plan && mode === 'steer') mode = 'queue';
    let createGoal = false;
    if (goal !== undefined) {
      const current = prefsRef.current;
      const model = models.find((item) => item.value === current.model);
      const capable = effortOptions(model, current.effort, props.persistentMode).canPersist;
      createGoal = !capable && /^\s*\/goal(\s|$)/i.test(prompt.text) && goalControl.enabled;
      if (createGoal) {
        const issue = validateObjective(goal);
        if (issue) { message.info(issue); return; }
        if (!online) { message.info('请连接服务器后设置目标'); return; }
        if (prompt.anchorId || prompt.plan || mode === 'interrupt') { message.info('请在普通消息中设置目标'); return; }
        if ((goalControl.goal && goalControl.goal.status !== 'complete') || goalControl.pending ||
            session.queue.items.some((item) => item.prompt.createGoal)) {
          goalControl.setExpanded(true);
          message.info('这段对话已有目标，请在目标栏编辑或清除后再设置');
          return;
        }
      } else {
        if (!capable) {
          message.warning(loadingModels ? '正在获取模型信息，请稍后重试' : !props.persistentMode ?
            '请在设置中开启持续模式，或更新 VPS 以使用目标模式' : '当前模型不支持持续模式，请切换模型或更新 VPS');
          return;
        }
        setPrefs((old) => ({ ...old, effort: 'persistent' }));
        if (!goal.trim()) {
          setPrompt((old) => ({ ...old, text: '' }));
          focus();
          return;
        }
      }
      // Interjections cannot include a new objective or change the current effort.
      if (mode === 'steer') mode = 'queue';
    }
    if (prompt.anchorId && (session.busy || session.queue.items.length)) {
      message.warning('请先等待当前任务和队列结束，再编辑历史消息');
      return;
    }
    sendLock.current = true;
    setSending(true);
    try {
      const chosen = await permissionFor(goal === undefined || createGoal
        ? prefsRef.current : { ...prefsRef.current, effort:'persistent' },mode);
      if (!chosen || !sessionMounted.current) return;
      const outgoing: EditedPrompt = { files:prompt.files, plan, anchorId:prompt.anchorId, text:(goal ?? plannedText ?? prompt.text).trim(),
        ...(plan && props.capabilities?.nativeSteer && {nativePlan:true}),
        ...((goal !== undefined || prompt.nextTurnOnly) && {nextTurnOnly:true}), ...(createGoal && {createGoal:true}) };
      if (!sessionId) {
        const target = await resolveProject(props);
        if (!sessionMounted.current || projectRef.current?.projectId !== project.projectId) return;
        const { sessionId: id } = await client.api.createSession(target.projectId, 'codex', outgoing.text.slice(0, 45));
        if (!sessionMounted.current || projectRef.current?.projectId !== project.projectId) return;
        if (!id) throw new Error('服务器未返回有效的对话编号');
        rememberDraft(scope, blankPrompt());
        setPrompt(blankPrompt());
        props.created(id, target.projectId, outgoing, chosen);
        return;
      }
      if (outgoing.anchorId) {
        const confirmed = await modal.confirm({
          title: '从这条消息重新开始？',
          content: '这条消息及后面的对话将被替换。本机文件不会自动回退。如需保留原来的对话，请先创建分支。',
          okText: '编辑并重发', cancelText: '取消', centered: true,
        });
        if (!confirmed || !sessionMounted.current) return;
      }
      if (mode === 'interrupt') {
        const confirmed = await modal.confirm({
          title: '停止当前任务并发送？',
          content: '当前任务及其后台工作都会停止。要等本轮完成后再发送，请取消并选择“排队”。',
          okText: '停止并发送', cancelText: '取消', centered: true,
        });
        if (!confirmed || !sessionMounted.current) return;
      }
      if (mode === 'queue') {
        followUps.add(conn.keyId, sessionId, project.projectId, project.localFolder ?? null, outgoing, chosen, session.state.queuePosition !== null, conn.gatewayOrigin);
      } else {
        if (mode === 'interrupt' && !online) return;
        await session.post(outgoing, chosen, mode);
      }
      if (!sessionMounted.current) {
        if (readDraft(scope) === prompt) rememberDraft(scope, blankPrompt());
        return;
      }
      setPrompt(blankPrompt());
      focus();
    } catch (error) {
      message.error(cleanError(error));
    } finally {
      sendLock.current = false;
      if (sessionMounted.current) setSending(false);
    }
  };

  const edit = (text: string, anchorId?: string, planMode?: boolean) => {
    const apply = () => {
      setPrompt({ ...readPlan(text, planMode), files: [], anchorId });
      focus();
    };
    if (!prompt.text && !prompt.files.length) return apply();
    modal.confirm({ title: '替换当前草稿？', content: '输入框里已有内容。替换后，原来的草稿和附件会被移除。', okText: '替换', cancelText: '取消', onOk: apply });
  };

  const home = !sessionId || (!session.state.items.length && !session.busy && !session.loading && !session.loadError && !session.state.streaming);
  const composer = (
    <Composer
      goalControl={goalControl} resumeGoal={() => void resumeGoal()} view={props} session={session} input={input} prompt={prompt} setPrompt={setPrompt} focus={focus}
      models={models} prefs={prefs} setPrefs={setPrefs} loadModels={loadModels} modelError={modelError} loadingModels={loadingModels}
      setupLabel={needsSetup ? setupLabel : undefined} setup={setup} sending={sending || goalControl.mutating} send={submit}
      home={home} recover={recover} find={() => setSearchSignal((n) => n + 1)}
    />
  );

  return (
    <div data-cx-side={Boolean(props.side)}
      onFocusCapture={(event) => markChat(event.currentTarget)}
      onPointerDownCapture={(event) => markChat(event.currentTarget)}
      data-cx-folder={project?.localFolder ?? undefined} className={`cx-chat${home ? ' cx-chat-home' : ''}${mobile ? ' cx-mobile' : ''}`}>
      {home ? (
        <div className="cx-start">
          <div className="cx-start-body">
            <div className="cx-heading">
              <h1>{props.side ? '侧边对话' : '我们从哪里开始？'}</h1>
              {props.projectPicker ?? (project ? <span>{project.displayName}</span> : null)}
            </div>
            {composer}
          </div>
        </div>
      ) : (
        <>
          <Timeline view={props} session={session} edit={edit} searchSignal={searchSignal} />
          {composer}
        </>
      )}
    </div>
  );
}

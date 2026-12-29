import { BranchesOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App, Button, Modal, Radio, Tag } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { CodexGoalResult, CodexGoalStatus, GoalAction, SendOptions } from '@shared/types';
import { nativeFullWarning, codexAccess, compatibleAction, compatibleConfirm, continuation, goalDrafts, type CodexAccess, type CodexPanel } from '@shared/codex';
import { cleanError } from '../util';

const statusLabel: Record<CodexGoalStatus, string> = {
  active: '进行中', paused: '已暂停', blocked: '受阻', usageLimited: '用量受限', budgetLimited: '预算已用完', complete: '已完成',
};

function GoalDetail({ result, native }: { result: CodexGoalResult; native: boolean }) {
  if (!result.ready) return <p>对话还没有生成 Codex 线程。请在第一轮消息保存后再查。</p>;
  const goal = result.goal;
  if (!goal) return <p>当前对话未设置目标。{native ? '点下方按钮填写目标和预算。' : '可以发送“请创建 Goal，完成……”来指定目标。'}</p>;
  const { timeUsedSeconds: seconds, tokensUsed, tokenBudget } = goal;
  return (
    <div className="codex-goal">
      <Tag color={goal.status === 'complete' ? 'green' : 'default'}>{statusLabel[goal.status]}</Tag>
      <span>{tokensUsed.toLocaleString()}{tokenBudget === null ? '' : ` / ${tokenBudget.toLocaleString()}`} tokens · {Math.floor(seconds / 60)} 分 {seconds % 60} 秒</span>
      <div>{goal.objective}</div>
    </div>
  );
}

interface Props {
  sessionId: string;
  section: CodexPanel;
  busy: boolean;
  online: boolean;
  restricted: boolean;
  native: boolean;
  canFull: boolean;
  onNativeFull(enabled: boolean): void;
  accessLabel: string;
  hasDraft: boolean;
  prefs: SendOptions;
  usage?: { used?: number; total?: number };
  onDraft(command: string): void;
  onAccess(value: CodexAccess): void;
  onFork(id: string): void;
  onClose(): void;
}

/** 只在面板展开时查目标。运行期间低频更新，状态变化后重新核对。 */
export function CodexSession({ sessionId, section, busy, online, native, canFull, onNativeFull, accessLabel, restricted, hasDraft, prefs, usage, onAccess, onFork, onClose, onDraft }: Props) {
  const { modal, message } = App.useApp();
  const [goal, setGoal] = useState<CodexGoalResult>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'goal' | 'fork' | 'change'>();
  const alive = useRef(false);
  const inFlight = useRef(false);
  const access = codexAccess(prefs.permissionMode);
  const run = async (action: 'goal' | 'fork') => {
    if (inFlight.current || !online || (action === 'fork' && (busy || hasDraft))) return;
    inFlight.current = true;
    setPending(action);
    setError('');
    try {
      const api = window.claudefans.api;
      if (action === 'goal') {
        const result = await api.codexGoal(sessionId);
        if (alive.current) setGoal(result);
      } else {
        const result = await api.forkCodex(sessionId);
        if (alive.current) onFork(result.sessionId);
      }
    } catch (e) {
      if (alive.current) setError(cleanError(e) + (action === 'fork' ? ' 如连接中断，请先检查对话列表。' : ''));
    } finally {
      inFlight.current = false;
      if (alive.current) setPending(undefined);
    }
  };
  const latest = useRef({ busy, online, hasDraft, run, canFull });
  latest.current = { busy, online, hasDraft, run, canFull };
  const chooseNative = async (enabled: boolean) => {
    if (enabled && (!canFull || !await modal.confirm({
      title: '为当前原生对话启用完全放行？', content: nativeFullWarning,
      okText: '启用完全放行', okButtonProps: { danger: true }, cancelText: '取消',
    }))) return;
    if (alive.current && (!enabled || latest.current.canFull)) onNativeFull(enabled);
  };
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!online || section === 'fork') return;
    let retry: ReturnType<typeof setTimeout>;
    const refresh = () => {
      clearTimeout(retry);
      if (inFlight.current) retry = setTimeout(refresh, 600);
      else void latest.current.run('goal');
    };
    retry = setTimeout(refresh, 180);
    const off = window.claudefans.chat.onFrame((f) => {
      if (f.sessionId !== sessionId || !['cf_goal_changed', 'cf_codex_goal', 'complete'].includes(String(f.kind))) return;
      clearTimeout(retry);
      retry = setTimeout(refresh, 700);
    });
    const timer = busy ? setInterval(() => {
      if (!document.hidden && !inFlight.current) void latest.current.run('goal');
    }, 12000) : undefined;
    return () => { clearInterval(timer); clearTimeout(retry); off(); };
  }, [sessionId, busy, online, section]);

  const change = async (action: GoalAction) => {
    if (!goal?.revision || !online || busy || hasDraft || inFlight.current || native) return;
    inFlight.current = true;
    setPending('change');
    setError('');
    try {
      if (!await modal.confirm({ title: '确认 Goal 操作', content: compatibleConfirm(action), okText: '确认', cancelText: '取消' })) return;
      if (!alive.current || !latest.current.online || latest.current.busy || latest.current.hasDraft) return;
      const result = await window.claudefans.api.changeGoal(sessionId, action, goal.revision);
      if (!alive.current) return;
      setGoal(result);
      if (action === 'resume' && result.goal?.status === 'active' && !latest.current.hasDraft) {
        onDraft(continuation);
        message.info('已激活目标。核对并发送草稿后开始下一轮。');
      }
    } catch (e) {
      if (alive.current) setError(cleanError(e));
    } finally {
      inFlight.current = false;
      if (alive.current) setPending(undefined);
    }
  };

  return (
    <Modal open centered title={native ? 'Codex 会话 · 原生 VPS' : 'Codex 会话 · CloudCLI'} width={480} footer={null} closable={!pending || pending === 'goal'} keyboard={!pending || pending === 'goal'}
      onCancel={() => { if (!pending || pending === 'goal') onClose(); }}>
      <div className="codex-session">
        <div className="codex-row">
          <strong>已选 {prefs.model || '默认模型'} · {prefs.effort || '默认推理强度'}</strong>
          <Tag>{!online ? '未连接' : busy ? '正在工作或排队' : '当前空闲'}</Tag>
        </div>
        {usage?.total && usage.used !== undefined ? <p>上下文约 {usage.used.toLocaleString()} / {usage.total.toLocaleString()} tokens</p> : null}
        {native ? <section>
          <div className="codex-row">
            <strong>原生 · 下次发送的权限</strong>
            <Radio.Group size="small" value={prefs.nativeFullAccess ? 'full' : 'workspace'} optionType="button"
              options={[{ value: 'workspace', label: '工作区写入' }, { value: 'full', label: '完全放行', disabled: !canFull }]}
              onChange={(e) => void chooseNative(e.target.value === 'full')} />
          </div>
          {accessLabel && <p>{busy ? '本轮' : '上轮'} · {accessLabel}</p>}
          {prefs.nativeFullAccess ? <Alert type="warning" showIcon message="普通任务和 Goal 使用 VPS 完全放行，计划和审阅仍只读。" /> :
            <p>{canFull ? '默认在 VPS 工作区内执行。只为本次打开的对话切换，已运行和排队的任务不变。' :
              restricted ? '此 Key 已强制使用工作区沙箱。' : '完全放行需要网关 0.42.0 及管理员在此 Key 的策略中授权。'}</p>}
          <p><code>/plan 任务</code> 规划一轮，<code>/review</code> 审阅未提交改动，<code>/compact</code> 压缩。</p>
          <p><code>/goal --budget 30000 目标</code> 会启动任务并可能自动续跑多轮。改写目标可能保留用量，开启独立目标前可先清除旧目标。运行中请先停止再操作。</p>
        </section> : <section>
          <div className="codex-row">
            <strong>下次发送的权限</strong>
            <Radio.Group disabled={restricted} size="small" value={access} optionType="button"
              options={[{ value: 'acceptEdits', label: '工作区写入' }, { value: 'bypassPermissions', label: '完全放行' }]}
              onChange={(e) => onAccess(codexAccess(e.target.value))} />
          </div>
          <p>{access === 'acceptEdits' ? '限制写入范围。联网和远程操作可能受限，越权操作不会弹窗申请。' : '不启用 Codex 文件沙箱，也不逐项询问。仅在信任的环境使用。'}</p>
          <p>{restricted ? '管理员已限制这把 Key 的写入权限。' : '本机按 Key 保存。已发出、排队或定时的消息不变。'}</p>
        </section>}
        <section>
          <div className="codex-row">
            <strong>目标 · Goal</strong>
            <Button size="small" icon={<ReloadOutlined />} loading={pending === 'goal'} disabled={!online || !!pending} onClick={() => void run('goal')}>
              {goal ? '刷新目标' : '查询目标'}
            </Button>
          </div>
          {goal && busy && !goal.goal ? <p>运行中，暂未读到已保存的 Goal。已开启自动刷新。</p> : goal ? <GoalDetail result={goal} native={native} /> : <p>按需读取 Codex 已保存的目标，不发送聊天消息。</p>}
          {goal && (native || goal.goal) && <>
            <div className="goal-drafts">
              {native && <span>填入草稿</span>}
              {goalDrafts(goal.goal?.status).map(({ label, command }) =>
                <Button key={label} size="small" disabled={!online || !!pending || busy || hasDraft || (!native && !goal.revision)}
                  onClick={() => native ? onDraft(command) : void change(compatibleAction(command)!)}>{label}</Button>)}
            </div>
            {!native && !goal.revision && <p>此网关只支持查询。请更新至 0.41.0 以操作兼容目标。</p>}
            {busy ? <p>请先停止当前任务或等它结束，再操作目标。</p> : hasDraft ? <p>请先处理草稿和附件。</p> : null}
          </>}
        </section>
        <section>
          <strong>分叉对话</strong>
          <p>复制已保存的对话记录，原对话保留。两条对话共用项目文件，在任一分支修改文件都会影响另一条。</p>
          <Button block type={section === 'fork' ? 'primary' : 'default'} icon={<BranchesOutlined />}
            disabled={!online || busy || hasDraft || !!pending} loading={pending === 'fork'} onClick={() => void run('fork')}>
            {busy ? '请等任务结束后再分叉' : hasDraft ? '请先处理草稿和附件' : '创建分支并打开'}
          </Button>
        </section>
        {error && <Alert type="warning" showIcon title={error} description="请核对会话和网关版本。兼容目标操作需要网关 0.41.0。" />}
      </div>
    </Modal>
  );
}

import { BranchesOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Modal, Radio, Tag } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { CodexGoalResult, CodexGoalStatus, SendOptions } from '@shared/types';
import { codexAccess, goalDrafts, type CodexAccess, type CodexPanel } from '@shared/codex';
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
  accessLabel: string;
  hasDraft: boolean;
  prefs: SendOptions;
  usage?: { used?: number; total?: number };
  onDraft(command: string): void;
  onAccess(value: CodexAccess): void;
  onFork(id: string): void;
  onClose(): void;
}

/** 由桌面、安卓及网页共用。只在用户查询时读取目标，不后台轮询。 */
export function CodexSession({ sessionId, section, busy, online, native, accessLabel, restricted, hasDraft, prefs, usage, onAccess, onFork, onClose, onDraft }: Props) {
  const [goal, setGoal] = useState<CodexGoalResult>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'goal' | 'fork'>();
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
        setGoal(undefined);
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
  useEffect(() => {
    alive.current = true;
    if (section === 'goal') void run('goal');
    return () => { alive.current = false; };
  }, []);

  return (
    <Modal open centered title="Codex 会话" width={480} footer={null} closable={pending !== 'fork'} keyboard={pending !== 'fork'}
      onCancel={() => { if (pending !== 'fork') onClose(); }}>
      <div className="codex-session">
        <div className="codex-row">
          <strong>已选 {prefs.model || '默认模型'} · {prefs.effort || '默认推理强度'}</strong>
          <Tag>{!online ? '未连接' : busy ? '正在工作或排队' : '当前空闲'}</Tag>
        </div>
        {usage?.total && usage.used !== undefined ? <p>上下文约 {usage.used.toLocaleString()} / {usage.total.toLocaleString()} tokens</p> : null}
        {native ? <section>
          <strong>原生 Codex · VPS 项目目录</strong>
          <p>{accessLabel ? (busy ? '本轮' : '上轮') + accessLabel + '。' : ''}普通任务请求工作区写入，计划和审阅请求只读。{restricted ? '管理员已禁止提权。' : '如需超出沙箱的操作，支持逐次命令审批。'}</p>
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
          {goal ? <GoalDetail result={goal} native={native} /> : <p>按需读取 Codex 已保存的目标，不发送聊天消息。</p>}
          {native && goal && !busy && !hasDraft && <div className="goal-drafts">
            <span>填入草稿</span>
            {goalDrafts(goal.goal?.status).map(({ label, command }) =>
              <Button key={label} size="small" disabled={!online || !!pending} onClick={() => onDraft(command)}>{label}</Button>)}
          </div>}
        </section>
        <section>
          <strong>分叉对话</strong>
          <p>复制已保存的对话记录，原对话保留。两条对话共用项目文件，在任一分支修改文件都会影响另一条。</p>
          <Button block type={section === 'fork' ? 'primary' : 'default'} icon={<BranchesOutlined />}
            disabled={!online || busy || hasDraft || !!pending} loading={pending === 'fork'} onClick={() => void run('fork')}>
            {busy ? '请等任务结束后再分叉' : hasDraft ? '请先处理草稿和附件' : '创建分支并打开'}
          </Button>
        </section>
        {error && <Alert type="warning" showIcon title={error} description="目标与分叉需要本分支网关 0.40.0 及配套的 CloudCLI 和 Codex。" />}
      </div>
    </Modal>
  );
}

import { Popover } from 'antd';
import { CircleAlert, Minimize2, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { useModelContext } from '../context/ContextPolicy';
import { usageDetails } from '../context/limits';
import '../context/context.css';

const radius = 6.5;
const circumference = 2 * Math.PI * radius;
const number = (n: number) => n.toLocaleString('en-US');

export function UsageRing({ used, limit, note, model, compact }: {
  used?: number; limit?: number; note?: string; model?: string; compact?: () => void;
}) {
  const { active, saved, open } = useModelContext(model);
  const [visible,setVisible] = useState(false);
  const stats = used != null && limit != null ? usageDetails(used,limit) : undefined;
  if (!stats && !saved) return null;
  const suspended = saved && !active;
  const ratio = stats?.ratio ?? 0;
  const ink = ratio >= .9 ? 'var(--danger)' : ratio >= .75 ? 'var(--warning)' : 'var(--text-2)';
  const description = stats ? `已用 ${stats.percent}% 上下文，剩余约 ${stats.remaining} tokens` : '上下文设置';
  const configure = () => {
    setVisible(false);
    open?.({ model, sample:stats && { used:stats.tokens, limit:stats.size } });
  };
  return <Popover arrow={false} placement="topRight" trigger={['hover', 'focus']} mouseEnterDelay={0.24} mouseLeaveDelay={0.15}
    open={visible} onOpenChange={setVisible} classNames={{ root:'ctx-popover' }}
    content={<div className="ctx-detail">
      <div className="ctx-caption"><strong>上下文窗口</strong>{stats && <span>{stats.percent}% 已使用</span>}</div>
      {stats ? <>
        <div className="ctx-meter"><i style={{width:ratio*100+'%',background:ink}}/></div>
        <div className="ctx-caption"><span>{number(stats.tokens)} / {number(stats.size)} tokens</span></div>
        <div className="ctx-detail-note">剩余约 {number(stats.remaining)} tokens</div>
        <div className="ctx-detail-note">本对话最近一次回报</div>
        {active?.modelAutoCompactTokenLimit
          ? <div className="ctx-detail-note">自动压缩阈值设为 {number(active.modelAutoCompactTokenLimit)} tokens</div>
          : note && <div className="ctx-detail-note">{note}</div>}
      </> : <div className="ctx-detail-note">等待 Codex 回报本轮用量</div>}
      {suspended && <div className="ctx-issue">当前连接未启用自定义窗口，发送时使用服务器默认值。</div>}
      {active && <div className="ctx-detail-note">当前模型已设置自定义参数</div>}
      {stats && compact && <button type="button" className="ctx-action" onClick={() => { setVisible(false); compact(); }}>
        <Minimize2 size={14}/>压缩上下文
      </button>}
      {open && <button type="button" className="ctx-action" onClick={configure}><SlidersHorizontal size={14}/>模型与上下文</button>}
    </div>}>
    <button type="button" className="usage-ring usage-ring-button" aria-label={description + (suspended ? '，自定义设置已暂停' : '')}
      onClick={open ? configure : () => setVisible(true)} onKeyDown={(e) => {
        if (e.key === 'Escape' && visible) { e.preventDefault(); e.stopPropagation(); setVisible(false); }
      }} onBlur={(e) => { if (!(e.relatedTarget as Element | null)?.closest?.('.ctx-popover')) setVisible(false); }}>
      {suspended ? <CircleAlert color="var(--warning)" size={16}/> : <svg width={17} height={17} viewBox="0 0 17 17" aria-hidden="true">
        <circle cx={8.5} cy={8.5} r={radius} fill="none" stroke="var(--border)" strokeWidth={1.8} />
        {stats && <circle cx={8.5} cy={8.5} r={radius} fill="none" stroke={ink}
          strokeWidth={1.8} strokeLinecap={ratio ? 'round' : 'butt'} strokeDasharray={circumference}
          strokeDashoffset={circumference*(1-ratio)} transform="rotate(-90 8.5 8.5)" className="ctx-gauge"/>}
        {active && !stats && <circle cx={8.5} cy={8.5} r={2.25} fill="var(--text-2)"/>}
      </svg>}
    </button>
  </Popover>;
}

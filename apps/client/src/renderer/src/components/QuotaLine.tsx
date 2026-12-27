import { useEffect, useState } from 'react';
import type { QuotaView } from '@shared/types';

export const when = (ms:number) => new Date(ms).toLocaleString('zh-CN',{ month:'short', day:'numeric', hour:'2-digit',minute:'2-digit' });

export function QuotaLine({ used, minutes, reset, label }: { used?:number; minutes?:number; reset?:number; label:string }) {
  if (used === undefined) return null;
  const remaining = Math.max(0, Math.min(100, 100-used));
  const title = !minutes ? label : minutes === 10080 ? '每周' : minutes % 1440 === 0 ? minutes/1440 + ' 天' : minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes + ' 分钟';
  return <div className="st-quota">
    <div><b>{title}</b><span>剩余 {Number(remaining.toFixed(1))}%</span></div>
    <progress value={remaining} max={100} aria-label={title + '剩余额度'}/>
    {reset && <small>{when(reset)} 重置</small>}
  </div>;
}

export function ConversationQuota() {
  const [value,setValue] = useState<QuotaView | null>();
  useEffect(() => {
    let live = true;
    // Read the quota snapshot. Opening /status should not force account refreshes.
    void window.claudefans.api.quota().then(data => { if (live) setValue(data); }, () => { if (live) setValue(null); });
    return () => { live = false; };
  }, []);
  return <div className="cx-status-quota">
    {value?.state === 'available' ? <>
      <QuotaLine used={value.primaryUsed} minutes={value.primaryWindowMins} reset={value.primaryResetsAt} label="主窗口"/>
      <QuotaLine used={value.secondaryUsed} minutes={value.secondaryWindowMins} reset={value.secondaryResetsAt} label="次窗口"/>
      <p>服务器订阅共享额度{value.stale ? ' · 上次回报' : ''} · {when(value.at)}</p>
    </> : <p>{value === undefined ? '正在读取额度…' : value?.reason || '暂时无法读取订阅额度'}</p>}
  </div>;
}

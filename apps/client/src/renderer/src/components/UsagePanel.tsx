import { QuotaLine, when } from './QuotaLine';
import { Button, Tooltip } from 'antd';
import { CircleAlert, LoaderCircle, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { QuotaView, UsageSummary, UsageTotals } from '@shared/types';
import { bridge, useStudio } from '../shell/controller';
import { cleanError } from '../util';
import { Placeholder } from '../shell/ui';

export const tokens = (n:number) => Intl.NumberFormat('en',{ notation:'compact',maximumFractionDigits:2 }).format(n);
const amount = (t:UsageTotals) => t.input + t.output + t.cacheRead + t.cacheWrite;
export function UsagePanel() {
  const s = useStudio();
  const [data,setData] = useState<UsageSummary>();
  const [quota,setQuota] = useState<QuotaView>();
  const [pending,setPending] = useState(false);
  const [period,setPeriod] = useState(30);
  const [error,setError] = useState('');
  const [usageError,setUsageError] = useState('');
  const loadQuota = useCallback(async (force=false) => {
    setError(''); setPending(true);
    try { setQuota(await (force ? bridge.api.refreshQuota() : bridge.api.quota())); }
    catch(e) { setError(cleanError(e)); } finally { setPending(false); }
  },[]);
  useEffect(() => {
    if (!s.online) return;
    void loadQuota();
    return bridge.chat.onFrame((f) => {
      if (f.kind === 'cf_quota' && f.quota && typeof f.quota === 'object') {
        const raw = f.quota as QuotaView & { codex?:QuotaView };
        setQuota(raw.codex ?? raw);
      }
    });
  },[s.online,loadQuota]);
  useEffect(() => {
    let stale = false;
    if (s.online) {
      setUsageError(''); setData(undefined);
      void bridge.api.usage(period).then((d) => { if (!stale) setData(d); }, (e) => { if (!stale) setUsageError(cleanError(e)); });
    }
    return () => { stale = true; };
  },[period,s.online]);
  if (!s.online) return <Placeholder icon={<CircleAlert size={22}/>} title="请先连接网关"><Button onClick={s.manageKeys}>管理连接</Button></Placeholder>;
  const peak = Math.max(1,...(data?.byDay ?? []).map(amount));
  return <>
    <div className="st-usage-heading"><h3>Codex {quota?.plan && <span>{quota.plan}</span>}</h3>
      <Button onClick={() => void loadQuota(true)} icon={<RefreshCw size={14}/>} loading={pending}>刷新额度</Button></div>
    {quota && quota.state === 'available' ? <>
      <QuotaLine used={quota.primaryUsed} minutes={quota.primaryWindowMins} reset={quota.primaryResetsAt} label="主窗口"/>
      <QuotaLine used={quota.secondaryUsed} minutes={quota.secondaryWindowMins} reset={quota.secondaryResetsAt} label="次窗口"/>
      <p className="st-hint">{quota.stale ? '上次刷新失败。' : ''}更新于 {when(quota.at)} · 服务器订阅共享额度</p>
    </> : <p className="st-hint">{quota?.reason || (pending ? '正在查询…' : '暂时无法读取订阅额度')}</p>}
    {error && <div role="alert" className="st-hint">{error}</div>}
    <div className="st-usage-heading"><h3>此连接的用量</h3>
      <div className="st-filter-group">{[7,30,90].map((days) => <button key={days} onClick={() => setPeriod(days)} aria-pressed={period === days}>{days} 天</button>)}</div>
    </div>
    {usageError ? <p className="st-hint">{usageError}</p> : !data ? <LoaderCircle size={20} className="st-spin"/> : <>
      <div className="st-usage-stat">
        <span><small>今日用量</small><strong>{tokens(amount(data.today))}</strong> tokens</span>
        <span><small>近 {period} 天</small><strong>{tokens(amount(data.totals))}</strong> tokens</span>
        <span><small>请求次数</small><strong>{data.totals.requests.toLocaleString()}</strong> 次</span>
      </div>
      <div className="st-chart" aria-label="每日用量">
        {data.byDay.map((day) => <Tooltip key={day.date} title={day.date + ' · ' + amount(day).toLocaleString() + ' tokens · ' + day.requests + ' 次'}>
          <span style={{height:Math.max(1,100*amount(day)/peak)+'%'}}/>
        </Tooltip>)}
      </div>
      <div className="st-chart-labels"><span>{data.byDay[0]?.date}</span><span>{data.byDay.at(-1)?.date}</span></div>
      {data.byModel.length > 0 && <div className="st-usage-table-shell"><table className="st-usage-table">
        <thead><tr><th>模型</th><th>输入</th><th>输出</th><th>缓存</th><th>估算费用</th></tr></thead>
        <tbody>{data.byModel.map((m) => <tr key={m.model}><td>{m.model}</td><td>{tokens(m.input)}</td><td>{tokens(m.output)}</td><td>{tokens(m.cacheRead + m.cacheWrite)}</td><td>{m.priced ? '¥' + m.costCny.toFixed(2) : '—'}</td></tr>)}</tbody>
      </table></div>}
      <p className="st-hint">费用按网关配置的 API 价格估算。ChatGPT 订阅实际费用以账单为准。</p>
    </>}
  </>;
}

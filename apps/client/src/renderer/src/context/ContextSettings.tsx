import { App, Button, Input, Select } from 'antd';
import { CircleAlert, Info, RotateCcw } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { ModelOption } from '@shared/types';
import { loadPreferences } from '../conversation/thread';
import { bridge, useStudio } from '../shell/controller';
import { cleanError } from '../util';
import { parseContext, previewWindow, usageDetails, type ModelLimit } from './limits';
import { useContextPolicy } from './ContextPolicy';
import './context.css';

const show = (n?: number) => n == null ? '' : n.toLocaleString('en-US');
const asInput = (n?: number) => n == null ? '' : String(n);

export function ContextSettings() {
  const s = useStudio();
  const policy = useContextPolicy();
  const [target, setTarget] = useState(() => policy.target?.model || loadPreferences().model);
  const [catalog, setCatalog] = useState<ModelOption[]>([]);
  const [loading, setLoading] = useState(s.online);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const sample = policy.target?.sample;
  const stats = sample && usageDetails(sample.used, sample.limit);
  useEffect(() => {
    let canceled = false;
    setError('');
    setLoading(s.online);
    if (s.online) {
      void bridge.api.models('codex').then((items) => {
        if (!canceled) setCatalog(items.filter((item) => item.value && item.value.trim() === item.value));
      }).catch((error) => {
        if (!canceled) setError(cleanError(error));
      }).finally(() => { if (!canceled) setLoading(false); });
    } else setCatalog([]);
    return () => { canceled = true; };
  },[s.online,retry]);

  const models = new Map(catalog.map(({value,label}) => [value, label || value]));
  for (const key of policy.entries.keys()) if (!models.has(key)) models.set(key,key + ' · 暂不可用');
  const model = target && models.has(target) ? target : models.keys().next().value || '';
  const saved = policy.entries.get(model);
  const allowed = !!(s.online && policy.supported && policy.save && !loading && !error && catalog.some((item) => item.value === model));
  const problem = !s.online ? '连接 VPS 后可以读取可用模型。' : error ? '读取模型失败。' + error :
    !policy.supported ? '此 VPS 尚未启用自定义上下文。请在管理端更新 CloudCLI、配套的 Codex 运行环境和网关，再重新连接。当前使用服务器默认值。' :
    !loading && !catalog.length ? '服务器没有返回可选模型。' :
    !allowed && !loading ? '当前模型暂不可用。可以清除保存在这台电脑上的设置。' : '';

  return <div className="ctx-settings">
    {stats && model === policy.target?.model && <div className="ctx-last">
      <div className="ctx-caption"><strong>本对话最近一次回报</strong><span>已用 {stats.percent}%</span></div>
      <div className="ctx-meter"><i style={{width:stats.ratio*100+'%'}}/></div>
      <div className="ctx-caption"><span>{show(stats.tokens)} / {show(stats.size)} tokens</span><span>剩余 {show(stats.remaining)}</span></div>
    </div>}
    <div className="st-setting-row ctx-model">
      <div><div className="st-setting-name">模型</div>
        <div className="st-hint">按本机当前连接和模型单独保存。</div></div>
      <Select aria-label="配置上下文的模型" loading={loading} disabled={!models.size || loading}
        onChange={setTarget} value={model || undefined} placeholder={loading ? '读取模型中…' : '暂无模型'}
        options={[...models].map(([value,label]) => ({value,label}))}/>
    </div>
    {!!problem && <div role="status" className="ctx-note ctx-notice"><CircleAlert size={16}/><div>{problem}
      {error && <Button size="small" type="link" onClick={() => setRetry((v) => v+1)}>重试</Button>}</div></div>}
    <ContextForm key={JSON.stringify([model, saved])} saved={saved} model={model} allowed={allowed}
      used={model === policy.target?.model ? stats?.tokens : undefined}/>
  </div>;
}

function ContextForm({model, saved, allowed, used}: {model:string; saved?:ModelLimit; allowed:boolean; used?:number}) {
  const { save } = useContextPolicy();
  const { message } = App.useApp();
  const [window,setWindow] = useState(asInput(saved?.modelContextWindow));
  const [threshold,setThreshold] = useState(asInput(saved?.modelAutoCompactTokenLimit));
  const { entry,error } = parseContext(model,window,threshold);
  const preview = previewWindow(entry.modelContextWindow);
  const earlier = used != null && (entry.modelAutoCompactTokenLimit ?? preview?.maxThreshold ?? Infinity) <= used;
  const dirty = entry.modelContextWindow !== saved?.modelContextWindow || entry.modelAutoCompactTokenLimit !== saved?.modelAutoCompactTokenLimit;
  const id = useId();
  const changed = (value:ModelLimit) => {
    if (!save || !model) return;
    if (save(value)) message.success(value.modelContextWindow || value.modelAutoCompactTokenLimit ?
      '已保存。从下次发送新任务起生效。' : '已恢复服务器默认设置');
    else message.warning('未能写入本机存储，设置仅在本次连接有效。');
  };
  return <form onSubmit={(e) => { e.preventDefault(); if (allowed && !error && dirty) changed(entry); }}>
    <div className="st-setting-row">
      <div><label className="st-setting-name" htmlFor={id+'-window'}>上下文窗口</label>
        <div className="st-hint" aria-live="polite">{preview
          ? <>若预留 5%，预计可用 <b>{show(preview.estimated)}</b> tokens。</>
          : '填写标称窗口。可用量会扣除模型预留的空间。'}</div></div>
      <Input id={id+'-window'} value={window} disabled={!allowed} onChange={(e) => setWindow(e.target.value)} placeholder="服务器默认"
        inputMode="numeric" suffix="tokens" autoComplete="off" maxLength={24}/>
    </div>
    <div className="st-setting-row">
      <div><label className="st-setting-name" htmlFor={id+'-threshold'}>自动压缩阈值</label>
        <div className="st-hint">{preview
          ? <>最多 <b>{show(preview.maxThreshold)}</b> tokens（窗口的 90%）。</>
          : '达到阈值时压缩较早的对话。两项都填时，阈值最多为窗口的 90%。'}</div></div>
      <Input id={id+'-threshold'} value={threshold} disabled={!allowed} onChange={(e) => setThreshold(e.target.value)} placeholder="模型默认"
        inputMode="numeric" suffix="tokens" autoComplete="off" maxLength={24}/>
    </div>
    {error && <div role="alert" className="ctx-error">{error.replace('正安全整数','有效的正整数')}</div>}
    {!error && earlier && allowed && <div className="ctx-note ctx-notice" role="status">
      <CircleAlert size={15}/><div>最近用量已达到这个阈值，下一轮可能会先压缩上下文。</div>
    </div>}
    <div className="ctx-note"><Info size={15}/><div>
      留空即使用默认值。请按服务商支持的范围填写，超过模型上限可能被限制或导致请求失败。右下角圆环始终显示 Codex 实际回报的用量。
    </div></div>
    <div className="ctx-buttons">
      <Button htmlType="button" disabled={!saved && !dirty} onClick={() => {
        if (saved) changed({model});
        setWindow(''); setThreshold('');
      }}><RotateCcw size={14}/>恢复默认</Button>
      <Button type="primary" htmlType="submit" disabled={!allowed || !!error || !dirty}>保存设置</Button>
    </div>
  </form>;
}

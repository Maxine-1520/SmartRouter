import { BulbOutlined } from '@ant-design/icons';
import { Alert, App, Button, Input, Modal, Slider, Switch } from 'antd';
import { useState } from 'react';
import { hasCodexContext, parseTokens, reasoningLevels } from '@shared/codex-controls';
import { contextError } from '@shared/context';
import type { ModelOption, RunContext } from '@shared/types';
import type { useModelContext } from './useModelContext';

const tokens = (value?: number) => value?.toLocaleString('en-US') ?? 'CLI 默认';

interface Props {
  model: ModelOption;
  native: boolean;
  run?: RunContext;
  reported?: number;
  effort?: string;
  fixed?: string;
  context: ReturnType<typeof useModelContext>;
  onChange(effort: string | undefined, persistent: boolean): void;
}

export function CodexControls({ model, native, effort, fixed, context, onChange, reported, run }: Props) {
  const { message } = App.useApp();
  const { effective: e, legacy, engine } = context;
  const codex = engine === 'native' || engine === 'codex';
  const { levels, fallback, canPersist } = reasoningLevels(codex ? model : undefined, native);
  const compactLabel = engine === 'claude' ? '自动压缩窗口' : '自动压缩阈值';
  const title = codex ? '推理与上下文' : '上下文设置';
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState<string>();
  const [persist, setPersist] = useState(false);
  const [size, setSize] = useState('');
  const [limit, setLimit] = useState('');
  const next = { modelContextWindow: parseTokens(size), modelAutoCompactTokenLimit: parseTokens(limit) };
  const error = e ? contextError(e, next) : context.problem ?? '正在核对上下文策略…';
  const window = next.modelContextWindow || e?.defaultWindow || e?.modelLimit;
  const cap = codex && e?.windowSupported && window && Number.isSafeInteger(window) && window > 0 ? Number(BigInt(window) * 9n / 10n) : undefined;
  const show = () => {
    setLevel(fixed ?? fallback);
    setPersist(effort === 'persistent' && canPersist);
    setSize(String(context.value.modelContextWindow ?? ''));
    setLimit(String(context.value.modelAutoCompactTokenLimit ?? ''));
    setOpen(true);
  };
  const save = () => {
    if (error || (persist && !canPersist)) return;
    try { if (e?.canWindow || e?.canCompact) context.save(next); }
    catch { message.error('无法保存本机上下文设置'); return; }
    if (codex) onChange(level, persist);
    setOpen(false);
  };
  const custom = hasCodexContext(context.value);
  return <>
    <Button className="reasoning-trigger" size="small" aria-label={title} type={custom || effort === 'persistent' ? 'primary' : 'default'}
      icon={<BulbOutlined />} onClick={show}>
      {codex ? effort === 'persistent' ? '持续' : effort ?? fallback ?? '上下文' : '上下文'}
    </Button>
    <Modal open={open} centered title={title} styles={{ body: { maxHeight: 'calc(100dvh - 155px)', overflowY: 'auto' } }} onCancel={() => setOpen(false)}
      okText="应用" cancelText="取消" okButtonProps={{ disabled: !!error }} onOk={save} width={540}>
      <div className="codex-controls">
        <strong>{model.label}</strong>
        {!!levels.length && <div>
          推理强度 · {persist ? '持续' : level ?? '模型默认'}
          {levels.length > 1 && <Slider min={0} max={levels.length - 1} disabled={persist}
            value={Math.max(0, levels.indexOf(level ?? ''))} onChange={i => setLevel(levels[i])}
            tooltip={{ formatter: i => levels[i ?? 0] }} ariaLabelForHandle="推理强度"
            marks={Object.fromEntries(levels.map((name, i) => [i, name]))} />}
        </div>}
        {canPersist && <>
          <label className="context-switch">持续模式 <Switch aria-label="持续模式" checked={persist} onChange={setPersist} /></label>
          {persist && <Alert type="warning" message="持续推理可能增加耗时和用量。仅对当前对话视图有效，关闭后恢复固定档位。" />}
        </>}
        {run && <div className="context-summary">
          <strong>本轮 · {run.model || '默认模型'} · 版本 {run.contextRevision}</strong>
          <div>窗口 {tokens(run.modelContextWindow)} · {run.engine === 'claude' ? '压缩窗口' : '压缩'} {tokens(run.modelAutoCompactTokenLimit)}</div>
        </div>}
        {reported ? <small>模型最近上报可用窗口 {tokens(reported)} token</small> : null}
        {e && <>
          <div className="context-summary">
            <strong>{legacy ? '旧网关 · 无管理策略查询' : e.managed ? '下轮 · 受管理 · 版本 ' + e.revision : '下轮 · 未配置管理规则'}</strong>
            {e.modelLimit && <div>已知模型上限 {tokens(e.modelLimit)} token</div>}
          </div>
          <div className="context-fields">
          {e.windowSupported ? <label>
            <span>上下文窗口（token）{!e.canWindow && ' · 只读'}</span>
            <Input aria-label="上下文窗口" inputMode="numeric" disabled={!e.canWindow} placeholder={tokens(e.defaultWindow)} value={size} onChange={ev => setSize(ev.target.value)} />
            <small>{size ? '本机自定义 · ' : ''}{e.defaultWindow ? '默认 ' + tokens(e.defaultWindow) + ' · ' + e.windowSource : 'CLI 默认'} · {e.maxWindow ? '1 至 ' + tokens(e.maxWindow) : '正整数'}</small>
          </label> : <small>上下文窗口 · 当前{legacy ? '网关' : '引擎'}不支持该限制</small>}
          {e.compactSupported ? <label>
            <span>{compactLabel}（token）{!e.canCompact && ' · 只读'}</span>
            <Input aria-label={compactLabel} inputMode="numeric" disabled={!e.canCompact} placeholder={tokens(e.defaultCompact ?? (engine === 'agy' ? 300000 : undefined))}
              value={limit} onChange={ev => setLimit(ev.target.value)} />
            <small>{limit ? '本机自定义 · ' : ''}{e.defaultCompact ? '默认 ' + tokens(e.defaultCompact) + ' · ' + e.compactSource : engine === 'agy' ? '网关默认 300,000' : 'CLI 默认'}
              {cap !== undefined ? ' · 上限 ' + tokens(cap) + '（窗口的 90%）' : engine === 'claude' ? ' · 至少 100,000' : ' · 正整数'}</small>
          </label> : <small>{compactLabel} · 当前{legacy ? '网关' : '引擎'}不支持该限制</small>}
          </div>
          {engine === 'claude' && e.compactSupported && <small>自动压缩窗口只影响 Claude Code 何时整理历史。实际触发时机由 CLI 决定，模型上限不变。</small>}
          {(e.canWindow || e.canCompact) && <small>留空继承默认值。在本机按服务器、Key、引擎和模型保存，下一轮生效。{native && '可用量以模型上报为准，Goal 预算单独计算。'}</small>}
        </>}
        {error && <Alert type="error" message={error} />}
        {(e?.canWindow || e?.canCompact || !!levels.length) && <Button onClick={() => { setSize(''); setLimit(''); setLevel(fallback); setPersist(false); }}>
          {legacy ? '恢复模型默认值' : '恢复默认'}
        </Button>}
      </div>
    </Modal>
  </>;
}

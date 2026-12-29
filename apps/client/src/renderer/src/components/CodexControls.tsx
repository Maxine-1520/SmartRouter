import { BulbOutlined } from '@ant-design/icons';
import { Alert, App, Button, Input, Modal, Slider, Switch } from 'antd';
import { useMemo, useState } from 'react';
import { codexContextError, contextKey, hasCodexContext, parseTokens, readContext, reasoningLevels, type CodexContextOptions } from '@shared/codex-controls';
import type { ModelOption } from '@shared/types';

export function useModelContext(key: string | null, model?: string) {
  const [revision, update] = useState(0);
  const name = key && model ? contextKey(key, model) : undefined;
  const value = useMemo(() => {
    try { return name && model ? readContext(model, localStorage.getItem(name)) : {}; }
    catch { return {}; }
  }, [name, model, revision]);
  const save = (next: CodexContextOptions) => {
    if (!name) return;
    if (hasCodexContext(next)) localStorage.setItem(name, JSON.stringify(next));
    else localStorage.removeItem(name);
    update(n => n + 1);
  };
  return { value, save };
}

interface Props {
  model: ModelOption;
  native: boolean;
  effort?: string;
  fixed?: string;
  context: ReturnType<typeof useModelContext>;
  onChange(effort: string | undefined, persistent: boolean): void;
}

export function CodexControls({ model, native, effort, fixed, context, onChange }: Props) {
  const { message } = App.useApp();
  const { levels, fallback, canPersist } = reasoningLevels(model, native);
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState<string>();
  const [persist, setPersist] = useState(false);
  const [size, setSize] = useState('');
  const [limit, setLimit] = useState('');
  const next = { modelContextWindow: parseTokens(size), modelAutoCompactTokenLimit: parseTokens(limit) };
  const error = codexContextError({ model: model.value, ...next });
  const show = () => {
    setLevel(fixed ?? fallback);
    setPersist(effort === 'persistent' && canPersist);
    setSize(String(context.value.modelContextWindow ?? ''));
    setLimit(String(context.value.modelAutoCompactTokenLimit ?? ''));
    setOpen(true);
  };
  const save = () => {
    if (error || (persist && !canPersist)) return;
    try { if (native) context.save(next); }
    catch { message.error('无法保存本机上下文设置'); return; }
    onChange(level, persist);
    setOpen(false);
  };
  const custom = native && hasCodexContext(context.value);
  return <>
    <Button className="reasoning-trigger" size="small" aria-label="推理与上下文" type={custom || effort === 'persistent' ? 'primary' : 'default'}
      icon={<BulbOutlined />} onClick={show}>
      {effort === 'persistent' ? '持续' : effort ?? fallback ?? (native ? '上下文' : '推理')}
    </Button>
    <Modal open={open} title={native ? '推理与上下文' : '推理强度'} onCancel={() => setOpen(false)}
      okText="应用" cancelText="取消" okButtonProps={{ disabled: !!error }} onOk={save} width={460}>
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
          <label>持续模式 <Switch aria-label="持续模式" checked={persist} onChange={setPersist} /></label>
          {persist && <Alert type="warning" message="持续推理可能增加耗时和用量。仅对当前对话视图有效，关闭后恢复固定档位。" />}
        </>}
        {native && <>
          <label>上下文窗口（token）
            <Input aria-label="上下文窗口" inputMode="numeric" placeholder="使用模型默认值" value={size} onChange={e => setSize(e.target.value)} />
          </label>
          <label>自动压缩阈值（token）
            <Input aria-label="自动压缩阈值" inputMode="numeric" placeholder="使用 Codex 默认值" value={limit} onChange={e => setLimit(e.target.value)} />
          </label>
          {error && <Alert type="error" message={error} />}
          <small>在本机按 Key 和模型保存，下一轮生效。请核对模型支持的窗口。阈值最多为所填窗口的 90%，实际可用量以 Codex 上报为准。</small>
        </>}
        <Button onClick={() => { setSize(''); setLimit(''); setLevel(fallback); setPersist(false); }}>恢复模型默认值</Button>
      </div>
    </Modal>
  </>;
}

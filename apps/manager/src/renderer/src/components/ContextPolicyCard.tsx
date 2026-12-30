import { DeleteOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App, AutoComplete, Button, Card, Empty, Input, Modal, Popconfirm, Segmented, Select, Space, Spin, Switch, Tag, Typography } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { GatewayUser } from '@shared/users';
import type { GatewayKeyView, ServerView } from '@shared/types';
import { CONTEXT_MIN_VERSION, supportsContext, type CloudContextSupport, type ContextEngine, type ContextPolicy } from '@shared/context';
import { compilePolicy, editPolicy, engines, fields, policyImpact, positiveAmount, previewContext, updateLayer, type RuleDraft } from '../contextDraft';

const engineOptions = Object.entries(engines).map(([value, label]) => ({ value: value as ContextEngine, label }));
const format = (value?: number) => value === undefined ? '引擎默认' : value.toLocaleString('en-US');
const clean = (error: unknown) => String((error as Error)?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const api = window.claudefans.gateway;
type Scope = 'server' | 'key';
type Server = Pick<ServerView, 'id' | 'index' | 'host'>;
type Preview = ReturnType<typeof previewContext>;

function keyChoices(keys: GatewayKeyView[], policy: ContextPolicy) {
  const choices = keys.map(k => ({ value: k.id, label: [k.note, k.id, k.revokedAt && '已撤销'].filter(Boolean).join(' · ') }));
  for (const id of Object.keys(policy.keys)) if (!keys.some(k => k.id === id)) {
    choices.push({ value: id, label: id + ' · 未在当前 Key 列表中' });
  }
  return choices;
}

export function ContextPolicyCard({ server, keys, version, users }: { server: Server; keys: GatewayKeyView[]; version?: string; users?: GatewayUser[] }) {
  const supported = supportsContext(version);
  const [policy, setPolicy] = useState<ContextPolicy>();
  const [scope, setScope] = useState<Scope>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  const load = async () => {
    const id = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const value = await api.getContext(server.id);
      if (id === generation.current) setPolicy(value);
    } catch (e) {
      if (id === generation.current) setError(clean(e));
    } finally {
      if (id === generation.current) setLoading(false);
    }
  };
  useEffect(() => {
    setPolicy(undefined);
    setScope(undefined);
    const timer = supported ? setTimeout(() => void load(), 0) : undefined;
    return () => { clearTimeout(timer); generation.current++; };
  }, [server.id, supported]);

  const count = policy ? Object.values(policy.keys).filter(rows => rows.length).length : 0;
  const configured = !!(policy?.server.length || count);
  return (
    <Card size="small" title={<Space>模型与上下文
      {supported && policy && <Tag color={policy.enabled && configured ? 'green' : undefined}>
        {!policy.enabled ? '已关闭' : configured ? '已启用' : '兼容默认'}
      </Tag>}
    </Space>} extra={supported && <Button type="text" aria-label="刷新上下文策略" icon={<ReloadOutlined />} onClick={load} loading={loading} />}>
      {!supported ? <Typography.Text type="secondary">需要网关 {CONTEXT_MIN_VERSION} 或更高版本。请先更新网关，再配置窗口和压缩阈值。</Typography.Text>
        : error ? <Alert type="error" showIcon title={error} action={<Button size="small" onClick={load}>重新读取</Button>} />
        : !policy ? <Spin size="small" /> : <>
          <div className="ctx-line">
            <div>
              <div>服务器规则 {policy.server.length} 条　单独设置 {count} 把 Key　版本 {policy.revision}</div>
              <div className="ctx-note">按引擎和模型限制窗口，分别授权调整窗口与自动压缩阈值。</div>
            </div>
            <Space wrap>
              <Button disabled={loading} onClick={() => setScope('server')}>服务器规则</Button>
              <Button disabled={loading || !(keys.length || count)} onClick={() => setScope('key')}>Key 权限</Button>
            </Space>
          </div>
          {scope && <Editor server={server} keys={keys} users={users} initial={policy} initialScope={scope}
            onClose={() => setScope(undefined)} onReloaded={setPolicy} onSaved={value => { setScope(undefined); setPolicy(value); }} />}
        </>}
    </Card>
  );
}

function RuleForm({ row, personal, cloudContext, update, remove }: {
  cloudContext: CloudContextSupport;
  row: RuleDraft; personal: boolean; update(patch: Partial<RuleDraft>): void; remove(): void;
}) {
  const codex = row.engine === 'native' || row.engine === 'codex';
  const exact = row.model.trim() !== '*' && !!row.model.trim();
  const amount = (field: keyof typeof fields, hint = '留空继承') => {
    const value = row[field] ?? '';
    const label = row.engine === 'claude' && field === 'defaultCompact' ? '自动压缩窗口' : fields[field];
    return <label>{label}
      <Input aria-label={label} inputMode="numeric" value={value} placeholder={hint}
        status={value.trim() && !positiveAmount(value.trim()) ? 'error' : undefined}
        onChange={event => update({ [field]: event.target.value })} />
    </label>;
  };
  const permission = (field: 'allowWindow' | 'allowCompact', title: string, supported: boolean) =>
    <label>{title}
      <Select aria-label={title} value={row[field] === undefined ? 'inherit' : row[field] ? 'allow' : 'deny'}
        options={[{ value: 'inherit', label: '继承' }, { value: 'allow', label: supported ? '允许调整' : '允许调整（引擎不支持）', disabled: !supported },
          { value: 'deny', label: '只读' }]}
        onChange={value => update({ [field]: value === 'inherit' ? undefined : value === 'allow' })} />
    </label>;
  return <>
    <div className="ctx-line">
      <strong>{personal ? 'Key 规则' : '服务器规则'}</strong>
      <Button type="text" size="small" danger icon={<DeleteOutlined />} onClick={remove}>删除规则</Button>
    </div>
    <div className="ctx-grid">
      <label>引擎<Select aria-label="规则引擎" value={row.engine} options={engineOptions} onChange={engine => update({ engine })} /></label>
      <label>模型 ID<Input aria-label="规则模型 ID" value={row.model} placeholder="输入模型 ID 或 *" onChange={event => update({ model: event.target.value })} /></label>
      {amount('maxWindow', personal ? '继承服务器上限' : '不额外限制')}
      {amount('defaultWindow')}
      {amount('defaultCompact')}
      {!personal && (exact || row.modelLimit) && amount('modelLimit', '仅填写已核实的上限')}
      {personal && permission('allowWindow', '调整窗口', codex)}
      {personal && permission('allowCompact', row.engine === 'claude' ? '调整自动压缩窗口' : '调整自动压缩阈值', true)}
    </div>
    <div className="ctx-note">数值使用正整数，留空即继承上层或引擎设置。* 匹配全部模型。同一层仅列具体模型时，未列出的模型会被拒绝。各上限取最小值。</div>
    {row.engine === 'codex' && <Alert type={cloudContext.codexContext ? 'info' : 'warning'} showIcon title={cloudContext.codexContext
      ? '选中 Key 的独立执行服务已核验 CloudCLI Codex。其他 Key 请单独确认。'
      : '未核验的 CloudCLI Codex 不支持该限制。强制规则将阻止执行，需网关 0.56.0 及匹配的独立执行服务。'} />}
    {codex
      ? <div className="ctx-note">Codex 的自动压缩阈值不得超过窗口的 90%。已知模型上限仅可为服务器的具体模型填写。</div>
      : row.engine === 'agy'
        ? <Alert type="warning" showIcon title="Antigravity 只支持压缩阈值。若强制窗口限制，网关将拒绝执行。" />
        : <Alert type="warning" showIcon title={cloudContext.claudeCompact
          ? '独立执行服务已核验 Claude Code 自动压缩窗口。至少 100,000 token，实际时机由 CLI 决定。强制上下文窗口上限将阻止执行。'
          : '未核验的 Claude Code 不支持该限制。自动压缩窗口需要匹配的独立执行服务。强制上下文窗口上限将阻止执行。'} />}
  </>;
}

function PreviewValues({ result }: { result: Preview }) {
  const needsModel = !result.model && result.reason?.includes('模型');
  const access = (supported: boolean, can: boolean, source: string) =>
    !supported ? '不支持' : (can ? '可调整' : needsModel ? '待选择模型' : result.reason ? '不可执行' : '只读') + ' · ' + source;
  return <>
    {result.reason && <Alert type={needsModel ? 'info' : 'warning'} showIcon title={needsModel ? '输入实际模型 ID，查看该模型的权限与生效值。' : '此请求无法执行 · ' + result.reason} />}
    <div className="ctx-values">
      <div><span>有效窗口上限</span><strong>{result.maxWindow ? format(result.maxWindow) : '未限定'}</strong>
        <small>{result.caps.map(c => c.source + ' ' + format(c.value)).join(' · ') || '依引擎与模型能力'}</small></div>
      <div><span>默认窗口</span><strong>{format(result.defaultWindow)}</strong><small>{result.windowSource}</small>
        <small>{access(result.windowSupported, result.canWindow, result.windowAuthority)}</small></div>
      <div><span>{result.engine === 'claude' ? '自动压缩窗口' : '自动压缩阈值'}</span><strong>{format(result.defaultCompact)}</strong><small>{result.compactSource}</small>
        <small>{access(result.compactSupported, result.canCompact, result.compactAuthority)}</small></div>
    </div>
    <div className="ctx-note">
      {result.maxWindow && result.canWindow && '可配置窗口范围为 1 至 ' + format(result.maxWindow) + '。'}
      {result.compactMax !== undefined && result.canCompact && '使用默认窗口时，自动压缩阈值最高为 ' + format(result.compactMax) + '。'}
      以上为策略计算值，实际可用 Token 以模型上报为准。Goal 累计预算独立计算。
    </div>
  </>;
}

function Editor({ server, keys, users, initial, initialScope, onClose, onReloaded, onSaved }: {
  server: Server; keys: GatewayKeyView[]; users?: GatewayUser[]; initial: ContextPolicy; initialScope: Scope;
  onClose(): void; onReloaded(policy: ContextPolicy): void; onSaved(policy: ContextPolicy): void;
}) {
  const { modal, message } = App.useApp();
  const [baseline, setBaseline] = useState(initial);
  const [draft, setDraft] = useState(() => editPolicy(initial));
  const [scope, setScope] = useState(initialScope);
  const choices = keyChoices(keys, baseline);
  const [keyId, setKeyId] = useState(() => keys.find(k => !k.revokedAt)?.id ?? choices[0]?.value ?? '');
  const [index, setIndex] = useState(0);
  const personal = scope === 'key';
  const rows = personal ? draft.keys[keyId] ?? [] : draft.server;
  const row = rows[index];
  const [engine, setEngine] = useState<ContextEngine>(row?.engine ?? 'native');
  const [model, setModel] = useState(row?.model === '*' ? '' : row?.model ?? '');
  const [pending, setPending] = useState<'save' | 'read'>();
  const [error, setError] = useState('');
  const busy = !!pending;
  const savedValue = useMemo(() => JSON.stringify(compilePolicy(editPolicy(baseline), 'stored')), [baseline]);
  const selectedKey = keys.find(k => k.id === keyId);
  const validation = useMemo(() => {
    try { return { value: compilePolicy(draft) }; }
    catch (e) { return { error: clean(e) }; }
  }, [draft]);
  const dirty = !validation.value || JSON.stringify(validation.value) !== savedValue;
  const owner = users?.find(u => u.id === selectedKey?.userId);
  const service = owner?.enabled && owner.account && owner.execution?.state === 'online' ? owner.execution : undefined;
  const cloudContext: CloudContextSupport = {
    ...(service?.engines?.includes('codex') && service.codexContext && { codexContext: true }),
    ...(service?.engines?.includes('claude') && service.claudeCompact && { claudeCompact: true }),
  };
  const preview = validation.value && previewContext(validation.value, keyId, engine, model, cloudContext);
  const suggested = [...new Set([...draft.server, ...(draft.keys[keyId] ?? [])]
    .filter(r => r.engine === engine && r.model.trim() && r.model.trim() !== '*').map(r => r.model.trim()))];
  const choose = (i: number, next?: RuleDraft) => {
    setIndex(i);
    if (!next) return;
    setEngine(next.engine);
    setModel(next.model === '*' ? '' : next.model);
  };
  const changeRows = (next: RuleDraft[]) => setDraft(updateLayer(draft, personal ? keyId : undefined, next));
  const add = () => {
    const value = model.trim() || '*';
    const exists = rows.some(r => r.engine === engine && r.model.trim().toLowerCase() === value.toLowerCase());
    const next = { engine, model: exists ? '' : value };
    changeRows([...rows, next]);
    choose(rows.length, next);
  };
  const remove = () => {
    const next = rows.filter((_, i) => i !== index);
    const active = Math.max(0, Math.min(index, next.length - 1));
    changeRows(next);
    choose(active, next[active]);
  };
  const update = (patch: Partial<RuleDraft>) => {
    if (!row) return;
    const next = { ...row, ...patch };
    changeRows(rows.map((rule, i) => i === index ? next : rule));
    if (patch.engine !== undefined || patch.model !== undefined) choose(index, next);
  };
  const discard = (action: () => void) => {
    if (busy) return;
    if (!dirty) return action();
    modal.confirm({ title: '放弃尚未保存的上下文修改？', okText: '放弃修改', cancelText: '继续编辑', onOk: action });
  };
  const reload = async () => {
    setPending('read');
    setError('');
    try {
      const fresh = await api.getContext(server.id);
      const scopeId = keys.some(k => k.id === keyId) || fresh.keys[keyId] ? keyId : keys[0]?.id;
      setBaseline(fresh);
      onReloaded(fresh);
      const next = editPolicy(fresh);
      setDraft(next);
      setKeyId(scopeId ?? '');
      if (!scopeId) setScope('server');
      choose(0, personal && scopeId ? next.keys[scopeId]?.[0] : next.server[0]);
    } catch (e) {
      setError(clean(e));
    } finally { setPending(undefined); }
  };
  const save = async (value: ContextPolicy) => {
    setPending('save');
    setError('');
    try {
      const saved = await api.updateContext(server.id, value);
      message.success('上下文策略已保存 · 版本 ' + saved.revision);
      onSaved(saved);
    } catch (e) {
      setError(clean(e) + '。草稿已保留。如版本有冲突，请先核对修改，再重新读取。');
    } finally { setPending(undefined); }
  };
  const submit = () => {
    const value = validation.value;
    if (!value || !dirty || busy) return;
    const { blocked, restricted } = policyImpact(value);
    const warnings = [
      blocked.length && blocked.map(label => label === engines.codex ? '未核验的 ' + label :
        label === engines.claude ? 'Claude Code（只支持已核验的自动压缩窗口）' : label).join('、') +
        ' 命中不支持的强制限制时，请求将被拒绝。',
      restricted.length && restricted.join('、') + ' 存在仅列具体模型的规则，其他模型可能无法使用。',
      !value.enabled && baseline.enabled && '策略关闭后，保存的规则将暂停生效，原生 Codex 恢复旧版自定义权限。',
    ].filter(Boolean);
    if (warnings.length) modal.confirm({ title: '确认更改上下文限制？', content: warnings.join(' '),
      okText: '确认保存', cancelText: '返回检查', onOk: () => save(value) });
    else void save(value);
  };
  const selectKey = <Select aria-label="上下文 Key" className="ctx-key" value={keyId || undefined} placeholder="未指定 Key"
    options={choices} showSearch={{ optionFilterProp: 'label' }} disabled={!choices.length}
    onChange={id => { setKeyId(id); if (personal) choose(0, draft.keys[id]?.[0]); }} />;

  return (
    <Modal title={<Space wrap>模型与上下文 · #{server.index} {server.host}<Tag>版本 {draft.revision}</Tag>
      {dirty && <Tag color="orange">尚未保存</Tag>}</Space>}
      open centered width={940} mask={{ closable: false }} closable={!busy} keyboard={!busy}
      onCancel={() => discard(onClose)} onOk={submit} okText="保存上下文策略" cancelText="取消"
      okButtonProps={{ disabled: !validation.value || !dirty || busy }} cancelButtonProps={{ disabled: busy }}
      confirmLoading={pending === 'save'}>
      <div className="ctx-dialog">
        <div className="ctx-line">
          <Space>
            <Switch aria-label="启用上下文策略" checked={draft.enabled} disabled={busy} onChange={enabled => setDraft({ ...draft, enabled })} />
            <strong>{draft.enabled ? '启用上下文策略' : '已关闭，保留规则'}</strong>
          </Space>
          <Button size="small" icon={<ReloadOutlined />} disabled={busy} loading={pending === 'read'} onClick={() => discard(reload)}>重新读取</Button>
        </div>
        <div className="ctx-note">每个引擎单独管理。启用任一规则后，该引擎的所有 Key 都需明确授权才能调整参数。未配置的引擎保持兼容。</div>
        <div className="ctx-scroll" inert={busy}>
          <div className="ctx-line">
            <Segmented<Scope> value={scope} options={[{ value: 'server', label: '服务器规则' },
              { value: 'key', label: '指定 Key', disabled: !choices.length }]}
              onChange={value => {
                setScope(value);
                choose(0, value === 'server' ? draft.server[0] : draft.keys[keyId]?.[0]);
              }} />
            {personal && selectKey}
            {personal && !!rows.length && <Popconfirm title="删除这把 Key 的全部规则并恢复继承？" okText="恢复继承" cancelText="取消"
              onConfirm={() => { changeRows([]); setIndex(0); }}>
              <Button size="small">恢复继承</Button>
            </Popconfirm>}
          </div>
          {personal && (!selectedKey || selectedKey.revokedAt) && <Alert type="warning" showIcon title="此 Key 已撤销或不在列表中。上下文设置不能恢复 Key 的使用权限。" />}
          <div className="ctx-editor">
            <aside>
              <Button icon={<PlusOutlined />} onClick={add} disabled={personal && (!selectedKey || !!selectedKey.revokedAt)}>新增规则</Button>
              <div className="ctx-list">
                {rows.map((r, i) => <button type="button" key={i} aria-pressed={i === index} onClick={() => choose(i, r)}>
                  <span>{engines[r.engine]}</span>
                  <small title={r.model}>{r.model === '*' ? '所有模型 · *' : r.model || '请填写模型 ID'}</small>
                </button>)}
              </div>
            </aside>
            <div className="ctx-form">
              {row ? <RuleForm row={row} personal={personal} cloudContext={cloudContext} update={update} remove={remove} />
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={personal ? '当前继承服务器规则。新增规则可单独设置上限和调整权限。' : '暂无服务器规则。新增规则可限制一个引擎或具体模型。'} />}
            </div>
          </div>
          <div className="ctx-preview">
            <div className="ctx-line">
              <strong>{draft.enabled ? '生效预览' : '关闭后预览'} · Token</strong>
              {!personal && selectKey}
              <Select aria-label="预览引擎" value={engine} options={engineOptions} onChange={next => { setEngine(next); setModel(''); }} />
              <AutoComplete value={model} className="ctx-probe" options={suggested.map(value => ({ value }))} onChange={setModel} allowClear>
                <Input aria-label="预览模型 ID" placeholder="输入实际模型 ID" />
              </AutoComplete>
            </div>
            {preview && <PreviewValues result={preview} />}
          </div>
        </div>
        {validation.error && <Alert type="error" showIcon title={validation.error} />}
        {error && <Alert type="error" showIcon title={error} closable onClose={() => setError('')} />}
      </div>
    </Modal>
  );
}

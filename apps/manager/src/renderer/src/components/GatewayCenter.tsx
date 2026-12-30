import { ClaudeFilled, GeminiFilled, OpenAIOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Menu,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  Switch,
} from 'antd';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CloudProjectView, GatewayKeyView, GatewayLimits, GatewayStatusView, GatewayUsageView, KeyPatch, KeyPolicy, KeyProvider, KeyRuntime, ServerView, UsageTotals } from '@shared/types';
import { ArtifactFields } from './ArtifactFields';
import type { IssuedKey } from '@shared/users';
import type { UserUsageView } from '@shared/types';
import { allowedProviders, currentProviders, engineLabels, userTotals, verifiedEngines } from '../executionDraft';
import { UsersCard, useGatewayUsers, userOptions, type Directory } from './UsersCard';
import { KeyUserDialog, SkillPermissions, TicketView } from './KeyUserDialog';
import { ago } from '../format';
import { LoadText } from './LoadText';
import { ContextPolicyCard } from './ContextPolicyCard';
import { addEdit, applyKey, dropEdit, withEdits, type KeyEdits } from '../keyEdits';

const api = window.claudefans;
export const cleanError = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export function gatewayTag(s?: GatewayStatusView) {
  if (!s) return <Tag>未检查</Tag>;
  if (s.error && !s.installed && !s.legacy) return <Tag color="red">检查失败</Tag>;
  if (s.legacy) return <Tag color="orange">手动运行（待接管）</Tag>;
  if (!s.installed) return <Tag>未安装</Tag>;
  if (!s.active) return <Tag color="red">已停止</Tag>;
  if (s.needsUpdate) return <Tag color="gold">可更新 {s.version} → {s.bundledVersion}</Tag>;
  return <Tag color="green">运行中 {s.version}</Tag>;
}

/** 全体网关管理：左侧服务器列表，右侧所选服务器的网关、Key 与项目。 */
export function GatewayCenter({ open, servers, onClose }: { open: boolean; servers: ServerView[]; onClose(): void }) {
  const { message } = AntApp.useApp();
  const [selected, setSelected] = useState<string>();
  const [statuses, setStatuses] = useState<Record<string, GatewayStatusView>>({});
  const ready = servers.filter((s) => s.ssh.state === 'ready');

  const refresh = async (id: string) => {
    const status = await api.gateway.status(id);
    setStatuses((m) => ({ ...m, [id]: status }));
    return status;
  };

  // 改 Key（开关 AI 服务、备注、撤销/恢复）：点了立即显示，后台只发一条命令；失败就改回来并提示。
  // 记在这一层，切到别的服务器再回来也不会丢
  const [edits, setEdits] = useState<Record<string, KeyEdits | undefined>>({});
  const editSeq = useRef(0);
  const updateKey = async (id: string, keyId: string, patch: KeyPatch, done?: string) => {
    const seq = ++editSeq.current;
    setEdits((m) => ({ ...m, [id]: addEdit(m[id], keyId, seq, patch) }));
    try {
      const updated = await api.gateway.updateKey(id, keyId, patch);
      setStatuses((m) => ({ ...m, [id]: applyKey(m[id], updated) ?? m[id]! }));
      if (done) message.success(done);
    } catch (e) {
      message.error('修改失败，已恢复原样：' + cleanError(e));
      // 超时的话服务器上可能其实改了：重新读一次，以服务器为准
      void refresh(id).catch(() => undefined);
    } finally {
      setEdits((m) => ({ ...m, [id]: dropEdit(m[id], keyId, seq) }));
    }
  };

  useEffect(() => {
    if (!open) return;
    if (!selected && servers[0]) setSelected(servers[0].id);
    // 打开时检查所有已连接服务器的网关状态（并行，互不阻塞）
    for (const s of ready) void refresh(s.id).catch(() => undefined);
  }, [open]);

  const server = servers.find((s) => s.id === selected);
  return (
    <Drawer open={open} onClose={onClose} title="全体网关管理" width="92%" destroyOnHidden>
      <div style={{ display: 'flex', gap: 16, height: '100%' }}>
        <Menu
          style={{ width: 260, flexShrink: 0 }}
          selectedKeys={selected ? [selected] : []}
          onClick={({ key }) => setSelected(key)}
          items={servers.map((s) => ({
            key: s.id,
            label: (
              <Space direction="vertical" size={0} style={{ lineHeight: 1.4, padding: '4px 0' }}>
                <span>#{s.index} {s.host}</span>
                <span>{s.ssh.state === 'ready' ? gatewayTag(statuses[s.id]) : <Tag>SSH 未连接</Tag>}</span>
              </Space>
            ),
            style: { height: 'auto' },
          }))}
        />
        <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
          {!server ? (
            <Empty description="还没有服务器" />
          ) : server.ssh.state !== 'ready' ? (
            <Alert type="warning" showIcon message="这台服务器的 SSH 尚未连接，连接后才能管理网关。" />
          ) : (
            <ServerGateway key={server.id} server={server} status={withEdits(statuses[server.id], edits[server.id])} onRefresh={() => refresh(server.id)} onUpdateKey={(keyId, patch, done) => void updateKey(server.id, keyId, patch, done)} />
          )}
        </div>
      </div>
    </Drawer>
  );
}

function ServerGateway({ server, status, onRefresh, onUpdateKey }: { server: ServerView; status?: GatewayStatusView; onRefresh(): Promise<GatewayStatusView>; onUpdateKey(keyId: string, patch: KeyPatch, done?: string): void }) {
  const { message } = AntApp.useApp();
  const [installing, setInstalling] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [maintaining, setMaintaining] = useState<string>();
  const directory = useGatewayUsers(server.id, status?.installed && status.active ? status.version : undefined);
  const refreshDirectory = () => {
    void directory.reload();
    void onRefresh().catch(e => message.error(cleanError(e)));
  };
  const [projects, setProjects] = useState<CloudProjectView[]>();
  const [busy, setBusy] = useState(false);
  /** Key ID 太长，不放进表格（挤不下会错位），点"Key ID"按钮在弹窗里列出 */
  const [keyIdsOpen, setKeyIdsOpen] = useState(false);
  const [guide, setGuide] = useState<{ id: string; text: string; scope: string; key: GatewayKeyView }>();
  const [editing, setEditing] = useState<{ id: string; policy: KeyPolicy; providers?: KeyProvider[] }>();
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) message.success(ok);
      await onRefresh();
      void directory.reload();
    } catch (e) {
      message.error(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  // 页面开着时每 15 秒刷新一次，"运行"一列反映的是当前情况（上一次还没回来就跳过）
  const polling = useRef(false);
  useEffect(() => {
    const timer = setInterval(() => {
      if (polling.current || document.hidden) return;
      polling.current = true;
      onRefresh()
        .catch(() => undefined)
        .finally(() => (polling.current = false));
    }, 15_000);
    return () => clearInterval(timer);
  }, [server.id]);

  if (!status) return <Spin style={{ margin: 40 }} />;
  const usable = status.installed && status.active;
  const keys = status.keys ?? [];
  const record = keys.find(k => k.id === maintaining);
  const policyKey = keys.find(k => k.id === editing?.id);
  const userFor = (key: GatewayKeyView) => directory.value?.users.find(u => u.id === key.userId);
  const policyOwner = policyKey && directory.ready && directory.execution ? userFor(policyKey) : undefined;
  const engines = verifiedEngines(policyOwner);
  const canUseCompatibility = engines.some(engine => engine !== 'native');
  const availableProviders = editing ? allowedProviders(policyOwner, editing.policy) : [];
  const canGrantNative = engines.includes('native') && (!!editing?.policy.nativeOnly || engines.includes('codex'));
  const mappedPolicy = !!policyKey?.userId;
  const modeLocked = mappedPolicy && (editing?.policy.nativeOnly ? !canUseCompatibility : !directory.execution);
  const enabledKey = (key: GatewayKeyView) => !key.revokedAt && (!key.userId || userFor(key)?.enabled === true);
  const keyState = (key: GatewayKeyView) => {
    if (key.revokedAt) return <Tag color="red">已撤销</Tag>;
    if (!key.userId) return <Tag color="green">有效</Tag>;
    const owner = userFor(key);
    return owner?.enabled ? <Tag color="green">有效</Tag> : <Tag>{owner ? '用户停用' : '待核对'}</Tag>;
  };
  const keyNote = (id: string | null) => (id ? (keys.find((k) => k.id === id)?.note || id) : '');
  const fullSupported = !!status.version && !olderVersion(status.version, '0.42.0');
  const providersSupported = Boolean(status.version) && !olderVersion(status.version!, '0.31.0');
  // Antigravity 需要网关 0.35.0：更早的网关不认识这一类，不显示它的开关（发过去会被拒）
  const agySupported = Boolean(status.version) && !olderVersion(status.version!, '0.35.0');
  const keyProviders = agySupported ? ALL_PROVIDERS : ALL_PROVIDERS.filter((p) => p !== 'agy');

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card
        size="small"
        title={`#${server.index} ${server.host} 的网关`}
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} onClick={() => void run(onRefresh)} loading={busy}>刷新</Button>
            <Button type="primary" onClick={() => setInstalling(true)} disabled={!!status.blocked || (!status.executionOnly && !status.cloudcli && !status.installed)}>
              {status.installed ? (status.needsUpdate ? '更新网关' : '重新安装') : status.legacy ? '接管为系统服务' : '安装网关'}
            </Button>
          </Space>
        }
      >
        <Descriptions size="small" column={3}>
          <Descriptions.Item label="状态">{gatewayTag(status)}</Descriptions.Item>
          <Descriptions.Item label="版本">{status.version ?? '—'}（管理端内置 {status.bundledVersion}）</Descriptions.Item>
          <Descriptions.Item label="地址">{status.origin ?? '—'}</Descriptions.Item>
          <Descriptions.Item label="执行环境">{status.executionOnly ? <Tag color="blue">独立控制</Tag> : status.cloudcli ? <Tag color="green">共享 CloudCLI 运行中</Tag> : <Tag color="red">共享 CloudCLI 未运行</Tag>}</Descriptions.Item>
          {status.tls && <Descriptions.Item label="证书">{tlsTag(status.tls)}</Descriptions.Item>}
          {status.runtime && (
            <Descriptions.Item label="当前"><LoadText load={status.runtime} /></Descriptions.Item>
          )}
        </Descriptions>
        {status.blocked && !status.error && <Alert type="warning" showIcon message={status.blocked} style={{ marginTop: 8 }} />}
        {status.error && <Alert type="error" showIcon message={status.error} style={{ marginTop: 8 }} />}
        {status.tls?.error && (
          <Alert
            type={status.tls.state === 'ok' ? 'warning' : 'error'}
            showIcon
            style={{ marginTop: 8 }}
            message={status.tls.state === 'ok' ? '最近一次证书续期失败（当前证书仍有效，网关会自动重试）' : '网关还没有可用的证书，客户端暂时连不上'}
            description={`${status.tls.error}　请确认服务商安全组放行了 TCP 80 和 443；网关每 20 分钟自动重试。`}
          />
        )}
        {status.installed && status.version && olderVersion(status.version, '0.18.0') && (
          <Alert type="warning" showIcon style={{ marginTop: 8 }} message="这台网关是 0.18.0 以前的版本，新版客户端连不上。更新网关后，在下方 Key 列表里重新复制每把 Key，到客户端重新粘贴一次（项目和对话都保留）。" />
        )}
        {!status.executionOnly && !status.cloudcli && !status.installed && !status.blocked && <Alert type="warning" showIcon style={{ marginTop: 8 }} message="这台服务器还没有运行 CloudCLI，请先在部署模块中安装 CloudCLI。" />}
        {status.legacy && <Alert type="info" showIcon style={{ marginTop: 8 }} message="检测到手动运行的网关。接管后改由系统服务运行，开机自启、崩溃自动重启；已有的 Key 和项目归属全部保留。" />}
      </Card>

      {usable && <UsersCard server={server} keys={keys} directory={directory} refresh={() => void onRefresh().catch(() => undefined)} />}

      {usable && <ContextPolicyCard server={server} keys={keys} version={status.version}
        users={directory.execution && directory.ready ? directory.value?.users : undefined} />}

      {usable && status.runtime && <LimitsCard limits={status.runtime.limits} onSave={(limits) => run(() => api.gateway.setLimits(server.id, limits), '限额已保存')} />}

      {usable && (
        <Card size="small" title={`Key（${keys.filter(enabledKey).length} 把有效）`} extra={
            <Space>
              <Button onClick={() => setKeyIdsOpen(true)} disabled={!keys.length}>Key ID</Button>
              <Button type="primary" disabled={directory.supported && !directory.ready} onClick={() => setIssuing(true)}>签发 Key</Button>
            </Space>
          }
        >
          <Table<GatewayKeyView>
            size="small"
            rowKey="id"
            dataSource={keys}
            scroll={{ x: directory.supported ? 970 : 860 }}
            pagination={false}
            locale={{ emptyText: '还没有 Key' }}
            columns={[
              { title: directory.supported ? '备注 / 归属用户' : '备注', dataIndex: 'note', width: directory.supported ? 178 : 130,
                render: (v: string, k) => <div className="usr-key">
                  <NoteEditor value={v} onSave={(note) => onUpdateKey(k.id, { note })} />
                  {directory.supported && <Button size="small" type="link" disabled={busy || !directory.ready}
                    aria-label={'Key 归属 ' + k.id} onClick={() => setMaintaining(k.id)}>
                    {k.userId ? (userFor(k)?.name ?? k.userId) + ' · 管理' : k.projects.length ? '未绑定 · 详情' : '绑定用户'}
                  </Button>}
                  {directory.supported && !!k.skillReview?.length && <Tag color="orange">技能待审 {k.skillReview.length}</Tag>}
                </div> },
              { title: '状态', render: (_, k) => keyState(k) },
              {
                title: '可用',
                render: (_, k) => (
                  <KeyProviders
                    available={k.policy?.nativeOnly ? ['codex'] : keyProviders}
                    value={k.providers ?? (k.policy?.nativeOnly ? ['codex'] : keyProviders)}
                    allowed={k.userId && directory.execution && k.policy && (!directory.ready || !userFor(k) || userFor(k)?.account)
                      ? allowedProviders(directory.ready ? userFor(k) : undefined, k.policy) : undefined}
                    disabled={!providersSupported}
                    hint={providersSupported ? undefined : '网关 0.31.0 起可以设置，请先更新网关'}
                    onChange={(providers, done) => onUpdateKey(k.id, { providers }, done)}
                  />
                ),
              },
              { title: '运行', render: (_, k) => <RuntimeTags runtime={status.runtime?.perKey?.[k.id]} /> },
              { title: '项目', render: (_, k) => k.projects.length },
              { title: '最近使用', render: (_, k) => (k.lastUsedAt ? ago(k.lastUsedAt) : '从未') },
              {
                title: '操作',
                render: (_, k) => (
                  <Space>
                    <Button size="small" disabled={busy || !status.version || olderVersion(status.version, '0.43.0')} onClick={() => setGuide({id:k.id,key:k,scope:'',text:k.guidanceTemplate ?? ''})}>提示词</Button>
                    {k.policy && <Button size="small" disabled={busy || (!!k.userId && directory.execution && !directory.ready)} onClick={() => setEditing({ id: k.id, policy: k.policy!,
                      ...(k.userId && directory.execution && userFor(k)?.account && { providers: currentProviders(k) }) })}>策略</Button>}
                    {k.saved ? (
                      <Button size="small" disabled={!enabledKey(k)} onClick={() => void run(() => api.gateway.copyKey(server.id, k.id), '已复制，可以粘贴到客户端')}>复制 Key</Button>
                    ) : (
                      <Tooltip title={k.userId ? '本机未保存当前票据，可能已在其他电脑上轮换。需要时可进入用户归属管理重新轮换。' : '这把 Key 是以前（或在别的电脑上）签发的，本机没有保存，需要时请重新签发'}>
                        <Tag>未保存</Tag>
                      </Tooltip>
                    )}
                    {k.revokedAt ? (
                    <Space>
                      <Button size="small" onClick={() => onUpdateKey(k.id, { revoked: false }, '已恢复')}>恢复</Button>
                      <Popconfirm title="彻底删除这把 Key？" description="归属它的项目会变为未划拨，CloudCLI 里的对话不受影响。" onConfirm={() => void run(() => api.gateway.deleteKey(server.id, k.id), '已删除')}>
                        <Button size="small" danger>删除</Button>
                      </Popconfirm>
                    </Space>
                  ) : (
                    <Popconfirm title="撤销这把 Key？" description="使用它的客户端会立即断开，之后可以恢复。" onConfirm={() => onUpdateKey(k.id, { revoked: true }, '已撤销')}>
                      <Button size="small" danger>撤销</Button>
                    </Popconfirm>
                  )}
                  </Space>
                ),
              },
            ]}
          />
          <Modal open={!!guide} title={'会话提示词 · '+guide?.id} okText="保存" cancelText="取消" confirmLoading={busy}
            onCancel={()=>setGuide(undefined)} onOk={()=>guide && void run(async()=>{
              await api.gateway.updateKey(server.id,guide.id,{guidanceTemplate:guide.text,guidanceSession:guide.scope || undefined});
              setGuide(undefined);
            },'会话提示词已保存')}>
            <Input allowClear placeholder="留空应用于整把 Key，或粘贴指定会话 ID" value={guide?.scope}
              onChange={ev=>{
                if(!guide)return;
                const scope=ev.target.value.trim();
                setGuide({...guide,scope,text:scope?(Object.hasOwn(guide.key.sessionTemplates ?? {},scope)?guide.key.sessionTemplates![scope]!:''):guide.key.guidanceTemplate??''});
              }}/>
            {guide && Object.keys(guide.key.sessionTemplates??{}).map(scope=><Button size="small" key={scope} onClick={()=>setGuide({...guide,scope,text:guide.key.sessionTemplates![scope]!})}>{scope}</Button>)}
            <p>先选择范围再编辑，切换会重载内容。指定会话优先，清空后继承 Key 模板。Key 模板留空恢复内置说明。自定义内容会替换说明，建议保留默认占位符以免丢失本机连接步骤。不要填写密钥。</p>
            <p>{'{{default}} 内置说明 · {{project}} VPS 目录 · {{host}} 本机名 · {{folder}} 本机目录 · {{ssh}} 连接命令。无本机连接时后三项为空。'}</p>
            <Input.TextArea rows={8} maxLength={4000} showCount placeholder={'{{default}}\n请使用中文回复。'} value={guide?.text} onChange={ev=>guide && setGuide({...guide,text:ev.target.value})}/>
            <Button type="link" onClick={()=>guide && setGuide({...guide,text:''})}>恢复默认</Button>
          </Modal>
          <Modal centered width={584} styles={{ body: { maxHeight: 'calc(100dvh - 160px)', overflowY: 'auto', paddingRight: 10 } }} title={`Key 策略 · ${editing?.id ?? ''}`} open={!!editing} onCancel={() => setEditing(undefined)}
            okText="保存策略" cancelText="取消" confirmLoading={busy} okButtonProps={{ disabled: !policyKey }}
            onOk={() => editing && policyKey && void run(async () => {
              const providers = editing.providers;
              const changed = providers && (editing.policy.nativeOnly !== policyKey.policy?.nativeOnly ||
                [...providers].sort().join() !== [...currentProviders(policyKey)].sort().join());
              await api.gateway.updateKey(server.id, editing.id, { policy: editing.policy, ...(changed && { providers }) });
              setEditing(undefined);
            }, 'Key 策略已保存')}>
            {editing && <Space direction="vertical" size="middle" style={{ width: '100%' }}>
              <Alert type="warning" showIcon message="同一 Linux 账号只能用于互相信任的成员。工作区写入限制不隔离文件读取。"
                description="更改本机控制将断开该 Key 的连接。收紧权限前请先停止运行、取消已有定时消息，并单独核对 Claude 和 Antigravity 开关。" />
              <Checkbox checked={!!editing.policy.nativeOnly} disabled={modeLocked} onChange={(e) => {
                const policy = e.target.checked
                  ? { ...editing.policy, nativeOnly: true, host: false, native: true, nativeFullAccess: undefined, codexWorkspaceOnly: true }
                  : { ...editing.policy, nativeOnly: false,
                      native: editing.policy.native && (!mappedPolicy || (engines.includes('native') && engines.includes('codex'))),
                      restrictReads: undefined, nativeFullAccess: undefined, publicSkills: undefined, personalSkills: undefined, codexWorkspaceOnly: true };
                const available = allowedProviders(policyOwner, policy);
                setEditing({ ...editing, policy, providers: editing.providers?.filter(p => available.includes(p)) });
              }}>仅限原生 Codex，隐藏兼容会话与服务器额度</Checkbox>
              {editing.providers && <div className="usr-access">
                <strong>该 Key 的对话类型</strong>
                <div className="usr-note">{engines.length ? '在线引擎　' + engines.map(engine => engineLabels[engine]).join('、')
                  : '没有可核验的在线引擎。请在用户管理中刷新状态，仍可关闭已有授权。'}</div>
                {(editing.policy.nativeOnly ? (['codex'] as const) : ALL_PROVIDERS).map(provider => {
                  const on = editing.providers!.includes(provider);
                  const label = editing.policy.nativeOnly ? engineLabels.native : engineLabels[provider];
                  return <Checkbox key={provider} checked={on} disabled={!on && !availableProviders.includes(provider)}
                    onChange={e => setEditing({ ...editing, providers: e.target.checked ? [...editing.providers!, provider]
                      : editing.providers!.filter(p => p !== provider) })}>{label}</Checkbox>;
                })}
                {!editing.providers.length && <div className="usr-note">没有选中可用对话类型。这把 Key 暂时不能发起对话。</div>}
                {!editing.policy.nativeOnly && <div className="usr-note">兼容模式下，原生和 CloudCLI Codex 共用 Codex 开关。同时开放须分别验证两个引擎。退出仅原生模式会关闭公共、个人技能和项目外读取限制。</div>}
              </div>}
              {editing.policy.nativeOnly && <Alert type="info" showIcon
                message="仅显示本 Key 创建的托管项目和原生对话。请另外确保已开通 Codex。"
                description={mappedPolicy ? (canUseCompatibility ?
                  '取消仅原生模式后可选择已验证的兼容引擎。请重新核对每个开关，本机回连需另行授权。' :
                  '需在网关 0.55.0 及以上绑定 Linux 账号，且执行服务在线并已开放兼容引擎，才能退出仅原生模式。') :
                  '切入时尝试停止该 Key 的运行和排队任务并断开连接。已有定时消息请提前取消。退出后按下方开关生效。'} />}
              {editing.policy.nativeOnly && <Checkbox disabled={!!editing.policy.nativeFullAccess} checked={!!editing.policy.restrictReads}
                onChange={(e) => setEditing({ ...editing, policy: { ...editing.policy, restrictReads: e.target.checked || undefined, artifactCrossProject: e.target.checked ? undefined : editing.policy.artifactCrossProject,
                  publicSkills: e.target.checked ? undefined : editing.policy.publicSkills,
                  personalSkills: e.target.checked ? undefined : editing.policy.personalSkills,
                  projectSkills: e.target.checked ? undefined : editing.policy.projectSkills } })}>
                限制命令读取项目外文件（实验性）
              </Checkbox>}
              {editing.policy.restrictReads && <Alert type="info" showIcon message="仅请求项目和必要系统文件，禁用上传附件。"
                description="依赖 Codex 命名权限配置和系统沙箱。无法确认时拒绝执行。切换将停止任务并断开连接。此项不隔离模型、插件或服务账号。" />}
              {([
                ['codexWorkspaceOnly', '强制 Codex 仅写工作区，禁止提权审批'],
                ['host', '允许客户端登记本机 SSH 回连'],
                ['files', '允许只读浏览 VPS 项目文本及查看原生轮次差异'],
                ['native', '允许创建并运行原生 Codex 对话（预览）'],
              ] as const).map(([field, label]) => <Checkbox key={field} disabled={(editing.policy.nativeOnly && field !== 'files') ||
                  (mappedPolicy && field === 'host' && !editing.policy.host && !canUseCompatibility) ||
                  (mappedPolicy && field === 'native' && !editing.policy.native && !canGrantNative) ||
                  (field === 'codexWorkspaceOnly' && !!editing.policy.nativeFullAccess)} checked={editing.policy[field]}
                onChange={(e) => setEditing({ ...editing, policy: { ...editing.policy, [field]: e.target.checked,
                  ...(field === 'files' && !e.target.checked ? { artifactDownload: undefined, artifactPreview: undefined, artifactCrossProject: undefined } : {}),
                  ...(field === 'native' && !e.target.checked ? { nativeFullAccess: undefined } : {}) } })}>{label}</Checkbox>)}
              <ArtifactFields supported={!!status.version && !olderVersion(status.version, '0.53.0')}
                policy={editing.policy} update={policy => setEditing({ ...editing, policy })} />
              <SkillPermissions supported={directory.supported} record={policyKey}
                policy={editing.policy} update={policy => setEditing({ ...editing, policy })} />
              <Checkbox checked={!!editing.policy.projectSkills} disabled={!!editing.policy.restrictReads || !status.version || olderVersion(status.version, '0.49.0')}
                onChange={(e) => setEditing({ ...editing, policy: { ...editing.policy, projectSkills: e.target.checked || undefined } })}>
                允许管理 Codex 项目技能（可读取、新建和启停 VPS 项目内的技能）
              </Checkbox>
              <Checkbox checked={!!editing.policy.nativeFullAccess}
                disabled={!fullSupported || (!!editing.providers && !editing.policy.nativeFullAccess && !canGrantNative) || !editing.policy.native || !!editing.policy.restrictReads || (!editing.policy.nativeOnly && editing.policy.codexWorkspaceOnly)}
                onChange={(e) => setEditing({ ...editing, policy: { ...editing.policy,
                  nativeFullAccess: e.target.checked || undefined,
                  ...(editing.policy.nativeOnly ? { codexWorkspaceOnly: !e.target.checked } : {}),
                } })}>允许原生 Codex 完全放行（Full Access）</Checkbox>
              {editing.policy.nativeFullAccess
                ? <Alert type="warning" showIcon message="这把 Key 可在 VPS 上以工作账户的全部权限执行命令"
                    description="仅用于可信个人 Key。持有者可直接请求关闭沙箱和逐项审批，可能访问其他项目、密钥和网络。客户端仍需选择完全放行。撤销时会取消相关排队任务并请求停止运行中的全权限任务。" />
                : <Typography.Text type="secondary">{!fullSupported ? '请先更新网关至 0.42.0。' :
                    !editing.policy.native ? '请先允许原生 Codex 对话。' : editing.policy.restrictReads ? '限制项目外读取时无法完全放行。' :
                    editing.policy.nativeOnly ? '此处授权会解除强制工作区限制，仍然只开放原生对话。关闭授权将恢复限制。' :
                    editing.policy.codexWorkspaceOnly ? '强制仅写工作区时无法完全放行。' : '只给可信个人 Key 开放此权限。'}</Typography.Text>}
              <Typography.Text type="secondary">关闭 SSH 不会抹去历史中的路径。原生对话在 VPS 执行，默认使用工作区写入。</Typography.Text>
            </Space>}
          </Modal>
          <Modal open={keyIdsOpen} title="Key ID" footer={null} onCancel={() => setKeyIdsOpen(false)} width={640}>
            <Table<GatewayKeyView>
              size="small"
              rowKey="id"
              dataSource={keys}
              pagination={false}
              columns={[
                { title: '备注', dataIndex: 'note', render: (v: string) => v || <Typography.Text type="secondary">（无备注）</Typography.Text> },
                { title: 'Key ID', dataIndex: 'id', render: (v: string) => <Typography.Text code copyable={{ tooltips: ['复制', '已复制'] }}>{v}</Typography.Text> },
                { title: '状态', width: 108, render: (_, k) => keyState(k) },
              ]}
            />
          </Modal>
        </Card>
      )}

      {usable && status.version && !olderVersion(status.version, '0.4.0') && <UsageCard serverId={server.id} directory={directory} />}

      {usable && (
        <Card
          size="small"
          title="CloudCLI 项目归属"
          extra={<Button onClick={() => void run(async () => setProjects(await api.gateway.projects(server.id)))}>{projects ? '刷新' : '加载项目'}</Button>}
        >
          <Typography.Paragraph type="secondary">把项目划给某把 Key 后，用这把 Key 的客户端就能看到它，并接着里面的对话继续聊。一个项目同一时间只属于一把 Key。{directory.execution && '仅列出本次响应的服务。缺少项目时请先检查用户是否启用、执行服务是否在线。独立执行服务的项目只能归还原 Key，移交须先迁移。'}</Typography.Paragraph>
          {projects && (
            <Table<CloudProjectView>
              size="small"
              rowKey={p => p.path}
              dataSource={projects}
              pagination={{ pageSize: 15, hideOnSinglePage: true }}
              columns={[
                { title: '项目', dataIndex: 'displayName' },
                { title: '对话', dataIndex: 'sessions', width: 70 },
                { title: '目录', dataIndex: 'path', ellipsis: true, render: (v: string) => <Typography.Text type="secondary" style={{ fontSize: 12 }}>{v}</Typography.Text> },
                {
                  title: '归属 Key',
                  width: 240,
                  render: (_, p) => (
                    <Select
                      size="small"
                      style={{ width: 220 }}
                      value={p.owner ?? '__none'}
                      disabled={busy || (directory.supported && !directory.ready)}
                      options={[{ value: '__none', label: '未划拨' }, ...keys.filter((k) => {
                        if (k.id === p.owner) return true;
                        if (k.revokedAt) return false;
                        if (p.executionKeyId) return p.executionKeyId === k.id;
                        if (!k.userId) return true;
                        return !userFor(k)?.account && p.path.replaceAll('\\', '/').split('/').at(-2) === k.id;
                      }).map((k) => ({ value: k.id, label: k.note ? `${k.note}（${k.id.slice(0, 8)}）` : k.id }))]}
                      onChange={(next) =>
                        void run(async () => {
                          if (p.owner) await api.gateway.unassign(server.id, p.owner, p.path);
                          if (next !== '__none') await api.gateway.assign(server.id, next, p.path);
                          setProjects(await api.gateway.projects(server.id));
                        }, next === '__none' ? `已取消划拨` : `已划给 ${keyNote(next)}`)
                      }
                    />
                  ),
                },
              ]}
            />
          )}
        </Card>
      )}

      <InstallDialog open={installing} server={server} status={status} onClose={() => setInstalling(false)} onDone={() => void onRefresh().catch(() => undefined)} />
      {issuing && <IssueDialog server={server} directory={directory} onClose={() => setIssuing(false)} onDone={refreshDirectory} />}
      {record && directory.supported && <KeyUserDialog key={record.id} server={server} record={record}
        directory={directory} close={() => setMaintaining(undefined)} refresh={refreshDirectory} />}
    </Space>
  );
}

function NoteEditor({ value, onSave }: { value: string; onSave(v: string): void }) {
  return (
    <Typography.Text
      style={{ maxWidth: 120 }}
      ellipsis={{ tooltip: value || undefined }}
      editable={{ onChange: (v) => v !== value && onSave(v.slice(0, 120)), tooltip: '修改备注', text: value }}
    >
      {value || '（无备注）'}
    </Typography.Text>
  );
}

/** 内存保护的开关与百分比；0 = 关闭（网关 0.43.0 起） */
function MemoryLimit({ value = 0, onChange }: { value?: number; onChange?(v: number): void }) {
  return (
    <Space>
      <Switch checked={value > 0} onChange={(on) => onChange?.(on ? 80 : 0)} />
      {value > 0 && <InputNumber min={50} max={95} precision={0} value={value} addonAfter="%" style={{ width: 110 }} onChange={(v) => v && onChange?.(v)} />}
    </Space>
  );
}

/** 并发与排队：Claude、Codex 的并发数分开设（网关 0.28.0 起），Antigravity 也单独设（0.35.0 起）；更早的网关只有一组合算的并发数 */
function LimitsCard({ limits, onSave }: { limits: GatewayLimits; onSave(l: GatewayLimits): void }) {
  const [form] = Form.useForm<GatewayLimits>();
  const split = limits.codexTotal !== undefined;
  const agy = limits.agyTotal !== undefined;
  useEffect(() => form.setFieldsValue(limits), [limits.total, limits.perKey, limits.codexTotal, limits.codexPerKey, limits.agyTotal, limits.agyPerKey, limits.queue, limits.memoryPercent]);
  const row = (label: string, total: 'total' | 'codexTotal' | 'agyTotal', perKey: 'perKey' | 'codexPerKey' | 'agyPerKey') => (
    <Space size={0} wrap>
      <span style={{ display: 'inline-block', width: 84 }}>{label}</span>
      <Form.Item label="整机同时运行" name={total} rules={[{ required: true }]}><InputNumber min={1} max={100} /></Form.Item>
      <Form.Item label="单 Key 同时运行" name={perKey} rules={[{ required: true }]}><InputNumber min={1} max={100} /></Form.Item>
    </Space>
  );
  return (
    <Card size="small" title="并发与排队">
      <Form form={form} layout="inline" initialValues={limits} onFinish={onSave}>
        <Space direction="vertical" size={8}>
          {split ? (
            <>
              {row('Claude', 'total', 'perKey')}
              {row('Codex', 'codexTotal', 'codexPerKey')}
              {agy && row('Antigravity', 'agyTotal', 'agyPerKey')}
            </>
          ) : (
            <>
              {row('全部对话', 'total', 'perKey')}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>这台网关早于 0.28.0，Claude 和 Codex 合算并发；更新网关后可以分开设置。</Typography.Text>
            </>
          )}
          <Space wrap>
            <Form.Item label="排队上限" name="queue" rules={[{ required: true }]} extra={split ? (agy ? 'Claude、Codex、Antigravity 共用一个队列' : 'Claude、Codex 共用一个队列') : undefined}><InputNumber min={0} max={1000} /></Form.Item>
            {limits.memoryPercent !== undefined && (
              <Form.Item label="内存保护" name="memoryPercent" extra="内存占用到这个比例后，新消息先排队；正在运行的不受影响"><MemoryLimit /></Form.Item>
            )}
            <Form.Item><Button htmlType="submit">保存</Button></Form.Item>
          </Space>
        </Space>
      </Form>
    </Card>
  );
}

export function InstallDialog({ open, server, status, onClose, onDone }: { open: boolean; server: ServerView; status: GatewayStatusView; onClose(): void; onDone(): void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [needCreds, setNeedCreds] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; log?: string[] }>();
  useEffect(() => {
    if (open) setResult(undefined);
    if (!open || status.executionOnly) { setUsername(''); setPassword(''); setNeedCreds(false); }
  }, [open, status.executionOnly]);

  const start = async () => {
    if (status.blocked) return;
    setRunning(true);
    setResult(undefined);
    try {
      const creds = !status.executionOnly && username && password ? { username, password } : undefined;
      const r = await api.gateway.install(server.id, creds);
      setResult({ ok: true, text: `网关 ${r.version} 已运行：${r.origin}`, log: r.log });
      setNeedCreds(false);
      onDone();
    } catch (e) {
      const text = cleanError(e);
      if (!status.executionOnly && /CloudCLI 网页账户/.test(text)) setNeedCreds(true);
      setResult({ ok: false, text });
      onDone();
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      open={open}
      title={status.installed ? '更新网关' : '安装网关'}
      onCancel={running ? undefined : onClose}
      closable={!running}
      maskClosable={false}
      footer={
        result?.ok ? (
          <Button type="primary" onClick={onClose}>完成</Button>
        ) : (
          <Space>
            <Button onClick={onClose} disabled={running}>取消</Button>
            <Button type="primary" loading={running} disabled={!!status.blocked} onClick={() => void start()}>{running ? '正在安装…' : '开始'}</Button>
          </Space>
        )
      }
    >
      <Typography.Paragraph>
        将在 #{server.index} {server.host} 上安装 SmartRouter 网关 {status.bundledVersion}。默认使用 443 和 80 端口，已有端口与证书配置会保留。
        请先备份并排空任务。安装时会暂停派发。若新版本启动失败，网关将保持停用并保留恢复资料，需核验后手动恢复。
      </Typography.Paragraph>
      <Typography.Paragraph type="secondary">
        {status.executionOnly ? '服务器已配置独立控制模式。只为已映射且通过核验的 Linux 用户派发，不使用共享 CloudCLI 账户。' :
          '此网关使用共享 CloudCLI。若已配置网页账户，可留空并沿用现有信息。'}
      </Typography.Paragraph>
      {!status.executionOnly && (needCreds || !status.installed) && (
        <Space direction="vertical" style={{ width: '100%', marginBottom: 12 }}>
          <Input placeholder="CloudCLI 网页用户名（可选）" value={username} onChange={(e) => setUsername(e.target.value)} />
          <Input.Password placeholder="CloudCLI 网页密码（可选）" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
        </Space>
      )}
      {status.installed && status.version && olderVersion(status.version, '0.18.0') && (
        <Alert type="warning" showIcon style={{ marginBottom: 12 }} message="这次更新会换掉网关的连接方式：更新后旧 Key 失效，需要在 Key 列表里重新复制、到客户端重新粘贴（项目和对话都保留），客户端也要升级到 1.4。" />
      )}
      {result && <Alert type={result.ok ? 'success' : 'error'} showIcon message={result.text} style={{ whiteSpace: 'pre-wrap' }} />}
      {result?.log && result.log.length > 0 && (
        <pre style={{ marginTop: 8, maxHeight: 200, overflow: 'auto', fontSize: 12, background: '#fafafa', padding: 8 }}>{result.log.join('\n')}</pre>
      )}
    </Modal>
  );
}

function IssueDialog({ server, directory, onClose, onDone }: { server: ServerView; directory: Directory; onClose(): void; onDone(): void }) {
  const { message } = AntApp.useApp();
  const [note, setNote] = useState('');
  const [name, setName] = useState('#' + server.index + ' ' + server.host);
  const [owner, choose] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<IssuedKey>();
  const options = userOptions(directory.value);
  const required = directory.supported && !!options.length;
  const disabled = busy || (directory.supported && !directory.ready) ||
    (required && !options.some(u => u.value === owner && !u.disabled));
  const issue = async () => {
    if (disabled) return;
    setBusy(true);
    try {
      setIssued(await api.gateway.issue(server.id, note.trim(), name.trim(), required ? owner : undefined));
      onDone();
    } catch (e) {
      message.error(cleanError(e));
      void directory.reload();
    } finally { setBusy(false); }
  };

  return (
    <Modal open centered title={issued ? 'Key 已签发' : '签发 Key'} onCancel={onClose}
      mask={{ closable: false }} keyboard={!busy && !issued} closable={!busy && !issued}
      footer={issued ? <Button type="primary" onClick={onClose}>我已保存，关闭</Button> : <Space>
        <Button onClick={onClose} disabled={busy}>取消</Button>
        <Button type="primary" disabled={disabled} loading={busy} onClick={() => void issue()}>签发</Button>
      </Space>}>
      {issued ? <TicketView issued={issued} /> : <div className="usr-body">
        {directory.supported && (directory.error
          ? <Alert type="error" title={directory.error} action={<Button onClick={() => void directory.reload()}>重新读取</Button>} />
          : required ? <>
            <Select aria-label="签发给用户" placeholder="请选择所属用户" options={options} showSearch={{ optionFilterProp: 'label' }}
              disabled={busy} value={owner} onChange={choose} />
            <div className="usr-note">{options.some(u => !u.disabled)
              ? '新 Key 初始仅开放原生 Codex，本机回连和技能权限关闭。'
              : '没有已启用的用户，请先到用户管理中启用或创建用户。'}</div>
          </> : <Alert type="info" showIcon title="还没有用户，此次仍按旧方式签发。若要使用个人或公共技能，请先创建用户。" />)}
        <Input placeholder="备注，例如：我的笔记本" value={note} disabled={busy} maxLength={120} onChange={e => setNote(e.target.value)} />
        <Input placeholder="在客户端显示的服务器名称" value={name} disabled={busy} maxLength={40} onChange={e => setName(e.target.value)} />
      </div>}
    </Modal>
  );
}

/** 一把 Key 当前的运行情况：运行中 / 排队 / 只剩后台任务；都没有显示"空闲"。鼠标放上去显示各是哪种对话（网关 0.48.0 起）。 */
function RuntimeTags({ runtime }: { runtime?: KeyRuntime }) {
  if (!runtime || runtime.active + runtime.queued + runtime.background === 0) return <Typography.Text type="secondary">空闲</Typography.Text>;
  const b = runtime.byProvider;
  const kinds = (what: 'active' | 'queued' | 'background') => b && PROVIDER_ITEMS.filter((p) => b[p.id]?.[what]).map((p) => `${p.label} ${b[p.id][what]}`).join(' · ');
  return (
    <Space size={4} wrap>
      {runtime.active > 0 && <Tooltip title={kinds('active')}><Tag color="processing">运行中 {runtime.active}</Tag></Tooltip>}
      {runtime.queued > 0 && <Tooltip title={kinds('queued')}><Tag color="orange">排队 {runtime.queued}</Tag></Tooltip>}
      {runtime.background > 0 && <Tooltip title={kinds('background')}><Tag color="purple">后台任务 {runtime.background}</Tag></Tooltip>}
    </Space>
  );
}

function tlsTag(tls: NonNullable<GatewayStatusView['tls']>) {
  if (tls.state === 'ok') return <Tag color="green">Let's Encrypt · 有效期至 {tls.notAfter ? new Date(tls.notAfter).toLocaleString() : '—'}</Tag>;
  if (tls.state === 'pending') return <Tag color="blue">正在申请</Tag>;
  return <Tag color="red">申请失败</Tag>;
}

const PROVIDER_ITEMS: Array<{ id: KeyProvider; label: string; icon: ReactNode }> = [
  { id: 'claude', label: 'Claude', icon: <ClaudeFilled /> },
  { id: 'codex', label: 'Codex', icon: <OpenAIOutlined /> },
  { id: 'agy', label: 'Antigravity', icon: <GeminiFilled /> },
];
const ALL_PROVIDERS: KeyProvider[] = PROVIDER_ITEMS.map((p) => p.id);

/** 这把 Key 能用的对话类型：亮 = 已开通，灰 = 未开通，点一下切换。全关时 Key 仍能连上、看项目和历史，只是不能对话。 */
function KeyProviders({ available, allowed, value, disabled, hint, onChange }: { available: KeyProvider[]; allowed?: KeyProvider[]; value: KeyProvider[]; disabled: boolean; hint?: string; onChange(next: KeyProvider[], done: string): void }) {
  return (
    <Space size={4}>
      {PROVIDER_ITEMS.filter(({ id }) => available.includes(id)).map(({ id, label, icon }) => {
        const on = value.includes(id);
        const unavailable = allowed && !allowed.includes(id);
        const next = on ? value.filter((p) => p !== id) : available.filter((p) => p === id || value.includes(p));
        return (
          <Tooltip key={id} title={hint ?? (unavailable ? label + (on ? ' 未验证或离线，点击关闭已有授权' : ' 未验证或离线，无法开通') : `${label}：${on ? '已开通，点击关闭' : '未开通，点击开通'}`)}>
            <span>
              <button
                type="button"
                className={`key-provider ${id}${on ? ' on' : ''}`}
                aria-label={label}
                aria-pressed={on}
                disabled={disabled || (!on && unavailable)}
                onClick={() => onChange(next, next.length ? `已${on ? '关闭' : '开通'} ${label}` : `已关闭 ${label}，这把 Key 现在不能对话（仍能连上、查看项目和历史）`)}
              >
                {icon}
              </button>
            </span>
          </Tooltip>
        );
      })}
    </Space>
  );
}

function olderVersion(a: string, b: string) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  return false;
}

const yuan = (v: number) => `¥${v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(3)}`;
const tok = (v: number) => (v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : String(v));
const all = (t: { input: number; output: number; cacheRead: number; cacheWrite: number }) => t.input + t.output + t.cacheRead + t.cacheWrite;

/** 一把 Key 每天的费用：柱高按这段时间里最高的一天缩放，悬停看当天明细。 */
function DailyBars({ days }: { days: Array<UsageTotals & { date: string }> }) {
  const amount = (d: UsageTotals) => d.costCny;
  const max = Math.max(0, ...days.map(amount));
  if (!days.length || max <= 0) return <Typography.Text type="secondary">这段时间没有用量</Typography.Text>;
  return (
    <div className="daily">
      <div className="daily-bars">
        {days.map((d) => (
          <Tooltip key={d.date} title={`${d.date}：${yuan(d.costCny)} · ${tok(all(d))} tokens · ${d.requests} 次`}>
            <div className="daily-col">
              <i style={{ height: `${(100 * amount(d)) / max}%` }} />
            </div>
          </Tooltip>
        ))}
      </div>
      <div className="daily-axis">
        <span>{days[0]!.date.slice(5)}</span>
        <span>最高一天 {yuan(max)}</span>
        <span>{days[days.length - 1]!.date.slice(5)}</span>
      </div>
    </div>
  );
}

type UsageKey = GatewayUsageView['keys'][number];
type UsageRow = { rid: string; key: UsageKey; provider: KeyProvider; first: boolean; totals: UsageTotals; byDay?: Array<UsageTotals & { date: string }> };
const ZERO: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, costUsd: 0, costCny: 0 };

/** 每把 Key 拆成 Claude、Codex、Antigravity 各一行（网关还不统计的那一家没有这一行）。 */
function usageRows(data: GatewayUsageView): UsageRow[] {
  return data.keys.flatMap((k) => [
    { rid: `${k.id}:claude`, key: k, provider: 'claude' as const, first: true, totals: k.totals, byDay: k.byDay },
    ...(data.codex ? [{ rid: `${k.id}:codex`, key: k, provider: 'codex' as const, first: false, totals: k.codex?.totals ?? ZERO, byDay: k.codex?.byDay }] : []),
    ...(data.agy ? [{ rid: `${k.id}:agy`, key: k, provider: 'agy' as const, first: false, totals: k.agy?.totals ?? ZERO, byDay: k.agy?.byDay }] : []),
  ]);
}

/** 这台服务器的 Token 用量：按 Key 汇总，按官方 API 标准价折算人民币（1 美元 = 7 元）。 */
function UsageCard({ serverId, directory }: { serverId: string; directory: Directory }) {
  const { message } = AntApp.useApp();
  const [days, setDays] = useState(30);
  const [data, setData] = useState<GatewayUsageView>();
  const [error, setError] = useState<string>();
  const request = useRef(0);
  const load = (d: number) => {
    const seq = ++request.current;
    setError(undefined);
    setData(undefined);
    api.gateway.usage(serverId, d).then(next => {
      if (request.current === seq) setData(next);
    }, e => {
      if (request.current === seq) setError(cleanError(e));
    });
  };
  useEffect(() => {
    load(days);
    return () => { request.current++; };
  }, [serverId, days]);
  const reset = async (keyId: string) => {
    try {
      await api.gateway.resetUsage(serverId, keyId);
      message.success('已归零');
      load(days);
    } catch (e) {
      message.error(cleanError(e));
    }
  };
  return (
    <Card
      size="small"
      title="Token 用量"
      extra={
        <Space>
          <Select size="small" value={days} onChange={setDays} options={[{ value: 1, label: '今天' }, { value: 7, label: '近 7 天' }, { value: 30, label: '近 30 天' }, { value: 90, label: '近 90 天' }]} />
          <Button size="small" icon={<ReloadOutlined />} onClick={() => load(days)} />
        </Space>
      }
    >
      {error && <Alert type="error" showIcon message={error} />}
      {!data && !error && <Spin />}
      {data && (
        <>
          {data.codex ? (
            <Descriptions size="small" column={data.agy ? 3 : 2}>
              <Descriptions.Item label="Claude 费用">{yuan(data.totals.costCny)}</Descriptions.Item>
              <Descriptions.Item label="Codex 费用">{yuan(data.codex.totals.costCny)}</Descriptions.Item>
              {data.agy && <Descriptions.Item label="Antigravity 费用">{yuan(data.agy.totals.costCny)}</Descriptions.Item>}
            </Descriptions>
          ) : (
            <Descriptions size="small" column={3}>
              <Descriptions.Item label="合计费用">{yuan(data.totals.costCny)}</Descriptions.Item>
              <Descriptions.Item label="Token">{tok(all(data.totals))}</Descriptions.Item>
              <Descriptions.Item label="请求">{data.totals.requests}</Descriptions.Item>
            </Descriptions>
          )}
          {directory.execution && !!data.users?.length && <>
            <div className="usr-row usr-usage">
              <strong>按用户汇总</strong>
              <span className="usr-note">合计用户名下所有 Key 和引擎，轮换票据保留历史用量。</span>
            </div>
            {data.users.some(row => row.incomplete) && <Alert type="warning" showIcon
              title="部分用户的执行服务离线或暂不可用。汇总只包括已取得的用量，请恢复服务后刷新。" />}
            <Table<UserUsageView> size="small" rowKey="id" pagination={false} dataSource={data.users}
              scroll={{ x: 560 }}
              columns={[
                { title: '用户', render: (_, row) => <Space direction="vertical" size={0}>
                  <Typography.Text style={{ maxWidth: 145 }} ellipsis={{ tooltip: row.id }}>
                    {directory.value?.users.find(u => u.id === row.id)?.name ?? row.id}
                  </Typography.Text>
                  {row.incomplete && <Tag color="orange">数据不全</Tag>}
                </Space> },
                { title: '今日请求', render: (_, row) => userTotals(row, 'today').requests },
                { title: '今日 Token', render: (_, row) => tok(userTotals(row, 'today').tokens) },
                { title: '区间请求', render: (_, row) => userTotals(row, 'totals').requests },
                { title: '区间 Token', render: (_, row) => tok(userTotals(row, 'totals').tokens) },
                { title: '区间费用', render: (_, row) => yuan(userTotals(row, 'totals').cost) },
              ]} />
            <div className="usr-usage"><strong>按 Key 明细</strong></div>
          </>}
          <Table<UsageRow>
            scroll={{ x: 700 }}
            size="small"
            rowKey="rid"
            pagination={false}
            dataSource={usageRows(data)}
            rowClassName={(r) => (r.first && data.codex ? 'key-usage-first' : '')}
            expandable={{
              // 每行（Claude / Codex）的每日费用柱状图，默认收起；只看"今天"时只有一天，不画
              rowExpandable: (r) => data.days > 1 && (r.provider === 'claude' || r.totals.requests > 0),
              expandedRowRender: (r) =>
                r.byDay ? <DailyBars days={r.byDay} /> : <Typography.Text type="secondary">网关更新到 0.23.0 后才能显示每日用量</Typography.Text>,
            }}
            columns={[
              {
                title: 'Key',
                width: 140,
                render: (_, r) =>
                  r.first && (
                    <Space direction="vertical" size={0}>
                      <Space size={4}>
                        <Typography.Text style={{ maxWidth: 120 }} ellipsis={{ tooltip: r.key.note || r.key.id }}>{r.key.note || r.key.id}</Typography.Text>
                        {r.key.revoked && <Tag color="red">已撤销</Tag>}
                      </Space>
                      {r.key.usageResetAt && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{new Date(r.key.usageResetAt).toLocaleString()} 归零后</Typography.Text>}
                    </Space>
                  ),
              },
              ...(data.codex
                ? [
                    {
                      title: '类型',
                      render: (_: unknown, r: UsageRow) =>
                        r.provider === 'claude' ? (
                          <span className="usage-provider"><ClaudeFilled style={{ color: '#d97757' }} />Claude</span>
                        ) : r.provider === 'agy' ? (
                          <span className="usage-provider"><GeminiFilled style={{ color: '#4a8af4' }} />Antigravity</span>
                        ) : (
                          <span className="usage-provider"><OpenAIOutlined />Codex</span>
                        ),
                    },
                  ]
                : []),
              { title: '输入', render: (_, r) => tok(r.totals.input) },
              { title: '输出', render: (_, r) => tok(r.totals.output) },
              { title: '缓存读', render: (_, r) => tok(r.totals.cacheRead) },
              { title: '缓存写', render: (_, r) => tok(r.totals.cacheWrite) },
              { title: '请求', render: (_, r) => r.totals.requests },
              { title: '费用', render: (_, r) => (r.provider !== 'claude' && !r.totals.requests ? '—' : yuan(r.totals.costCny)) },
              {
                title: '',
                render: (_, r) =>
                  r.first && (
                    <Popconfirm
                      title="把这把 Key 的已用额度归零？"
                      description="之前的用量不再计入（对话记录不受影响），客户端里这把 Key 看到的用量也从零开始。"
                      onConfirm={() => void reset(r.key.id)}
                    >
                      <Button size="small">归零</Button>
                    </Popconfirm>
                  ),
              },
            ]}
          />
          <Typography.Paragraph type="secondary" style={{ marginTop: 8, fontSize: 12, marginBottom: 0 }}>
            {data.codex ? `Claude 按 Anthropic、Codex 按 OpenAI 的官方 API 标准价折算${data.agy ? '，Antigravity 里的 Gemini 模型按 Google、Claude 模型按 Anthropic 的价格' : ''}` : '按 Claude 官方 API 标准价折算'}，汇率固定 1 美元 = {data.rate} 元。只统计划给各 Key 的项目；归零过的 Key 只算归零之后的用量。
            {data.codex && ` 每把 Key 分 ${data.agy ? 'Claude、Codex、Antigravity 三' : 'Claude、Codex 两'}行，点行首的加号看每日费用。实际用的是订阅，并不按此计费，数字用于了解用量规模。`}
            {[...data.unpricedModels, ...(data.codex?.unpricedModels ?? []), ...(data.agy?.unpricedModels ?? [])].length > 0 && ` 未知价格的模型：${[...data.unpricedModels, ...(data.codex?.unpricedModels ?? []), ...(data.agy?.unpricedModels ?? [])].join('、')}。`}
          </Typography.Paragraph>
        </>
      )}
    </Card>
  );
}

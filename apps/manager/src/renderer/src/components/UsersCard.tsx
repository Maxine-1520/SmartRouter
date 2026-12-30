import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App, Button, Card, Empty, Input, Modal, Space, Spin, Switch, Tag, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { GatewayKeyView, ServerView } from '@shared/types';
import { EXECUTION_MIN_VERSION, hardLimits, supportsExecution, supportsUsers, toMutation, userLimitBounds, USERS_MIN_VERSION,
  type GatewayUser, type GatewayUsers, type UserMutation } from '@shared/users';
import { engineLabels, fields, initialLimits, limitLabels, readLimits, stateLabels } from '../executionDraft';
import { PublicSkillsDialog } from './PublicSkillsDialog';

const api = window.claudefans.gateway;
type Server = Pick<ServerView, 'id' | 'host' | 'index'>;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** 一台服务器对应一份快照。保存、签发或轮换后重新取得用户版本，忽略迟到的旧应答。 */
export function useGatewayUsers(id: string, version?: string) {
  const supported = supportsUsers(version);
  const [value, setValue] = useState<GatewayUsers>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const apply = (next: GatewayUsers) => {
    seq.current++;
    setError('');
    setLoading(false);
    setValue(next);
  };
  const reload = async () => {
    if (!supported) return;
    const n = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const next = await api.users(id);
      if (n !== seq.current) return;
      apply(next);
      return next;
    } catch (e) {
      if (n === seq.current) setError(clean(e));
    } finally { if (n === seq.current) setLoading(false); }
  };
  useEffect(() => {
    setValue(undefined);
    setError('');
    const timer = supported ? setTimeout(() => void reload(), 0) : undefined;
    return () => { clearTimeout(timer); seq.current++; };
  }, [id, version]);
  return { supported, execution: supportsExecution(version), value, loading, error, apply, reload, ready: !!value && !error && !loading };
}

export type Directory = ReturnType<typeof useGatewayUsers>;
export const userOptions = (directory?: GatewayUsers) => (directory?.users ?? []).map(u => ({
  value: u.id, label: u.name + ' · ' + u.id + (!u.enabled ? ' · 已停用' : ''), disabled: !u.enabled,
}));

interface Props {
  server: Server;
  directory: Directory;
  keys: GatewayKeyView[];
  refresh(): void;
}

export function UsersCard(props: Props) {
  const { server, directory: d, keys } = props;
  const [panel, setPanel] = useState<'users' | 'skills'>();
  const value = d.value;
  return <Card size="small" title="用户与技能" extra={d.supported &&
    <Button type="text" aria-label="刷新用户" loading={d.loading} icon={<ReloadOutlined />} onClick={() => void d.reload()} />}>
    {!d.supported ? <Typography.Text type="secondary">升级至网关 {USERS_MIN_VERSION} 后可管理用户、绑定 Key 和发布公共技能。原有 Key 保持原配置。</Typography.Text> : <>
      <div className="usr-row">
        <div>
          {value ? <div>用户 {value.users.length} 位　启用 {value.users.filter(u => u.enabled).length} 位　未绑定 Key {keys.filter(k => !k.userId).length} 把</div>
            : d.loading && <Spin size="small" />}
          <div className="usr-note">{d.execution ? '可按用户查看执行服务，限制多把 Key 的总并发和资源。' : '每位用户可持有多把 Key。个人技能随用户保留，项目需单独划拨。'}</div>
        </div>
        <Space wrap>
          <Button disabled={!d.ready} onClick={() => setPanel('users')}>用户管理</Button>
          <Button onClick={() => setPanel('skills')}>公共技能</Button>
        </Space>
      </div>
      {d.error && <Alert type="error" showIcon title={d.error} action={<Button size="small" onClick={() => void d.reload()}>重新读取</Button>} />}
      {panel === 'users' && value && <UsersDialog {...props} initial={value} close={() => setPanel(undefined)} />}
      {panel === 'skills' && <PublicSkillsDialog server={server} close={() => setPanel(undefined)} />}
    </>}
  </Card>;
}

function initialDraft(data: GatewayUsers, user?: GatewayUser): UserMutation {
  return {
    revision: data.revision, userId: user?.id, name: user?.name ?? '', enabled: user?.enabled ?? true,
    account: user?.account, limits: user?.limits ?? {},
  };
}

function WorkerStatus({ user }: { user: GatewayUser }) {
  const state = user.execution ?? (!user.account ? { state: user.enabled ? 'shared' as const : 'disabled' as const } : undefined);
  if (!state) return <div className="usr-note">暂未取得执行状态，请重新读取。</div>;
  return <div className="usr-access">
    <div className="usr-row">
      <strong>当前执行环境</strong>
      <Space wrap><Tag color={state.state === 'online' ? 'green' : ['offline', 'pending'].includes(state.state) ? 'orange' : undefined}>
        {stateLabels[state.state]}</Tag>{state.uid && <code>UID {state.uid}</code>}</Space>
    </div>
    {user.account && <div className="usr-note">已验证引擎　{state.engines?.map(engine => engineLabels[engine]).join('、') || '暂无'}
      {state.state !== 'online' && '。仅在线时可新增兼容引擎或本机回连授权。'}</div>}
  </div>;
}

function UsersDialog({ server, directory, keys, initial, close, refresh }: Props & { initial: GatewayUsers; close(): void }) {
  const { modal, message } = App.useApp();
  const [data, setData] = useState(initial);
  const [draft, edit] = useState(() => initialDraft(initial, initial.users[0]));
  const [limits, setLimits] = useState(() => initialLimits(initial.users[0]?.limits));
  const reset = (next: GatewayUsers, current?: GatewayUser) => {
    setData(next);
    edit(initialDraft(next, current));
    setLimits(initialLimits(current?.limits));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const user = data.users.find(u => u.id === draft.userId);
  const owned = user ? keys.filter(k => k.userId === user.id) : [];
  const original = initialLimits(user?.limits);
  const limitsChanged = directory.execution && fields.some(field => limits[field] !== original[field]);
  const hardChanged = directory.execution && hardLimits.some(field => limits[field] !== original[field]);
  const dirty = limitsChanged || JSON.stringify(draft) !== JSON.stringify(initialDraft(data, user));
  const mutation = () => toMutation(directory.execution ? { ...draft, limits: readLimits(limits, draft.account) } : draft);
  let invalid = '';
  try { mutation(); } catch (e) { invalid = clean(e); }

  const discard = (action: () => void) => {
    if (busy) return;
    if (!dirty) return action();
    modal.confirm({ title: '放弃尚未保存的用户修改？', okText: '放弃修改', cancelText: '继续编辑', onOk: action });
  };
  const select = (next?: GatewayUser) => discard(() => { setError(''); reset(data, next); });
  const reload = () => discard(async () => {
    const fresh = await directory.reload();
    if (!fresh) return;
    setError('');
    reset(fresh, fresh.users.find(u => u.id === draft.userId) ?? fresh.users[0]);
  });
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const next = await api.saveUser(server.id, mutation());
      const saved = next.users.find(u => user ? u.id === user.id : !data.users.some(old => old.id === u.id));
      directory.apply(next);
      reset(next, saved);
      refresh();
      if (directory.execution) {
        const fresh = await directory.reload();
        if (fresh && fresh.revision >= next.revision) reset(fresh, fresh.users.find(row => row.id === saved?.id));
      }
      message.success(user ? '用户设置已保存' : '用户已创建');
    } catch (e) { setError(clean(e) + '。已保留草稿，请核对后重试。'); }
    finally { setBusy(false); }
  };
  const pending = busy || directory.loading;
  const frozen = user?.migration === 'pending';
  const submit = () => {
    if (pending || frozen || invalid || !dirty) return;
    const warnings = [
      user?.enabled && !draft.enabled && '停用后该用户的 ' + owned.length + ' 把 Key 将无法访问，现有连接和任务会受到影响。',
      user && user.account !== draft.account && '修改 Linux 账号会影响该用户的所有 Key，已有项目或回连时需先迁移。',
      hardChanged && 'CPU、内存或磁盘限制变更后，请同步更新 Linux 执行服务。配置不一致期间将拒绝派发，更新部署会停止该用户的所有任务。',
      user && limitsChanged && !hardChanged && '修改并发数会影响该用户所有 Key 的连接和任务。',
      !data.users.length && '创建首位用户后，今后签发 Key 都必须选择已启用的用户。旧 Key 不会自动归入该用户。',
    ].filter(Boolean);
    if (!warnings.length) return void save();
    modal.confirm({ title: '确认保存用户设置？', content: warnings.join(' '), okText: '确认保存', cancelText: '返回检查',
      okButtonProps: { danger: !!user?.enabled && !draft.enabled }, onOk: save });
  };
  return <Modal open centered width={810} title={'用户管理 · #' + server.index + ' ' + server.host}
    okText={user ? '保存用户' : '创建用户'} cancelText="关闭" confirmLoading={busy}
    okButtonProps={{ disabled: pending || frozen || !dirty || !!invalid }} cancelButtonProps={{ disabled: pending }}
    closable={!pending} mask={{ closable: false }} keyboard={!pending} onCancel={() => discard(close)} onOk={submit}>
    <div className="usr-body">
      <div className="usr-row">
        <span>用户版本 {data.revision} {dirty && <Tag color="orange">尚未保存</Tag>}</span>
        <Button size="small" icon={<ReloadOutlined />} onClick={reload} loading={directory.loading} disabled={busy}>重新读取</Button>
      </div>
      <div className="usr-split" inert={pending}>
        <aside>
          <Button icon={<PlusOutlined />} onClick={() => select()}>新增用户</Button>
          <div className="usr-items">
            {data.users.map(row => <button type="button" key={row.id} aria-pressed={row.id === draft.userId} onClick={() => select(row)}>
              <strong title={row.name}>{row.name}</strong><small>{row.migration === 'pending' ? '待恢复' : row.enabled ? '启用' : '停用'} · {keys.filter(k => k.userId === row.id).length} 把 Key</small>
            </button>)}
            {!data.users.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无用户" />}
          </div>
        </aside>
        <div className="usr-form">
          <div className="usr-row">
            <strong>{user ? '编辑用户' : '新建用户'}</strong>
            <Space><Switch aria-label="启用用户" disabled={frozen} checked={draft.enabled} onChange={enabled => edit({ ...draft, enabled })} />{draft.enabled ? '启用' : '停用'}</Space>
          </div>
          {frozen && <Alert type="warning" showIcon title="此用户已停用，需在服务器核验迁移恢复记录后再启用。" />}
          {user && <Typography.Text type="secondary">用户 ID　<Typography.Text code copyable>{user.id}</Typography.Text></Typography.Text>}
          <label>用户名<Input aria-label="用户名" disabled={frozen} placeholder="输入便于识别的名称" value={draft.name} maxLength={60}
            onChange={e => edit({ ...draft, name: e.target.value })} /></label>
          <label>Linux 账号（可选）<Input aria-label="Linux 账号" disabled={!!user?.migration} placeholder="未部署独立执行服务时请留空" value={draft.account ?? ''}
            onChange={e => edit({ ...draft, account: e.target.value || undefined })} /></label>
          {directory.execution && user && <WorkerStatus user={user} />}
          {draft.account && directory.execution
            ? <div className="usr-note">保存账号仅登记映射。请在 Linux 部署独立执行服务，并逐个验证引擎的独立登录。执行服务未就绪或资源配置不一致时，网关将拒绝派发。</div>
            : <Alert type={draft.account ? 'warning' : 'info'} showIcon
                title={draft.account ? '执行服务未就绪时，将拒绝运行。' : '当前仅按用户区分应用内权限。'}
                description="填写账号仅记录映射，不会创建 Linux 账户。共享系统账号的成员应互相信任，不能保证系统级文件隔离。" />}
          {directory.execution ? <div className="usr-access">
            <div className="usr-row"><strong>用户资源上限</strong><span className="usr-note">留空表示不额外限制</span></div>
            <div className="usr-resources">
              {fields.map(field => <label key={field}>{limitLabels[field]}
                <Input aria-label={limitLabels[field]} inputMode="numeric" value={limits[field]} maxLength={12}
                  placeholder={userLimitBounds[field].join(' – ')}
                  disabled={frozen || (field !== 'concurrency' && !draft.account && !limits[field])}
                  onChange={event => setLimits({ ...limits, [field]: event.target.value })} />
              </label>)}
            </div>
            <div className="usr-note">并发数按用户名下所有 Key 合计，与服务器及 Key 限额共同生效。建议先从 1 个并发开始，观察峰值后调整。</div>
            <div className="usr-note">{!draft.account && '填写独立 Linux 账号后才能配置硬资源。'}
              CPU 100% 相当于一个逻辑核心。内存和磁盘按 MiB 填写，磁盘须已启用用户硬配额。
              {draft.account && '修改硬资源前请先排空任务，保存后在服务器同步部署。'}</div>
          </div> : <div className="usr-note">升级至网关 {EXECUTION_MIN_VERSION} 后可管理用户资源与执行服务。</div>}
          {user && <div className="usr-note">归属 Key（{owned.length}）{owned.map(k => <div key={k.id}>{k.note || '未备注'} · {k.id}{k.revokedAt ? ' · 已撤销' : ''}</div>)}</div>}
          {invalid && dirty && <Typography.Text type="danger">{invalid}</Typography.Text>}
        </div>
      </div>
      {(error || directory.error) && <Alert type="error" showIcon title={error || directory.error} />}
    </div>
  </Modal>;
}

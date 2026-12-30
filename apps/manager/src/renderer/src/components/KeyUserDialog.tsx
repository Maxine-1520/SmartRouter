import { CopyOutlined } from '@ant-design/icons';
import { Alert, App, Button, Checkbox, Input, Modal, Select, Space, Tag, Typography } from 'antd';
import { useState } from 'react';
import type { GatewayKeyView, KeyPolicy, ServerView } from '@shared/types';
import type { IssuedKey } from '@shared/users';
import { userOptions, type Directory } from './UsersCard';

const api = window.claudefans.gateway;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function ticketOrigin(ticket: string): string | undefined {
  try {
    const b64 = ticket.slice(4).replace(/-/g, '+').replace(/_/g, '/');
    const json = new TextDecoder().decode(Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), c => c.charCodeAt(0)));
    const u = (JSON.parse(json) as { u?: unknown }).u;
    return typeof u === 'string' ? u : undefined;
  } catch { return undefined; }
}

export function TicketView({ issued }: { issued: IssuedKey }) {
  const { message } = App.useApp();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(issued.ticket);
      message.success('已复制');
    } catch { message.error('复制失败，请手动全选复制'); }
  };
  return <div className="usr-body">
    {issued.saved === false
      ? <Alert type="error" showIcon title="网关已签发，但本机保存失败。请在关闭前复制新 Key 并妥善保管。" />
      : <Alert type="info" showIcon title="完整 Key 已加密保存在本机管理端，之后可在 Key 列表中复制。服务器只保存摘要。" />}
    <Input.TextArea aria-label="新票据" value={issued.ticket} readOnly autoSize={{ minRows: 4, maxRows: 8 }} onFocus={e => e.target.select()} />
    <Space wrap>
      <Button icon={<CopyOutlined />} type="primary" onClick={() => void copy()}>复制 Key</Button>
      <Typography.Text type="secondary">Key ID　{issued.id}</Typography.Text>
    </Space>
    <Typography.Text type="secondary">电脑和安卓客户端请点左下角“Key”，粘贴后选择“验证并保存”。</Typography.Text>
    {ticketOrigin(issued.ticket) && <Typography.Text type="secondary">
      iPhone 请用 Safari 打开 <Typography.Text copyable>{ticketOrigin(issued.ticket)}</Typography.Text>，添加到主屏幕，再打开 SmartRouter 粘贴 Key。
    </Typography.Text>}
  </div>;
}

export function SkillPermissions({ supported, record, policy, update }: {
  supported: boolean; record?: GatewayKeyView; policy: KeyPolicy; update(value: KeyPolicy): void;
}) {
  const available = supported && !!record?.userId && !!policy.nativeOnly && !policy.restrictReads;
  return <div className="usr-access">
    <strong>用户技能</strong>
    <Checkbox disabled={!available} checked={!!policy.publicSkills}
      onChange={e => update({ ...policy, publicSkills: e.target.checked || undefined })}>允许使用公共技能（只读）</Checkbox>
    <Checkbox disabled={!available} checked={!!policy.personalSkills}
      onChange={e => update({ ...policy, personalSkills: e.target.checked || undefined })}>允许管理个人技能（同一用户的获授权 Key 共享）</Checkbox>
    <div className="usr-note">{!supported ? '请先升级网关至 0.54.0。' : !record?.userId ? '请先绑定用户。' :
      policy.restrictReads ? '限制项目外读取时，公共、个人和项目技能都不可用。' :
        '仅限原生 Codex。公共技能由管理员维护，个人技能归用户所有。'}</div>
  </div>;
}

export function KeyUserDialog({ server, record, directory, close, refresh }: {
  server: ServerView; record: GatewayKeyView; directory: Directory; close(): void; refresh(): void;
}) {
  const { modal, message } = App.useApp();
  const [userId, selectUser] = useState<string>();
  const [review, selectReview] = useState<string>();
  const [checked, check] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [issued, setIssued] = useState<IssuedKey>();
  const owner = directory.value?.users.find(u => u.id === record.userId);
  const selected = directory.value?.users.find(u => u.id === userId);
  const blocked = busy || !directory.ready || !!record.revokedAt;
  const path = record.skillReview?.includes(review ?? '') ? review : undefined;
  const run = async (task: () => Promise<void>) => {
    if (blocked) return;
    setBusy(true);
    setError('');
    try {
      await task();
      refresh();
    } catch (e) {
      setError(clean(e));
    } finally { setBusy(false); }
  };

  const bind = () => {
    if (!directory.value || !selected?.enabled || record.userId || record.projects.length) return;
    const target = { id: record.id, userId: selected.id, revision: directory.value.revision };
    modal.confirm({ title: '确认绑定到“' + selected.name + '”？',
      content: 'Key ' + record.id + ' 将绑定到用户 ' + selected.id + '，切换为仅原生 Codex，关闭本机回连和文件访问。完成后不能直接改绑。',
      okText: '确认绑定', cancelText: '返回检查', onOk: () => run(async () => {
        await api.bindUser(server.id, target);
        message.success('已绑定用户');
        close();
      }) });
  };
  const rotate = () => {
    if (!directory.value || !owner?.enabled || blocked) return;
    const target = { id: record.id, userId: owner.id, revision: directory.value.revision };
    modal.confirm({ title: '立即轮换这把 Key？', okButtonProps: { danger: true },
      content: '用户“' + owner.name + '”的旧票据将立即失效，现有连接会断开。稳定 Key ID ' + record.id +
        '、项目和个人技能保留。请将新票据交给持有人，在所有设备上更新。',
      okText: '确认轮换并作废旧票据', cancelText: '取消', onOk: () => run(async () => {
        setIssued(await api.rotateKey(server.id, target, '#' + server.index + ' ' + server.host));
      }) });
  };
  const approve = () => {
    if (!directory.value || !path || !checked) return;
    const target = { id: record.id, userId: record.userId, revision: directory.value.revision };
    modal.confirm({ title: '确认通过该项目的技能审核？',
      content: <div className="usr-note">将允许依据 Key 策略发现和使用此项目的技能。仅适用于以下项目。<p>{path}</p></div>,
      okText: '确认通过审核', cancelText: '返回检查', onOk: () => run(async () => {
        await api.approveSkills(server.id, target, path);
        selectReview(undefined);
        check(false);
        message.success('已通过项目技能审核');
      }) });
  };

  return <Modal open centered width={590} title={issued ? 'Key 已轮换，旧票据已失效' : 'Key 归属 · ' + record.id}
    closable={!busy && !issued} mask={{ closable: false }} keyboard={!busy && !issued}
    onCancel={close} footer={<Button type={issued ? 'primary' : 'default'} disabled={busy} onClick={close}>
      {issued ? '我已保存，关闭' : '关闭'}
    </Button>}>
    {issued ? <TicketView issued={issued} /> : <div className="usr-body">
      <div className="usr-row"><span>{record.note || '无备注'}　{record.projects.length} 个项目</span>
        <Button size="small" disabled={busy} loading={directory.loading} onClick={refresh}>刷新状态</Button>
      </div>
      {(error || directory.error) && <Alert type="error" showIcon title={error || directory.error} />}
      {record.userId ? <>
        <div>所属用户　<strong>{owner?.name ?? '用户不可用'}</strong> · {record.userId}　<Tag color={owner?.enabled ? 'green' : undefined}>{owner?.enabled ? '启用' : '停用'}</Tag></div>
        {record.authId && record.authId !== record.id && <div>当前认证 ID　<code>{record.authId}</code></div>}
        <div className="usr-note">轮换会立即作废旧票据，不改变用户、项目和历史归属。稳定 Key ID 保持不变。</div>
        <Button danger disabled={blocked || !owner?.enabled} onClick={rotate}>轮换 Key</Button>
      </> : record.projects.length ? <Alert type="warning" showIcon title="已有项目，请先执行迁移预检。不能直接绑定用户。" /> : <>
        <Alert type="info" showIcon title="旧 Key 未绑定用户" description="仅可绑定没有项目、回连、定时任务等存量数据的空 Key。网关会再次核对。绑定后须重新检查策略。" />
        <Select aria-label="绑定到用户" showSearch={{ optionFilterProp: 'label' }} placeholder="请选择已启用的用户"
          options={userOptions(directory.value)} value={userId} onChange={selectUser} disabled={blocked} />
        <Button type="primary" disabled={blocked || !selected?.enabled} onClick={bind}>绑定此 Key</Button>
      </>}
      {!!record.skillReview?.length && <div className="usr-access">
        <strong>待审核的项目技能（{record.skillReview.length}）</strong>
        <div className="usr-note">项目移交后须重新审核。请逐个核查项目中的 SKILL.md、脚本和附属文件，再确认允许使用。</div>
        <Select aria-label="待审核项目" placeholder="选择项目" value={path} disabled={blocked}
          options={record.skillReview.map(p => ({ value: p, label: p }))} onChange={p => { selectReview(p); check(false); }} />
        {path && <code>{path}</code>}
        <Checkbox disabled={!path || blocked} checked={!!path && checked} onChange={e => check(e.target.checked)}>我已核查这个项目的技能内容及来源</Checkbox>
        <Button disabled={blocked || !checked || !path} onClick={approve}>通过项目审核</Button>
      </div>}
    </div>}
  </Modal>;
}

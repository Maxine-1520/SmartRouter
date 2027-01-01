import { App as AntApp, Button, Input, Modal, Popconfirm, Space, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { ConnState, SavedKey } from '@shared/types';
import { cleanError } from '../util';

const cf = window.claudefans;
const mobile = cf.platform === 'mobile';
/** 最多保存几把 Key（与电脑 main/keys.ts、手机 web/src/keys.ts 的 MAX_KEYS 一致） */
const MAX_KEYS = 3;
const CHANGED = 'cf-keys-changed';

type KeyList = { keys: SavedKey[]; current: string | null; connections?: Record<string, ConnState> };

/** 已保存的 Key 与当前是哪把：连接的 Key 变化、或在 Key 窗口里增删后自动重读。 */
export function useKeyList(conn: ConnState): KeyList {
  const [list, setList] = useState<KeyList>({ keys: [], current: null });
  useEffect(() => {
    let alive = true;
    const load = () => void cf.keys.list().then((l) => alive && setList(l), () => undefined);
    load();
    window.addEventListener(CHANGED, load);
    return () => {
      alive = false;
      window.removeEventListener(CHANGED, load);
    };
  }, [conn.keyId]);
  return list;
}

const changed = () => window.dispatchEvent(new Event(CHANGED));

type ModalApi = ReturnType<typeof AntApp.useApp>['modal'];

/** 桌面端保留后台连接，移动端切换时仍需确认未发出的消息。 */
async function confirmLeave(modal: ModalApi, conn: ConnState, target: string): Promise<boolean> {
  if (!window.dispatchEvent(new Event('workspace:leave', { cancelable: true }))) return false;
  if (!mobile || !conn.outbox) return true;
  return new Promise((resolve) =>
    modal.confirm({
      title: `切换到“${target}”？`,
      content: (
        <>
          {conn.outbox > 0 && <div>有 {conn.outbox} 条消息还没送到服务器，切换后不会再发出，需要重新发送。</div>}
        </>
      ),
      okText: '仍然切换',
      okButtonProps: { danger: true },
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  );
}

/** 切换到另一把已保存的 Key。 */
export function useSwitchKey(conn: ConnState) {
  const { message, modal } = AntApp.useApp();
  return async (key: SavedKey) => {
    if (!(await confirmLeave(modal, conn, key.name))) return false;
    try {
      await cf.keys.use(key.id);
      changed();
      message.success(`已切换到 ${key.name}`);
      return true;
    } catch (e) {
      message.error(cleanError(e));
      return false;
    }
  };
}

/** Key 与连接：最多保存三把 Key，桌面端可同时在线。 */
export function KeyManager({ open, conn, onClose }: { open: boolean; conn: ConnState; onClose(): void }) {
  const { message, modal } = AntApp.useApp();
  const [list, setList] = useState<KeyList>({ keys: [], current: null });
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const switchKey = useSwitchKey(conn);

  // 读不出来要说明原因，否则看着像 Key 丢了
  const load = () => void cf.keys.list().then(setList, (e) => message.error(`读取已保存的 Key 失败：${cleanError(e)}`));
  useEffect(() => {
    if (open) load();
    if (!open || !cf.keys.setOnline) return;
    const timer = window.setInterval(load, 1500);
    return () => window.clearInterval(timer);
  }, [open, conn.keyId]);

  const toggle = async (k: SavedKey, on: boolean) => {
    if (!on && k.id === conn.keyId && !window.dispatchEvent(new Event('workspace:leave', { cancelable: true }))) return;
    try {
      await cf.keys.setOnline?.(k.id, on);
      load();
      changed();
    } catch (e) { message.error(cleanError(e)); }
  };

  const current = list.keys.find((k) => k.id === list.current) ?? null;
  const full = list.keys.length >= MAX_KEYS;

  const save = async () => {
    setBusy(true);
    try {
      const saved = await cf.keys.set(ticket);
      setTicket('');
      load();
      changed();
      message.success(`已保存并连接：${saved.name}`);
      onClose();
    } catch (e) {
      message.error(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    // 保存后会切换到新 Key
    if (current && !(await confirmLeave(modal, conn, '新 Key'))) return;
    await save();
  };

  const remove = async (k: SavedKey) => {
    if (k.id === conn.keyId && !window.dispatchEvent(new Event('workspace:leave', { cancelable: true }))) return;
    try {
      await cf.keys.remove(k.id);
      load();
      changed();
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  const online = conn.status === 'connected';
  const statusTag = <Tag color={online ? 'green' : conn.status === 'disconnected' ? 'default' : 'orange'}>{online ? '已连接' : conn.status === 'disconnected' ? '未连接' : '连接中'}</Tag>;
  return (
    // 不要打开/关闭动画：个别电脑和鸿蒙手机上动画会卡在中途，对话框看得见却点不动
    <Modal open={open} title="Key 与连接" onCancel={onClose} footer={null} width={660} destroyOnHidden transitionName="" maskTransitionName="">
      {cf.keys.setOnline && <Typography.Paragraph type="secondary">
        最多 3 把 Key 同时在线，切换只改变前台。下次启动会恢复已开启的连接。允许本机回连的 Key 共享此 Windows 账户的权限。
      </Typography.Paragraph>}
      {list.keys.length ? (
        <div className="key-list">
          {list.keys.map((k) => {
            const isCurrent = k.id === list.current;
            const state = list.connections?.[k.id] ?? (isCurrent ? conn : undefined);
            const active = !!state && state.status !== 'disconnected';
            const ssh = state?.host;
            return (
              <div className={`key-item${isCurrent ? ' current' : ''}`} key={k.id}>
                <div className="key-info">
                  <Space size={6} wrap>
                    <Typography.Text strong>{k.name}</Typography.Text>
                    {cf.keys.setOnline ? <>
                      {isCurrent && <Tag color="blue">前台</Tag>}
                      <Tag color={state?.status === 'connected' ? 'green' : active ? 'orange' : 'default'}>
                        {state?.status === 'connected' ? '已连接' : state?.status === 'reconnecting' ? '重连中' : active ? '连接中' : '未连接'}
                      </Tag>
                      {state?.status === 'connected' && <Tag color={ssh?.state === 'ready' ? 'green' : 'default'}>
                        {state.policy?.host === false ? 'SSH 未授权' : ssh?.state === 'ready' ? 'SSH 就绪' : ssh?.state === 'needs-install' ? 'SSH 待安装' : ssh?.state === 'failed' ? 'SSH 失败' : 'SSH 准备中'}
                      </Tag>}
                    </> : isCurrent ? statusTag : null}
                  </Space>
                  <Typography.Text type="secondary" className="key-meta">{k.origin} · Key ID {k.id}</Typography.Text>
                  {cf.keys.setOnline && (state?.error || ssh?.message) && <Typography.Text type="warning">{state?.error || ssh?.message}</Typography.Text>}
                </div>
                <Space size={6}>
                  {cf.keys.setOnline ? <>
                    {!isCurrent && <Button type="primary" size="small" onClick={() => void switchKey(k).then(ok => ok && onClose())}>切换</Button>}
                    {active ? <Popconfirm title={'断开“' + k.name + '”？'} description="本机 SSH 将断开，未确认消息不会重发。网关可能在约 45 秒后停止这把 Key 的任务。" onConfirm={() => toggle(k, false)}>
                      <Button size="small">断开</Button>
                    </Popconfirm> : <Button size="small" onClick={() => void toggle(k, true)}>连接</Button>}
                  </> : isCurrent ? (
                    conn.status === 'disconnected' ? (
                      <Button type="primary" size="small" onClick={() => void cf.conn.connect().then(onClose)}>连接</Button>
                    ) : (
                      <Button size="small" onClick={() => void cf.conn.disconnect()}>断开</Button>
                    )
                  ) : (
                    <Button type="primary" size="small" onClick={() => void switchKey(k).then((ok) => ok && onClose())}>切换</Button>
                  )}
                  <Popconfirm
                    title="删除这把 Key？"
                    description={cf.keys.setOnline ? '删除本机副本并断开这把 Key 的连接。服务器保留历史记录，运行中任务可能停止。' : isCurrent && list.keys.length > 1 ? '只删除本机保存的副本，服务器上的对话不受影响。删除后改连另一把 Key。' : '只删除本机保存的副本，服务器上的对话不受影响。'}
                    onConfirm={() => void remove(k)}
                  >
                    <Button danger size="small">删除</Button>
                  </Popconfirm>
                </Space>
              </div>
            );
          })}
        </div>
      ) : (
        <Typography.Paragraph type="secondary">还没有保存 Key。把管理端签发的 Key 粘贴到下方。</Typography.Paragraph>
      )}
      <Typography.Title level={5} style={{ marginTop: 16 }}>添加 Key</Typography.Title>
      {full ? (
        <Typography.Paragraph type="secondary">最多保存 {MAX_KEYS} 把 Key。要添加新的，请先删除一把。</Typography.Paragraph>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input.TextArea rows={3} placeholder="粘贴以 cf2. 开头的完整 Key" value={ticket} onChange={(e) => setTicket(e.target.value)} />
          {current && <Typography.Text type="secondary">保存后会切换到新 Key。在侧栏顶部可以随时切换已保存的 Key。</Typography.Text>}
          <Button type="primary" loading={busy} disabled={!ticket.trim()} onClick={() => void add()}>验证并保存</Button>
        </Space>
      )}
    </Modal>
  );
}

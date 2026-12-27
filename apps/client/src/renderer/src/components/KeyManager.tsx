import { pendingFileEdits } from '../workspace/fileDrafts';
import { App as AntApp, Button, Input, Modal, Space, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { ConnState, SavedKey } from '@shared/types';
import { cleanError } from '../util';

const cf = window.claudefans;
/** 电脑客户端最多保存几把 Key（与主进程 keys.ts 的 MAX_KEYS 一致）；手机只保存一把 */
const MAX_KEYS = cf.keys.list ? 3 : 1;
const CHANGED = 'cf-keys-changed';

type KeyList = { keys: SavedKey[]; current: string | null };

async function loadKeys(): Promise<KeyList> {
  if (cf.keys.list) return cf.keys.list();
  const k = await cf.keys.current();
  return { keys: k ? [k] : [], current: k?.id ?? null };
}

/** 已保存的 Key 与当前是哪把：连接的 Key 变化、或在 Key 窗口里增删后自动重读。 */
export function useKeyList(conn: ConnState): KeyList {
  const [list, setList] = useState<KeyList>({ keys: [], current: null });
  useEffect(() => {
    let alive = true;
    const load = () => void loadKeys().then((l) => alive && setList(l), () => undefined);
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

/** The Key dialog and account menu must report the same consequences. */
type Leave = { title: string; action: string; deleting?: string; knownRunning?: number };

export async function confirmLeave(modal: ModalApi, conn: ConnState, options: Leave): Promise<boolean> {
  const warnings: string[] = [];
  if (options.deleting) warnings.push(options.deleting);
  if (conn.status === 'connected') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const count = options.knownRunning || await Promise.race([
        cf.api.running().then((running) => running.length, () => null),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2500); }),
      ]);
      if (count === null) warnings.push('无法确认任务状态。断开后，运行中的任务可能停止。');
      else if (count) warnings.push('当前 Key 还有 ' + count + ' 个对话在运行。断开约 45 秒后，网关会停止这些任务。');
    } finally { clearTimeout(timer); }
  } else if (conn.status === 'reconnecting') {
    warnings.push('当前连接正在恢复。长时间断开可能使运行中的任务停止。');
  }
  if (conn.outbox) warnings.push('等待发送的 ' + conn.outbox + ' 条消息可能丢失。');
  const edits = pendingFileEdits();
  if (edits.some(edit => edit.saving)) {
    modal.info({title:'文件正在保存',content:'请等本机文件保存完成，再操作连接。',okText:'知道了'});
    return false;
  }
  if (edits.length) warnings.push(edits.length + ' 个本机文件有未保存的修改。切换或断开连接可能丢失这些编辑。');
  if (document.querySelector('.ws-term-host')) warnings.push('将关闭本机终端会话。');
  if (document.querySelector('.cx-drops [role="status"]')) warnings.push('正在上传的附件可能无法添加到对话。');
  if (!warnings.length) return true;
  return !!(await modal.confirm({
    title: options.title, content: <>{warnings.map((line) => <div key={line}>{line}</div>)}</>,
    okText: options.action, cancelText: '取消', autoFocusButton: 'cancel', okButtonProps: { danger: true },
  }));
}

/** 切换到另一把已保存的 Key（电脑客户端）。 */
export function useSwitchKey(conn: ConnState) {
  const { message, modal } = AntApp.useApp();
  return async (key: SavedKey) => {
    if (!cf.keys.use || !(await confirmLeave(modal, conn, { title: '切换到“' + key.name + '”？', action: '仍然切换' }))) return false;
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

/** Key 与连接：电脑客户端最多保存三把 Key，同一时间只连其中一把；手机只保存一把，粘贴新 Key 会替换旧的。 */
export function KeyManager({ open, conn, onClose }: { open: boolean; conn: ConnState; onClose(): void }) {
  const { message, modal } = AntApp.useApp();
  const [list, setList] = useState<KeyList>({ keys: [], current: null });
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const switchKey = useSwitchKey(conn);

  const load = () => void loadKeys().then(setList, () => undefined);
  useEffect(() => {
    if (open) load();
    else setTicket('');
  }, [open, conn.keyId]);

  const current = list.keys.find((k) => k.id === list.current) ?? null;
  const multi = MAX_KEYS > 1;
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
    // 手机：只保存一把，替换前确认
    if (!multi && current) {
      modal.confirm({
        title: '替换当前 Key？',
        content: `手机同一时间只保存一把 Key。保存新 Key 后，“${current.name}”会从本机删除并断开；服务器上的项目和对话不受影响。`,
        okText: '替换',
        onOk: save,
      });
      return;
    }
    if (current && !(await confirmLeave(modal, conn, {title: '验证并连接这把 Key？', action: '继续连接'}))) return;
    await save();
  };

  const disconnect = async () => {
    try {
      if (await confirmLeave(modal, conn, { title: '断开当前连接？', action: '仍然断开' })) await cf.conn.disconnect();
    } catch (e) { message.error(cleanError(e)); }
  };

  const remove = async (k: SavedKey) => {
    const isCurrent = k.id === list.current;
    const title = '删除“' + k.name + '”的 Key？';
    const description = '只删除本机保存的副本，服务器上的对话会保留。' + (isCurrent && list.keys.length > 1 ? '删除后将连接另一把 Key。' : '');
    const confirmed = isCurrent ?
      await confirmLeave(modal, conn, {title, action: '删除', deleting: description}) :
      await modal.confirm({title, content: description, okText:'删除', cancelText:'取消', autoFocusButton:'cancel', okButtonProps: { danger:true }});
    if (!confirmed) return;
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
    <Modal open={open} title="Key 与连接" onCancel={busy ? undefined : onClose} closable={!busy} keyboard={!busy} footer={null} width={660} destroyOnHidden transitionName="" maskTransitionName="">
      {list.keys.length ? (
        <div className="key-list">
          {list.keys.map((k) => {
            const isCurrent = k.id === list.current;
            return (
              <div className={`key-item${isCurrent ? ' current' : ''}`} key={k.id}>
                <div className="key-info">
                  <Space size={6} wrap>
                    <Typography.Text strong>{k.name}</Typography.Text>
                    {isCurrent ? statusTag : null}
                  </Space>
                  <Typography.Text type="secondary" className="key-meta">{k.origin} · Key ID {k.id}</Typography.Text>
                </div>
                <Space size={6}>
                  {isCurrent ? (
                    conn.status === 'disconnected' ? (
                      <Button type="primary" size="small" disabled={busy} onClick={() => void cf.conn.connect().then(onClose)}>连接</Button>
                    ) : (
                      <Button size="small" disabled={busy} onClick={() => void disconnect()}>断开</Button>
                    )
                  ) : (
                    <Button type="primary" size="small" disabled={busy} onClick={() => void switchKey(k).then((ok) => ok && onClose())}>切换</Button>
                  )}
                  <Button danger size="small" disabled={busy} onClick={() => void remove(k)}>删除</Button>
                </Space>
              </div>
            );
          })}
        </div>
      ) : (
        <Typography.Paragraph type="secondary">还没有保存 Key。把管理端签发的 Key 粘贴到下方。</Typography.Paragraph>
      )}
      <Typography.Title level={5} style={{ marginTop: 16 }}>{!multi && current ? '更换 Key' : full ? '更新已有 Key' : '添加 Key'}</Typography.Title>
      <Space orientation="vertical" style={{ width: '100%' }}>
        {multi && full && <Typography.Text type="secondary">已保存 {MAX_KEYS} 把 Key。可以直接更新同一把 Key 的凭证。要添加其他 Key，请先删除一把。</Typography.Text>}
        <Input.TextArea rows={3} placeholder="粘贴以 cf2. 开头的完整 Key" spellCheck={false} autoComplete="off"
          disabled={busy} value={ticket} onChange={(e) => setTicket(e.target.value)} />
        {multi && current && <Typography.Text type="secondary">验证通过后会使用这把 Key 连接服务器。</Typography.Text>}
        <Button type="primary" loading={busy} disabled={!ticket.trim()} onClick={() => void add()}>验证并保存</Button>
      </Space>
    </Modal>
  );
}

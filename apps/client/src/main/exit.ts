import type { AppSettings } from '../shared/types';
import type { GatewayClient } from './gateway';

type Choice = 'stop' | 'keep' | 'cancel';
type Peer = Pick<GatewayClient, 'state' | 'canKeepTasks' | 'stopAll' | 'detach'>;

export function chooseExit(mode: AppSettings['exitBehavior'], peers: Peer[], ask: (buttons: string[], detail: string) => number): Choice {
  const active = peers.filter(c => c.state().status !== 'disconnected');
  if (!active.length) return 'stop';
  const unsupported = active.filter(c => !c.canKeepTasks()).length;
  const pending = peers.reduce((sum, c) => sum + c.state().outbox, 0);
  const detail = [
    '将断开 ' + active.length + ' 把 Key 的连接。所有本机 SSH 回连都会中断。',
    pending ? '有 ' + pending + ' 条消息还未确认，退出后不会自动重发。' : '',
    unsupported ? '有 ' + unsupported + ' 把 Key 的网关版本过旧或尚未连通，无法确认保留。掉线后任务可能在约 45 秒后停止。' : '',
  ].filter(Boolean).join('\n');
  if (mode === 'ask') {
    const i = ask(['停止所有任务并退出', unsupported ? '尽量保留云端任务并退出' : '保留云端任务并退出', '取消'], detail);
    return i === 0 ? 'stop' : i === 1 ? 'keep' : 'cancel';
  }
  if (mode === 'keep' && (unsupported || pending)) {
    return ask(['仍然退出', '取消'], detail) === 0 ? 'keep' : 'cancel';
  }
  return mode;
}

export async function finishTasks(peers: Peer[], mode: Exclude<Choice, 'cancel'>, timeoutMs?: number) {
  const results = await Promise.allSettled(peers.map(async c => {
    if (mode === 'stop') return c.stopAll(timeoutMs);
    return !c.canKeepTasks() || c.detach(timeoutMs);
  }));
  return results.filter(r => r.status === 'rejected' || !r.value).length;
}

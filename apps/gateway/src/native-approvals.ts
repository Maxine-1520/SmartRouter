import { randomUUID } from 'node:crypto';
import type { NativeChannel, NativeFrame as Frame } from './codex-channel.js';

interface Ticket {
  rpcId: number | string;
  frame: Frame;
  timer: NodeJS.Timeout;
  questions?: Frame[];
}

/** 一个实例只活在一个轮次中。对外暴露一次性随机 ID，不透出 JSON-RPC ID。 */
export class NativeApprovals {
  private readonly pending = new Map<string, Ticket>();

  constructor(private readonly rpc: NativeChannel, private readonly emit: (frame: Frame) => void) {}

  list() { return [...this.pending.values()].map((t) => t.frame); }

  request(method: string, params: Frame, rpcId: number | string, mayApprove: boolean) {
    const userInput = method === 'item/tool/requestUserInput';
    const command = method === 'item/commandExecution/requestApproval';
    const files = method === 'item/fileChange/requestApproval';
    if (!userInput && !command && !files) return this.rpc.reply(rpcId);
    const decline = () => this.rpc.reply(rpcId, userInput ? { answers: {} } : { decision: 'decline' });
    if ((!mayApprove && !userInput) || this.pending.size >= 12) return decline();

    const questions = userInput && Array.isArray(params.questions) ? params.questions as Frame[] : undefined;
    if (userInput && (!questions?.length || questions.length > 10 || questions.some((q) =>
      !q || q.isSecret || typeof q.id !== 'string' || typeof q.question !== 'string' || !q.question ||
      q.question.length > 2000 || q.question === '__proto__') ||
      new Set(questions.map((q) => q.question)).size !== questions.length)) return decline();

    // 只有界面能完整显示的单次操作才允许询问。拒绝长期授权、额外目录、网络策略变更和额外权限。
    if (command && (typeof params.command !== 'string' || !params.command || params.command.length > 3200 ||
        params.additionalPermissions || params.networkApprovalContext ||
        (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes('accept')))) return decline();
    if (files && (params.grantRoot || !params.reason)) return decline();
    const requestId = 'cx-ask-' + randomUUID();
    const frame = {
      kind: 'permission_request', requestId,
      toolName: userInput ? 'AskUserQuestion' : command ? 'Codex · 单次执行命令' : 'Codex · 本次文件修改',
      input: userInput ? { questions } : { command: params.command, cwd: params.cwd, reason: params.reason },
    };
    if (!userInput && JSON.stringify(frame.input).length > 3800) return decline();
    const timer = setTimeout(() => this.answer(requestId, false), 5 * 60_000);
    timer.unref();
    this.pending.set(requestId, { rpcId, frame, timer, questions });
    this.emit(frame);
  }

  answer(requestId: string, allow: boolean, updatedInput?: unknown): boolean {
    const item = this.pending.get(requestId);
    if (!item) return false;
    let reply: Frame = { decision: allow ? 'accept' : 'decline' };
    if (item.questions) {
      const answers: Record<string, { answers: string[] }> = Object.create(null);
      if (allow) {
        const input = (updatedInput as Frame | undefined)?.answers as Frame | undefined;
        for (const q of item.questions) {
          const value = input?.[q.question as string];
          if (typeof value !== 'string' || !value.trim() || value.length > 8000) return false;
          answers[q.id as string] = { answers: [value.trim()] };
        }
      }
      reply = { answers };
    }
    this.remove(requestId, 'permission_resolved');
    this.rpc.reply(item.rpcId, reply);
    return true;
  }

  resolved(id: unknown) {
    for (const [key, value] of this.pending) if (value.rpcId === id) this.remove(key, 'permission_cancelled');
  }

  private remove(requestId: string, kind: string) {
    clearTimeout(this.pending.get(requestId)?.timer);
    this.pending.delete(requestId);
    this.emit({ kind, requestId });
  }

  clear() {
    for (const key of this.pending.keys()) this.answer(key, false);
  }
}

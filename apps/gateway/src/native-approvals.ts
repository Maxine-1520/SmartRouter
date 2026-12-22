import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';
import type { NativeChannel, NativeFrame as Frame } from './codex-channel.js';

interface Ticket {
  rpcId: number | string;
  frame: Frame;
  timer: NodeJS.Timeout;
  questions?: Frame[];
}

const readable = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= max &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value);

function inside(root: string, cwd: unknown) {
  if (!readable(cwd, 1000) || !isAbsolute(cwd)) return false;
  const rel = relative(root, cwd);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function validQuestion(q: Frame) {
  if (!q || q.isSecret || !readable(q.id, 200) || !readable(q.question, 2000) ||
      Object.hasOwn(Object.prototype, q.question)) return false;
  return q.options == null || (Array.isArray(q.options) && q.options.length <= 20 &&
    q.options.every((x) => x && readable(x.label, 400) && (x.description == null || typeof x.description === 'string')));
}

/** 一个实例只活在一个轮次中。对外暴露一次性随机 ID，不透出 JSON-RPC ID。 */
export class NativeApprovals {
  private readonly pending = new Map<string, Ticket>();

  constructor(private readonly rpc: NativeChannel, private readonly root: string, private readonly emit: (frame: Frame) => void) {}

  list() { return [...this.pending.values()].map((t) => t.frame); }

  request(method: string, params: Frame, rpcId: number | string, mayApprove: boolean) {
    const userInput = method === 'item/tool/requestUserInput';
    const command = method === 'item/commandExecution/requestApproval';
    const files = method === 'item/fileChange/requestApproval';
    if (!userInput && !command && !files) return this.rpc.reply(rpcId);
    const decline = () => this.rpc.reply(rpcId, userInput ? { answers: {} } : { decision: 'decline' });
    if ((!mayApprove && !userInput) || this.pending.size >= 12) return decline();

    const questions = userInput && Array.isArray(params.questions) ? params.questions as Frame[] : undefined;
    if (userInput && (!questions?.length || questions.length > 10 || !questions.every(validQuestion) ||
        JSON.stringify(questions).length > 20000 || new Set(questions.map((q) => q.id)).size !== questions.length ||
        new Set(questions.map((q) => q.question)).size !== questions.length)) return decline();

    // fileChange/requestApproval 只有理由和 itemId，无法凭理由验证最终补丁。沙箱内正常修改不需要此授权。
    if (files) return decline();
    if (command && ((params.kind != null && params.kind !== 'command') || !readable(params.command, 3200) ||
        !inside(this.root, params.cwd) || (params.reason != null && !readable(params.reason, 1000)) ||
        (params.environmentId != null && params.environmentId !== 'local') ||
        params.additionalPermissions || params.networkApprovalContext ||
        (params.availableDecisions != null && (!Array.isArray(params.availableDecisions) ||
          !params.availableDecisions.includes('accept'))))) return decline();
    const requestId = 'cx-ask-' + randomUUID();
    const frame = {
      kind: 'permission_request', requestId,
      toolName: userInput ? 'AskUserQuestion' : 'Codex · 仅批准本次命令，可能超出沙箱',
      input: userInput ? { questions } : { command: params.command, cwd: params.cwd, reason: params.reason },
    };
    if (!userInput && JSON.stringify(frame.input, null, 2).length > 3800) return decline();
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

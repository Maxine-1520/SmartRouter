import { isDeepStrictEqual } from 'node:util';
import { CONTEXT_MIN_VERSION, supportsContext, validateContextPolicy, type ContextPolicy } from '../shared/context';

export type ContextRequest = { op: 'context.get' } | { op: 'context.update'; policy: ContextPolicy };

/** 仅通过已有的网关本机管理通道提交。读取可重试，写入只携带编辑前的版本并等待网关确认。 */
export async function contextRequest(
  version: string | undefined, request: ContextRequest,
  send: (body: Record<string, unknown>, idempotent: boolean) => Promise<unknown>,
): Promise<ContextPolicy> {
  if (!supportsContext(version)) throw new Error('请先将网关更新到 ' + CONTEXT_MIN_VERSION + ' 或更高版本');
  if (request.op === 'context.get') return validateContextPolicy(await send({ op: 'context.get' }, true), 'stored');

  const policy = validateContextPolicy(request.policy);
  if (!Number.isSafeInteger(policy.revision + 1)) throw new Error('上下文策略版本异常，请重新读取');
  const reply = validateContextPolicy(await send({ op: 'context.update', policy }, false));
  if (!isDeepStrictEqual(reply, { ...policy, revision: policy.revision + 1 })) {
    throw new Error('网关未确认相同的上下文策略或新版本，请重新读取后核对');
  }
  return reply;
}

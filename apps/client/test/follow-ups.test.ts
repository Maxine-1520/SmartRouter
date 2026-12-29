import { describe, expect, it } from 'vitest';
import { codexContextError, contextKey, parseTokens, readContext, reasoningLevels } from '../src/shared/codex-controls';
import { FollowUpQueue } from '../src/shared/follow-ups';
import { interruptedOnReconnect } from '../src/shared/key-policy';

describe('Codex 推理和上下文', () => {
  it('按 Key 和模型隔离，仅恢复有效的数字字段', () => {
    expect(contextKey('a.b', 'c')).not.toBe(contextKey('a', 'b.c'));
    expect(contextKey('a', 'x')).not.toBe(contextKey('b', 'x'));
    expect(readContext('m', '{"nativeFullAccess":true,"modelContextWindow":100}')).toEqual({modelContextWindow:100});
    expect(readContext('m', '{"modelContextWindow":"100"}')).toEqual({});
    expect(readContext('m', 'bad')).toEqual({});
    expect(parseTokens(' ')).toBeUndefined();
    for (const invalid of ['1e3', '1.5', '-2', '0', '9007199254740992']) {
      expect(codexContextError({ model:'m', modelContextWindow:parseTokens(invalid) })).toBeTruthy();
    }
  });

  it('校验标称窗口的 90% 上限，允许只覆盖一个值', () => {
    const error = (n: number, m?: number) => codexContextError({ model:'m', modelContextWindow:m, modelAutoCompactTokenLimit:n });
    expect(error(90,100)).toBeUndefined();
    expect(error(91,100)).toBeTruthy();
    expect(error(90000)).toBeUndefined();
    expect(error(8106479329266892, Number.MAX_SAFE_INTEGER)).toBeTruthy();
    expect(codexContextError({ modelAutoCompactTokenLimit:100 })).toBeTruthy();
  });

  it('只在原生网关和模型均支持时提供持续模式，排除默认开启', () => {
    const model = { value:'model', label:'model', effort:{ default:'persistent', values:['high','persistent','high'].map(value => ({ value })) } };
    expect(reasoningLevels(model,true)).toEqual({levels:['high'], canPersist:true, fallback:undefined});
    expect(reasoningLevels(model,false).canPersist).toBe(false);
    expect(reasoningLevels(undefined,true).canPersist).toBe(false);
  });
});

describe('后续消息', () => {
  it('仅在明确结束后串行发送，重复完成与重入不会提前取出下一条', () => {
    const q = new FollowUpQueue();
    q.add('最后', true);
    q.add('最先', true);
    q.move(q.items[1]!, -1);
    expect(q.start()).toBeUndefined();
    q.observe({kind:'complete'});
    expect(q.start()?.text).toBe('最先');
    expect(q.start()).toBeUndefined();
    q.finish(true);
    q.observe({kind:'complete'});
    expect(q.start()).toBeUndefined();
    q.observe({kind:'cf_dispatched'});
    q.observe({kind:'complete'});
    expect(q.start()?.text).toBe('最后');
    q.finish(true);
    expect(q.items).toHaveLength(0);
  });

  it.each(['error','cf_canceled','cf_stop_status','protocol_error','cf_sendnow_stopping','cf_not_queued','cf_user_message','history_truncated'])('遇到 %s 后必须手动继续', kind => {
    const q = new FollowUpQueue();
    q.add('a',true);
    q.observe({kind});
    q.observe({kind:'complete'});
    expect(q.start()).toBeUndefined();
    q.resume(false);
    expect(q.start()?.text).toBe('a');
  });

  it('中断、断线及发送失败不自动重发', () => {
    const q = new FollowUpQueue();
    q.add('a',true);
    q.observe({kind:'complete',aborted:true});
    expect(q.start()).toBeUndefined();
    q.resume(false);
    q.start();
    q.finish(false);
    expect(q.items[0]?.text).toBe('a');
    expect(q.paused).toBe(true);
    expect(interruptedOnReconnect({followUp:true,clientMessageId:'q'})).toMatchObject({kind:'protocol_error',clientMessageId:'q'});
  });

  it('编辑和切换会话时暂停，单独插话不扰乱其余顺序', () => {
    const q = new FollowUpQueue();
    expect(q.add('  /goal clear',true)).toBe(false);
    expect(q.add(' ',true)).toBe(false);
    expect(q.add('a'.repeat(20001),true)).toBe(false);
    for (let i = 0; i < 20; i++) expect(q.add(String(i),true)).toBe(true);
    expect(q.add('超出',true)).toBe(false);
    q.pause();
    expect(q.start(q.items[1])?.text).toBe('1');
    q.finish(true);
    q.observe({kind:'complete'});
    expect(q.start()).toBeUndefined();
    expect(q.items.slice(0,2).map(v=>v.text)).toEqual(['0','2']);
  });
});

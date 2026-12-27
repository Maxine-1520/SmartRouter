import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { Admission } from '../src/admission.js';
import { compactThread } from '../src/compact.js';

// Exercise the actual stdio protocol and subprocess lifetime. The fixture
// never opens an existing Codex home, reads authentication or calls a model.
const stub = String.raw`
const mode=process.argv[1], threadId='thread-1', turnId='turn-1';
const emit = msg => process.stdout.write(JSON.stringify(msg)+'\n');
const event = (method,data) => emit({method,params:{threadId,...data}});
const item = id => ({turnId,item:{type:'contextCompaction',id}});
const done = (status='completed',id=turnId) => event('turn/completed',{turn:{id,status}});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params}=JSON.parse(line);
  const ok = result => emit({id,result});
  if(method==='initialize') return ok({});
  if(method==='initialized') return;
  if(params.threadId!==threadId) process.exit(2);
  if(method==='thread/read') return ok({thread:{id:threadId,cwd:mode==='moved'?process.cwd()+'/different':process.cwd()}});
  if(method==='thread/goal/get') return ok({goal:mode==='goal'?{threadId,status:'active'}:null});
  if(method==='thread/resume') {
    if(params.approvalPolicy!=='never'||params.sandbox!=='read-only'||!params.excludeTurns||
       params.config.model_context_window!==128000||params.config.model_auto_compact_token_limit!==100000||
       params.model!=='test-model') process.exit(3);
    return ok({thread:{id:mode==='stale'?'other':threadId}});
  }
  if(method!=='thread/compact/start') process.exit(4);
  if(mode!=='early') ok({});
  if(mode==='timeout') return;
  if(mode==='exit') process.exit(6);
  event('turn/started',{turn:{id:turnId}});
  event('item/started',item('compact'));
  // Unrelated notifications must never count.
  event('item/completed',{...item('compact'),threadId:'other-thread'});
  event('item/completed',{...item('compact'),turnId:'other-turn'});
  done('completed','other-turn');
  if(mode==='error') return event('error',{turnId,willRetry:false});
  if(mode==='retry') event('error',{turnId,willRetry:true});
  event('item/completed',item(mode==='different'?'unrelated':'compact'));
  if(mode==='early') { done(); ok({}); }
  else setTimeout(()=>done(mode==='failed'?'failed':'completed'),30);
});
`;
const run = (mode: string, abort?: AbortController, timeout = 4000) => {
  let checks = 0;
  return compactThread([process.execPath, '--input-type=commonjs','-e',stub,mode], tmpdir(),
    { threadId:'thread-1', project:tmpdir() },
    { model:'test-model', modelContextWindow:128000, modelAutoCompactTokenLimit:100000 },
    async () => {
      if (mode === 'abort' && checks === 1) abort!.abort();
      checks++;
    }, (abort ?? new AbortController()).signal, timeout).then(() => checks);
};

describe('手动压缩上下文', () => {
  it.each(['normal','early','retry'])('按线程、轮次和压缩事件确认完成，兼容 %s 顺序', async mode => {
    expect(await run(mode)).toBe(3);
  });
  it.each(['failed','different','error'])('不把受理回执或无关通知当作成功 %s', async mode => {
    await expect(run(mode)).rejects.toMatchObject({ code:'COMPACT_FAILED' });
  });
  it('拒绝活跃目标、会话替换和目录变化', async () => {
    await expect(run('goal')).rejects.toMatchObject({ code:'COMPACT_ACTIVE_GOAL' });
    await expect(run('stale')).rejects.toMatchObject({ code:'COMPACT_THREAD_CHANGED' });
    await expect(run('moved')).rejects.toMatchObject({ status:404 });
  });
  it('可中途取消、提前退出或超时', async () => {
    await expect(run('abort',new AbortController())).rejects.toThrow('已取消');
    await expect(run('exit')).rejects.toThrow('提前退出');
    await expect(run('timeout',undefined,350)).rejects.toThrow('没有响应');
  });
  it('按 Key 计入上限，不受过期的 CloudCLI 事件影响，归还名额后再执行队列', () => {
    const admission = new Admission(() => ({ total:2, perKey:1, codexTotal:2, codexPerKey:1, queue:4 }));
    const cancel = vi.fn(), dispatch = vi.fn();
    const release = admission.reserveExclusive('a','thread',cancel)!;
    expect(release).toBeTypeOf('function');
    expect(admission.reserveExclusive('a','other',cancel)).toBeUndefined();
    expect(admission.admit({keyId:'a',sessionId:'thread',enqueuedAt:0,dispatch}).status).toBe('rejected');
    expect(admission.admit({keyId:'a',sessionId:'other',enqueuedAt:0,dispatch}).status).toBe('queued');
    admission.release('thread');
    admission.reconcile(new Set(),0);
    expect(admission.exclusive('thread')).toBe(true);
    expect(admission.cancelExclusive('thread')).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    release();
    release();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(admission.exclusive('thread')).toBe(false);
    expect(admission.isActive('other')).toBe(true);
  });
});

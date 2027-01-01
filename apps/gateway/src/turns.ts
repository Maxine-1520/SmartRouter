import { createHash } from 'node:crypto';
import { UpstreamError } from './cloudcli.js';

type Message = Record<string,unknown>;
type Page = { messages: Message[]; total: number; hasMore: boolean; tokenUsage?: unknown };
type Reader = (limit: number, offset: number) => Promise<Page>;
type Range = { offset: number; count: number; signature: string };
type Index = { scope: string; ranges: Range[]; total: number };
const question = (m: Message) => m.kind === 'text' && m.role === 'user' && !m.interject && !m.isLocalCommandStdout;
const answer = (m: Message) => m.kind === 'text' && m.role === 'assistant' && !m.compact;
const signature = (messages: Message[]) => createHash('sha256').update(JSON.stringify(messages)).digest('hex');
const stale = () => new UpstreamError(409,'历史已变化，请刷新会话后重试','HISTORY_CHANGED');

/** 原始 offset 从末尾算。只保存页位置和内容校验值，不保留命令和正文。 */
export class TurnIndex {
  private references = new Map<string,Index>();

  async detail(scope: string, read: Reader, id: string, page: number) {
    const record = this.references.get(id);
    const range = record?.ranges[page];
    if (!record || record.scope !== scope || !range) throw stale();
    let part = await read(range.count, range.offset);
    // 历史末尾追加时先平移旧区间，再校验内容，绝不返回相邻轮次。
    if (part.total > record.total && signature(part.messages) !== range.signature) {
      part = await read(range.count, range.offset + part.total - record.total);
    }
    if (signature(part.messages) !== range.signature) throw stale();
    return { messages: part.messages, total: record.ranges.length, hasMore: page+1 < record.ranges.length, processId:id };
  }

  async page(scope: string, read: Reader, offset: number, live: boolean) {
    let source: Message[] = [];
    let tail: Page | undefined;
    let more = true, turns = 0, bytes = 0;
    // 限制冷读工作量。超长单轮到达预算时仍能接着翻页。
    while (more && turns < 10 && source.length < 5000 && bytes < 16*1024*1024) {
      const part = await read(250, offset + source.length);
      tail ??= part;
      if (!part.messages.length) { more = false; break; }
      let from = part.messages.length;
      while (from > 0 && turns < 10) if (question(part.messages[--from]!)) turns++;
      const batch = part.messages.slice(from);
      bytes += JSON.stringify(batch).length * 2;
      source = batch.concat(source);
      more = from > 0 || part.hasMore;
    }
    const messages: Message[] = [];
    let start = 0;
    while (start < source.length) {
      let end = start + 1;
      while (end < source.length && !question(source[end]!)) ++end;
      const running = live && !offset && end === source.length;
      let final = end;
      while (!running && final > start) {
        const m = source[final-1]!;
        if (!answer(m) || m.phase === 'commentary' || m.phase === 'progress') break;
        final--;
      }
      const turnId = source[start]!.id;
      let group = -1;
      const flush = (until: number) => {
        if (group < 0) return;
        const ranges: Range[] = [];
        for (let i=group; i<until;) {
          let next = Math.min(i+50,until);
          // 不把紧邻的工具结果切到下一页。
          if (next < until && source[next]?.kind === 'tool_result' && source[next-1]?.kind === 'tool_use') next--;
          ranges.push({offset:offset+source.length-next,count:next-i,signature:signature(source.slice(i,next))});
          i = next;
        }
        const id = createHash('sha256').update(JSON.stringify([scope,turnId,ranges])).digest('hex');
        this.references.delete(id);
        this.references.set(id,{scope,ranges,total:tail!.total});
        while (this.references.size > 2048) this.references.delete(this.references.keys().next().value!);
        const hasErrors = source.slice(group,until).some(m => m.isError || (m.toolResult as Message)?.isError);
        messages.push({id:'process-'+id,kind:'process',processId:id,count:until-group,turnId,hasErrors});
        group = -1;
      };
      const keep = new Set(source.slice(start,end).filter(m => m.kind === 'tool_use' &&
        ['AskUserQuestion','ExitPlanMode'].includes(String(m.toolName))).map(m=>m.toolId));
      for (let i=start; i<end; i++) {
        const m = source[i]!;
        const process = m.kind === 'thinking' ||
          (m.kind === 'tool_use' || m.kind === 'tool_result') && !keep.has(m.toolId) ||
          answer(m) && final < end && i < final && !['final','final_answer'].includes(String(m.phase)) && !m.images && !m.files;
        if (!running && process) { if (group < 0) group = i; continue; }
        flush(i);
        messages.push({...m,turnId:m.turnId ?? turnId});
      }
      flush(end);
      start = end;
    }
    return {messages,total:tail?.total ?? 0,hasMore:more,tokenUsage:tail?.tokenUsage,turnOffset:offset+source.length};
  }
}

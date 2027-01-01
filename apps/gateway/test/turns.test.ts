import { it, expect } from 'vitest';
import { TurnIndex } from '../src/turns.js';

function fixture() {
  const rows = Array.from({length:12},(_,i) => [
    {kind:'text',role:'user',id:'q'+i,content:'提问'+i},
    ...Array.from({length:i===11 ? 1000 : 2},(_,j) =>
      j%2 ? {kind:'tool_use',id:i+'-'+j,toolName:'Bash',toolInput:'过程'+j} :
        {kind:'text',role:'assistant',id:i+'-'+j,content:'过程'+j}),
    {kind:'text',role:'assistant',id:'a'+i,content:'结果'+i},
  ]).flat();
  const read = async (limit:number,offset:number) => {
    const end = rows.length-offset;
    return {messages:rows.slice(Math.max(0,end-limit),end),total:rows.length,hasMore:end>limit};
  };
  return { rows,read,index:new TurnIndex() };
}
it('pages by question, never sends collapsed bodies, and isolates detail references', async()=>{
  const {rows,read,index} = fixture();
  const page = await index.page('A',read,0,false);
  expect(JSON.stringify(page)).not.toContain('过程');
  expect(page.messages).toHaveLength(30);
  expect(page.messages[0]?.id).toBe('q2');
  expect(page.messages.at(-1)?.id).toBe('a11');
  const id = String(page.messages.at(-2)?.processId);
  const prev = await index.page('A',read,page.turnOffset,false);
  expect(prev.messages[0]?.id).toBe('q0');
  expect(prev.hasMore).toBe(false);
  await expect(index.detail('B',read,id,0)).rejects.toThrow();
  rows.push({kind:'text',role:'user',id:'q12',content:'追加'});
  const all = [];
  for (let p=0; p<20; ++p) {
    const part = await index.detail('A',read,id,p);
    expect(part.hasMore).toBe(p<19);
    all.push(...part.messages);
  }
  expect(all).toEqual(rows.slice(-1002,-2));
  rows.at(-3)!.id = 'overwritten';
  await expect(index.detail('A',read,id,19)).rejects.toThrow();
});
it('keeps live output and actionable tools, never removes explicit final messages', async()=>{
  const {rows,read,index} = fixture();
  expect((await index.page('test',read,0,true)).messages.at(-2)?.kind).toBe('tool_use');
  Object.assign(rows.at(-2)!,{toolName:'AskUserQuestion'});
  Object.assign(rows.at(-3)!,{phase:'final'});
  expect((await index.page('test',read,0,false)).messages.slice(-3)).toMatchObject([{phase:'final'},{toolName:'AskUserQuestion'},{id:'a11'}]);
});

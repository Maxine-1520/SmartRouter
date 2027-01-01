import { it, expect } from 'vitest';
import { focusRows, turnStart, showTaskReply } from '../src/shared/focus';
import type { ChatItem } from '../src/shared/chat';

const question = (id:string):ChatItem => ({id,type:'user',text:id});
const answer = (id:string):ChatItem => ({id,type:'assistant',text:id});
it.each([300,1000])('groups a %i item turn before windowing, keeps multi-part answers', count => {
  const items: ChatItem[] = [question('q'), ...Array.from({length:count},(_,i):ChatItem =>
    i%2 ? {type:'tool',id:String(i),input:{},toolId:String(i),name:'shell'} : answer(String(i))),
    answer('last-a'),answer('last-b')];
  expect(turnStart(items)).toBe(0);
  expect(focusRows(items,0,false).map(x=>x.kind==='item'?x.item.id:x.items.length)).toEqual(['q',count,'last-a','last-b']);
  expect(focusRows(items,0,true).length).toBeGreaterThan(count/2);
});
it('keeps questions, notices and explicit finals; counts only real turns',()=>{
  const items:ChatItem[] = [...Array.from({length:11},(_,i)=>question(String(i))),
    {type:'assistant',text:'keep',phase:'final',id:'final'},
    {type:'user',id:'steer',interject:true,text:'steer'},
    {type:'tool',name:'AskUserQuestion',input:{},id:'ask'},
    {type:'notice',level:'error',text:'x',id:'error'},answer('last')];
  expect(turnStart(items)).toBe(1);
  expect(focusRows(items,1,false).every(row=>row.kind==='item')).toBe(true);
});

it('只在显示时将已登记的续聊提示与本人提问区分开',()=>{
  const item: ChatItem = {type:'user',id:'event',text:'后台命令 id 已结束，退出码 7。请结合原任务说明结果。仅分析，不执行新命令。'};
  const task = {id:'id',source:'host',started:1,description:'构建',status:'failed',exitCode:7,follow:'answered'} as const;
  expect(showTaskReply(item, [task])).toMatchObject({type:'notice',text:'后台命令自动续聊 · 构建 · 退出码 7'});
  expect(showTaskReply(item, [])).toBe(item);
  expect(showTaskReply(item, [{...task,follow:'none'}])).toBe(item);
  expect(showTaskReply({...item,text:item.text+'请继续'}, [task]).type).toBe('user');
});

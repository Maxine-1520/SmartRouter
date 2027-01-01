import type { ChatItem, TaskRecord } from './chat';

/** 按登记状态和固定消息一起识别续聊，不把相似的用户提问或未确认任务改成通知。 */
export function showTaskReply(item: ChatItem, tasks?: TaskRecord[]): ChatItem {
  if (item.type !== 'user' || item.pending || item.interject || item.attachments?.length || !tasks?.length ||
      !item.text.startsWith('后台命令 ')) return item;
  const task = tasks.find(t => t.source !== 'cloud' && t.exitCode != null &&
    ['sending','answered','unknown'].includes(t.follow) &&
    item.text === '后台命令 ' + t.id + ' 已结束，退出码 ' + t.exitCode + '。请结合原任务说明结果。仅分析，不执行新命令。');
  if (!task) return item;
  return { type:'notice', id:item.id, level:'info', text:'后台命令自动续聊 · ' + task.description + ' · 退出码 ' + task.exitCode };
}

type Cell = { item: ChatItem; index: number };
export type FocusRow = ({ kind:'item' } & Cell) | { kind:'group'; items: Cell[]; complete: boolean };
const question = (item: ChatItem) => item.type === 'user' && !item.interject;

export function turnStart(items: ChatItem[], turns = 10) {
  for (let i = items.length - 1; i >= 0; --i) if (question(items[i]!) && --turns === 0) return i;
  return 0;
}

/** 先按提问划分轮次，保留整段末尾回答和无法明确分类的内容。 */
export function focusRows(items: ChatItem[], start: number, running: boolean): FocusRow[] {
  const rows: FocusRow[] = [];
  let begin = start;
  while (begin < items.length) {
    let end = begin + 1;
    while (end < items.length && !question(items[end]!)) end++;
    const complete = end < items.length || !running;
    let final = end;
    if (complete) {
      for (let j = end - 1; j >= begin; j--) {
        const x = items[j]!;
        if (x.type === 'assistant' && x.phase !== 'progress') final = j;
        else break;
      }
    }
    let group: Cell[] = [];
    const flush = () => {
      if (group.length) rows.push({kind:'group',items:group,complete});
      group = [];
    };
    for (let index = begin; index < end; ++index) {
      const item = items[index]!;
      const process = item.type === 'thinking' ||
        item.type === 'tool' && !['AskUserQuestion','ExitPlanMode'].includes(item.name) && (complete || item.name !== 'TodoWrite') ||
        item.type === 'assistant' && item.phase !== 'final' && index < final && final < end;
      if (process) group.push({item,index});
      else { flush(); rows.push({kind:'item',item,index}); }
    }
    flush();
    begin = end;
  }
  return rows;
}

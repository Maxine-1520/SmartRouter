import {expect,it} from 'vitest';
import {applyFrame,emptyChat,fromHistory,formatTime,messageTime,addUserMessage} from '../src/shared/chat';

it('normalizes live and persisted times without inventing missing history',()=>{
  const timestamp='2026-12-22T10:20:30Z';
  const frame={kind:'text',role:'assistant',content:'reply',timestamp};
  expect(applyFrame(emptyChat(),frame).items[0]).toMatchObject({at:Date.parse(timestamp)});
  expect(fromHistory([frame])[0]).toMatchObject({at:Date.parse(timestamp)});
  expect(addUserMessage(emptyChat(),'question','id').items[0]).toHaveProperty('at');
  expect(messageTime(Date.parse(timestamp)/1000)).toBe(Date.parse(timestamp));
  expect(formatTime(messageTime('bad'))).toBe('');
});

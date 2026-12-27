import { expect, it } from 'vitest';
import { makeChatLink, readChatLink } from '../src/shared/chatLink';

const ids = {keyId:'17dd66bc8c044219',projectId:'project-3',sessionId:'tid_42'};
it('round-trips only the public IDs in SmartRouter links', () => {
  const url = makeChatLink({...ids, secret:'test', command:'anything'} as typeof ids);
  expect(url).toBe('smartrouter://chat/17dd66bc8c044219/project-3/tid_42');
  expect(readChatLink(url)).toEqual(ids);
});
it('rejects malformed keys, escaped paths, parameters and extra command line material', () => {
  const link = makeChatLink(ids);
  for (const value of [null, '', link+'?q=1', link+'#fragment', link+'\n', link+' --test', link.replace('tid_42','a%2Fb'),
    link.replace('project-3','..'),link.replace(ids.keyId,'short'),link.replace('chat','user@chat'),link+'a'.repeat(600)]) {
    expect(readChatLink(value)).toBeUndefined();
  }
  expect(()=>makeChatLink({...ids,sessionId:'x/y'})).toThrow();
});

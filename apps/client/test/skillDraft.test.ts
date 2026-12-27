import { describe,expect,it } from 'vitest';
import { readSkillDraft, skillNameValid, skillReady, skillLimit } from '../src/renderer/src/shell/skillDraft';

describe('Import a project skill draft', () => {
  it('reads a Windows document with BOM, quotes, folded descriptions and fenced content', () => {
    const input = '\ufeff---\r\nname: "review-tests"\r\ndescription: >-\r\n  Review: tests\r\n  for Windows.\r\ntools: [example]\r\n---\r\n\r\n# Instructions\r\n---\r\nRun tests.';
    expect(readSkillDraft(input)).toEqual({
      name:'review-tests',description:'Review: tests for Windows.',instructions:'# Instructions\n---\nRun tests.',
    });
  });
  it('round-trips a gateway-created document with Unicode and markdown', () => {
    const description = '程序说 "你好" # Foo';
    const source = '---\nname: "lint-123"\ndescription: '+JSON.stringify(description)+'\n---\n\n**保留** # 标题\n';
    expect(readSkillDraft(source)).toEqual({name:'lint-123',description,instructions:'**保留** # 标题'});
  });
  it.each(['../example','test--command','INVALID','x'.repeat(65),'','ab\ncd'])('rejects invalid identifiers: %s',name=>{
    expect(skillNameValid(name)).toBe(false);
  });
  it('never silently truncates a document or imports binary data', () => {
    for (const content of ['\0', 'x'.repeat(128001), '中'.repeat(skillLimit/2),'   ']) {
      expect(()=>readSkillDraft('---\nname: code\ndescription: desc\n---\n'+content)).toThrow();
    }
    expect(skillReady({name:'ab',description:'hello\nthere',instructions:'text'})).toBe(false);
  });
  it.each(['name: code','name: code\nname: other\ndescription: desc','name: [code]\ndescription: ok','name: !!js/function abc\ndescription: example','__proto__: {name: unexpected, description: fake}'])('rejects malformed or unsafe metadata',head=>{
    expect(()=>readSkillDraft('---\n'+head+'\n---\nBody')).toThrow();
  });
});

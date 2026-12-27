import { expect, it } from 'vitest';
import { changeContext, parseContext, previewWindow, readContextEntries, usageDetails, withContext } from '../src/renderer/src/context/limits';
import { promptPayload } from '../src/renderer/src/conversation/thread';

it('parses model limits and distinguishes a reported effective budget from the request', () => {
  expect(usageDetails(234278,258400)).toMatchObject({percent:91,size:258400,remaining:24122});
  expect(usageDetails(300000,258400)).toMatchObject({tokens:300000,percent:100,remaining:0});
  expect(usageDetails(6,0)).toBeUndefined();
  expect(usageDetails(0,NaN)).toBeUndefined();
  const {entry,error} = parseContext('astra','272,000','２４４，８００');
  expect(error).toBeUndefined();
  expect(entry).toEqual({model:'astra',modelContextWindow:272000,modelAutoCompactTokenLimit:244800});
  expect(parseContext('astra','272000','244801').error).toContain('90%');
  for (const invalid of ['-1','0','1,2,3','125.5','4e5','200k','9007199254740992','0x111']) {
    expect(parseContext('astra',invalid,'').error).toBeTruthy();
  }
  expect(parseContext('','','').error).toBeUndefined();
  expect(parseContext('','','1000').error).toBeTruthy();
  expect(parseContext('astra','','220000').error).toBeUndefined();
});

it('previews reservations without changing either the input or actual usage', () => {
  expect(previewWindow(272000)).toEqual({estimated:258400,maxThreshold:244800});
  expect(previewWindow(400000)).toEqual({estimated:380000,maxThreshold:360000});
  expect(previewWindow(128000)).toEqual({estimated:121600,maxThreshold:115200});
  expect(previewWindow(101)).toEqual({estimated:95,maxThreshold:90});
  for (const value of [0,-1,NaN,undefined,1.5,Number.MAX_SAFE_INTEGER + 1]) expect(previewWindow(value)).toBeUndefined();
});

it('retains only validated model-scoped fields from local settings and rejects forged options', () => {
  const raw = JSON.stringify([
    {model:'a', modelContextWindow:280000, arbitrary:'x', permissionMode:'bypassPermissions', apiKey:'bad'},
    {model:'b', modelContextWindow:0},
    {model:'c',modelContextWindow:30000,modelAutoCompactTokenLimit:29000},
    {model:'d', modelAutoCompactTokenLimit:171000},
    {model:'__proto__', modelContextWindow:272000},
    null, ['broken'],false, {},
  ]);
  const result = readContextEntries(raw);
  expect([...result.keys()]).toEqual(['a','d','__proto__']);
  expect(result.get('a')).toEqual({model:'a',modelContextWindow:280000});
  expect(result.get('d')).toEqual({model:'d',modelAutoCompactTokenLimit:171000});
  expect(readContextEntries('{bad').size).toBe(0);
  expect(readContextEntries('{"a":1}').size).toBe(0);
  expect(changeContext(result,{model:'d'}).has('d')).toBe(false);
  expect(result.has('d')).toBe(true);
  expect(() => changeContext(result,{model:'x',modelContextWindow:-1})).toThrow();
});

it('keeps request snapshots independent across handoffs, queued messages, models and defaults', () => {
  const prefs = { model:'astra', effort:'persistent', permissionMode:'acceptEdits' as const };
  const active = withContext(prefs,{model:'astra',modelContextWindow:272000,modelAutoCompactTokenLimit:220000});
  const queued = promptPayload({text:'Review',plan:false,files:[]},active);
  expect(queued.options).toMatchObject({ ...prefs,modelContextWindow:272000,modelAutoCompactTokenLimit:220000 });
  expect(withContext(prefs,undefined)).toStrictEqual(prefs);
  expect(withContext(active)).toStrictEqual(prefs);
  expect(withContext(active,{model:'other',modelContextWindow:90000})).toStrictEqual(prefs);
  expect(withContext(active,{model:'astra',modelAutoCompactTokenLimit:185000})).toStrictEqual({...prefs,modelAutoCompactTokenLimit:185000});
  expect(queued.options.modelContextWindow).toBe(272000);
  expect(queued.options.modelAutoCompactTokenLimit).toBe(220000);
});

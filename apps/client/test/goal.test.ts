import { expect, it } from 'vitest';
import { goalLimit, goalPatch, goalStates, parseGoalResponse, validateObjective } from '../src/shared/goal';
import { blankPrompt, persistentCommand, promptPayload, steerable } from '../src/renderer/src/conversation/thread';
import { mergeDraft } from '../src/renderer/src/conversation/pending';

it('accepts only user-editable fields and the six Codex goal states', () => {
  const goal = { objective:'write a test', threadId:'hidden', status:'active', tokensUsed:80, timeUsedSeconds:10 };
  expect(goalPatch(goal)).toStrictEqual({objective:'write a test',status:'active'});
  expect(goalPatch({tokenBudget:null})).toStrictEqual({tokenBudget:null});
  expect(goalPatch({objective:'   ready  ',tokenBudget:10,status:'paused'})).toStrictEqual({objective:'ready', tokenBudget:10, status:'paused'});
  for (const data of [null, [], {}, {threadId:'other'}, {tokenBudget:-1}, {tokenBudget:1.2}, {status:'complete'}, {objective:3}]) {
    expect(()=>goalPatch(data)).toThrow();
  }
  for (const status of goalStates) {
    const parsed=parseGoalResponse({goal:{...goal,status}});
    expect(parsed).toMatchObject({status,tokensUsed:80,timeUsedSeconds:10,objective:goal.objective});
    expect(parsed).not.toHaveProperty('threadId');
  }
  expect(parseGoalResponse({goal:null})).toBeNull();
  expect(()=>parseGoalResponse({goal:{...goal,status:'custom'}})).toThrow();
});

it('counts Unicode characters rather than UTF-16 words',()=>{
  expect(validateObjective('  ')).toBeTruthy();
  expect(validateObjective('🌱'.repeat(goalLimit))).toBeUndefined();
  expect(validateObjective('A'.repeat(goalLimit+1))).toBeTruthy();
});

it('the initial objective travels only on its own turn and is recoverable after transport failure',()=>{
  expect(persistentCommand('/goalkeeper')).toBeUndefined();
  expect(persistentCommand('/goal\n 校对代码')).toBe('校对代码');
  const prompt={...blankPrompt(),text:'校对代码',createGoal:true,nextTurnOnly:true};
  const chosen={model:'demo',effort:'high',modelContextWindow:272000};
  expect(steerable(prompt)).toBe(false);
  const payload=promptPayload(prompt,chosen);
  expect(payload.options).toMatchObject({...chosen,goal:{objective:'校对代码'}});
  expect(payload.content).toBe('校对代码');
  expect(promptPayload({...prompt,text:'更改目标'},chosen).options.goal).toEqual({objective:'更改目标'});
  expect(promptPayload({...blankPrompt(),text:'下一轮'},chosen).options).not.toHaveProperty('goal');
  expect(mergeDraft(prompt,blankPrompt()).text).toBe('/goal 校对代码');
});

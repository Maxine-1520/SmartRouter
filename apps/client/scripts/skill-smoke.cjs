const assert = require('node:assert/strict');

function fixture(win, replies) {
  const { ipcMain } = require('electron');
  const state = replies['conn:state'];
  Object.assign(state.policy,{ nativeOnly:true, host:false, publicSkills:true, personalSkills:true });
  const items = replies['api:skills'] = ['admin','user','repo'].map(scope => ({
    id: scope, scope, name:'report', description:'来源 ' + scope, enabled:true, canToggle:scope !== 'admin', conflict:true,
  }));
  const calls = globalThis.skillCalls = [];
  const check = p => { if (p !== 'p') throw Error('非当前项目'); };
  ipcMain.handle('api:skill',(_,p,id)=>{
    check(p);
    return {skill:items.find(s=>s.id===id), content:'---\nname: report\ndescription: 样例\n---\n\n' + id + ' 正文'};
  });
  ipcMain.handle('api:toggleSkill',(_,p,id,enabled)=>{
    check(p);
    const skill=items.find(s=>s.id===id);
    if (!skill.canToggle) throw Error('只读');
    calls.push(['toggle',id,enabled]);
    skill.enabled=enabled;
    return skill;
  });
  ipcMain.handle('api:createSkill',(_,p,input)=>{
    check(p);
    calls.push(['create',input.name,input.scope]);
    const skill = {...input,id:input.name,enabled:true,canToggle:true};
    items.push(skill);
    return skill;
  });
  globalThis.changeSkills = allowed => {
    state.policy.personalSkills = allowed;
    state.policy.projectSkills = allowed;
    for (const skill of items.slice()) if (!allowed && skill.scope !== 'admin') items.splice(items.indexOf(skill),1);
    win.webContents.send('conn:state',state);
  };
}

async function run(page, app, capture) {
  const panel = page.locator('.project-skills');
  const item = scope => panel.locator('.skill-item').filter({hasText:'来源 ' + scope});
  const open = async () => {
    await page.getByRole('button',{name:'技能',exact:true}).click();
    await item('admin').waitFor();
  };
  await page.locator('.session-row').filter({hasText:'Offline chat'}).first().click();
  await open();
  assert.equal(await panel.locator('.skill-item').count(),3);
  assert.equal(await item('admin').getByRole('switch').count(),0);
  assert.equal(await panel.getByText('同名技能').count(),3);
  if (capture) await capture();
  await item('admin').getByText('源码').click();
  await panel.getByText('公共技能 · report').waitFor();
  assert.ok((await panel.locator('textarea').first().inputValue()).includes('admin 正文'));
  await panel.getByText('返回列表').click();
  await item('user').getByText('插入草稿').click();
  await panel.waitFor({state:'hidden'});
  assert.equal((await page.locator('.composer textarea').first().inputValue()).trim(),'$report@user');
  await open();
  await item('repo').getByRole('switch').click();
  await item('repo').locator('[aria-checked=false]').waitFor();
  assert.ok(await item('repo').getByRole('button',{name:'插入草稿'}).isDisabled());
  await panel.locator('input[type=file]').setInputFiles({
    name:'SKILL.md',mimeType:'text/markdown',buffer:Buffer.from('---\nname: sample\ndescription: 样例\n---\n\n这是样例正文'),
  });
  await panel.locator('textarea').first().waitFor();
  assert.equal(await panel.locator('textarea').first().inputValue(),'这是样例正文');
  await panel.locator('button').filter({hasText:'保存为个人技能'}).click();
  await panel.locator('.skill-item').filter({hasText:'sample'}).waitFor();
  await panel.getByText('新建技能').click();
  await panel.locator('.ant-segmented').getByText('保存为项目技能').click();
  await panel.getByPlaceholder('技能名称，例如 review-tests').fill('project-doc');
  await panel.getByPlaceholder('简短描述').fill('样例项目');
  await panel.getByPlaceholder('技能正文').fill('仅本项目');
  await panel.locator('button').filter({hasText:'保存为项目技能'}).click();
  await panel.locator('.skill-item').filter({hasText:'project-doc'}).waitFor();
  assert.deepEqual(await app.evaluate(()=>globalThis.skillCalls),[
    ['toggle','repo',false],['create','sample','user'],['create','project-doc','repo'],
  ]);
  await item('user').getByText('源码').click();
  await panel.getByText('个人技能 · report').waitFor();
  await app.evaluate(()=>globalThis.changeSkills(false));
  await panel.waitFor({state:'hidden'});
  await open();
  assert.equal(await panel.locator('.skill-item').count(),1);
  assert.equal(await panel.getByText('新建技能').count(),0);
  await item('admin').getByText('插入草稿').click();
  await panel.waitFor({state:'hidden'});
  assert.ok((await page.locator('.composer textarea').first().inputValue()).includes('$report@admin'));
  assert.equal(await app.evaluate(()=>globalThis.sent.length),0);
  console.log('PASS scoped skills, read-only public item, explicit source, import to user, project create, toggle, revoke and draft');
}

module.exports={fixture,run};

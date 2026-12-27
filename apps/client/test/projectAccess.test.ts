import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectAccessStore, type AccessBinding } from '../src/main/projectAccess';

describe('权限选择按本机项目保存', () => {
  let profile:string;
  let ref:AccessBinding;
  let active: AccessBinding[];
  const open = () => new ProjectAccessStore(profile,r => active.some(item =>
    item.keyId === r.keyId && item.folder === r.folder && item.projectId === r.projectId));
  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(),'smartrouter-access-'));
    ref = {keyId:'test-a',projectId:'demo',folder:join(profile,'项目 A'),origin:'https://example.invalid'};
    mkdirSync(ref.folder);
    active = [ref];
  });
  afterEach(() => { rmSync(profile,{recursive:true,force:true}); });
  it.each(['default','acceptEdits','bypassPermissions'] as const)('只在首次选择 %s，重启读取后可随时重置', async mode => {
    const first = open();
    expect(await first.get(ref)).toBeNull();
    await first.set(ref,mode);
    const again = open();
    for (let i=0;i<3;i++) expect(await again.get(ref)).toBe(mode);
    await again.set(ref,null);
    expect(await open().get(ref)).toBeNull();
  });
  it('不同连接、不同项目、不同源均不能继承',async () => {
    const store = open();
    await store.set(ref,'bypassPermissions');
    const keyB = {...ref,keyId:'test-b'};
    const projectB = {...ref,projectId:'demo-b'};
    active.push(keyB,projectB);
    expect(await store.get(keyB)).toBeNull();
    expect(await store.get(projectB)).toBeNull();
    expect(await store.get({...ref,origin:'https://elsewhere.invalid'})).toBeNull();
    expect(await open().get(ref)).toBeNull();
  });
  it('磁盘上换成同名新文件夹也不继承完全访问', async () => {
    const store = open();
    await store.set(ref,'bypassPermissions');
    renameSync(ref.folder,join(profile,'previous'));
    mkdirSync(ref.folder);
    expect(await store.get(ref)).toBeNull();
    expect(await open().get(ref)).toBeNull();
  });
  it('移除项目或重绑路径会使旧选择失效，先前目录绑定回来也需确认', async () => {
    const store = open();
    await store.set(ref,'bypassPermissions');
    active = [];
    store.reconcile(ref.keyId);
    await expect(store.set(ref,'bypassPermissions')).rejects.toThrow();
    active.push(ref);
    expect(await open().get(ref)).toBeNull();
    await store.set(ref,'acceptEdits');
    store.forget(ref.keyId);
    expect(await open().get(ref)).toBeNull();
  });
  it.each(['disconnect','reset','downgrade'])('异步写入不能覆盖后续的 %s',async next => {
    const store = open();
    const earlier = store.set(ref,'bypassPermissions');
    if (next === 'disconnect') store.invalidate();
    else await store.set(ref,next==='reset'?null:'acceptEdits');
    await expect(earlier).rejects.toThrow(/已变化/);
    expect(await open().get(ref)).toBe(next === 'downgrade' ? 'acceptEdits' : null);
  });
  it('配置损坏、字段不完整或伪造枚举不得启用完全访问',async () => {
    const p = join(profile,'project-access.json');
    writeFileSync(p,'[bad');
    expect(await open().get(ref)).toBeNull();
    writeFileSync(p,JSON.stringify([{...ref,mode:'bypassPermissions'}]));
    expect(await open().get(ref)).toBeNull();
    await expect(open().set(ref,'invalid' as never)).rejects.toThrow();
  });
});

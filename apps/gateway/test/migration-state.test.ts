import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Gateway, type GatewayConfig } from '../src/server.js';
import { GatewayState, digestOf } from '../src/state.js';

const digest = digestOf('migration-fixture');
const userId = 'b'.repeat(16), id = digest.slice(0,16), account = 'sr_b';
const batch = { batchId: '2'.repeat(32), account, keyIds:[id], pending:false };
const user = { id:userId, account, enabled:false, name:'B', createdAt:1, limits:{} };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sr-recovery-')); });
afterEach(() => rmSync(dir,{recursive:true, force:true, maxRetries:4}));

function setup(record: unknown, enabled = false) {
  writeFileSync(join(dir,'state.json'), JSON.stringify({
    version:1, migration:{version:1,users:{[userId]:record}},
    directory:{revision:1, users:[{...user,enabled}]},
    keys:[{id,userId,digest,createdAt:1,note:'',revokedAt:null,lastUsedAt:null,projects:[],
      policy:{native:true,nativeOnly:true,codexWorkspaceOnly:true,host:false,files:false}}],
  }));
}
const activate = { op:'users.save', enabled:true, userId, name:user.name, revision:1, account };
function open(executionOnly = true) {
  const config: GatewayConfig = {
    executionOnly, stateDir:dir, workRoot:join(dir,'work'),listen:{host:'127.0.0.1',port:0},tls:'static',
    ...(!executionOnly && { cloudcli:{baseUrl:'http://127.0.0.1:1',username:'fixture',password:'fixture'} }),
  };
  return new Gateway(config);
}

test('an incomplete maintenance window blocks startup, even before route switching', () => {
  writeFileSync(join(dir,'.migration.json'),'{}');
  expect(() => open()).toThrow(/迁移尚未完成/);
});
test('rejects mismatched users, retired ID reuse and malformed or pending active batches', () => {
  for (const data of [null, {}, {...batch,account:'other'}, {...batch,keyIds:['1'.repeat(16)]},
    {...batch,keyIds:[id,id]}, {...batch,batchId:'test'}, {...batch,pending:1}, {...batch,pending:true}]) {
    setup(data, true);
    expect(() => new GatewayState(dir)).toThrow(/迁移/);
  }
});
test('pending recovery never silently restores the old route or allows activation', () => {
  setup({...batch,pending:true});
  expect(() => open(false)).toThrow(/独立控制/);
  const gateway = open();
  try {
    expect(gateway.manage({op:'users.list'})).toMatchObject({users:[{enabled:false,migration:'pending'}]});
    expect(gateway.state.byDigest(digest)).toBeUndefined();
    expect(() => gateway.manage(activate)).toThrow(/恢复/);
    expect(() => gateway.state.issue(digestOf('other'),'',userId)).toThrow(/启用/);
    expect(() => gateway.state.rotate(id,digestOf('other'),1)).toThrow(/启用/);
  } finally { gateway.stop(); }
});
test('a verified route retains its identity across explicit activation, rotation, retirement and restart', () => {
  setup(batch);
  const gateway = open();
  try {
    expect(gateway.state.byDigest(digest)).toBeUndefined();
    expect(gateway.manage(activate)).toMatchObject({users:[{enabled:true,migration:'isolated'}]});
    const state = gateway.state;
    expect(state.byDigest(digest)?.id).toEqual(id);
    state.rotate(id,digestOf('new'),2);
    state.update(id,{revoked:true});
    state.remove(id);
    const reloaded = new GatewayState(dir);
    expect(reloaded.requiresIsolation).toBe(true);
    expect(reloaded.migrationStatus(userId)).toBe('isolated');
    expect(() => reloaded.saveUser({...activate,revision:reloaded.directory.revision,account:'other'})).toThrow(/已迁移/);
  } finally { gateway.stop(); }
});

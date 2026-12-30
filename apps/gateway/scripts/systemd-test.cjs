// A real systemd and two socket-activated gateways. The only model is the guest loopback fixture.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

function processes(id) {
  const unit = '/sys/fs/cgroup/system.slice/smartrouter-worker-' + id + '.service';
  return fs.readFileSync(unit + '/cgroup.procs', 'utf8').trim().split(/\s+/).filter(Boolean);
}

module.exports = async function({ admin, issue, connect, ready, create, thread, wait, A, B, tool, clear }) {
  await wait(() => admin({ op:'status' }).catch(() => false));
  const keys = [await issue(A), await issue(B)];
  for (const key of keys) {
    const owner = await ready(key.userId);
    assert.deepEqual(owner.execution.engines, ['native']);
    await admin({ op:'keys.update', id:key.id, policy:{ ...key.policy, nativeFullAccess:true, codexWorkspaceOnly:false } });
    await ready(key.userId);
    console.log('PASS systemd controller worker', owner.id, owner.execution.uid);
  }
  const projects = await Promise.all(keys.map((key, i) => create(key, 'Guest' + i)));
  const task = async (i, kind, full = true) => {
    const key = keys[i];
    const sid = await thread(key, projects[i]);
    const peer = await connect(key);
    const job = tool('python3 -ISB /opt/probe.py ' + key.userId + ' ' + kind);
    try {
      peer.run(sid, { nativeFullAccess:full });
      await peer.next(f => f.kind === 'complete');
      const access = peer.frames.find(f => f.kind === 'cf_codex_access')?.access;
      assert.equal(access, full ? 'dangerFullAccess' : 'workspaceWrite');
      console.log('VM tool', i, kind, access, String(job.result).slice(-500));
      assert(String(job.result).includes('SR_PROBE_OK'), JSON.stringify(peer.frames.slice(-3)).slice(-1400));
    } finally {
      clear();
      peer.ws.close();
    }
  };
  await task(0, 'resources');
  await task(1, 'ordinary');
  await task(0, 'ordinary', false);
  await task(1, 'ordinary', false);

  // Kill A by reaching its own MemoryMax. B must keep its existing process and connection.
  const beforeA = processes(A);
  const beforeB = processes(B);
  assert(beforeA.length && beforeB.length);
  const healthy = await connect(keys[1]);
  const peer = await connect(keys[0]);
  const job = tool('python3 -ISB /opt/probe.py ' + A + ' memory');
  peer.run(await thread(keys[0], projects[0]), { nativeFullAccess:true });
  await wait(() => job.sent);
  await wait(() => peer.ws.readyState === peer.ws.CLOSED, 28);
  clear();
  assert.equal(healthy.ws.readyState, healthy.ws.OPEN);
  healthy.run(await thread(keys[1], projects[1]));
  await healthy.next(f => f.kind === 'complete');
  healthy.ws.close();
  await task(1, 'ordinary');
  assert(processes(B).some(pid => beforeB.includes(pid)), 'unaffected worker restarted');
  await ready(A);
  await task(0, 'ordinary');
  assert(!processes(A).some(pid => beforeA.includes(pid)), 'old processes remained after OOM');
  console.log('PASS peer stayed connected, affected worker restarted and new turn succeeded');
};

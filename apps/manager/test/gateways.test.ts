import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayService, BUNDLED_GATEWAY_VERSION } from '../src/main/gateways';
import type { GatewayLimits } from '../src/shared/types';

const remote = vi.hoisted(() => ({ version:undefined as string | undefined, ops:[] as unknown[], manifest:'0.40.0' }));
vi.mock('@claudefans/core',async () => {
  const { supportsCodexAdmin, GatewayOpError } = await import('../../../packages/core/src/gateway');
  return {
    supportsCodexAdmin, GatewayOpError,
    readSessionFacts:async () => ({}),
    adminPrefix:() => '',
    probeGateway: async () => ({ installed:true, active:true, legacy:false, cloudcli:true, manifest:{version:remote.manifest} }),
    gatewayAdmin: async (_ssh:unknown,_prefix:unknown,_manifest:unknown, request:Record<string,unknown>) => {
      remote.ops.push(request.op);
      if (request.op==='keys.list') return [];
      if (request.op==='keys.update') return {providers:request.providers};
      return {version:remote.version, active:0, queued:0, limits:{}};
    },
  };
});

const service=() => new GatewayService({connection:()=>({ssh:{}})} as never, {has:()=>false} as never);
const limits={codexTotal:3, codexPerKey:1, queue:2} as GatewayLimits;
describe('Live gateway version', () => {
  beforeEach(() => {remote.ops=[]; remote.manifest=BUNDLED_GATEWAY_VERSION;});
  it.each([undefined, '0.39.0','bad'])('blocks writes when a stale manifest hides runtime %s',async (version) => {
    remote.version=version;
    const s=service();
    const view=await s.status('fake');
    expect(view.version).toBe(version==='0.39.0'?version:undefined);
    expect(view.needsUpdate).toBe(true);
    await expect(s.setLimits('fake',limits)).rejects.toThrow(/更新网关/);
    await expect(s.updateKey('fake','1',{providers:['codex']})).rejects.toThrow(/更新网关/);
    await expect(s.resetUsage('fake','1')).rejects.toThrow(/更新网关/);
    expect(remote.ops).toEqual(['status','keys.list','gateway.info','gateway.info','gateway.info']);
  });
  it.each([[BUNDLED_GATEWAY_VERSION,false], ['0.40.0',true]] as const)('uses runtime %s for update notices and rechecks writes on cached manifests', async (version,needsUpdate) => {
    remote.version=version;remote.manifest='0.39.0';
    const s=service();
    const view=await s.status('fake');
    expect(view.version).toBe(version);
    expect(view.needsUpdate).toBe(needsUpdate);
    await s.updateKey('fake','1',{providers:['codex']});
    await s.setLimits('fake',limits);
    remote.version='0.39.0';
    await expect(s.setLimits('fake',limits)).rejects.toThrow(/更新网关/);
    expect(remote.ops).toEqual(['status','keys.list','gateway.info','keys.update','gateway.info','limits.set','gateway.info']);
  });
  it('does not allow an untyped patch to override the admin operation',async () => {
    remote.version='0.39.0';
    const s=service();
    await s.updateKey('fake','1',{note:'updated',op:'limits.set'} as never);
    expect(remote.ops).toEqual(['keys.update']);
  });
});

import { describe, expect, test } from 'vitest';
import { adapterHint, codexUpdateAvailable, deploymentSelection, stepReady, stepDone } from '../src/shared/deployment';

const order = ['account','localization','desktop','chrome','input','cloud','codex'];
const arm = { architecture:'aarch64', statuses:{ account:false }, cloudReady:false };
const ready = { ...arm, architecture:'x86_64', statuses:{ account:true }, cloudReady:true };

describe('Deployment planning', () => {
  test('ARM64 clean deployment bypasses Chrome and still reaches Codex', () => {
    expect(deploymentSelection(arm,order)).toEqual(order.filter(id => id !== 'chrome'));
    expect(stepReady(arm,'chrome',['account'])).toBe(false);
  });
  test('individually executing Codex requires a working CloudCLI', () => {
    expect(stepReady({...arm,statuses:{ account:true }},'codex')).toBe(false);
    expect(stepReady(ready,'codex')).toBe(true);
    expect(stepReady(ready,'chrome')).toBe(true);
  });
  test('selection normalizes order and removes dependents with their prerequisites', () => {
    expect(deploymentSelection(arm,order,['codex','cloud','account'])).toEqual(['account','cloud','codex']);
    expect(deploymentSelection(arm,order,['codex','account'])).toEqual(['account']);
    expect(deploymentSelection(arm,order,['codex','cloud'])).toEqual([]);
    expect(deploymentSelection(ready,order,['codex'])).toEqual(['codex']);
  });
  test('an active outdated installation remains visible as an upgrade', () => {
    expect(stepDone(ready,'cloud')).toBe(true);
    expect(stepDone({...ready,cloudNeedsUpdate:true},'cloud')).toBe(false);
    expect(deploymentSelection({...ready,cloudNeedsUpdate:true},order)).toContain('cloud');
  });
  test('offers same-version CloudCLI integration updates and distinguishes unverified installations', () => {
    expect(stepDone({...ready,codexAdapterCurrent:false},'cloud')).toBe(false);
    expect(deploymentSelection({...ready,codexAdapterCurrent:false},order)).toContain('cloud');
    const current = {cloudVersion:'1.37.7',cloudTargetVersion:'1.37.7',codexTargetVersion:'0.180.0',
      codexVersion:'0.180.0',codexSdkVersion:'0.180.0',codexAdapterCurrent:true};
    expect(adapterHint(current)).toContain('组件已安装');
    expect(adapterHint({...current,codexAdapterCurrent:false})).toContain('部署模块');
    expect(adapterHint({...current,codexVersion:'0.200.0'})).toContain('更高版本会保留');
    expect(adapterHint({...current,cloudVersion:'1.38.0'})).toContain('尚未验证');
    expect(adapterHint({})).toBeUndefined();
  });
  test('the CLI and SDK are updated together, preserving newer manual versions and old server behavior', () => {
    const current = { ...ready, statuses:{account:true,codex:true},codexTargetVersion:'0.180.0',
      codexVersion:'0.180.0',codexSdkVersion:'0.180.0',codexAdapterCurrent:true,cloudVersion:'1.37.7',cloudTargetVersion:'1.37.7' };
    for (const versions of [{codexVersion:'0.92.0'}, {codexSdkVersion:'0.179.1'}, {codexSdkVersion:undefined}]) {
      const candidate = {...current,...versions};
      expect(codexUpdateAvailable(candidate)).toBe(true);
      expect(deploymentSelection(candidate,['cloud','codex'])).toEqual(['codex']);
      expect(adapterHint(candidate)).toContain('保留当前模型清单');
    }
    for (const versions of [{},{codexTargetVersion:undefined},{codexTargetVersion:'unknown'},
      {codexVersion:'0.181.0',codexSdkVersion:'0.179.9'}, {codexSdkVersion:'1.0.0',codexVersion:'0.99.1'}]) {
      expect(deploymentSelection({...current,...versions},['cloud','codex'])).toEqual([]);
    }
  });
  test('never offers binary installs on unsupported machines', () => {
    const other = { ...arm,architecture:'ppc64le' };
    expect(deploymentSelection(other,order)).toEqual(['account','localization','desktop','input']);
  });
});

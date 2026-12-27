import type { ServerInfoView } from './types';

/** Matches the Ubuntu machine names supported by agent.py. */
type Host = Pick<ServerInfoView, 'architecture' | 'cloudReady' | 'cloudNeedsUpdate' | 'codexAdapterCurrent' | 'codexVersion' | 'codexTargetVersion' | 'codexSdkVersion' | 'statuses'>;

export function deploymentAvailable(host: Host, id: string) {
  if (id === 'chrome') return host.architecture === 'x86_64';
  if (id === 'codex' || id === 'cloud') return ['x86_64', 'aarch64'].includes(host.architecture);
  return true;
}

// Matches agent.py version_key. Keep a newer, manually managed pair together.
function compareVersion(value: string | undefined, target: string) {
  const parts = (s?: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(s ?? '')?.slice(1).map(Number) ?? [0, 0, 0];
  const a = parts(value);
  const b = parts(target);
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

type CodexVersions = Pick<Host, 'codexVersion' | 'codexSdkVersion' | 'codexTargetVersion'>;
export function codexUpdateAvailable(host: CodexVersions) {
  const target = host.codexTargetVersion;
  if (!target || !/^\d+\.\d+\.\d+/.test(target)) return false;
  const cli = compareVersion(host.codexVersion, target);
  const sdk = compareVersion(host.codexSdkVersion, target);
  return Math.max(cli, sdk) <= 0 && Math.min(cli, sdk) < 0;
}

export function stepDone(host: Host, id: string) {
  if (id === 'cloud') return host.cloudReady && !host.cloudNeedsUpdate && host.codexAdapterCurrent !== false;
  if (id === 'codex' && codexUpdateAvailable(host)) return false;
  return Boolean(host.statuses[id]);
}

/** An unmet prerequisite can be satisfied by an earlier item in the same run. */
export function stepReady(host: Host, id: string, earlier: readonly string[] = []) {
  if (!deploymentAvailable(host, id)) return false;
  if (id !== 'account' && !host.statuses.account && !earlier.includes('account')) return false;
  if (id === 'codex' && !host.cloudReady && !earlier.includes('cloud')) return false;
  return true;
}

export function deploymentSelection(host: Host, order: readonly string[], selected?: readonly string[]) {
  const next: string[] = [];
  for (const id of order) {
    if (selected ? !selected.includes(id) : stepDone(host, id)) continue;
    if (stepReady(host, id, next)) next.push(id);
  }
  return next;
}

type AdapterInfo = Pick<ServerInfoView,'cloudVersion'|'cloudTargetVersion'|'codexVersion'|'codexTargetVersion'|'codexSdkVersion'|'codexAdapterCurrent'>;

/** Indicates installed files only. Feature readiness comes from the running gateway. */
export function adapterHint(info: AdapterInfo) {
  if (info.codexAdapterCurrent === undefined) return;
  if (!info.codexAdapterCurrent) return '在部署模块更新 CloudCLI 的配套组件，才能启用目标模式和自定义上下文。';
  if (info.cloudVersion !== info.cloudTargetVersion) {
    return '当前 CloudCLI 版本尚未验证。普通对话仍可用，目标和上下文功能以客户端检测为准。';
  }
  const target = info.codexTargetVersion;
  if (codexUpdateAvailable(info)) return '在部署模块更新 Codex 和 SDK 至 ' + target + ' 即可保留当前模型清单。';
  if (!target || info.codexVersion !== target || info.codexSdkVersion !== target) {
    return '目标模式和自定义上下文需要配套的 Codex 和 SDK ' + (target || '') + '。已安装的更高版本会保留。';
  }
  return '目标和上下文组件已安装。请更新网关至 0.41.0 或更高版本，重连后在客户端的远程连接设置中检查服务器能力。';
}

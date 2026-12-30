import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as modules from 'node:module';
import { pathToFileURL } from 'node:url';
import { cloudCodexPaths, type ExecutionProfile } from './execution-profile.js';

export interface CodexAdapter { provider: string; sdk: string }

/** 只启用在 Linux 实验中实际核对过的调用点。入口和依赖的 root 归属已由 checkIdentity 核实。 */
export function verifiedCodexAdapter(p: ExecutionProfile): CodexAdapter | undefined {
  if (!p.engines.includes('codex') || typeof modules.registerHooks !== 'function' || process.arch !== 'x64') return;
  const { provider, runtime, manifest } = cloudCodexPaths(p.cloudcliEntry);
  const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  // CloudCLI 1.37.7、@openai/codex-sdk 0.156.1、Codex CLI 0.179.0。
  if (hash(provider) !== '25f3b640cdec28326cb416f1d464e503056a160126476a9c1def5604ae252fba' ||
      hash(runtime) !== 'd62ed107033bdba802b283c77d875e4bec3deb2704a910bb7e3f95059473b16f') return;
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  if (pkg.version !== '0.179.0' || pkg.target !== 'x86_64-unknown-linux-musl' || pkg.entrypoint !== 'bin/codex') return;
  return { provider: pathToFileURL(provider).href, sdk: pathToFileURL(runtime).href };
}

/**
 * 仅替换私有进程内该模块的一处 SDK 构造，沿用原有线程、目录、沙箱、审批和流式处理。
 * 每次调用都从网关白名单产生新配置，模型与实际选择不符、丢失内部选项均拒绝。
 * 代码中不插入模型、数值或其他客户端数据，也不修改磁盘、全局配置或 SDK 原型。
 */
const createClient = `codex = (() => {
  const scope = options.srContext;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      Object.keys(scope).length !== 3 || !['model','window','compact'].every(k => Object.hasOwn(scope,k)) ||
      [scope.window,scope.compact].some(n => n !== null && (!Number.isSafeInteger(n) || n < 1)) ||
      ((scope.window || scope.compact) && !scope.model) ||
      (scope.model !== null && (typeof scope.model !== 'string' || !scope.model ||
        scope.model !== options.model || scope.model !== resolvedModel)) ||
      (scope.window && scope.compact && BigInt(scope.compact)*10n > BigInt(scope.window)*9n)) {
    throw Error('Codex 上下文与实际模型不符，请检查配置并重新选择模型');
  }
  if (!scope.window && !scope.compact) return new Codex();
  return new Codex({config:{
    ...(scope.window && {model_context_window:scope.window}),
    ...(scope.compact && {model_auto_compact_token_limit:scope.compact})
  }});
})();`;

export function codexBootstrap(adapter: CodexAdapter) {
  return `import { registerHooks } from 'node:module';
    const provider = ` + JSON.stringify(adapter.provider) + `;
    const sdk = ` + JSON.stringify(adapter.sdk) + `;
    let adapted = false, matched = false;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context);
        if (context.parentURL === provider && specifier === '@openai/codex-sdk') {
          if (result.url !== sdk) throw Error('Unexpected Codex SDK');
          matched = true;
        }
        return result;
      },
      load(url, context, next) {
        const result = next(url, context);
        if (url !== provider) return result;
        const call = 'codex = new Codex();';
        const source = Buffer.from(result.source).toString('utf8');
        if (adapted || result.format !== 'module' || source.split(call).length !== 2)
          throw Error('Unsupported Codex provider');
        adapted = true;
        return { ...result, source: source.replace(call, () => ` + JSON.stringify(createClient) + `) };
      },
    });
    function finishAdapter() {
      hooks.deregister();
      if (!adapted || !matched) throw Error('Codex provider not verified');
    }
  `;
}

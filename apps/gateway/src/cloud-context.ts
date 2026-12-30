import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { CLAUDE_MIN_COMPACT } from '../../../packages/core/src/context-policy.js';
import { createReadStream, readFileSync } from 'node:fs';
import * as modules from 'node:module';
import { pathToFileURL } from 'node:url';
import { cloudCodexPaths, trustedFile, type ExecutionProfile } from './execution-profile.js';

export interface ContextAdapter { provider: string; sdk: string }

/** 只启用在 Linux 实验中实际核对过的调用点。入口和依赖的 root 归属已由 checkIdentity 核实。 */
export function verifiedCodexAdapter(p: ExecutionProfile): ContextAdapter | undefined {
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

/** 与 CloudCLI 一致，从实际 provider 解析依赖。只核准测试过的 SDK 和可执行文件。 */
export async function verifiedClaudeAdapter(p: ExecutionProfile): Promise<ContextAdapter | undefined> {
  if (!p.engines.includes('claude') || !p.claudeBin || typeof modules.registerHooks !== 'function' ||
      process.arch !== 'x64' || process.platform !== 'linux') return;
  const provider = join(dirname(p.cloudcliEntry),'modules','providers','list','claude','claude-runtime.provider.js');
  const sdk = modules.createRequire(provider).resolve('@anthropic-ai/claude-agent-sdk');
  for (const path of [provider, sdk, p.claudeBin]) trustedFile(path);
  const matches = async (path: string, expected: string) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex') === expected;
  };
  // CloudCLI 1.37.7、Claude Agent SDK 0.3.358、配套 Linux x64 CLI 2.1.358。
  if (!await matches(provider,'3cf191d56e7558640a2441f44fcddf08e02427df1947c544f794424b3fdf3e30') ||
      !await matches(sdk,'2ae20325f105ad00ddf77c17b51af57fcdcff5ebac2f736945bdc94173d90896') ||
      !await matches(p.claudeBin,'b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5')) return;
  return { provider: pathToFileURL(provider).href, sdk: pathToFileURL(sdk).href };
}

const selectClaudeModel = 'sdkOptions.model = options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT;';
const setClaudeWindow = selectClaudeModel + `
  {
    const scope = options.srContext;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
        Object.keys(scope).length !== 3 || !['model','window','compact'].every(k => Object.hasOwn(scope,k)) ||
        scope.window !== null ||
        (scope.model !== null && (typeof scope.model !== 'string' || !scope.model || scope.model !== sdkOptions.model)) ||
        (scope.compact !== null && (!Number.isSafeInteger(scope.compact) || scope.compact < ` + CLAUDE_MIN_COMPACT + ` || !scope.model))) {
      throw Error('Claude 上下文与实际模型不符，请核对自动压缩窗口');
    }
    if (scope.compact !== null) {
      sdkOptions.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(scope.compact);
    }
  }`;

/** 只匹配已核验的模块与导入路径。加载结束后删除钩子，其他模块保持原样。 */
export function contextBootstrap(codex?: ContextAdapter, claude?: ContextAdapter) {
  if (!codex && !claude) return 'function finishAdapter() {}\n';
  const targets = [
    codex && { ...codex, name:'Codex', specifier:'@openai/codex-sdk', call:'codex = new Codex();', replacement:createClient },
    claude && { ...claude, name:'Claude', specifier:'@anthropic-ai/claude-agent-sdk', call:selectClaudeModel, replacement:setClaudeWindow },
  ].filter(Boolean);
  return `import { registerHooks } from 'node:module';
    const targets = ` + JSON.stringify(targets) + `;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context);
        const target = targets.find(t => context.parentURL === t.provider && specifier === t.specifier);
        if (target) {
          if (result.url !== target.sdk) throw Error('Unexpected ' + target.name + ' SDK');
          target.matched = true;
        }
        return result;
      },
      load(url, context, next) {
        const result = next(url, context);
        const target = targets.find(t => url === t.provider);
        if (!target) return result;
        const source = Buffer.from(result.source).toString('utf8');
        if (target.adapted || result.format !== 'module' || source.split(target.call).length !== 2)
          throw Error('Unsupported ' + target.name + ' provider');
        target.adapted = true;
        return { ...result, source: source.replace(target.call, () => target.replacement) };
      },
    });
    function finishAdapter() {
      hooks.deregister();
      for (const target of targets) {
        if (!target.adapted || !target.matched) throw Error(target.name + ' provider not verified');
      }
    }
  `;
}

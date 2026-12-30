import { codexContextError, type CodexContextOptions } from './codexContext.js';

export type ContextEngine = 'native' | 'codex' | 'claude' | 'agy';
/** 仅由已核验的执行服务提供，不从策略文件或客户端请求读入。 */
export type CloudContextSupport = Readonly<{ codexContext?: true; claudeCompact?: true }>;
export const CLAUDE_MIN_COMPACT = 100_000;
export interface ContextRule {
  engine: ContextEngine;
  model: string;
  maxWindow?: number;
  defaultWindow?: number;
  defaultCompact?: number;
  modelLimit?: number;
  allowWindow?: boolean;
  allowCompact?: boolean;
}
export interface ContextPolicy {
  revision: number;
  enabled: boolean;
  server: ContextRule[];
  keys: Record<string, ContextRule[]>;
}
export interface EffectiveContext {
  engine: ContextEngine;
  model: string;
  revision: number;
  managed: boolean;
  windowSupported: boolean;
  compactSupported: boolean;
  canWindow: boolean;
  canCompact: boolean;
  maxWindow?: number;
  modelLimit?: number;
  defaultWindow?: number;
  defaultCompact?: number;
  windowSource?: string;
  compactSource?: string;
  reason?: string;
}

export function emptyContextPolicy(): ContextPolicy {
  return { revision: 0, enabled: true, server: [], keys: {} };
}

const engines = ['native', 'codex', 'claude', 'agy'] as const;
const numeric = ['maxWindow', 'defaultWindow', 'defaultCompact', 'modelLimit'] as const;
const permissions = ['allowWindow', 'allowCompact'] as const;
const validModel = (engine: unknown, model: string) => (engine === 'claude'
  ? /^[a-z0-9._/-]{1,150}(?:\[1m\])?$/i : /^[a-z0-9._/-]{1,150}$/i).test(model);
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
function record(x: unknown, fields?: readonly string[]): Record<string, unknown> {
  if (!x || typeof x !== 'object' || Array.isArray(x) || ![null, Object.prototype].includes(Object.getPrototypeOf(x)) ||
      (fields && Object.keys(x).some(k => !fields.includes(k)))) throw Error('上下文配置包含未知字段或格式错误');
  return x as Record<string, unknown>;
}
function parseRules(value: unknown, key: boolean): ContextRule[] {
  if (!Array.isArray(value)) throw Error('上下文规则必须为数组');
  const seen = new Set<string>();
  return value.map(raw => {
    const r = record(raw, ['engine', 'model', ...numeric, ...(key ? permissions : [])]);
    if (!engines.some(e => e === r.engine) || typeof r.model !== 'string' ||
        (r.model !== '*' && !validModel(r.engine, r.model))) throw Error('上下文规则的引擎或模型无效');
    const rule: ContextRule = { engine: r.engine as ContextEngine, model: r.model };
    const id = rule.engine + ':' + rule.model.toLowerCase();
    if (seen.has(id)) throw Error('同一引擎的模型规则重复 · ' + id);
    seen.add(id);
    if ('modelLimit' in r && (key || r.model === '*')) throw Error('已知模型上限只能配置在服务器的具体模型上');
    for (const k of numeric) if (k in r) {
      const n = r[k];
      if (!positive(n)) throw Error(k + ' 必须是正安全整数');
      rule[k] = n;
    }
    for (const k of permissions) if (k in r) {
      const b = r[k];
      if (typeof b !== 'boolean') throw Error(k + ' 必须是布尔值');
      rule[k] = b;
    }
    return rule;
  });
}

function minimum(...values: (number | undefined)[]) {
  const ns = values.filter(positive);
  return ns.length ? Math.min(...ns) : undefined;
}

type Layer = ContextRule | undefined;
function settings(layers: Layer[], knownLimit?: number) {
  const sources = ['Key · 模型', 'Key · 通用', '服务器 · 模型', '服务器 · 通用'];
  const window = layers.findIndex(r => r?.defaultWindow !== undefined);
  const compact = layers.findIndex(r => r?.defaultCompact !== undefined);
  const modelLimit = minimum(knownLimit, layers[2]?.modelLimit);
  const cap = minimum(...layers.map(r => r?.maxWindow), layers[2]?.modelLimit);
  const maxWindow = minimum(cap, modelLimit);
  // 引擎自行公布的能力用于校验；只有管理员配置限制时才主动替换 CLI 默认值。
  const defaultWindow = layers[window]?.defaultWindow ?? (cap !== undefined ? maxWindow : undefined);
  const defaultCompact = layers[compact]?.defaultCompact;
  return {
    ...(maxWindow !== undefined && { maxWindow }), ...(modelLimit !== undefined && { modelLimit }),
    ...(defaultWindow !== undefined && { defaultWindow }), ...(defaultCompact !== undefined && { defaultCompact }),
    windowSource: sources[window] ?? (cap !== undefined ? '策略上限' : 'CLI 默认'),
    compactSource: sources[compact] ?? 'CLI 默认',
  };
}

function conflict(engine: ContextEngine, s: ReturnType<typeof settings>, mode: 'write' | 'stored' = 'write') {
  if (mode === 'write' && engine === 'claude' && s.defaultCompact && s.defaultCompact < CLAUDE_MIN_COMPACT) {
    return 'Claude 自动压缩窗口至少为 100,000 token';
  }
  if (s.maxWindow && s.defaultWindow && s.defaultWindow > s.maxWindow) return '默认窗口超过有效上限 ' + s.maxWindow;
  // 旧网关只保存兼容 Codex 数值而不执行。允许读出历史组合供管理员修订，派发和新写入仍严格校验。
  if ((engine === 'native' || (engine === 'codex' && mode !== 'stored')) && s.defaultCompact && (s.defaultWindow || s.modelLimit)) {
    return codexContextError({ model: 'check', modelContextWindow: s.defaultWindow ?? s.modelLimit, modelAutoCompactTokenLimit: s.defaultCompact });
  }
}

function indexRules(rows: ContextRule[], engine: ContextEngine) {
  return new Map(rows.filter(r => r.engine === engine).map(r => [r.model.toLowerCase(), r]));
}

/** 写入和读盘共用。按每个实际可选模型检查跨层冲突，禁用策略也不能存入有歧义的默认值。 */
export function validateContextPolicy(input: unknown, mode: 'write' | 'stored' = 'write'): ContextPolicy {
  const p = record(input, ['revision', 'enabled', 'server', 'keys']);
  if (typeof p.revision !== 'number' || !Number.isSafeInteger(p.revision) || p.revision < 0 ||
      typeof p.enabled !== 'boolean') throw Error('上下文策略版本或启用状态无效');
  const server = parseRules(p.server, false);
  const keys: ContextPolicy['keys'] = {};
  for (const [id, rows] of Object.entries(record(p.keys))) {
    if (!/^[a-f0-9]{16}$/.test(id)) throw Error('上下文策略的 Key ID 无效');
    keys[id] = parseRules(rows, true);
  }
  for (const engine of engines) {
    const common = indexRules(server, engine);
    for (const [id, rows] of [['服务器', []] as [string, ContextRule[]], ...Object.entries(keys)]) {
      const personal = indexRules(rows, engine);
      if (id !== '服务器' && !personal.size) continue;
      const names = new Set([...common.keys(), ...personal.keys()]);
      for (const name of names) {
        if ((common.size && !common.has('*') && !common.has(name)) ||
            (personal.size && !personal.has('*') && !personal.has(name))) continue;
        const s = settings([personal.get(name), personal.get('*'), common.get(name), common.get('*')]);
        const error = conflict(engine, s, mode);
        if (error) throw Error([id, engine, name, error].join(' · '));
      }
    }
  }
  return { enabled: p.enabled, revision: p.revision, keys, server };
}

export function effectiveContext(policy: ContextPolicy, keyId: string, engine: ContextEngine, model = '', knownLimit?: number, support: CloudContextSupport = {}): EffectiveContext {
  const name = model.toLowerCase();
  const server = indexRules(policy.enabled ? policy.server : [], engine);
  const key = indexRules((policy.enabled && Object.hasOwn(policy.keys, keyId)) ? policy.keys[keyId]! : [], engine);
  const managed = policy.enabled && (server.size > 0 || key.size > 0 ||
    Object.values(policy.keys).some(rules => rules.some(r => r.engine === engine)));
  const layers = [key.get(name), key.get('*'), server.get(name), server.get('*')];
  const s = settings(layers, knownLimit);
  const windowSupported = engine === 'native' || (engine === 'codex' && support.codexContext === true);
  const compactSupported = windowSupported || engine === 'agy' || (engine === 'claude' && support.claudeCompact === true);
  const allowed = (field: 'allowWindow' | 'allowCompact') => managed
    ? (layers[0]?.[field] ?? layers[1]?.[field] ?? false) : engine === 'native';
  let reason: string | undefined;
  if (managed && ((model && !validModel(engine, model)) || [server, key].some(m =>
    m.size && ((!name && (m.size > 1 || !m.has('*'))) || (!m.has(name) && !m.has('*')))))) {
    reason = '请明确选择上下文策略允许的模型';
  } else if ((!windowSupported && s.defaultWindow) || (!compactSupported && s.defaultCompact)) {
    reason = '当前引擎不支持该限制，无法强制执行管理员配置的' + (!windowSupported && s.defaultWindow ? '上下文窗口' : '自动压缩阈值');
  } else if (!name && (s.defaultWindow || s.defaultCompact)) {
    reason = '请先选择要设置上下文的模型';
  } else reason = conflict(engine, s);
  return {
    engine, model, revision: policy.revision, managed, windowSupported, compactSupported,
    canWindow: !reason && windowSupported && allowed('allowWindow'),
    canCompact: !reason && compactSupported && allowed('allowCompact'),
    ...s, ...(reason && { reason }),
  };
}

type Requested = { modelContextWindow?: unknown; modelAutoCompactTokenLimit?: unknown; contextRevision?: unknown };
/** 只接收用户显式覆盖值，默认值由服务器计算，不能让客户端代填只读项。 */
export function resolveContext(e: EffectiveContext, raw: Requested): CodexContextOptions {
  if (raw.contextRevision !== undefined && raw.contextRevision !== e.revision) throw Error('上下文策略已更新，请确认设置后重试');
  if (e.reason) throw Error(e.reason);
  const { modelContextWindow: w, modelAutoCompactTokenLimit: c } = raw;
  if (w !== undefined && !e.canWindow) throw Error(e.windowSupported ? '管理员未授权调整上下文窗口' : '当前引擎不支持该限制（上下文窗口）');
  if (c !== undefined && !e.canCompact) throw Error(e.compactSupported ? '管理员未授权调整自动压缩阈值' : '当前引擎不支持该限制（自动压缩阈值）');
  if (w !== undefined && !positive(w)) throw Error('上下文窗口须为正安全整数');
  if (c !== undefined && !positive(c)) throw Error('自动压缩阈值须为正安全整数');
  const window = w ?? e.defaultWindow;
  const limit = c ?? e.defaultCompact;
  if (e.engine === 'claude' && limit) {
    if (limit < CLAUDE_MIN_COMPACT) throw Error('Claude 自动压缩窗口至少为 100,000 token');
    if (!e.model) throw Error('请先选择要设置自动压缩窗口的模型');
  }
  if (window && e.maxWindow && window > e.maxWindow) throw Error('上下文窗口允许范围为 1 至 ' + e.maxWindow);
  if (e.engine === 'native' || (e.engine === 'codex' && e.windowSupported)) {
    const error = codexContextError({ model: e.model, modelContextWindow: window ?? (limit ? e.modelLimit : undefined), modelAutoCompactTokenLimit: limit });
    if (error) throw Error(error);
  }
  return {
    ...(window !== undefined && { modelContextWindow: window }),
    ...(limit !== undefined && { modelAutoCompactTokenLimit: limit }),
  };
}

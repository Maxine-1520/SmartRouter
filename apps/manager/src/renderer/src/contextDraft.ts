import { effectiveContext, validateContextPolicy, type CloudContextSupport, type ContextEngine, type ContextPolicy, type ContextRule } from '../../shared/context';

export const engines = {
  native: '原生 Codex',
  codex: 'CloudCLI Codex',
  claude: 'Claude Code',
  agy: 'Antigravity',
} satisfies Record<ContextEngine, string>;

export const fields = {
  maxWindow: '窗口上限', defaultWindow: '默认窗口', defaultCompact: '自动压缩阈值', modelLimit: '已知模型上限',
};
type Amount = keyof typeof fields;
const amounts = Object.keys(fields) as Amount[];

// 用字符串保留尚未输完或越界的数字。输入组件不得自动舍入、截断或把非法值当成清空。
export type RuleDraft = Omit<ContextRule, Amount> & Partial<Record<Amount, string>>;
export interface ContextDraft {
  revision: number;
  enabled: boolean;
  server: RuleDraft[];
  keys: Record<string, RuleDraft[]>;
}

function editable({ engine, model, allowWindow, allowCompact, ...values }: ContextRule): RuleDraft {
  const out: RuleDraft = { engine, model };
  for (const field of amounts) if (values[field] !== undefined) out[field] = String(values[field]);
  if (allowWindow !== undefined) out.allowWindow = allowWindow;
  if (allowCompact !== undefined) out.allowCompact = allowCompact;
  return out;
}

export function editPolicy(policy: ContextPolicy): ContextDraft {
  const keys = Object.fromEntries(Object.entries(policy.keys).map(([id, rows]) => [id, rows.map(editable)]));
  return { ...policy, server: policy.server.map(editable), keys };
}

export function updateLayer(draft: ContextDraft, keyId: string | undefined, rows: RuleDraft[]): ContextDraft {
  if (!keyId) return { ...draft, server: rows };
  const keys = { ...draft.keys };
  if (rows.length) keys[keyId] = rows;
  else delete keys[keyId];
  return { ...draft, keys };
}

export function positiveAmount(text: string) {
  return /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text) > 0;
}

function compile(rows: RuleDraft[], layer: string) {
  return rows.map((row, i) => {
    const where = layer + ' · 第 ' + (i + 1) + ' 条 · ';
    const model = row.model.trim();
    if (!model) throw new Error(where + '请填写模型 ID，或输入 * 匹配全部模型');
    const rule: ContextRule = { engine: row.engine, model };
    for (const field of amounts) {
      const text = row[field]?.trim();
      if (!text) continue;
      if (!positiveAmount(text)) throw new Error(where + fields[field] + '必须是 1 到 9,007,199,254,740,991 的整数，请勿使用逗号或小数点');
      rule[field] = Number(text);
    }
    if (row.allowWindow !== undefined) rule.allowWindow = row.allowWindow;
    if (row.allowCompact !== undefined) rule.allowCompact = row.allowCompact;
    return rule;
  });
}

export function compilePolicy(draft: ContextDraft, mode: 'write' | 'stored' = 'write'): ContextPolicy {
  const keys = Object.fromEntries(Object.entries(draft.keys).filter(([, rows]) => rows.length).map(([id, rows]) => [id, compile(rows, 'Key ' + id)]));
  return validateContextPolicy({ enabled: draft.enabled, revision: draft.revision, server: compile(draft.server, '服务器'), keys }, mode);
}

export function previewContext(policy: ContextPolicy, keyId: string, engine: ContextEngine, model: string, support: CloudContextSupport = {}) {
  const name = model.trim() === '*' ? '' : model.trim();
  const result = effectiveContext(policy, keyId, engine, name, undefined, support);
  const matches = (rows: ContextRule[]) => rows.filter(r => policy.enabled && r.engine === engine &&
    (r.model === '*' || r.model.toLowerCase() === name.toLowerCase()));
  const caps: Array<{ source: string; value: number }> = [];
  const personal = matches(policy.keys[keyId] ?? []);
  if (result.modelLimit) caps.push({ source: '模型', value: result.modelLimit });
  for (const [scope, rows] of [['服务器', matches(policy.server)], ['Key', personal]] as const) {
    for (const rule of rows) if (rule.maxWindow) {
      caps.push({ source: scope + (rule.model === '*' ? '通用' : '模型'), value: rule.maxWindow });
    }
  }
  const authority = (field: 'allowWindow' | 'allowCompact') => {
    if (!result.managed) return '兼容设置';
    if (personal.some(r => r.model !== '*' && r[field] !== undefined)) return 'Key · 模型';
    return personal.some(r => r.model === '*' && r[field] !== undefined) ? 'Key · 通用' : '未单独授权';
  };
  return {
    ...result, caps, windowAuthority: authority('allowWindow'), compactAuthority: authority('allowCompact'),
    compactMax: result.windowSupported && result.defaultWindow ? Number(BigInt(result.defaultWindow) * 9n / 10n) : undefined,
  };
}

/** 保存前列出可能阻止运行的引擎，覆盖当前未选中的其他 Key 和规则。 */
export function policyImpact(policy: ContextPolicy) {
  const blocked = new Set<string>();
  const restricted = new Set<string>();
  if (policy.enabled) for (const rows of [policy.server, ...Object.values(policy.keys)]) {
    for (const engine of Object.keys(engines) as ContextEngine[]) {
      const rules = rows.filter(r => r.engine === engine);
      if (!rules.length) continue;
      if (!rules.some(r => r.model === '*')) restricted.add(engines[engine]);
      if (rules.some(r => engine !== 'native' && (r.maxWindow || r.modelLimit || r.defaultWindow || (engine !== 'agy' && r.defaultCompact)))) {
        blocked.add(engines[engine]);
      }
    }
  }
  return { blocked: [...blocked], restricted: [...restricted] };
}

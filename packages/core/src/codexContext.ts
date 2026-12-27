/** 每次发送时附加到明确选择的模型。缺省保持 Codex 的模型和压缩配置。 */
export interface CodexContextOptions {
  modelContextWindow?: number;
  modelAutoCompactTokenLimit?: number;
}

type Candidate = { model?: unknown; modelContextWindow?: unknown; modelAutoCompactTokenLimit?: unknown };

export function hasCodexContext(options: Candidate): boolean {
  return options.modelContextWindow !== undefined || options.modelAutoCompactTokenLimit !== undefined;
}

/** 校验客户端输入和网关收到的原始数据。窗口是标称值，实际可用量以 Codex 上报为准。 */
export function codexContextError(options: Candidate): string | undefined {
  if (!hasCodexContext(options)) return;
  const { model, modelContextWindow: window, modelAutoCompactTokenLimit: limit } = options;
  if (typeof model !== 'string' || !model || model.length > 256 || model.trim() !== model) {
    return '请先选择要设置上下文的模型';
  }
  if (window !== undefined && (typeof window !== 'number' || !Number.isSafeInteger(window) || window < 1)) {
    return '上下文窗口须为正安全整数';
  }
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) {
    return '自动压缩阈值须为正安全整数';
  }
  // 使用整数运算，避免在 Number.MAX_SAFE_INTEGER 附近乘以 0.9 时向上舍入。
  if (window !== undefined && limit !== undefined && BigInt(limit) * 10n > BigInt(window) * 9n) {
    return '自动压缩阈值不能超过上下文窗口的 90%';
  }
}
